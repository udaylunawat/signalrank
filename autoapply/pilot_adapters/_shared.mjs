import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  matchesJobFilters, parseExperienceRangeFromText, parseSalaryLpaFromText,
} from '../form_answers.mjs';
import {
  canonicalJob,
  isAttemptKeyBlocked,
  isSharedProfileResumeCurrent,
  recordReconciliation,
  recordSelectorDrift,
} from '../pilot_guard.mjs';

export const normalize = text => String(text ?? '').replace(/\s+/g, ' ').trim();

const RESUME_CACHE = new Map();
const MAX_RESUME_CACHE = 64;
const PDF_MAGIC = Buffer.from('%PDF-');

export function reviewedResume(command) {
  if (typeof command?.resumePath !== 'string' || !command.resumePath.trim()) {
    throw Error('Reviewed local PDF path required');
  }
  const path = resolve(command.resumePath);
  if (!/\.pdf$/i.test(path)) {
    throw Error('Reviewed local PDF required');
  }
  const st = statSync(path, { bigint: true });
  if (!st.isFile()) {
    throw Error('Reviewed local PDF required');
  }
  const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  let entry = RESUME_CACHE.get(path);
  if (!entry || entry.sig !== sig) {
    const buffer = readFileSync(path);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const isPdf = buffer.length >= 5 && buffer.subarray(0, 5).equals(PDF_MAGIC);
    entry = { sig, buffer, sha256, isPdf };
    if (RESUME_CACHE.size >= MAX_RESUME_CACHE) {
      RESUME_CACHE.delete(RESUME_CACHE.keys().next().value);
    }
    RESUME_CACHE.set(path, entry);
  }
  if (!entry.isPdf || entry.sha256 !== command.resumeSha256) {
    throw Error('Reviewed resume hash mismatch');
  }
  return { path, buffer: entry.buffer, sha256: entry.sha256 };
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
    const limit = batch?.limits?.[site];
    if (!batch || batch.id !== command.batchId ||
        !Number.isInteger(limit) || limit < 1 || limit > 25 ||
        batch.deferred?.includes(site)) {
      throw Error(`${site} batch is not authorized`);
    }
    const attempts = ledger.playwright_attempts ?? [];
    const siteBatchAttempts = Array.isArray(attempts)
      ? attempts.filter(item => item.batch_id === command.batchId && item.site === site).length
      : 0;
    if (!Array.isArray(attempts) || isAttemptKeyBlocked(ledger, job.key) || siteBatchAttempts >= limit) {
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

    const hasSolvedCaptchaToken = [...document.querySelectorAll(
      'textarea[name="g-recaptcha-response"], input[name="g-recaptcha-response"], textarea[name="cf-turnstile-response"], input[name="cf-turnstile-response"]',
    )].some(el => norm(el.value).length > 0);
    const captchaEl = hasSolvedCaptchaToken
      ? null
      : ([...document.querySelectorAll(captchaSelector)].find(isVisible) ?? null);

    const hasApplyControl = [...document.querySelectorAll('button, [role="button"], a, input[type="submit"]')]
      .filter(isVisible)
      .some(el => /\bapply\b|\bsubmit application\b/i.test(norm(el.innerText || el.value)));
    const hasAppForm = hasApplyControl || [...document.querySelectorAll('form')]
      .filter(isVisible)
      .some(f => !f.querySelector('input[type="password"], input[name*="otp" i], input[id*="otp" i]') &&
        f.querySelector('input[type="file"], textarea, button[type="submit"]'));

    const modalText = [...document.querySelectorAll('[role="dialog"], .modal.in, .modal.show')]
      .filter(isVisible)
      .map(el => norm(el.innerText))
      .join(' ');
    const challengeText = (!hasAppForm || bodyText.length < 400)
      ? combinedText
      : norm(`${title} ${modalText}`);

    const captchaTextMatch = !hasSolvedCaptchaToken &&
      /\b(?:verify you are human|just a moment|checking your browser|solve the captcha|enter captcha|security check)\b/i.test(challengeText);
    if (captchaEl || captchaTextMatch) {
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
    const otpTextMatch = /\b(?:verify your mobile|send otp|enter otp|verify & continue|one-time password)\b/i.test(challengeText);
    if (/change_mobile_number|verify_mobile_number/i.test(pathname) ||
        visibleOtpInput ||
        otpTextMatch) {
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
    const loginText = /\b(?:session expired|sign in to continue|sign in to apply|log ?in to apply)\b/i.test(bodyText);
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
  rateGovernor = null,
} = {}) {
  let gate = await detectHumanGate(page, { site, expectedPathPrefix });
  if (!gate) return { triggered: false, gates: [] };

  rateGovernor?.tripHumanGate?.(site, gate);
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
      if (gate.kind === 'captcha' && reply?.reason === 'captcha_skipped') {
        // Per-job CAPTCHA skip: do not keep the whole site lane paused so other jobs continue.
        rateGovernor?.resumePortal?.(site);
      }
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
  rateGovernor?.resumePortal?.(site);
  return { triggered: true, gates };
}

// --- Session Identity Cache (WeakMap<BrowserContext, Map<site, entry>>) ---

const sessionIdentityCache = new WeakMap();

export function getCachedIdentity(context, site, { ttlMs = 15 * 60 * 1000, nowMs = Date.now() } = {}) {
  if (!context || !site) return null;
  const siteMap = sessionIdentityCache.get(context);
  if (!siteMap) return null;
  const entry = siteMap.get(site);
  if (!entry) return null;
  if (ttlMs >= 0 && (nowMs - entry.verifiedAtMs) > ttlMs) {
    siteMap.delete(site);
    return null;
  }
  return entry;
}

export function setCachedIdentity(context, site, info, { nowMs = Date.now() } = {}) {
  if (!context || !site) return null;
  let siteMap = sessionIdentityCache.get(context);
  if (!siteMap) {
    siteMap = new Map();
    sessionIdentityCache.set(context, siteMap);
  }
  const entry = {
    ...(info && typeof info === 'object' ? info : {}),
    verifiedAtMs: nowMs,
  };
  siteMap.set(site, entry);
  return entry;
}

export function invalidateCachedIdentity(context, site) {
  if (!context) return false;
  const siteMap = sessionIdentityCache.get(context);
  if (!siteMap) return false;
  if (site) return siteMap.delete(site);
  sessionIdentityCache.delete(context);
  return true;
}

// --- Ranked Self-Healing Locator Ladder ---

const winningTierCache = new Map();

async function pickPreferredVisibleLocator(loc, count) {
  if (count <= 1) return loc.first();
  const candidates = await loc.evaluateAll(els => els.map((el, index) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    const opacity = parseFloat(st.opacity || '1');
    const inFlow = r.width > 0 && r.height > 0 && opacity > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    const inViewportY = r.bottom > 0 && r.top >= 0;
    const inContent = Boolean(el.closest('section, main, article'));
    return { index, inFlow, inViewportY, inContent };
  })).catch(() => null);
  if (!Array.isArray(candidates) || candidates.length === 0) return loc.first();
  const best =
    candidates.find(c => c.inFlow && c.inViewportY && c.inContent)
    ?? candidates.find(c => c.inFlow && c.inViewportY)
    ?? candidates.find(c => c.inFlow && c.inContent)
    ?? candidates.find(c => c.inFlow)
    ?? candidates[0];
  return loc.nth(best.index);
}

export async function resolveControlWithLadder(scope, {
  site,
  controlName,
  tiers,
  ledgerPath = null,
  url = null,
  timeout = 8000,
  unique = false,
} = {}) {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw Error(`No locator tiers configured for ${site}:${controlName}`);
  }
  const cacheKey = `${site}:${controlName}`;
  const cachedTier = winningTierCache.get(cacheKey);
  const locators = tiers.map(tier => tier.locator(scope));

  // Priority order: Tier 0 always probed first when a fallback tier was previously cached so
  // healthy pages never stay stuck on a drifted fallback or log false selector drift.
  const priorityOrder = [];
  if (Number.isInteger(cachedTier) && cachedTier > 0 && tiers[0]) {
    priorityOrder.push(0);
  }
  if (Number.isInteger(cachedTier) && cachedTier >= 0 && cachedTier < tiers.length && !priorityOrder.includes(cachedTier)) {
    priorityOrder.push(cachedTier);
  }
  for (let i = 0; i < tiers.length; i += 1) {
    if (!priorityOrder.includes(i)) priorityOrder.push(i);
  }

  const finalizeMatch = (tierIndex, chosen) => {
    winningTierCache.set(cacheKey, tierIndex);
    if (tierIndex > 0 && ledgerPath) {
      try {
        recordSelectorDrift(ledgerPath, {
          site,
          control: controlName,
          tierUsed: tierIndex,
          fallbackSelector: tiers[tierIndex].name,
          url,
        });
      } catch {
        // Telemetry must never break an application attempt.
      }
    }
    return { locator: chosen, tierIndex, tierName: tiers[tierIndex].name };
  };

  // Phase 1: 0ms parallel fast-probe across ALL tiers simultaneously (avoids 1,500ms timeout burn on drifted tiers!)
  const probeAllImmediate = async () => {
    const counts = await Promise.all(locators.map(loc => loc.count().catch(() => 0)));
    for (const tierIndex of priorityOrder) {
      const count = counts[tierIndex];
      if (count < 1) continue;
      if (unique && count > 1) {
        throw Error(`Ambiguous ${site} ${controlName} control (found ${count})`);
      }
      const chosen = await pickPreferredVisibleLocator(locators[tierIndex], count);
      if (await chosen.isVisible().catch(() => false)) {
        return finalizeMatch(tierIndex, chosen);
      }
    }
    return null;
  };

  const immediateHit = await probeAllImmediate();
  if (immediateHit) return immediateHit;

  // Phase 2: Wait simultaneously across ALL tiers (wakes immediately as soon as ANY tier renders visible)
  const raceTimeout = Math.max(150, Number(timeout) || 8000);
  const firstVisibleIndex = await Promise.any(
    priorityOrder.map(tierIndex =>
      locators[tierIndex].first().waitFor({ state: 'visible', timeout: raceTimeout }).then(() => tierIndex),
    ),
  ).catch(() => -1);

  if (firstVisibleIndex >= 0) {
    const hitAfterWait = await probeAllImmediate();
    if (hitAfterWait) return hitAfterWait;
  }

  throw Error(`Unqualified ${site} ${controlName} control`);
}

