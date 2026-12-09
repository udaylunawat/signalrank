import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  computeRemainingNoticeDaysFromLwd,
  matchesJobFilters,
  parseExactPostedTimestamp,
  parseExperienceRangeFromText,
  parseSalaryLpaFromText,
} from '../form_answers.mjs';
import {
  canonicalJob,
  isAttemptKeyBlocked,
  isHostAllowedForSite,
  isSharedProfileResumeCurrent,
  matchCandidateIdentity,
  recordReconciliation,
  updatePilotAttempt,
} from '../pilot_guard.mjs';

export const normalize = text => String(text ?? '').replace(/\s+/g, ' ').trim();

export const SESSION_IDENTITY_CACHE_TTL_MS = 15 * 60 * 1000;

export function createSessionIdentityCache() {
  return new Map();
}

export function buildIdentityCacheKey(site, ledger, { allowMixed = false } = {}) {
  const siteKey = String(site ?? '').trim().toLowerCase();
  const candidate = String(ledger?.candidate ?? '').trim().toLowerCase();
  const email = String(ledger?.email ?? '').trim().toLowerCase();
  const identityHash = createHash('sha256')
    .update(`${candidate}|${email}|${Boolean(allowMixed)}`)
    .digest('hex');
  return `${siteKey}:${identityHash}`;
}

export function getPortalIdentitySessionEntry(
  cache,
  site,
  ledger,
  { allowMixed = false, nowMs = Date.now(), ttlMs = SESSION_IDENTITY_CACHE_TTL_MS } = {},
) {
  if (!(cache instanceof Map)) return null;
  const key = buildIdentityCacheKey(site, ledger, { allowMixed });
  const entry = cache.get(key);
  if (!entry || entry.verified !== true) return null;
  if (Number.isFinite(ttlMs) && ttlMs >= 0 && nowMs - entry.verifiedAtMs > ttlMs) {
    cache.delete(key);
    return null;
  }
  return entry;
}

export function isPortalIdentityVerifiedInSession(
  cache,
  site,
  ledger,
  { allowMixed = false, nowMs = Date.now(), ttlMs = SESSION_IDENTITY_CACHE_TTL_MS } = {},
) {
  return Boolean(getPortalIdentitySessionEntry(cache, site, ledger, { allowMixed, nowMs, ttlMs }));
}

export function markPortalIdentityVerifiedInSession(
  cache,
  site,
  ledger,
  { allowMixed = false, meta = null, nowMs = Date.now() } = {},
) {
  if (!(cache instanceof Map)) return null;
  const key = buildIdentityCacheKey(site, ledger, { allowMixed });
  const entry = {
    verified: true,
    verifiedAtMs: nowMs,
    ...(meta && typeof meta === 'object' ? { meta: { ...meta } } : {}),
  };
  cache.set(key, entry);
  return entry;
}

