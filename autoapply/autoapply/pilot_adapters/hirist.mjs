import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  canonicalJob, claimPilotAttempt, hashProfileIdentity, isHostAllowedForSite,
  matchCandidateIdentity, recordSharedProfileResumeUpload, updatePilotAttempt,
} from '../pilot_guard.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  getCachedIdentity,
  invalidateCachedIdentity,
  invalidatePortalIdentityInSession,
  isPortalIdentityVerifiedInSession,
  markPortalIdentityVerifiedInSession,
  pauseForHumanGate,
  resolveControlWithLadder,
  setCachedIdentity,
  shouldReuseSharedProfileResume,
  validatePilotRun,
  verifyPortalProfileIdentity,
} from './_shared.mjs';

const successMessage = 'Your application has been submitted successfully!';
const normalize = text => String(text).replace(/\s+/g, ' ').trim();

function reviewedResume(command) {
  const path = resolve(command.resumePath);
  if (!statSync(path).isFile() || !/\.pdf$/i.test(path)) {
    throw Error('Reviewed local PDF required');
  }
  const buffer = readFileSync(path);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  if (!buffer.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
      sha256 !== command.resumeSha256) throw Error('Reviewed resume hash mismatch');
  return { path, buffer, sha256 };
}

const HIRIST_APPLY_TIERS = [
  {
    name: 'role-button-Apply-exact',
    locator: page => page.getByRole('button', { name: 'Apply', exact: true }).filter({ visible: true }),
  },
  {
    name: 'button-hasText-Apply',
    locator: page => page.locator('button, [role="button"]').filter({ hasText: /^Apply$/i }).filter({ visible: true }),
  },
  {
    name: 'button-hasText-ApplyNow',
    locator: page => page.locator('button, [role="button"]').filter({ hasText: /^Apply(?:\s*Now)?$/i }).filter({ visible: true }),
  },
];

async function verifyJob(page, job, expectedTitle, { ledgerPath = null } = {}) {
  if (canonicalJob('hirist', page.url()).key !== job.key) {
    throw Error('Hirist posting identity changed');
  }
  const handle = await page.waitForFunction(title => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVis = el => Boolean(
      el && el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      getComputedStyle(el).display !== 'none',
    );
    const h1s = [...document.querySelectorAll('h1, [role="heading"][aria-level="1"]')]
      .filter(el => isVis(el) && norm(el.innerText) === norm(title));
    if (h1s.length === 0) return false;
    const body = norm(document.body?.innerText);
    const unavailable = /already applied|application (?:has been )?submitted|job (?:expired|closed|no longer available)/i.test(body);
    const primaryCount = [...document.querySelectorAll('button, [role="button"]')]
      .filter(el => isVis(el) && norm(el.innerText) === 'Apply').length;
    return { headingCount: h1s.length, unavailable, primaryCount };
  }, expectedTitle, { timeout: 30000, polling: 25 });
  const snap = await handle.jsonValue();
  await handle.dispose();
  if (snap.headingCount !== 1) throw Error('Ambiguous Hirist posting title');
  if (snap.unavailable) {
    throw Error('Posting is already applied, unavailable or uncertain');
  }
  if (snap.primaryCount > 2) throw Error('Unqualified Hirist Apply controls');
  const resolved = await resolveControlWithLadder(page, {
    site: 'hirist',
    controlName: 'apply_button',
    tiers: HIRIST_APPLY_TIERS,
    ledgerPath,
    url: page.url(),
  });
  return resolved.locator;
}

async function historyRow(page, title, postingId) {
  const handle = await page.waitForFunction(({ expectedTitle, expectedId }) => {
    const norm = text => String(text).replace(/\s+/g, ' ').trim();
    const selector = 'tr,[role="row"],[class*="job-card"],[class*="jobCard"],' +
      '[class*="job-row"],[class*="jobRow"],[class*="job-wrapper"],' +
      '[class*="jobWrapper"],[class*="applied-job"],[class*="appliedJob"],' +
      '.MuiGrid-container:has([data-testid="applied-desktop-job-title"])';
    const matches = [...document.querySelectorAll(selector)].filter(node => {
      if (!node.getClientRects().length || getComputedStyle(node).visibility === 'hidden') return false;
      const text = norm(node.textContent);
      if (text.length > 1500 || text.split(expectedTitle).length !== 2 ||
          text.split('Applied/Sent').length !== 2) return false;
      const links = [...node.querySelectorAll('a[href*="/j/"]')];
      return !links.length || links.every(link => {
        try { return new URL(link.href).pathname.endsWith(`-${expectedId}`); }
        catch { return false; }
      });
    });
    const smallest = matches.filter(node => !matches.some(other => other !== node && node.contains(other)));
    return smallest.length === 1 ? { text: norm(smallest[0].textContent) } : false;
  }, { expectedTitle: title, expectedId: postingId }, { timeout: 1800 });
  try { return await handle.jsonValue(); }
  finally { await handle.dispose(); }
}