// --- Safe Third-Party Tracker Trimmer ---

const TRACKER_HOSTS = [
  'doubleclick.net',
  'googlesyndication.com',
  'google-analytics.com',
  'googletagmanager.com',
  'connect.facebook.net',
  'hotjar.com',
  'mixpanel.com',
  'clarity.ms',
  'segment.io',
];

const ALLOWED_FIRST_PARTY_AND_GATE_HOSTS = [
  'hirist.com',
  'hirist.tech',
  'naukri.com',
  'cutshort.io',
  'instahyre.com',
  'hiring.cafe',
  'hiringcafe.com',
  'openingsfirst.com',
  'greenhouse.io',
  'lever.co',
  'ashbyhq.com',
  'myworkdayjobs.com',
  'myworkdaysite.com',
  'workday.com',
  'icims.com',
  'taleo.net',
  'successfactors.com',
  'successfactors.eu',
  'smartrecruiters.com',
  'bamboohr.com',
  'workable.com',
  '127.0.0.1',
  'localhost',
  'challenges.cloudflare.com',
  'google.com',
  'gstatic.com',
  'hcaptcha.com',
];

function hostMatches(hostname, list) {
  const low = String(hostname || '').toLowerCase();
  return list.some(h => low === h || low.endsWith(`.${h}`));
}

const trimmedPages = new WeakSet();

