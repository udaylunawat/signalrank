import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  canonicalJob, claimPilotAttempt, hashProfileIdentity, recordSharedProfileResumeUpload, updatePilotAttempt,
} from '../pilot_guard.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  getCachedIdentity,
  inspectExternalApplyControl,
  invalidateCachedIdentity,
  isHostAllowedForSite,
  pauseForHumanGate,
  resolveControlWithLadder,
  resolveExternalPortalRedirect,
  setCachedIdentity,
  shouldReuseSharedProfileResume,
  validatePilotRun,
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

const HIRIST_CLOSED_RE = /already applied|application (?:has been )?submitted|job (?:expired|closed|no longer available|no longer accepting)|no longer accepting applications|position (?:is )?(?:closed|filled)/i;

async function verifyJob(page, job, expectedTitle, { ledgerPath = null, allowLoopback = false } = {}) {
  if (canonicalJob('hirist', page.url()).key !== job.key) {
    throw Error('Hirist posting identity changed');
  }
  const heading = page.getByRole('heading', { name: expectedTitle, exact: true, level: 1 });
  await heading.waitFor({ state: 'visible', timeout: 30000 });
  if (await heading.count() !== 1) throw Error('Ambiguous Hirist posting title');
  const body = normalize(await page.locator('body').innerText());
  if (HIRIST_CLOSED_RE.test(body)) {
    throw Error('Posting is already applied, unavailable or uncertain');
  }
  const applied = page.getByRole('button', { name: /^(?:already )?applied$/i }).filter({ visible: true });
  if (await applied.count() > 0) {
    throw Error('Posting already shows Applied');
  }
  const externalPreview = await inspectExternalApplyControl(page, {
    sourceSite: 'hirist',
    allowLoopback,
  });
  const primary = page.getByRole('button', { name: 'Apply', exact: true }).filter({ visible: true });
  if (await primary.count() > 2) throw Error('Unqualified Hirist Apply controls');
  if (externalPreview.found &&
      await page.locator('button, [role="button"]').filter({ hasText: /^Apply(?:\s*Now)?$/i }).filter({ visible: true }).count() === 0) {
    return { mode: 'external_redirect', locator: null, externalPreview };
  }
  const resolved = await resolveControlWithLadder(page, {
    site: 'hirist',
    controlName: 'apply_button',
    tiers: HIRIST_APPLY_TIERS,
    ledgerPath,
    url: page.url(),
  });
  return { mode: 'native', locator: resolved.locator, externalPreview: null };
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
  const resume = reviewedResume(command);
  const ownPage = !reusedPage;
  const page = reusedPage ?? await context.newPage();
  if (ownPage) page.setDefaultTimeout(15000);
  const unsubscribeRate = rateGovernor?.attachResponseTelemetry?.(page, 'hirist') ?? null;
  if (command.trimTrackers === true) {
    await attachSafeTrackerTrimming(page);
  }
  let attempt;
  let handoffOwnsPage = false;
  const hiristOrigin = new URL(job.url).origin;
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
      await page.goto(`${hiristOrigin}/myprofile`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'identity_verification',
        jobUrl: job.url,
        expectedPathPrefix: '/myprofile',
        requestHandover,
        reloadUrl: `${hiristOrigin}/myprofile`,
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      await page.waitForFunction(({ name, email }) => {
        const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        return text.includes(name) && text.split(/\s+/).includes(email);
      }, { name: ledger.candidate, email: ledger.email }, { timeout: 30000 });
      const url = new URL(page.url());
      if (!isHostAllowedForSite('hirist', url.hostname) || url.pathname !== '/myprofile') {
        throw Error('Hirist login or setup is required');
      }
      setCachedIdentity(context, 'hirist', { candidate: ledger.candidate, email: ledger.email });
    }, { category: 'setup' });
    evidence.profile_capture = await capture(page, 'hirist-profile-verified');
  };

  try {
    await rateGovernor?.acquire?.('hirist');
    const cachedIdentity = command.forceProfileCheck !== true
      ? getCachedIdentity(context, 'hirist')
      : null;
    if (cachedIdentity) {
      evidence.identity_cached = true;
    } else {
      await runIdentityVerification();
    }

    let needsIdentityFallback = false;
    let verifiedJob = null;
    const allowLoopback = command.allowLoopbackTargets === true;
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
      if (gateRes?.triggered && cachedIdentity) {
        invalidateCachedIdentity(context, 'hirist');
        needsIdentityFallback = true;
        return;
      }
      verifiedJob = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
    });
    if (needsIdentityFallback) {
      await runIdentityVerification();
      await benchmark.measure('hirist.job_preflight_recheck', async () => {
        await rateGovernor?.waitIfCoolingDown?.('hirist');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        verifiedJob = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
      });
    }
    evidence.suitability = await assertPageJobSuitability(page, {
      site: 'hirist', expectedTitle: command.expectedTitle, ledger, command,
    });
    evidence.job_capture = await capture(page, 'hirist-job-preflight');

    if (verifiedJob?.mode === 'external_redirect') {
      const preview = verifiedJob.externalPreview;
      if (preview?.staticUrl && preview.destination?.valid) {
        evidence.external_redirect_preview = {
          target_url: preview.destination.canonicalUrl || preview.destination.applyUrl,
          ats_site: preview.destination.ats,
          portal_type: preview.destination.portalType,
          tier: preview.destination.tier,
          canonical_key: preview.destination.canonicalKey,
        };
      }
      if (command.allowExternalRedirect === true) {
        const handoff = await benchmark.measure('hirist.external_redirect_handoff', () => resolveExternalPortalRedirect({
          context,
          page,
          sourceSite: 'hirist',
          job,
          expectedTitle: command.expectedTitle,
          preview,
          allowLoopback,
          followClick: command.followExternalRedirect !== false,
          clickStaticExternalLink: command.clickStaticExternalLink === true,
          timeoutMs: command.externalRedirectTimeoutMs ?? 12000,
          evidence,
          requestHandover,
          rateGovernor,
        }));
        if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
        if (handoff.targetPage === page && ownPage) handoffOwnsPage = true;
        return handoff;
      }
      if (command.execute !== true) {
        if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
        return {
          status: 'ready',
          job,
          apply_mode: 'external_redirect',
          ...(evidence.external_redirect_preview ? { external_redirect_preview: evidence.external_redirect_preview } : {}),
          evidence,
        };
      }
      throw Error('Hirist external company portal redirect requires allowExternalRedirect: true');
    }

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
      await page.goto(`${hiristOrigin}/registration/addPersonalDetails`, {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'resume_upload',
        jobUrl: job.url,
        expectedPathPrefix: '/registration/',
        requestHandover,
        reloadUrl: `${hiristOrigin}/registration/addPersonalDetails`,
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      await page.waitForFunction(
        expectedName => document.querySelector('input[name="name"]')?.value?.includes(expectedName),
        ledger.candidate,
        { timeout: 30000 },
      );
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
    let apply;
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
      const fresh = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
      if (fresh.mode !== 'native' || !fresh.locator) {
        throw Error('Hirist posting switched away from native Apply');
      }
      apply = fresh.locator;
    });
    if (!apply) {
      const fresh = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
      if (fresh.mode !== 'native' || !fresh.locator) {
        throw Error('Hirist posting switched away from native Apply');
      }
      apply = fresh.locator;
    }
    attempt = claimPilotAttempt(ledgerPath, {
      site: 'hirist', jobUrl: job.url, resumePath: resume.path,
      resumeSha256: resume.sha256, batchId: command.batchId,
    });
    evidence.attempt_id = attempt.id;
    await benchmark.measure('hirist.submit_to_confirmation', async () => {
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await apply.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => null);
      const clickApply = async () => {
        const beforeUrl = page.url();
        try {
          await apply.click({ timeout: 500, noWaitAfter: true });
        } catch {
          if (page.url() !== beforeUrl) return;
          try {
            await apply.click({ force: true, timeout: 500, noWaitAfter: true });
          } catch {
            if (page.url() !== beforeUrl) return;
            await apply.evaluate(el => {
              el.scrollIntoView({ block: 'center', inline: 'center' });
              el.click();
            }, null, { timeout: 1500 }).catch(() => null);
          }
        }
      };
      await Promise.all([
        page.waitForFunction(({ postingId }) => {
          const url = new URL(location.href);
          if (url.pathname === '/job/applied' && url.searchParams.get('jobId') === postingId) return 'applied_url';
          if (new RegExp(`^/job/${postingId}/screening/?$`, 'i').test(url.pathname)) return 'screening_url';
          const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
          if (/successfully applied|application(?: has been)? submitted|you have applied/i.test(text)) return 'confirmed_text';
          const appliedBtn = [...document.querySelectorAll('button, [role="button"]')]
            .find(b => /^(?:already )?applied$/i.test((b.innerText ?? '').trim()) &&
              (b.offsetParent !== null || b.getBoundingClientRect().height > 0));
          if (appliedBtn) return 'applied_button';
          return false;
        }, { postingId: job.posting_id }, { timeout: 30000 }),
        clickApply(),
      ]);
      if (/\/screening\/?$/i.test(new URL(page.url()).pathname)) {
        evidence.screening_detected = true;
        evidence.screening_url = page.url();
        if (command.handoverScreening === true && typeof requestHandover === 'function') {
          const reply = await requestHandover({
            kind: 'screening_form',
            site: 'hirist',
            stage: 'screening',
            attemptId: attempt.id,
            posting_id: job.posting_id,
            jobUrl: job.url,
            observedUrl: page.url(),
            reason: 'Hirist job redirected to recruiter screening questionnaire',
            instructions: 'Complete and submit the Hirist screening questions in Chrome, then click Resume.',
            actionRequired: 'complete_in_browser_and_resume',
          });
          if (reply?.abort) {
            throw Error(`Hirist screening handover aborted: ${reply?.reason || 'user_aborted'}`);
          }
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
          if (/\/screening\/?$/i.test(new URL(page.url()).pathname)) {
            throw Error('Hirist job remained on recruiter screening questionnaire after resume');
          }
        } else {
          throw Error('Hirist job redirected to recruiter screening questionnaire; explicit screening answers required');
        }
      }
      const confirmedByText = await page.getByText(successMessage, { exact: false }).isVisible().catch(() => false);
      if (!confirmedByText) {
        const confirmedAlt = await page.waitForFunction(() => {
          const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
          if (/successfully applied|application(?: has been)? submitted|you have applied/i.test(text)) return true;
          return [...document.querySelectorAll('button, [role="button"]')]
            .some(b => /^(?:already )?applied$/i.test((b.innerText ?? '').trim()) &&
              (b.offsetParent !== null || b.getBoundingClientRect().height > 0));
        }, null, { timeout: 10000 }).catch(() => null);
        if (!confirmedAlt) {
          throw Error('Timed out waiting for Hirist application confirmation');
        }
      }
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
      await page.goto(`${hiristOrigin}/applied-jobs`, { waitUntil: 'domcontentloaded', timeout: 45000 });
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
      const msg = String(error?.message ?? '');
      evidence.failure_reason = /screening/i.test(msg)
        ? 'screening_required'
        : /timed out|timeout/i.test(msg) || error?.name === 'TimeoutError'
          ? 'confirmation_timeout'
          : /login|auth|otp/i.test(msg)
            ? 'auth_required'
            : 'unconfirmed_error';
      evidence.observed_url = page.url();
      evidence.failed_at = new Date().toISOString();
      const evidencePath = writeEvidence(ledgerPath, attempt, evidence);
      updatePilotAttempt(ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
    }
    throw error;
  } finally {
    unsubscribeRate?.();
    if (ownPage && !handoffOwnsPage) await page.close().catch(() => null);
  }
}