function writeEvidence(ledgerPath, attempt, evidence) {
  const path = join(dirname(resolve(ledgerPath)), `hirist-${attempt.id}-${evidence.status}-evidence.json`);
  writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return path;
}

export async function run({
  context,
  page: reusedPage = null,
  ledgerPath,
  capture,
  benchmark,
  command,
  requestHandover,
  rateGovernor = null,
}) {
  const { ledger, job } = validatePilotRun(ledgerPath, 'hirist', command);
  const jobFilters = ledger?.job_filters || ledger?.candidate_facts?.job_filters || {};
  const directOnly = command.directOnly === true || jobFilters.direct_only === true;
  if (directOnly) {
    const hostVerdict = isHostAllowedForSite(job.url, 'hirist', { directOnly: true });
    if (!hostVerdict.allowed) {
      const err = new Error(`blocked_external_redirect: Hirist job URL host not allowed in directOnly mode (${hostVerdict.host || 'unknown'})`);
      err.status = 'blocked_external_redirect';
      err.code = 'blocked_external_redirect';
      throw err;
    }
  }
  const resume = reviewedResume(command);
  const ownPage = !reusedPage;
  const page = reusedPage ?? await context.newPage();
  if (ownPage) page.setDefaultTimeout(15000);
  const unsubscribeRate = rateGovernor?.attachResponseTelemetry?.(page, 'hirist') ?? null;
  if (command.trimTrackers === true) {
    await attachSafeTrackerTrimming(page);
  }
  let attempt;
  const resolvedGates = [];
  const recordGates = res => {
    if (res?.gates?.length) resolvedGates.push(...res.gates);
    return res;
  };
  const evidence = { site: 'hirist', posting_id: job.posting_id, job_url: job.url,
    title: command.expectedTitle, resume_sha256: resume.sha256 };

  const runIdentityVerification = async () => {
    await benchmark.measure('hirist.identity_verification', async () => {
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await page.goto('https://www.hirist.com/myprofile', { waitUntil: 'domcontentloaded', timeout: 45000 });
      recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'identity_verification',
        jobUrl: job.url,
        expectedPathPrefix: '/myprofile',
        requestHandover,
        reloadUrl: 'https://www.hirist.com/myprofile',
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      const deadline = Date.now() + 30000;
      let lastObserved = '';
      let stableSince = 0;
      let lastIdentityErr = null;
      let identityVerdict = null;
      while (Date.now() < deadline) {
        const snap = await page.evaluate(() => {
          const text = document.body?.innerText?.replace(/\s+/g, ' ').trim() ?? '';
          const inputs = [...document.querySelectorAll('input')].map(el => el.value ?? '').join(' ');
          return { combined: `${text} ${inputs}`.trim(), readyState: document.readyState };
        });
        if (snap.combined) {
          try {
            identityVerdict = verifyPortalProfileIdentity({
              observedText: snap.combined,
              ledger,
              site: 'hirist',
            });
            break;
          } catch (err) {
            lastIdentityErr = err;
          }
          if (snap.readyState === 'complete') {
            if (snap.combined !== lastObserved) {
              lastObserved = snap.combined;
              stableSince = Date.now();
            } else if (Date.now() - stableSince >= 1000) {
              throw lastIdentityErr;
            }
          }
        }
        await page.waitForTimeout(100);
      }
      if (!identityVerdict) {
        throw lastIdentityErr ?? Error('Hirist profile identity mismatch');
      }
      const url = new URL(page.url());
      if (!['hirist.com', 'www.hirist.com', 'hirist.tech', 'www.hirist.tech'].includes(url.hostname) ||
          url.pathname !== '/myprofile') {
        throw Error('Hirist login or setup is required');
      }
      setCachedIdentity(context, 'hirist', { candidate: ledger.candidate, email: ledger.email });
      if (command.sessionIdentityCache instanceof Map) {
        markPortalIdentityVerifiedInSession(command.sessionIdentityCache, 'hirist', ledger, {
          allowMixed: command.allowMixedProfile === true,
        });
      }
    }, { category: 'setup' });
    evidence.profile_capture = await capture(page, 'hirist-profile-verified');
  };

  try {
    await rateGovernor?.acquire?.('hirist');
    const sessionCached = command.forceProfileCheck !== true &&
      command.sessionIdentityCache instanceof Map &&
      isPortalIdentityVerifiedInSession(command.sessionIdentityCache, 'hirist', ledger, {
        allowMixed: command.allowMixedProfile === true,
      });
    const cachedIdentity = command.forceProfileCheck !== true
      ? getCachedIdentity(context, 'hirist')
      : null;
    if (sessionCached) {
      await benchmark.measure('hirist.identity_verification', async () => ({ session_cached: true }), { category: 'setup' });
      evidence.identity_cached = true;
      evidence.identity_session_cached = true;
    } else if (cachedIdentity) {
      evidence.identity_cached = true;
    } else {
      await runIdentityVerification();
    }

    let needsIdentityFallback = false;
    await benchmark.measure('hirist.job_preflight', async () => {
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const gateRes = recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'job_preflight',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      if (gateRes?.triggered && (cachedIdentity || sessionCached)) {
        invalidateCachedIdentity(context, 'hirist');
        invalidatePortalIdentityInSession(command.sessionIdentityCache, 'hirist', ledger, {
          allowMixed: command.allowMixedProfile === true,
        });
        needsIdentityFallback = true;
        return;
      }
      await verifyJob(page, job, command.expectedTitle, { ledgerPath });
    });
    if (needsIdentityFallback) {
      await runIdentityVerification();
      await benchmark.measure('hirist.job_preflight_recheck', async () => {
        await rateGovernor?.waitIfCoolingDown?.('hirist');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await verifyJob(page, job, command.expectedTitle, { ledgerPath });
      });
    }
    evidence.suitability = await assertPageJobSuitability(page, {
      site: 'hirist', expectedTitle: command.expectedTitle, ledger, command,
    });
    evidence.job_capture = await capture(page, 'hirist-job-preflight');
    if (command.execute !== true) {
      if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
      return { status: 'ready', job, evidence };
    }

    const accountHash = hashProfileIdentity(ledger.email);
    await benchmark.measure('hirist.resume_upload', async () => {
      if (shouldReuseSharedProfileResume(ledger, 'hirist', resume.sha256, command, { accountHash })) {
        evidence.resume_upload = {
          confirmed: true,
          skipped: true,
          reason: 'unchanged_shared_profile_resume',
          bytes: resume.buffer.length,
          resume_sha256: resume.sha256,
          shared_profile_asset: true,
        };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await page.goto('https://www.hirist.com/registration/addPersonalDetails', {
        waitUntil: 'load', timeout: 45000,
      });
      recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'resume_upload',
        jobUrl: job.url,
        expectedPathPrefix: '/registration/',
        requestHandover,
        reloadUrl: 'https://www.hirist.com/registration/addPersonalDetails',
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      const nameDeadline = Date.now() + 30000;
      let nameMatched = false;
      let lastInputVal = null;
      let inputStableSince = 0;
      while (Date.now() < nameDeadline) {
        const snap = await page.evaluate(() => ({
          val: document.querySelector('input[name="name"]')?.value ?? '',
          readyState: document.readyState,
        }));
        if (snap.val && matchCandidateIdentity({
          observedText: snap.val,
          expectedName: ledger.candidate,
          requireEmail: false,
        }).matched) {
          nameMatched = true;
          break;
        }
        if (snap.val && snap.readyState === 'complete') {
          if (snap.val !== lastInputVal) {
            lastInputVal = snap.val;
            inputStableSince = Date.now();
          } else if (Date.now() - inputStableSince >= 1000) {
            break;
          }
        }
        await page.waitForTimeout(100);
      }
      if (!nameMatched) {
        throw Error('Hirist profile name mismatch on resume upload page');
      }
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => null);
      const file = page.locator('input[type="file"][accept*=".pdf"]');
      await file.waitFor({ state: 'attached', timeout: 30000 });
      if (await file.count() !== 1) throw Error('Ambiguous Hirist resume upload');
      await file.setInputFiles({ name: basename(resume.path), mimeType: 'application/pdf', buffer: resume.buffer });
      await page.getByText('Your resume has been uploaded successfully!', { exact: false })
        .waitFor({ state: 'visible', timeout: 30000 });
      const selected = await file.evaluate(input => [...input.files].map(item => ({ name: item.name, size: item.size })));
      if (selected.length !== 1 || selected[0].size !== resume.buffer.length ||
          selected[0].name !== basename(resume.path)) throw Error('Resume upload readback mismatch');
      recordSharedProfileResumeUpload(ledgerPath, 'hirist', {
        resumeSha256: resume.sha256,
        fileName: basename(resume.path),
        accountHash,
      });
      evidence.resume_upload = {
        confirmed: true,
        skipped: false,
        bytes: selected[0].size,
        resume_sha256: resume.sha256,
        shared_profile_asset: true,
      };
    });
    if (!evidence.resume_upload?.skipped) {
      evidence.resume_capture = await capture(page, 'hirist-resume-uploaded');
    }
    await benchmark.measure('hirist.final_job_validation', async () => {
      if (!evidence.resume_upload?.skipped) {
        await rateGovernor?.waitIfCoolingDown?.('hirist');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'final_job_validation',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      await verifyJob(page, job, command.expectedTitle, { ledgerPath });
    });
    const apply = await verifyJob(page, job, command.expectedTitle, { ledgerPath });
    attempt = claimPilotAttempt(ledgerPath, {
      site: 'hirist', jobUrl: job.url, resumePath: resume.path,
      resumeSha256: resume.sha256, batchId: command.batchId,
    });
    evidence.attempt_id = attempt.id;
    await benchmark.measure('hirist.submit_to_confirmation', async () => {
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await apply.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => null);
      const clickApply = async () => {
        try {
          await apply.click({ timeout: 5000 });
        } catch {
          try {
            await apply.click({ force: true, timeout: 4000 });
          } catch {
            await apply.evaluate(el => {
              el.scrollIntoView({ block: 'center', inline: 'center' });
              el.click();
            });
          }
        }
      };
      await Promise.all([
        page.waitForURL(url => ['hirist.com', 'www.hirist.com'].includes(url.hostname) &&
          ((url.pathname === '/job/applied' && url.searchParams.get('jobId') === job.posting_id) ||
           new RegExp(`^/job/${job.posting_id}/screening/?$`, 'i').test(url.pathname)),
        { timeout: 30000 }),
        clickApply(),
      ]);
      if (/\/screening\/?$/i.test(new URL(page.url()).pathname)) {
        throw Error('Hirist job redirected to recruiter screening questionnaire; explicit screening answers required');
      }
      await page.getByText(successMessage, { exact: false }).waitFor({ state: 'visible', timeout: 30000 });
      evidence.confirmation = { url: page.url(), text: successMessage, observed_at: new Date().toISOString() };
      rateGovernor?.recordSuccess?.('hirist');
    });
    evidence.confirmation_capture = await capture(page, 'hirist-submitted-confirmation');
    await benchmark.measure('hirist.history_reconciliation', async () => {
      if (command.deferHistoryReconciliation === true &&
          new URL(page.url()).pathname === '/job/applied' &&
          evidence.confirmation?.text === successMessage) {
        evidence.history = { deferred_to_batch_end: true, confirmed_url: page.url() };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await page.goto('https://www.hirist.com/applied-jobs', { waitUntil: 'domcontentloaded', timeout: 45000 });
      try {
        evidence.history = { url: page.url(), ...await historyRow(page, command.expectedTitle, job.posting_id) };
      } catch {
        // /applied-jobs can lag indexing; verify the posting itself reflects Applied state.
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.getByRole('button', { name: /^Applied$/i }).filter({ visible: true }).first()
          .waitFor({ state: 'visible', timeout: 20000 });
        evidence.history = { url: page.url(), reconciled_via: 'job_page_applied_button' };
      }
    });
    evidence.history_capture = await capture(page, 'hirist-applied-history');
    if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
    evidence.status = 'submitted';
    const evidencePath = writeEvidence(ledgerPath, attempt, evidence);
    updatePilotAttempt(ledgerPath, attempt.id, { status: 'submitted', evidencePath });
    return { status: 'submitted', attemptId: attempt.id, job, evidencePath };
  } catch (error) {
    if (attempt) {
      evidence.failure_capture = await capture(page, 'hirist-failure').catch(() => null);
      evidence.status = 'unconfirmed';
      evidence.error_type = error.name;
      evidence.observed_url = page.url();
      evidence.failed_at = new Date().toISOString();
      const evidencePath = writeEvidence(ledgerPath, attempt, evidence);
      updatePilotAttempt(ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
    }
    throw error;
  } finally {
    unsubscribeRate?.();
    if (ownPage) await page.close().catch(() => null);
  }
}