export async function attachSafeTrackerTrimming(page) {
  if (!page || trimmedPages.has(page)) {
    const noop = async () => {};
    noop.alreadyAttached = true;
    return noop;
  }
  trimmedPages.add(page);
  const handler = async route => {
    let hostname = '';
    try {
      hostname = new URL(route.request().url()).hostname.toLowerCase();
    } catch {
      return route.fallback();
    }
    if (hostMatches(hostname, ALLOWED_FIRST_PARTY_AND_GATE_HOSTS)) {
      return route.fallback();
    }
    if (hostMatches(hostname, TRACKER_HOSTS)) {
      return route.abort();
    }
    return route.fallback();
  };
  await page.route('**/*', handler);
  let detached = false;
  const detach = async () => {
    if (detached) return;
    detached = true;
    trimmedPages.delete(page);
    await page.unroute('**/*', handler).catch(() => null);
  };
  detach.alreadyAttached = false;
  return detach;
}

// --- Read-Only Auto-Reconciler ---

export async function assertPageJobSuitability(page, {
  site,
  expectedTitle = '',
  ledger,
  command = {},
} = {}) {
  if (command?.ignoreJobFilters === true) return { allowed: true, reason: null, extracted: null };
  const rawFilters = ledger?.job_filters || ledger?.candidate_facts?.job_filters || null;
  if (!rawFilters || typeof rawFilters !== 'object' || Object.keys(rawFilters).length === 0) {
    return { allowed: true, reason: null, extracted: null };
  }

  let remainingNoticeDays = null;
  const noticeEnd = ledger?.candidate_facts?.notice_end_date ?? ledger?.sites?.cutshort?.notice_end_date;
  if (typeof noticeEnd === 'string' && /^(\d{2})-(\d{2})-(\d{4})$/.test(noticeEnd.trim())) {
    const [, dd, mm, yyyy] = /^(\d{2})-(\d{2})-(\d{4})$/.exec(noticeEnd.trim());
    const diff = Math.ceil((Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)) - Date.now()) / 86400000);
    if (Number.isFinite(diff) && diff >= 0 && diff <= 180) remainingNoticeDays = diff;
  } else {
    const rawNoticeDays = ledger?.candidate_facts?.notice_days;
    if (rawNoticeDays !== null && rawNoticeDays !== undefined &&
        String(rawNoticeDays).trim() !== '' && Number.isFinite(Number(rawNoticeDays))) {
      remainingNoticeDays = Number(rawNoticeDays);
    }
  }

  const filters = {
    ...rawFilters,
    ...(remainingNoticeDays !== null ? { candidate_remaining_notice_days: remainingNoticeDays } : {}),
  };

  let extracted;
  try {
    extracted = await page.evaluate(({ titleHint, siteName }) => {
      const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
      const modal = [...document.querySelectorAll('.modal.in, .modal.show, [role="dialog"], #job-details-modal, #candidate-opportunity-modal, .modal-content, [class*="job-details" i], [class*="opportunity-detail" i]')]
        .find(el => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.height > 100 && r.width > 100 && st.display !== 'none' && st.visibility !== 'hidden';
        });
      const root = modal || document.body;
      const h1 = root?.querySelector('h1, h2');
      const fullText = norm(root?.innerText ?? '');
      const title = norm(h1?.innerText) || titleHint || '';

      const fullSimIdx = fullText.search(/\bsimilar jobs\b|\bjobs you might be interested\b|\bpeople also viewed\b/i);
      const salaryWindow = fullSimIdx > 80 ? fullText.slice(0, fullSimIdx) : fullText;

      let headerWindow = fullText.slice(0, 1400);
      const searchTitle = titleHint || title;
      if (searchTitle) {
        const idx = fullText.toLowerCase().indexOf(searchTitle.toLowerCase());
        if (idx >= 0) {
          headerWindow = fullText.slice(Math.max(0, idx - 120), idx + 1100);
        }
      }
      const simIdx = headerWindow.search(/\bsimilar jobs\b|\bjobs you might be interested\b|\bpeople also viewed\b/i);
      if (simIdx > 80) headerWindow = headerWindow.slice(0, simIdx);

      const companyEl = root?.querySelector(
        '.styles_jd-header-comp-name__MvqAI a, [class*="comp-name" i] a, [class*="company-name" i], .company-name, [data-testid*="company" i]',
      );
      const company = norm(companyEl?.innerText) || '';

      const locEls = [...(root?.querySelectorAll(
        '.styles_jhc__location__W_pVs, .chip-location, [class*="location" i], [data-testid*="location" i]',
      ) ?? [])].slice(0, 4).map(el => norm(el.innerText)).filter(t => t && t.length < 120);
      const location = locEls.join(', ');

      return {
        site: siteName,
        title,
        company,
        location,
        headerWindow,
        salaryWindow,
      };
    }, { titleHint: expectedTitle, siteName: site });
  } catch {
    throw Error('Job suitability inspection failed; failing closed');
  }

  const salary = parseSalaryLpaFromText(extracted.salaryWindow ?? extracted.headerWindow);
  const exp = parseExperienceRangeFromText(`${extracted.title} ${extracted.headerWindow}`);
  const jobPayload = {
    title: expectedTitle || extracted.title,
    company: extracted.company,
    location: extracted.location,
    salary_lpa: salary.salary_lpa,
    max_salary_lpa: salary.max_salary_lpa,
    min_exp_years: exp.min_exp_years,
    max_exp_years: exp.max_exp_years,
    bodySnippet: extracted.headerWindow,
  };

  const verdict = matchesJobFilters(jobPayload, filters);
  if (!verdict.allowed) {
    throw Error(`Job skipped by suitability filter (${verdict.reason})`);
  }
  return { allowed: true, reason: null, extracted: jobPayload };
}

