import { basename } from 'node:path';
import { canonicalJob, claimPilotAttempt, updatePilotAttempt } from '../pilot_guard.mjs';
import {
  attachSafeTrackerTrimming,
  getCachedIdentity,
  invalidateCachedIdentity,
  normalize,
  pauseForHumanGate,
  reviewedResume,
  setCachedIdentity,
  validatePilotRun,
  verifyExpectedHeading,
  writeAdapterEvidence,
} from './_shared.mjs';

const closedPattern = /already applied|application (?:has been )?submitted|job (?:expired|closed|no longer accepting)/i;

function isAuthOrOtpGate(url, bodyText, hasPassword) {
  const pathname = new URL(url).pathname;
  return hasPassword ||
    /change_mobile_number|verify_mobile_number|login|sign[-_]?in|register/i.test(pathname) ||
    /\b(?:verify your mobile|send otp|verify & continue)\b/i.test(bodyText);
}

async function verifyJob(page, job, expectedTitle) {
  if (canonicalJob('instahyre', page.url()).key !== job.key) {
    throw Error('Instahyre posting identity changed');
  }
  await verifyExpectedHeading(page, expectedTitle);
  const body = normalize(await page.locator('body').innerText());
  if (isAuthOrOtpGate(page.url(), body, await page.locator('input[type="password"]').count() > 0)) {
    throw Error('Instahyre mobile OTP verification or login is required');
  }
  if (closedPattern.test(body)) {
    throw Error('Instahyre posting is already applied, unavailable or uncertain');
  }
  const applied = page.getByRole('button', { name: /^Applied$/i }).filter({ visible: true });
  if (await applied.count() > 0) {
    throw Error('Instahyre posting already shows Applied');
  }
  const buttons = page.getByRole('button', { name: /^Apply(?: Now)?$/i }).filter({ visible: true });
  if (await buttons.count() < 1) throw Error('Unqualified Instahyre Apply controls');
  return buttons.first();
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
  const { ledger, job } = validatePilotRun(ledgerPath, 'instahyre', command);
  const resume = reviewedResume(command);
  const ownPage = !reusedPage;
  const page = reusedPage ?? await context.newPage();
  if (ownPage) page.setDefaultTimeout(15000);
  const unsubscribeRate = rateGovernor?.attachResponseTelemetry?.(page, 'instahyre') ?? null;
  if (command.trimTrackers === true) {
    await attachSafeTrackerTrimming(page);
  }
  let attempt;
  const resolvedGates = [];
  const recordGates = res => {
    if (res?.gates?.length) resolvedGates.push(...res.gates);
    return res;
  };
  const evidence = {
    site: 'instahyre',
    posting_id: job.posting_id,
    job_url: job.url,
    title: command.expectedTitle,
    resume_sha256: resume.sha256,
  };

  const runIdentityVerification = async () => {
    await benchmark.measure('instahyre.identity_verification', async () => {
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto('https://www.instahyre.com/candidate/opportunities/', {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'identity_verification',
        jobUrl: job.url,
        expectedPathPrefix: '/candidate/',
        requestHandover,
        reloadUrl: 'https://www.instahyre.com/candidate/opportunities/',
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      const body = normalize(await page.locator('body').innerText());
      if (isAuthOrOtpGate(page.url(), body, await page.locator('input[type="password"]').count() > 0)) {
        throw Error('Instahyre mobile OTP verification or login is required');
      }
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto('https://www.instahyre.com/candidate/profile/', {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'identity_verification_profile',
        jobUrl: job.url,
        expectedPathPrefix: '/candidate/',
        requestHandover,
        reloadUrl: 'https://www.instahyre.com/candidate/profile/',
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      await page.waitForFunction(({ name, email }) => {
        const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        return text.includes(name) && text.toLowerCase().includes(email.toLowerCase());
      }, { name: ledger.candidate, email: ledger.email }, { timeout: 30000 });
      setCachedIdentity(context, 'instahyre', { candidate: ledger.candidate, email: ledger.email });
    }, { category: 'setup' });
    evidence.profile_capture = await capture(page, 'instahyre-profile-verified');
  };

  try {
    await rateGovernor?.acquire?.('instahyre');
    const cachedIdentity = command.forceProfileCheck !== true
      ? getCachedIdentity(context, 'instahyre')
      : null;
    if (cachedIdentity) {
      evidence.identity_cached = true;
    } else {
      await runIdentityVerification();
    }

    let needsIdentityFallback = false;
    await benchmark.measure('instahyre.job_preflight', async () => {
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const gateRes = recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'job_preflight',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      if (gateRes?.triggered && cachedIdentity) {
        invalidateCachedIdentity(context, 'instahyre');
        needsIdentityFallback = true;
        return;
      }
      await verifyJob(page, job, command.expectedTitle);
    });
    if (needsIdentityFallback) {
      await runIdentityVerification();
      await benchmark.measure('instahyre.job_preflight_recheck', async () => {
        await rateGovernor?.waitIfCoolingDown?.('instahyre');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await verifyJob(page, job, command.expectedTitle);
      });
    }
    evidence.job_capture = await capture(page, 'instahyre-job-preflight');

    if (command.execute !== true) {
      if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
      return {
        status: 'ready',
        job,
        deferred_in_ledger: Boolean(ledger.playwright_batch?.deferred?.includes('instahyre')),
        evidence,
      };
    }

    await benchmark.measure('instahyre.resume_upload', async () => {
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto('https://www.instahyre.com/candidate/profile/', { waitUntil: 'load', timeout: 45000 });
      recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'resume_upload',
        jobUrl: job.url,
        expectedPathPrefix: '/candidate/',
        requestHandover,
        reloadUrl: 'https://www.instahyre.com/candidate/profile/',
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      const file = page.locator('input[type="file"][accept*=".pdf"]');
      await file.waitFor({ state: 'attached', timeout: 30000 });
      if (await file.count() !== 1) throw Error('Ambiguous Instahyre resume upload');
      await file.setInputFiles({ name: basename(resume.path), mimeType: 'application/pdf', buffer: resume.buffer });
      await page.getByText(/resume.*uploaded|uploaded successfully/i)
        .waitFor({ state: 'visible', timeout: 30000 });
      const selected = await file.evaluate(input => [...input.files].map(item => ({ name: item.name, size: item.size })));
      if (selected.length !== 1 || selected[0].size !== resume.buffer.length ||
          selected[0].name !== basename(resume.path)) {
        throw Error('Instahyre resume upload readback mismatch');
      }
      evidence.resume_upload = { confirmed: true, bytes: selected[0].size, shared_profile_asset: true };
    });
    evidence.resume_capture = await capture(page, 'instahyre-resume-uploaded');

    await benchmark.measure('instahyre.final_job_validation', async () => {
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'final_job_validation',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      await verifyJob(page, job, command.expectedTitle);
    });
    const apply = await verifyJob(page, job, command.expectedTitle);

    attempt = claimPilotAttempt(ledgerPath, {
      site: 'instahyre',
      jobUrl: job.url,
      resumePath: resume.path,
      resumeSha256: resume.sha256,
      batchId: command.batchId,
    });
    evidence.attempt_id = attempt.id;

    await benchmark.measure('instahyre.submit_to_confirmation', async () => {
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await apply.click();
      const handle = await page.waitForFunction(() => {
        const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
        const text = norm(document.body?.innerText);
        if (/application(?: has been)? submitted|successfully applied/i.test(text)) return 'confirmed_text';
        if ([...document.querySelectorAll('button')].some(b => /^applied$/i.test(norm(b.innerText)))) {
          return 'applied_button';
        }
        return false;
      }, null, { timeout: 30000 });
      const signal = await handle.jsonValue();
      await handle.dispose();
      evidence.confirmation = {
        url: page.url(),
        signal,
        observed_at: new Date().toISOString(),
      };
      rateGovernor?.recordSuccess?.('instahyre');
    });
    evidence.confirmation_capture = await capture(page, 'instahyre-submitted-confirmation');

    await benchmark.measure('instahyre.history_reconciliation', async () => {
      if (command.deferHistoryReconciliation === true &&
          ['confirmed_text', 'applied_button'].includes(evidence.confirmation?.signal)) {
        evidence.history = { deferred_to_batch_end: true, confirmed_url: page.url() };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForFunction(() => {
        const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
        return [...document.querySelectorAll('button')].some(b => /^applied$/i.test(norm(b.innerText))) ||
          /already applied/i.test(norm(document.body?.innerText));
      }, null, { timeout: 30000 });
      evidence.history = { url: page.url(), verified_applied_state: true };
    });
    evidence.history_capture = await capture(page, 'instahyre-applied-history');
    if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
    evidence.status = 'submitted';
    const evidencePath = writeAdapterEvidence(ledgerPath, 'instahyre', attempt, evidence);
    updatePilotAttempt(ledgerPath, attempt.id, { status: 'submitted', evidencePath });
    return { status: 'submitted', attemptId: attempt.id, job, evidencePath };
  } catch (error) {
    if (attempt) {
      evidence.status = 'unconfirmed';
      evidence.error_type = error.name;
      evidence.observed_url = page.url();
      evidence.failed_at = new Date().toISOString();
      const evidencePath = writeAdapterEvidence(ledgerPath, 'instahyre', attempt, evidence);
      updatePilotAttempt(ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
    }
    throw error;
  } finally {
    unsubscribeRate?.();
    if (ownPage) await page.close().catch(() => null);
  }
}
