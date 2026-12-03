import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { canonicalJob, isAttemptKeyBlocked, isSharedProfileResumeCurrent } from '../pilot_guard.mjs';

export const normalize = text => String(text ?? '').replace(/\s+/g, ' ').trim();

export function reviewedResume(command) {
  if (typeof command?.resumePath !== 'string' || !command.resumePath.trim()) {
    throw Error('Reviewed local PDF path required');
  }
  const path = resolve(command.resumePath);
  if (!statSync(path).isFile() || !/\.pdf$/i.test(path)) {
    throw Error('Reviewed local PDF required');
  }
  const buffer = readFileSync(path);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  if (!buffer.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
      sha256 !== command.resumeSha256) {
    throw Error('Reviewed resume hash mismatch');
  }
  return { path, buffer, sha256 };
}

export function validatePilotRun(ledgerPath, site, command) {
  if (typeof command?.expectedTitle !== 'string' || !command.expectedTitle.trim() ||
      (command.execute !== undefined && typeof command.execute !== 'boolean')) {
    throw Error('Exact expected title and explicit boolean execution mode required');
  }
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  if (typeof ledger.candidate !== 'string' || !ledger.candidate.trim() ||
      typeof ledger.email !== 'string' || !ledger.email.trim()) {
    throw Error('Verified candidate identity is required in the pilot ledger');
  }
  const job = canonicalJob(site, command.jobUrl);
  const prior = ledger.sites?.[site];
  if (prior?.job_url && canonicalJob(site, prior.job_url).key === job.key &&
      (prior.submissions > 0 || /submit|unconfirmed/i.test(prior.status ?? ''))) {
    throw Error(`The prior ${site} application must not be repeated`);
  }
  if (command.execute === true) {
    const batch = ledger.playwright_batch;
    if (!batch || batch.id !== command.batchId || batch.limits?.[site] !== 1 ||
        batch.deferred?.includes(site)) {
      throw Error(`${site} batch is not authorized`);
    }
    const attempts = ledger.playwright_attempts ?? [];
    if (!Array.isArray(attempts) || isAttemptKeyBlocked(ledger, job.key) ||
        attempts.some(item => item.batch_id === command.batchId && item.site === site)) {
      throw Error(`${site} application was already attempted or the batch limit was consumed`);
    }
  }
  return { ledger, job };
}

export async function verifyExpectedHeading(page, expectedTitle, { timeout = 30000 } = {}) {
  const heading = page.getByRole('heading', { name: expectedTitle, exact: true, level: 1 });
  await heading.waitFor({ state: 'visible', timeout });
  if (await heading.count() !== 1) throw Error('Ambiguous posting title');
}

export function writeAdapterEvidence(ledgerPath, site, attempt, evidence) {
  const path = join(dirname(resolve(ledgerPath)), `${site}-${attempt.id}-${evidence.status}-evidence.json`);
  writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return path;
}

export function shouldReuseSharedProfileResume(ledger, site, resumeSha256, command = {}, { accountHash = null } = {}) {
  if (command?.forceResumeUpload === true || command?.reuseSharedProfileResume === false) {
    return false;
  }
  return isSharedProfileResumeCurrent(ledger, site, resumeSha256, { accountHash });
}

const CAPTCHA_SELECTORS = [
  'iframe[src*="challenges.cloudflare.com"]',
  '.cf-turnstile',
  'iframe[src*="turnstile"]',
  'iframe[src*="recaptcha"]',
  '.g-recaptcha',
  'iframe[src*="hcaptcha"]',
  '.h-captcha',
].join(', ');