export async function autoReconcileUnconfirmedAttempt({
  context,
  page = null,
  ledgerPath,
  attemptId,
  site,
  jobUrl,
  now = new Date().toISOString(),
}) {
  const expectedJob = canonicalJob(site, jobUrl);
  const ownPage = !page;
  const targetPage = page ?? await context.newPage();
  if (ownPage) targetPage.setDefaultTimeout(15000);
  try {
    await targetPage.goto(jobUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await targetPage.waitForFunction(
      () => document.readyState !== 'loading' && Boolean(document.body && (document.body.innerText || '').trim().length > 0),
      null,
      { timeout: 2000 },
    ).catch(() => null);

    const gate = await detectHumanGate(targetPage, { site });
    if (gate) {
      throw Error('Reconciliation blocked by active auth or security gate');
    }

    const inspection = await targetPage.evaluate(() => {
      const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
      const isVisible = el => Boolean(
        el && el.getClientRects().length > 0 &&
        getComputedStyle(el).visibility !== 'hidden' &&
        getComputedStyle(el).display !== 'none',
      );
      const isInRecommendation = el => Boolean(
        el.closest('[class*="similar" i], [class*="recommend" i], [class*="related" i]'),
      );
      const bodyText = norm(document.body?.innerText);
      const allButtons = [...document.querySelectorAll('#already-applied, .already-applied, button, [role="button"]')]
        .filter(isVisible);
      const hasAppliedBtn = allButtons.some(el => /^(?:already )?applied$/i.test(norm(el.innerText))) ||
        [...document.querySelectorAll('#already-applied, .already-applied')].some(isVisible);
      const hasApplyBtn = allButtons
        .filter(el => !isInRecommendation(el))
        .some(el => /^apply(?: now| to this job)?$/i.test(norm(el.innerText)));
      return { bodyText, hasAppliedBtn, hasApplyBtn };
    });

    let statusObserved;
    if (inspection.hasAppliedBtn ||
        /\b(?:already applied|application (?:has been )?submitted|you have successfully applied|applied successfully)\b/i.test(inspection.bodyText)) {
      statusObserved = 'submitted_observed';
    } else if (/\b(?:job (?:expired|closed|no longer accepting|no longer available)|no longer accepting|posting (?:is )?closed)\b/i.test(inspection.bodyText)) {
      statusObserved = 'closed_observed';
    } else if (inspection.hasApplyBtn) {
      if (['greenhouse', 'lever', 'ashby', 'workday'].includes(site)) {
        throw Error('Stateless ATS attempts cannot be auto-reconciled as not_applied_observed; inspect manually');
      }
      let observedJob = null;
      try {
        observedJob = canonicalJob(site, targetPage.url());
      } catch {
        observedJob = null;
      }
      if (!observedJob || observedJob.key !== expectedJob.key) {
        throw Error('Reconciliation redirected away from target job; inspect manually');
      }
      statusObserved = 'not_applied_observed';
    } else {
      throw Error('Reconciliation state ambiguous; inspect manually');
    }

    const evidencePath = join(dirname(resolve(ledgerPath)), `${site}-${attemptId}-auto-reconcile.json`);
    const evidence = {
      site,
      attempt_id: attemptId,
      job_url: jobUrl,
      observed_url: targetPage.url(),
      status_observed: statusObserved,
      checked_at: now,
      read_only: true,
    };
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });

    const reconciliation = recordReconciliation(ledgerPath, {
      attemptId,
      key: expectedJob.key,
      statusObserved,
      evidencePath,
      note: 'auto_reconcile_readonly',
      now,
    });
    return { status_observed: statusObserved, evidence_path: evidencePath, reconciliation };
  } finally {
    if (ownPage) await targetPage.close().catch(() => null);
  }
}

// --- Host Allowlists, External Portal Classification & Redirect Handoff ---

const SITE_HOST_RULES = {
  naukri: { exact: ['naukri.com', 'www.naukri.com'] },
  cutshort: { exact: ['cutshort.io', 'www.cutshort.io'] },
  hirist: { exact: ['hirist.com', 'www.hirist.com', 'hirist.tech', 'www.hirist.tech'] },
  instahyre: { exact: ['instahyre.com', 'www.instahyre.com'] },
  hiringcafe: { exact: ['hiring.cafe', 'www.hiring.cafe', 'hiringcafe.com', 'www.hiringcafe.com'] },
  openingsfirst: { exact: ['openingsfirst.com', 'www.openingsfirst.com'] },
  greenhouse: { suffixes: ['greenhouse.io'] },
  lever: { suffixes: ['lever.co'] },
  ashby: { suffixes: ['ashbyhq.com'] },
  workday: { suffixes: ['myworkdayjobs.com', 'myworkdaysite.com', 'workday.com'] },
  icims: { suffixes: ['icims.com'] },
  taleo: { suffixes: ['taleo.net'] },
  successfactors: { suffixes: ['successfactors.com', 'successfactors.eu'] },
  smartrecruiters: { suffixes: ['smartrecruiters.com'] },
  bamboohr: { suffixes: ['bamboohr.com'] },
  workable: { suffixes: ['workable.com'] },
};

const TIER1_EXTERNAL_ATS_PATTERNS = [
  { ats: 'greenhouse', re: /(?:^|\.)greenhouse\.io$/i },
  { ats: 'lever', re: /(?:^|\.)lever\.co$/i },
  { ats: 'ashby', re: /(?:^|\.)ashbyhq\.com$/i },
  { ats: 'workday', re: /(?:^|\.)(?:myworkdayjobs\.com|myworkdaysite\.com|workday\.com)$/i },
];

const TIER2_EXTERNAL_ATS_PATTERNS = [
  { ats: 'icims', re: /(?:^|\.)icims\.com$/i, reason: 'tier2_assisted_ats' },
  { ats: 'taleo', re: /(?:^|\.)taleo\.net$/i, reason: 'tier2_assisted_ats' },
  { ats: 'successfactors', re: /(?:^|\.)successfactors\.(?:com|eu)$/i, reason: 'tier2_assisted_ats' },
  { ats: 'smartrecruiters', re: /(?:^|\.)smartrecruiters\.com$/i, reason: 'tier2_assisted_ats' },
  { ats: 'bamboohr', re: /(?:^|\.)bamboohr\.com$/i, reason: 'tier2_assisted_ats' },
  { ats: 'workable', re: /(?:^|\.)workable\.com$/i, reason: 'tier2_assisted_ats' },
];