export function invalidatePortalIdentityInSession(
  cache,
  site,
  ledger,
  { allowMixed = false } = {},
) {
  if (!(cache instanceof Map)) return false;
  const key = buildIdentityCacheKey(site, ledger, { allowMixed });
  return cache.delete(key);
}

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
  // Fast-probe Tier 0 immediately when a fallback tier was previously cached so
  // healthy pages never stay stuck on a drifted fallback or log false selector drift.
  if (Number.isInteger(cachedTier) && cachedTier > 0 && tiers[0]) {
    const primaryLoc = tiers[0].locator(scope);
    const primaryCount = await primaryLoc.count().catch(() => 0);
    if (primaryCount >= 1) {
      if (unique && primaryCount > 1) {
        throw Error(`Ambiguous ${site} ${controlName} control (found ${primaryCount})`);
      }
      const chosen = await pickPreferredVisibleLocator(primaryLoc, primaryCount);
      if (await chosen.isVisible().catch(() => false)) {
        winningTierCache.set(cacheKey, 0);
        return { locator: chosen, tierIndex: 0, tierName: tiers[0].name };
      }
    }
  }
  const orderedIndices = [];
  if (Number.isInteger(cachedTier) && cachedTier >= 0 && cachedTier < tiers.length) {
    orderedIndices.push(cachedTier);
  }
  for (let i = 0; i < tiers.length; i++) {
    if (i !== cachedTier) orderedIndices.push(i);
  }

  const perTierTimeout = tiers.length === 1
    ? timeout
    : Math.max(150, Math.min(1500, Math.floor(timeout / tiers.length)));

  for (const tierIndex of orderedIndices) {
    const tier = tiers[tierIndex];
    const loc = tier.locator(scope);
    await loc.first().waitFor({ state: 'visible', timeout: perTierTimeout }).catch(() => null);
    const count = await loc.count();
    if (count < 1) continue;
    if (unique && count > 1) {
      throw Error(`Ambiguous ${site} ${controlName} control (found ${count})`);
    }
    const chosen = await pickPreferredVisibleLocator(loc, count);
    const visible = await chosen.isVisible().catch(() => false);
    if (!visible) continue;

    winningTierCache.set(cacheKey, tierIndex);
    if (tierIndex > 0 && ledgerPath) {
      try {
        const mod = await import('../pilot_guard.mjs');
        mod.recordSelectorDrift?.(ledgerPath, {
          site,
          control: controlName,
          tierUsed: tierIndex,
          fallbackSelector: tier.name,
          url,
        });
      } catch {
        // Telemetry must never break an application attempt.
      }
    }
    return { locator: chosen, tierIndex, tierName: tier.name };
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
  'naukri.com',
  'cutshort.io',
  'instahyre.com',
  'hiring.cafe',
  'hiringcafe.com',
  'greenhouse.io',
  'lever.co',
  'ashbyhq.com',
  'myworkdayjobs.com',
  'myworkdaysite.com',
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

export function verifyPortalProfileIdentity({
  observedText,
  ledger,
  site = '',
  allowMixed = false,
  mixedAuthorized = false,
} = {}) {
  const siteLabel = site ? `${site.charAt(0).toUpperCase()}${site.slice(1)}` : 'Portal';
  const result = matchCandidateIdentity({
    observedText,
    expectedName: ledger?.candidate,
    expectedEmail: ledger?.email,
    requireEmail: true,
  });
  if (result.matched) {
    return { verified: true, mixedProfile: false, ...result };
  }
  if (allowMixed === true && mixedAuthorized === true) {
    return { verified: true, mixedProfile: true, ...result };
  }
  throw Error(`${siteLabel} profile identity mismatch (${result.reason})`);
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
  const effectiveDirectOnly = command?.directOnly === true || rawFilters?.direct_only === true;
  const effectiveMaxAgeHours =
    Number.isFinite(Number(command?.maxAgeHours)) && Number(command?.maxAgeHours) > 0
      ? Number(command.maxAgeHours)
      : (rawFilters?.max_age_hours ?? null);
  const effectiveRequireExactTs =
    command?.requireExactTimestamp === true || rawFilters?.require_exact_timestamp === true;

  if (effectiveDirectOnly) {
    const candidateUrls = [
      typeof page?.url === 'function' ? page.url() : null,
      typeof command?.jobUrl === 'string' ? command.jobUrl : null,
    ].filter(u => typeof u === 'string' && u.trim() && !u.startsWith('about:'));
    for (const checkUrl of candidateUrls) {
      const hostVerdict = isHostAllowedForSite(checkUrl, site, { directOnly: true });
      if (!hostVerdict.allowed) {
        throw Error(`Job skipped by direct-only host guard (${hostVerdict.reason})`);
      }
    }
  }

  const hasFilterRules =
    (rawFilters && typeof rawFilters === 'object' && Object.keys(rawFilters).length > 0) ||
    effectiveMaxAgeHours !== null ||
    effectiveRequireExactTs;
  if (!hasFilterRules) {
    return { allowed: true, reason: null, extracted: null };
  }

  let remainingNoticeDays = null;
  const noticeEnd = ledger?.candidate_facts?.notice_end_date ?? ledger?.sites?.cutshort?.notice_end_date;
  const lwdDays = typeof noticeEnd === 'string' && noticeEnd.trim()
    ? computeRemainingNoticeDaysFromLwd(noticeEnd)
    : null;
  if (lwdDays !== null && lwdDays <= 180) {
    remainingNoticeDays = lwdDays;
  } else {
    const rawNoticeDays = ledger?.candidate_facts?.notice_days;
    if (rawNoticeDays !== null && rawNoticeDays !== undefined &&
        String(rawNoticeDays).trim() !== '' && Number.isFinite(Number(rawNoticeDays))) {
      remainingNoticeDays = Number(rawNoticeDays);
    }
  }

  const filters = {
    ...(rawFilters && typeof rawFilters === 'object' ? rawFilters : {}),
    ...(remainingNoticeDays !== null ? { candidate_remaining_notice_days: remainingNoticeDays } : {}),
    ...(effectiveMaxAgeHours !== null ? { max_age_hours: effectiveMaxAgeHours } : {}),
    ...(effectiveRequireExactTs ? { require_exact_timestamp: true } : {}),
    ...(effectiveDirectOnly ? { direct_only: true } : {}),
  };

  let extracted;
  try {
    extracted = await page.evaluate(({ titleHint, siteName }) => {
      const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
      const modal = document.querySelector('.modal.in, .modal.show, [role="dialog"], #job-details-modal, #candidate-opportunity-modal');
      const root = modal && modal.getBoundingClientRect().height > 100 ? modal : document.body;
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

      // Extract exact publication timestamp metadata if present in DOM / JSON-LD
      let postedAt = null;
      const timeEl = root?.querySelector('time[datetime]') ?? document.querySelector('time[datetime]');
      if (timeEl) {
        const dt = timeEl.getAttribute('datetime');
        if (dt && dt.trim()) postedAt = dt.trim();
      }
      if (!postedAt) {
        const dataTsEl = root?.querySelector('[data-created-date], [data-posted-at]') ??
          document.querySelector('[data-created-date], [data-posted-at]');
        if (dataTsEl) {
          const val = dataTsEl.getAttribute('data-created-date') || dataTsEl.getAttribute('data-posted-at');
          if (val && val.trim()) postedAt = val.trim();
        }
      }
      if (!postedAt) {
        const ldScripts = [...document.querySelectorAll('script[type="application/ld+json"]')];
        for (const s of ldScripts) {
          try {
            const parsed = JSON.parse(s.textContent || '');
            const items = Array.isArray(parsed) ? parsed : [parsed];
            for (const item of items) {
              if (item && typeof item.datePosted === 'string' && item.datePosted.trim()) {
                postedAt = item.datePosted.trim();
                break;
              }
            }
            if (postedAt) break;
          } catch {
            // ignore malformed ld+json
          }
        }
      }

      return {
        site: siteName,
        title,
        company,
        location,
        headerWindow,
        salaryWindow,
        postedAt,
      };
    }, { titleHint: expectedTitle, siteName: site });
  } catch {
    throw Error('Job suitability inspection failed; failing closed');
  }

  const salary = parseSalaryLpaFromText(extracted.salaryWindow ?? extracted.headerWindow);
  const exp = parseExperienceRangeFromText(`${extracted.title} ${extracted.headerWindow}`);
  const rawPostedAt = command?.postedAt ?? command?.posted_at ?? extracted.postedAt ?? null;
  const parsedPosted = parseExactPostedTimestamp(rawPostedAt);
  const jobPayload = {
    title: expectedTitle || extracted.title,
    company: extracted.company,
    location: extracted.location,
    salary_lpa: salary.salary_lpa,
    max_salary_lpa: salary.max_salary_lpa,
    min_exp_years: exp.min_exp_years,
    max_exp_years: exp.max_exp_years,
    bodySnippet: extracted.headerWindow,
    posted_at: parsedPosted ? parsedPosted.iso : rawPostedAt,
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
    await targetPage.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => null);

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
      const nonRecButtons = allButtons.filter(el => !isInRecommendation(el));
      const hasAppliedBtn = nonRecButtons.some(el => /^(?:already )?applied$/i.test(norm(el.innerText))) ||
        [...document.querySelectorAll('#already-applied, .already-applied')]
          .some(el => isVisible(el) && !isInRecommendation(el));
      const hasApplyBtn = nonRecButtons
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

/**
 * Match a numeric years-of-experience value to a portal's range bucket label.
 */
export function matchYearsToBucket(numYears, optionLabels = []) {
  const num = Number(numYears);
  if (!Number.isFinite(num) || num < 0 || !Array.isArray(optionLabels) || optionLabels.length === 0) {
    return null;
  }
  const parsed = optionLabels.map(raw => {
    const label = normalize(raw);
    const low = label.toLowerCase();
    if (/no experience|not much|none|fresher|\b0\s*years?/i.test(low)) return { label, min: 0, max: 0.49 };
    if (/6\s*months?\s*[-–to]+\s*1\s*year|<\s*1\s*year|less than 1/i.test(low)) return { label, min: 0.5, max: 1 };
    const lt = /^(?:<|less than|below|under)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(low);
    if (lt) return { label, min: 0, max: Number(lt[1]) - 0.01 };
    const upto = /^(?:<=|up\s*to|upto|max(?:imum)?)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(low);
    if (upto) return { label, min: 0, max: Number(upto[1]) };
    const gtStrict = /^(?:>|more than|above|over)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(low);
    if (gtStrict) return { label, min: Number(gtStrict[1]) + 0.01, max: Infinity };
    const plus = /(?:>=|at\s*least|minimum)?\s*(\d+(?:\.\d+)?)\s*\+\s*(?:years?|yrs?)\b|more than\s*(\d+(?:\.\d+)?)\s*years?|>\s*(\d+(?:\.\d+)?)/i.exec(low);
    if (plus) return { label, min: Number(plus[1] ?? plus[2] ?? plus[3]), max: Infinity };
    const rng = /(\d+(?:\.\d+)?)\s*(?:-|–|—|\bto\b)+\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(low);
    if (rng) return { label, min: Number(rng[1]), max: Number(rng[2]) };
    return null;
  }).filter(Boolean);

  if (parsed.length === 0) return null;
  const exact = parsed.filter(b => num >= b.min && num <= b.max);
  if (exact.length > 0) {
    exact.sort((a, b) => b.min - a.min);
    return exact[0].label;
  }
  const highest = parsed.reduce((acc, b) => (b.min > acc.min ? b : acc), parsed[0]);
  if (num >= highest.min && highest.max === Infinity) return highest.label;
  return null;
}

/**
 * Record an unconfirmed failure evidence artifact and update the ledger attempt.
 */
export async function recordAttemptFailure({ ledgerPath, attempt, site, page, capture, evidence, error }) {
  if (!attempt) return null;
  evidence.failure_capture = await capture(page, `${site}-failure`).catch(() => null);
  evidence.status = 'unconfirmed';
  evidence.error_type = error.name;
  evidence.observed_url = page.url();
  evidence.failed_at = new Date().toISOString();
  const evidencePath = writeAdapterEvidence(ledgerPath, site, attempt, evidence);
  updatePilotAttempt(ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
  return evidencePath;
}

/**
 * Resolve portal identity via session cache, context cache, or live verification.
 */
export async function verifyPortalIdentityWithCache({
  context,
  command,
  ledger,
  site,
  benchmark,
  evidence,
  runIdentityVerification,
  validateSessionEntry = null,
  validateCachedIdentity = null,
}) {
  const allowMixed = command.allowMixedProfile === true;
  const skipCache = command.forceProfileCheck === true;
  const rawSessionEntry = !skipCache && command.sessionIdentityCache instanceof Map
    ? getPortalIdentitySessionEntry(command.sessionIdentityCache, site, ledger, { allowMixed })
    : null;
  const sessionCached = Boolean(rawSessionEntry && (!validateSessionEntry || validateSessionEntry(rawSessionEntry)));
  const rawCached = !skipCache ? getCachedIdentity(context, site) : null;
  const cachedIdentity = rawCached && (!validateCachedIdentity || validateCachedIdentity(rawCached)) ? rawCached : null;

  if (sessionCached) {
    await benchmark.measure(`${site}.identity_verification`, async () => ({ session_cached: true }), { category: 'setup' });
    evidence.identity_cached = true;
    evidence.identity_session_cached = true;
  } else if (cachedIdentity) {
    evidence.identity_cached = true;
  } else {
    await runIdentityVerification();
  }
  return { sessionCached, cachedIdentity, rawSessionEntry };
}