export async function detectHumanGate(page, { site, expectedPathPrefix = null } = {}) {
  const detected = await page.evaluate(({ captchaSelector, expectedPrefix }) => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => Boolean(
      el && el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      getComputedStyle(el).display !== 'none',
    );
    const url = location.href;
    const pathname = location.pathname || '/';
    const title = norm(document.title);
    const bodyText = norm(document.body?.innerText);
    const combinedText = `${title} ${bodyText}`;

    const captchaEl = document.querySelector(captchaSelector);
    if (captchaEl || /\b(?:verify you are human|just a moment|checking your browser|solve the captcha|enter captcha|security check)\b/i.test(combinedText)) {
      return {
        kind: 'captcha',
        url,
        title,
        reason: captchaEl ? 'CAPTCHA or Cloudflare challenge widget detected' : 'CAPTCHA or browser security check text detected',
        instructions: 'Complete the CAPTCHA / Cloudflare verification in Chrome, then click Resume.',
      };
    }

    const visibleOtpInput = [...document.querySelectorAll('input[name*="otp" i], input[id*="otp" i], input[placeholder*="otp" i]')]
      .some(isVisible);
    if (/change_mobile_number|verify_mobile_number/i.test(pathname) ||
        visibleOtpInput ||
        /\b(?:verify your mobile|send otp|enter otp|verify & continue|one-time password)\b/i.test(bodyText)) {
      return {
        kind: 'otp',
        url,
        title,
        reason: 'Mobile OTP verification gate detected',
        instructions: 'Complete the mobile OTP verification in Chrome, then click Resume.',
      };
    }

    const hasVisiblePassword = [...document.querySelectorAll('input[type="password"]')].some(isVisible);
    const loginPath = /\/(?:n?login|sign[-_]?in|register)(?:\/|$)/i.test(pathname);
    const loginText = /\b(?:session expired|sign in to continue|log in to apply)\b/i.test(bodyText);
    const unexpectedPath = Boolean(expectedPrefix && !pathname.startsWith(expectedPrefix));
    if (loginPath || hasVisiblePassword || loginText || unexpectedPath) {
      return {
        kind: 'login',
        url,
        title,
        reason: loginPath ? `Redirected to login page (${pathname})`
          : hasVisiblePassword ? 'Visible password input detected'
          : loginText ? 'Login or session-expired prompt detected'
          : `Unexpected path ${pathname} (expected ${expectedPrefix})`,
        instructions: 'Sign in to your account in Chrome, then click Resume.',
      };
    }

    return null;
  }, { captchaSelector: CAPTCHA_SELECTORS, expectedPrefix: expectedPathPrefix }).catch(() => null);

  if (!detected) return null;
  return { ...detected, site };
}

export async function pauseForHumanGate(page, {
  site,
  stage,
  jobUrl = null,
  expectedPathPrefix = null,
  requestHandover,
  maxRounds = 3,
  reloadUrl = null,
  notReadyMessage = null,
} = {}) {
  let gate = await detectHumanGate(page, { site, expectedPathPrefix });
  if (!gate) return { triggered: false, gates: [] };

  if (typeof requestHandover !== 'function') {
    throw Error(notReadyMessage || `${site} ${gate.kind} verification or login is required`);
  }

  const gates = [];
  for (let round = 0; round < maxRounds && gate; round++) {
    gates.push({ ...gate, stage, round, detected_at: new Date().toISOString() });
    const reply = await requestHandover({
      kind: gate.kind,
      site,
      stage,
      jobUrl: jobUrl ?? page.url(),
      observedUrl: page.url(),
      reason: gate.reason,
      instructions: gate.instructions,
      actionRequired: 'complete_in_browser_and_resume',
    });
    if (reply?.abort) {
      throw Error(`${site} ${gate.kind} assistance aborted: ${reply?.reason || 'user_aborted'}`);
    }
    if (reloadUrl) {
      await page.goto(reloadUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } else {
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
    }
    gate = await detectHumanGate(page, { site, expectedPathPrefix });
  }

  if (gate) {
    throw Error(notReadyMessage || `${site} ${gate.kind} gate remained active after ${maxRounds} resume attempts`);
  }
  return { triggered: true, gates };
}