export const EXTERNAL_APPLY_TEXT_RE = /^(?:apply\s+on\s+(?:company|employer|career)(?:'s)?\s+(?:web)?site|apply\s+externally|visit\s+company\s+(?:web)?site(?:\s+to\s+apply)?|go\s+to\s+company\s+(?:web)?site)$/i;

export function isLoopbackHost(hostname) {
  const low = String(hostname ?? '').trim().toLowerCase();
  return low === '127.0.0.1' || low === 'localhost' || low === '::1' || low === '[::1]';
}

export function isHostAllowedForSite(site, hostname) {
  const key = String(site ?? '').trim().toLowerCase();
  const host = String(hostname ?? '').trim().toLowerCase();
  const rule = SITE_HOST_RULES[key];
  if (!rule || !host) return false;
  if (Array.isArray(rule.exact) && rule.exact.includes(host)) return true;
  if (Array.isArray(rule.suffixes)) {
    return rule.suffixes.some(s => host === s || host.endsWith(`.${s}`));
  }
  return false;
}

/**
 * Classify an external company-portal destination URL into:
 * - Tier-1 automated ATS (greenhouse, lever, ashby, workday)
 * - Tier-2 assisted-queue ATS (icims, taleo, successfactors, smartrecruiters, bamboohr, workable)
 * - Generic company career portal (company_portal)
 * Fails closed on invalid, non-http(s), credential-bearing, same-portal, or disallowed loopback URLs.
 */
export function classifyExternalPortalUrl(rawUrl, {
  allowLoopback = false,
  sourceSite = null,
} = {}) {
  const invalid = (reason, applyUrl = '') => ({
    valid: false,
    ats: 'unknown',
    portalType: 'invalid',
    tier: null,
    canonicalKey: null,
    canonicalUrl: null,
    postingId: null,
    applyUrl,
    autoSubmitAllowed: false,
    reason,
  });

  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return invalid('missing_apply_url');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return invalid('invalid_apply_url', rawUrl.trim());
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    return invalid('unsupported_protocol', parsed.toString());
  }
  if (parsed.username || parsed.password) {
    return invalid('credential_bearing_url');
  }

  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHost(host) || host === '0.0.0.0' || host.endsWith('.local')) {
    if (!allowLoopback || !isLoopbackHost(host)) {
      return invalid('loopback_not_allowed', parsed.toString());
    }
  }
  if (parsed.protocol === 'http:' && !(allowLoopback && isLoopbackHost(host))) {
    return invalid('insecure_http_not_allowed', parsed.toString());
  }
  if (sourceSite && isHostAllowedForSite(sourceSite, host)) {
    return {
      valid: false,
      ats: 'same_portal',
      portalType: 'same_portal',
      tier: null,
      canonicalKey: null,
      canonicalUrl: null,
      postingId: null,
      applyUrl: parsed.toString(),
      autoSubmitAllowed: false,
      reason: 'same_portal_url',
    };
  }

  for (const entry of TIER1_EXTERNAL_ATS_PATTERNS) {
    if (entry.re.test(host)) {
      try {
        const canonical = canonicalJob(entry.ats, parsed.toString());
        return {
          valid: true,
          ats: entry.ats,
          portalType: 'tier1_ats',
          tier: 1,
          canonicalKey: canonical.key,
          canonicalUrl: canonical.url,
          postingId: canonical.posting_id,
          applyUrl: canonical.url,
          autoSubmitAllowed: true,
          reason: null,
        };
      } catch {
        return {
          valid: true,
          ats: entry.ats,
          portalType: 'tier1_ats',
          tier: 2,
          canonicalKey: null,
          canonicalUrl: null,
          postingId: null,
          applyUrl: parsed.toString(),
          autoSubmitAllowed: false,
          reason: 'tier1_non_posting_path',
        };
      }
    }
  }

  for (const entry of TIER2_EXTERNAL_ATS_PATTERNS) {
    if (entry.re.test(host)) {
      return {
        valid: true,
        ats: entry.ats,
        portalType: 'tier2_ats',
        tier: 2,
        canonicalKey: null,
        canonicalUrl: null,
        postingId: null,
        applyUrl: parsed.toString(),
        autoSubmitAllowed: false,
        reason: entry.reason,
      };
    }
  }

  return {
    valid: true,
    ats: 'company_portal',
    portalType: 'company_portal',
    tier: 2,
    canonicalKey: null,
    canonicalUrl: null,
    postingId: null,
    applyUrl: parsed.toString(),
    autoSubmitAllowed: false,
    reason: 'generic_company_portal',
  };
}

const REDIRECT_QUERY_KEYS = [
  'redirecturl', 'redirect_url', 'redirect', 'targeturl', 'target_url',
  'target', 'applyurl', 'apply_url', 'url', 'dest', 'destination', 'next',
];

function tryExtractRedirectQueryTarget(rawUrl, { sourceSite, allowLoopback }) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!sourceSite || !isHostAllowedForSite(sourceSite, parsed.hostname)) {
    return null;
  }
  for (const [k, v] of parsed.searchParams.entries()) {
    if (!REDIRECT_QUERY_KEYS.includes(k.toLowerCase())) continue;
    const candidate = String(v ?? '').trim();
    if (!/^https?:\/\//i.test(candidate)) continue;
    const classified = classifyExternalPortalUrl(candidate, { allowLoopback, sourceSite });
    if (classified.valid) return { url: candidate, source: `query_param:${k}` };
  }
  return null;
}

export function extractStaticExternalUrlFromCandidate({
  href = '',
  dataUrls = [],
  onclick = '',
  baseUrl = '',
  sourceSite = null,
  allowLoopback = false,
} = {}) {
  const rawCandidates = [];
  if (typeof href === 'string' && href.trim() && !/^(?:#|javascript:)/i.test(href.trim())) {
    rawCandidates.push({ raw: href.trim(), source: 'href' });
  }
  if (Array.isArray(dataUrls)) {
    for (const item of dataUrls) {
      if (item && typeof item.value === 'string' && item.value.trim()) {
        rawCandidates.push({ raw: item.value.trim(), source: item.attr || 'data_attr' });
      }
    }
  }
  if (typeof onclick === 'string' && onclick.trim()) {
    const m = /(?:window\.open|location\.assign|location\.replace)\(\s*['"](https?:\/\/[^'"\s)]+)['"]|(?:window\.)?location(?:\.href)?\s*=\s*['"](https?:\/\/[^'"\s;]+)['"]/i.exec(onclick);
    const extracted = m?.[1] || m?.[2];
    if (extracted) rawCandidates.push({ raw: extracted, source: 'onclick' });
  }

  for (const { raw, source } of rawCandidates) {
    let resolved;
    try {
      resolved = baseUrl ? new URL(raw, baseUrl).toString() : new URL(raw).toString();
    } catch {
      continue;
    }
    const direct = classifyExternalPortalUrl(resolved, { allowLoopback, sourceSite });
    if (direct.valid) {
      return { url: resolved, source, destination: direct };
    }
    const unwrapped = tryExtractRedirectQueryTarget(resolved, { sourceSite, allowLoopback });
    if (unwrapped) {
      const dest = classifyExternalPortalUrl(unwrapped.url, { allowLoopback, sourceSite });
      if (dest.valid) return { url: unwrapped.url, source: `${source}:${unwrapped.source}`, destination: dest };
    }
  }
  return null;
}

export async function inspectExternalApplyControl(page, {
  sourceSite = null,
  allowLoopback = false,
} = {}) {
  const raw = await page.evaluate(({ sourceSiteName }) => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => Boolean(
      el && el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      getComputedStyle(el).display !== 'none',
    );
    const isInRecommendation = el => Boolean(
      el.closest('[class*="similar" i], [class*="recommend" i], [class*="related" i]'),
    );
    const externalTextRe = /^(?:apply\s+on\s+(?:company|employer|career)(?:'s)?\s+(?:web)?site|apply\s+externally|visit\s+company\s+(?:web)?site(?:\s+to\s+apply)?|go\s+to\s+company\s+(?:web)?site)$/i;
    const applyTextRe = /^apply(?:\s+now|\s+to\s+this\s+job)?$/i;
    const dataAttrs = ['data-href', 'data-url', 'data-apply-url', 'data-redirect-url', 'data-external-url'];

    const readEl = el => {
      const anchor = el.tagName === 'A' ? el : el.closest('a[href]');
      const dataUrls = [];
      for (const attr of dataAttrs) {
        const val = el.getAttribute(attr) || anchor?.getAttribute(attr) || '';
        if (val) dataUrls.push({ attr, value: val });
      }
      return {
        tagName: el.tagName.toLowerCase(),
        id: el.id || null,
        label: norm(el.innerText || el.getAttribute('aria-label') || el.value || ''),
        href: anchor?.getAttribute('href') ? anchor.href : (el.getAttribute('href') || ''),
        onclick: el.getAttribute('onclick') || anchor?.getAttribute('onclick') || '',
        dataUrls,
      };
    };

    const controls = [...document.querySelectorAll('button, [role="button"], a[href], a[onclick], #company-site-button, [id*="company-site" i], [class*="company-site" i]')]
      .filter(el => isVisible(el) && !isInRecommendation(el));

    let chosen = controls.find(el => {
      const txt = norm(el.innerText || el.getAttribute('aria-label') || '');
      return externalTextRe.test(txt) || /company[-_]?site/i.test(el.id || '');
    }) ?? null;

    let matchKind = chosen ? 'explicit_external_control' : null;

    if (!chosen) {
      // Fallback: an Apply anchor whose href directly points off the current host
      const pageHost = location.hostname.toLowerCase();
      chosen = controls.find(el => {
        if (el.tagName !== 'A') return false;
        const txt = norm(el.innerText || el.getAttribute('aria-label') || '');
        if (!applyTextRe.test(txt)) return false;
        const href = el.href || '';
        if (!/^https?:\/\//i.test(href)) return false;
        try {
          const targetHost = new URL(href).hostname.toLowerCase();
          return targetHost !== pageHost && !targetHost.endsWith(`.${pageHost}`) && !pageHost.endsWith(`.${targetHost}`);
        } catch {
          return false;
        }
      }) ?? null;
      if (chosen) matchKind = 'external_href_apply_anchor';
    }

    const companyEl = document.querySelector(
      '.styles_jd-header-comp-name__MvqAI a, [class*="comp-name" i] a, [class*="company-name" i], .company-name, [data-testid*="company" i]',
    );
    const locEls = [...document.querySelectorAll(
      '.styles_jhc__location__W_pVs, .chip-location, [class*="location" i], [data-testid*="location" i]',
    )].slice(0, 3).map(el => norm(el.innerText)).filter(t => t && t.length < 120);

    return {
      found: Boolean(chosen),
      matchKind,
      control: chosen ? readEl(chosen) : null,
      company: norm(companyEl?.innerText) || null,
      location: locEls.join(', ') || null,
      pageUrl: location.href,
      sourceSiteName,
    };
  }, { sourceSiteName: sourceSite }).catch(() => ({
    found: false,
    matchKind: null,
    control: null,
    company: null,
    location: null,
    pageUrl: page.url(),
  }));

  if (!raw.found || !raw.control) {
    return {
      found: false,
      matchKind: null,
      control: null,
      staticUrl: null,
      staticSource: null,
      destination: null,
      company: raw.company,
      location: raw.location,
    };
  }

  const staticHit = extractStaticExternalUrlFromCandidate({
    href: raw.control.href,
    dataUrls: raw.control.dataUrls,
    onclick: raw.control.onclick,
    baseUrl: raw.pageUrl,
    sourceSite,
    allowLoopback,
  });

  return {
    found: true,
    matchKind: raw.matchKind,
    control: raw.control,
    staticUrl: staticHit?.url ?? null,
    staticSource: staticHit?.source ?? null,
    destination: staticHit?.destination ?? null,
    company: raw.company,
    location: raw.location,
  };
}

async function waitForPageToLeavePortal(targetPage, { sourceSite, initialUrl = '', timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (targetPage.isClosed()) return null;
    const current = targetPage.url();
    if (current && current !== 'about:blank' && current !== initialUrl) {
      let parsed = null;
      try { parsed = new URL(current); } catch { parsed = null; }
      if (parsed && ['http:', 'https:'].includes(parsed.protocol)) {
        if (!sourceSite || !isHostAllowedForSite(sourceSite, parsed.hostname)) {
          await targetPage.waitForLoadState('domcontentloaded', { timeout: Math.min(4000, Math.max(500, deadline - Date.now())) }).catch(() => null);
          return targetPage.url();
        }
      }
    }
    const remaining = Math.max(50, deadline - Date.now());
    await Promise.race([
      targetPage.waitForURL(url => {
        const href = String(url);
        if (!href || href === 'about:blank' || href === initialUrl) return false;
        try {
          const parsed = new URL(href);
          return !sourceSite || !isHostAllowedForSite(sourceSite, parsed.hostname);
        } catch {
          return false;
        }
      }, { timeout: Math.min(remaining, 1500), waitUntil: 'domcontentloaded' }).catch(() => null),
      new Promise(r => setTimeout(r, Math.min(80, remaining))),
    ]);
  }
  return targetPage.isClosed() ? null : targetPage.url();
}

export async function resolveExternalPortalRedirect({
  context,
  page,
  sourceSite,
  job,
  expectedTitle,
  classification = null,
  locator = null,
  preview = null,
  allowLoopback = false,
  followClick = true,
  clickStaticExternalLink = false,
  timeoutMs = 12000,
  evidence = {},
  requestHandover = null,
  rateGovernor = null,
} = {}) {
  const info = preview ?? await inspectExternalApplyControl(page, { sourceSite, allowLoopback });
  const buildHandoff = ({ targetUrl, destination, popupOpened, targetPage, resolutionMethod }) => {
    const finalUrl = destination.canonicalUrl || destination.applyUrl || targetUrl;
    evidence.external_redirect = {
      source_site: sourceSite,
      source_key: job.key,
      target_url: finalUrl,
      ats_site: destination.ats,
      portal_type: destination.portalType,
      tier: destination.tier,
      canonical_key: destination.canonicalKey,
      auto_submit_allowed: destination.autoSubmitAllowed,
      popup_opened: popupOpened,
      resolution_method: resolutionMethod,
    };
    return {
      status: 'external_company_portal',
      sourceSite,
      sourceKey: job.key,
      sourceUrl: job.url,
      targetUrl: finalUrl,
      expectedTitle,
      ...(info.company ? { company: info.company } : {}),
      ...(info.location ? { location: info.location } : {}),
      atsSite: destination.ats,
      portalType: destination.portalType,
      destination,
      popupOpened,
      targetPage,
      job,
      ...(classification ? { classification } : {}),
      evidence,
    };
  };

  if (info.staticUrl && info.destination?.valid && !clickStaticExternalLink) {
    return buildHandoff({
      targetUrl: info.staticUrl,
      destination: info.destination,
      popupOpened: false,
      targetPage: null,
      resolutionMethod: `static:${info.staticSource || 'href'}`,
    });
  }

  if (!followClick) {
    throw Error(`${sourceSite} external company portal URL could not be extracted passively without clicking`);
  }

  const targetLocator = locator ?? (
    info.control?.id
      ? page.locator(`#${info.control.id.replace(/[^a-zA-Z0-9_-]/g, '\\$&')}`).filter({ visible: true }).first()
      : page.locator('button, [role="button"], a').filter({ hasText: EXTERNAL_APPLY_TEXT_RE }).filter({ visible: true }).first()
  );
  if (await targetLocator.count() === 0) {
    throw Error(`${sourceSite} external company portal control unavailable`);
  }

  const initialUrl = page.url();
  let popupPage = null;
  let popupCleanup = null;
  const popupPromise = new Promise(resolvePopup => {
    const onPage = newPage => {
      context.off('page', onPage);
      popupPage = newPage;
      resolvePopup({ kind: 'popup', page: newPage });
    };
    context.on('page', onPage);
    popupCleanup = () => context.off('page', onPage);
  });

  await targetLocator.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => null);
  const sameTabPromise = page.waitForURL(url => {
    const href = String(url);
    if (!href || href === initialUrl || href === 'about:blank') return false;
    try {
      const parsed = new URL(href);
      return !sourceSite || !isHostAllowedForSite(sourceSite, parsed.hostname);
    } catch {
      return false;
    }
  }, { timeout: timeoutMs, waitUntil: 'domcontentloaded' }).then(() => ({ kind: 'same_tab', page })).catch(() => null);

  let timerId = null;
  const timeoutPromise = new Promise(resolveTimeout => {
    timerId = setTimeout(() => resolveTimeout({ kind: 'timeout' }), timeoutMs);
    timerId.unref?.();
  });

  // Also observe first-party portal apply API responses in case Chrome's popup blocker
  // suppresses window.open() after Naukri returns { redirectUrl / applyRedirectUrl / ... }.
  let apiRedirectUrl = null;
  let resolveApiRedirect = null;
  const apiRedirectPromise = new Promise(resolveApi => { resolveApiRedirect = resolveApi; });
  const REDIRECT_JSON_KEYS = ['redirectUrl', 'applyRedirectUrl', 'companySiteUrl', 'externalUrl', 'jdRedirectUrl', 'applyUrl', 'targetUrl', 'url'];
  const extractRedirectUrlFromJson = (payload, depth = 0) => {
    if (!payload || typeof payload !== 'object' || depth > 4) return null;
    if (Array.isArray(payload)) {
      for (const item of payload) {
        const hit = extractRedirectUrlFromJson(item, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    for (const key of REDIRECT_JSON_KEYS) {
      const val = payload[key];
      if (typeof val === 'string' && /^https?:\/\//i.test(val.trim())) {
        const check = classifyExternalPortalUrl(val.trim(), { allowLoopback, sourceSite });
        if (check.valid) return val.trim();
      }
    }
    for (const val of Object.values(payload)) {
      if (val && typeof val === 'object') {
        const hit = extractRedirectUrlFromJson(val, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  const onResponse = async (resp) => {
    if (apiRedirectUrl) return;
    try {
      const respUrl = resp.url();
      const parsed = new URL(respUrl);
      const fromPortal = !sourceSite || isHostAllowedForSite(sourceSite, parsed.hostname) || (allowLoopback && isLoopbackHost(parsed.hostname));
      if (!fromPortal) return;
      const loc = resp.headers?.()?.location;
      if (loc && /^https?:\/\//i.test(loc)) {
        const check = classifyExternalPortalUrl(loc, { allowLoopback, sourceSite });
        if (check.valid) {
          apiRedirectUrl = loc;
          // 3xx Location redirects are active browser navigations; give same-tab/popup plenty of time to settle.
          setTimeout(() => resolveApiRedirect?.({ kind: 'api_redirect', targetUrl: loc }), 3500).unref?.();
          return;
        }
      }
      const ct = String(resp.headers?.()?.['content-type'] ?? '');
      if (!/json/i.test(ct)) return;
      const body = await resp.json().catch(() => null);
      const hit = extractRedirectUrlFromJson(body);
      if (hit) {
        apiRedirectUrl = hit;
        // Grace delay so a real popup tab or same-tab navigation always wins first if allowed.
        setTimeout(() => resolveApiRedirect?.({ kind: 'api_redirect', targetUrl: hit }), 1200).unref?.();
      }
    } catch {
      // Ignore unreadable or aborted responses.
    }
  };
  if (typeof page.on === 'function') page.on('response', onResponse);

  try {
    try {
      await targetLocator.click({ timeout: 1000, noWaitAfter: true });
    } catch {
      if (!popupPage && page.url() === initialUrl) {
        await targetLocator.evaluate(el => {
          el.scrollIntoView({ block: 'center', inline: 'center' });
          el.click();
        }, null, { timeout: 1500 }).catch(() => null);
      }
    }

    const winner = await Promise.race([
      popupPromise,
      sameTabPromise.then(res => res ?? new Promise(() => {})),
      apiRedirectPromise,
      timeoutPromise,
    ]);

    if (winner?.kind === 'api_redirect' && winner.targetUrl) {
      const destination = classifyExternalPortalUrl(winner.targetUrl, { allowLoopback, sourceSite });
      if (destination.valid) {
        let sameTabLanded = false;
        try {
          const curUrl = page.url();
          if (curUrl && curUrl !== initialUrl && curUrl !== 'about:blank') {
            const parsedCur = new URL(curUrl);
            sameTabLanded = !sourceSite || !isHostAllowedForSite(sourceSite, parsedCur.hostname);
          }
        } catch {
          sameTabLanded = false;
        }
        return buildHandoff({
          targetUrl: winner.targetUrl,
          destination,
          popupOpened: false,
          targetPage: sameTabLanded ? page : null,
          resolutionMethod: sameTabLanded ? 'click_same_tab' : 'click_api_redirect',
        });
      }
    }

    if (winner?.kind === 'popup' && winner.page) {
      const resolvedUrl = await waitForPageToLeavePortal(winner.page, {
        sourceSite,
        initialUrl: 'about:blank',
        timeoutMs: Math.min(timeoutMs, 10000),
      });
      const destination = classifyExternalPortalUrl(resolvedUrl, { allowLoopback, sourceSite });
      if (!destination.valid) {
        await winner.page.close().catch(() => null);
        throw Error(`${sourceSite} external company portal redirect resolved to unsupported destination (${destination.reason})`);
      }
      return buildHandoff({
        targetUrl: resolvedUrl,
        destination,
        popupOpened: true,
        targetPage: winner.page,
        resolutionMethod: 'click_popup',
      });
    }

    if (winner?.kind === 'same_tab') {
      const resolvedUrl = await waitForPageToLeavePortal(page, {
        sourceSite,
        initialUrl,
        timeoutMs: Math.min(timeoutMs, 8000),
      });
      const destination = classifyExternalPortalUrl(resolvedUrl, { allowLoopback, sourceSite });
      if (!destination.valid) {
        throw Error(`${sourceSite} external company portal redirect resolved to unsupported destination (${destination.reason})`);
      }
      return buildHandoff({
        targetUrl: resolvedUrl,
        destination,
        popupOpened: false,
        targetPage: page,
        resolutionMethod: 'click_same_tab',
      });
    }

    // Check if clicking triggered a human gate (login/CAPTCHA/OTP) on the source portal
    const gate = await detectHumanGate(page, { site: sourceSite });
    if (gate) {
      await pauseForHumanGate(page, {
        site: sourceSite,
        stage: 'external_redirect_click',
        jobUrl: job.url,
        requestHandover,
        rateGovernor,
        notReadyMessage: `${sourceSite} ${gate.kind} verification or login is required before external redirect`,
      });
    }

    // Final check in case page navigated right before timeout
    const currentUrl = page.url();
    if (currentUrl && currentUrl !== initialUrl) {
      const destination = classifyExternalPortalUrl(currentUrl, { allowLoopback, sourceSite });
      if (destination.valid) {
        return buildHandoff({
          targetUrl: currentUrl,
          destination,
          popupOpened: false,
          targetPage: page,
          resolutionMethod: 'click_same_tab',
        });
      }
    }

    if (popupPage && !popupPage.isClosed()) {
      await popupPage.close().catch(() => null);
    }
    throw Error(`${sourceSite} external company portal redirect timed out without leaving ${sourceSite}`);
  } finally {
    if (timerId) clearTimeout(timerId);
    popupCleanup?.();
    if (typeof page.off === 'function') page.off('response', onResponse);
  }
}
