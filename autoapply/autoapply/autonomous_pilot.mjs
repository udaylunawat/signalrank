import { readFileSync } from 'node:fs';
import { resolveLowMemoryMode } from './browser_config.mjs';
import { classifyObservedPage } from './naukri.mjs';
import { canonicalJob, isAttemptKeyBlocked, isHostAllowedForSite } from './pilot_guard.mjs';
import { PilotBenchmark } from './pilot_benchmark.mjs';
import {
  attachSafeTrackerTrimming,
  autoReconcileUnconfirmedAttempt,
  createSessionIdentityCache,
  normalize,
} from './pilot_adapters/_shared.mjs';
import { buildHiringCafeSearchUrl, discoverHiringCafeJobs } from './pilot_adapters/hiringcafe.mjs';
import {
  buildOpeningsFirstSearchUrl,
  discoverOpeningsFirstJobs,
  loadExternalTargetsFile,
} from './pilot_adapters/openingsfirst.mjs';
import { matchesJobFilters, parseExactPostedTimestamp } from './form_answers.mjs';
import { PortalRateGovernor } from './rate_governor.mjs';

export const discoveryConfigs = {
  hirist: {
    feedUrl: 'https://www.hirist.com/jobfeed',
    fallbackFeedUrl: 'https://www.hirist.tech/jobfeed',
    linkSelector: 'a[href*="/j/"], a[href*="/tech/"], a[href*="/job/"], [data-job-id] a',
  },
  cutshort: {
    feedUrl: 'https://cutshort.io/profile/all-jobs',
    linkSelector: 'a[href*="/job/"]',
  },
  naukri: {
    feedUrl: 'https://www.naukri.com/jobs-in-india',
    linkSelector: 'a[href*="/job-listings-"]',
  },
  instahyre: {
    feedUrl: 'https://www.instahyre.com/candidate/opportunities/',
    linkSelector: 'a[href*="/job-"]',
  },
  hiringcafe: {
    feedUrl: 'https://hiring.cafe/',
    linkSelector: 'a[href*="/job/"], a[href*="/viewjob/"]',
  },
  openingsfirst: {
    feedUrl: 'https://openingsfirst.com/jobs',
    linkSelector: 'a[data-apply-url], a[href*="greenhouse.io"], a[href*="lever.co"], a[href*="ashbyhq.com"], a[href*="myworkdayjobs.com"]',
  },
};

const adapters = {
  hirist: () => import(`./pilot_adapters/hirist.mjs?t=${Date.now()}`),
  cutshort: () => import(`./pilot_adapters/cutshort.mjs?t=${Date.now()}`),
  naukri: () => import(`./pilot_adapters/naukri.mjs?t=${Date.now()}`),
  instahyre: () => import(`./pilot_adapters/instahyre.mjs?t=${Date.now()}`),
  greenhouse: () => import(`./pilot_adapters/greenhouse.mjs?t=${Date.now()}`),
  lever: () => import(`./pilot_adapters/lever.mjs?t=${Date.now()}`),
  ashby: () => import(`./pilot_adapters/ashby.mjs?t=${Date.now()}`),
  workday: () => import(`./pilot_adapters/workday.mjs?t=${Date.now()}`),
};

function slugify(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * Resolve the discovery feed URL for a portal from explicit overrides, ledger config, or neutral defaults.
 */
export function buildDiscoveryFeedUrl(site, { searchUrl, query, location, ledger } = {}) {
  const config = discoveryConfigs[site];
  if (!config) throw Error(`Unsupported discovery site: ${site}`);
  if (typeof searchUrl === 'string' && searchUrl.trim().length > 0) {
    return searchUrl;
  }

  if (site === 'naukri') {
    const q = String(query ?? ledger?.discovery?.naukri?.query ?? ledger?.candidate_facts?.target_role ?? '').trim();
    const loc = String(location ?? ledger?.discovery?.naukri?.location ?? ledger?.candidate_facts?.city ?? '').trim();
    const qSlug = slugify(q);
    const locSlug = slugify(loc);
    if (q && loc && qSlug && locSlug) {
      return `https://www.naukri.com/${qSlug}-jobs-in-${locSlug}?k=${encodeURIComponent(q)}&l=${encodeURIComponent(loc)}`;
    }
    if (q && qSlug) {
      return `https://www.naukri.com/${qSlug}-jobs?k=${encodeURIComponent(q)}`;
    }
    if (loc && locSlug) {
      return `https://www.naukri.com/jobs-in-${locSlug}?l=${encodeURIComponent(loc)}`;
    }
    return ledger?.discovery?.naukri?.feed_url || config.feedUrl;
  }

  if (site === 'hiringcafe') {
    const hcCfg = ledger?.discovery?.hiringcafe ?? {};
    return buildHiringCafeSearchUrl({
      searchState: hcCfg.search_state ?? null,
      query: query ?? hcCfg.query ?? ledger?.candidate_facts?.target_role ?? '',
      locations: location ? [location] : (hcCfg.locations ?? null),
      workplaceTypes: hcCfg.workplace_types ?? null,
      seniorityLevels: hcCfg.seniority_levels ?? null,
      excludedCompanies: ledger?.job_filters?.excluded_companies ?? null,
    });
  }

  if (site === 'openingsfirst') {
    const ofCfg = ledger?.discovery?.openingsfirst ?? {};
    return buildOpeningsFirstSearchUrl({
      query: query ?? ofCfg.query ?? ledger?.candidate_facts?.target_role ?? '',
      location: location ?? ofCfg.location ?? ledger?.candidate_facts?.city ?? '',
      remoteOnly: Boolean(ofCfg.remote_only),
    });
  }

  return ledger?.discovery?.[site]?.feed_url || config.feedUrl;
}

function seenKeysFromLedger(ledger) {
  const seen = new Set();
  if (!ledger) return seen;
  for (const attempt of ledger.playwright_attempts ?? []) {
    if (attempt?.key && isAttemptKeyBlocked(ledger, attempt.key)) {
      seen.add(attempt.key);
    }
  }
  for (const [site, info] of Object.entries(ledger.sites ?? {})) {
    if (info?.job_url && (info.submissions > 0 || /submit|unconfirmed/i.test(info.status ?? ''))) {
      try { seen.add(canonicalJob(site, info.job_url).key); } catch {}
    }
  }
  return seen;
}

function extractJobMetadataFromJson(payload, site, metaById, metaByPath) {
  if (!payload || typeof payload !== 'object') return;
  const queue = [payload];
  let visited = 0;
  const maxNodes = 600;
  while (queue.length > 0 && visited < maxNodes) {
    const node = queue.shift();
    visited += 1;
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === 'object') queue.push(item);
      }
      continue;
    }

    const rawId = node.jobId ?? node.job_id ?? node.posting_id ?? node.postingId ?? node.id ?? null;
    const rawUrl = node.jdURL ?? node.jdUrl ?? node.jobUrl ?? node.job_url ?? node.url ?? null;
    const rawTimestamp =
      node.createdDate ??
      node.created_date ??
      node.createdAt ??
      node.created_at ??
      node.postedDate ??
      node.posted_date ??
      node.postedAt ??
      node.posted_at ??
      node.publishedAt ??
      node.published_at ??
      node.datePosted ??
      node.created ??
      node.timestamp ??
      null;
    const postedLabel =
      node.footerPlaceholderLabel ??
      node.postedDateLabel ??
      node.postedLabel ??
      node.posted_label ??
      null;
    const redirectUrl =
      node.applyRedirectUrl ??
      node.redirectUrl ??
      node.externalApplyUrl ??
      node.apply_url ??
      node.external_url ??
      null;
    const applyType = String(node.applyType ?? node.apply_type ?? '').trim();
    const isExternalRedirect = Boolean(
      node.isExternal === true ||
      node.is_external === true ||
      node.isExternalApply === true ||
      /^(?:external|company|redirect)/i.test(applyType) ||
      (typeof redirectUrl === 'string' &&
        redirectUrl.trim() &&
        !isHostAllowedForSite(redirectUrl, site, { directOnly: true }).allowed),
    );

    const hasJobIdentity = (rawId !== null && rawId !== '') || (typeof rawUrl === 'string' && rawUrl.trim() !== '');
    const hasUsefulMeta = rawTimestamp !== null || Boolean(postedLabel) || isExternalRedirect || Boolean(redirectUrl);
    if (hasJobIdentity && hasUsefulMeta) {
      const record = {
        rawTimestamp,
        postedLabel: typeof postedLabel === 'string' && postedLabel.trim() ? postedLabel.trim() : null,
        redirectUrl: typeof redirectUrl === 'string' && redirectUrl.trim() ? redirectUrl.trim() : null,
        isExternalRedirect,
      };
      if (rawId !== null && rawId !== '') {
        metaById.set(String(rawId).trim(), record);
      }
      if (typeof rawUrl === 'string' && rawUrl.trim()) {
        try {
          const parsedUrl = new URL(rawUrl, 'https://example.invalid');
          const cleanPath = parsedUrl.pathname.replace(/\/$/, '').toLowerCase();
          if (cleanPath) metaByPath.set(cleanPath, record);
          const naukriIdMatch = /-(\d{12})$/.exec(cleanPath);
          if (naukriIdMatch) metaById.set(naukriIdMatch[1], record);
          const hiristIdMatch = /\/j\/.*-(\d+)$/.exec(cleanPath);
          if (hiristIdMatch) metaById.set(hiristIdMatch[1], record);
          const instahyreIdMatch = /\/job-(\d+)/.exec(cleanPath);
          if (instahyreIdMatch) metaById.set(instahyreIdMatch[1], record);
        } catch {
          // Ignore unparseable relative paths in auxiliary JSON fields.
        }
      }
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') {
        queue.push(val);
      }
    }
  }
}

async function detectDiscoveryAuthWall(page, site) {
  let pathname = '';
  try {
    pathname = new URL(page.url()).pathname.toLowerCase();
  } catch {
    pathname = '';
  }
  const isLoginUrl = /\/(?:nlogin|login|signin|sign-in|candidate-login|jobseeker-login|auth\/login|register)\b/i.test(pathname);
  const domSignals = await page.evaluate((siteName) => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVis = el => Boolean(
      el &&
      el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      getComputedStyle(el).display !== 'none',
    );
    const hasPasswordInput = [...document.querySelectorAll('input[type="password"]')].some(isVis);
    const hasEmailInput = [...document.querySelectorAll('input[type="email"], input[name*="email" i], input[placeholder*="email" i]')].some(isVis);
    const headingText = [...document.querySelectorAll('h1, h2, h3, [role="heading"]')]
      .filter(isVis)
      .map(el => norm(el.innerText))
      .join(' | ');
    const buttonTexts = [...document.querySelectorAll('button, [role="button"], a')]
      .filter(isVis)
      .map(el => norm(el.innerText))
      .filter(Boolean);
    const bodyText = norm(document.body?.innerText).slice(0, 1200);
    const explicitLoginHeading =
      /\b(?:candidate login|jobseeker login|sign in to (?:cutshort|hirist|naukri|instahyre)|login to (?:cutshort|hirist|naukri|instahyre)|log in to your account|use otp to login|sign in to continue)\b/i.test(headingText) ||
      (siteName === 'cutshort' && /\bcandidate login\b/i.test(bodyText)) ||
      (siteName === 'hirist' && /\b(?:jobseeker login|candidate login|login to hirist)\b/i.test(bodyText)) ||
      (siteName === 'naukri' && /\b(?:login to naukri|use otp to login)\b/i.test(bodyText)) ||
      (siteName === 'instahyre' && /\b(?:candidate login|sign in to instahyre)\b/i.test(bodyText));
    const hasLoginAction = buttonTexts.some(t => /^(?:login|log in|sign in|continue with google|login with google|get otp|use otp to login)$/i.test(t));
    return {
      hasPasswordInput,
      explicitLoginHeading,
      hasEmailAndLoginAction: hasEmailInput && hasLoginAction,
    };
  }, site).catch(() => ({
    hasPasswordInput: false,
    explicitLoginHeading: false,
    hasEmailAndLoginAction: false,
  }));

  const authRequired = Boolean(
    isLoginUrl ||
    domSignals.hasPasswordInput ||
    domSignals.explicitLoginHeading ||
    domSignals.hasEmailAndLoginAction,
  );
  return { authRequired, isLoginUrl };
}

function canonicalJobForDiscovery(site, absoluteUrl) {
  try {
    return canonicalJob(site, absoluteUrl);
  } catch (err) {
    if (site === 'hirist') {
      try {
        const parsed = new URL(absoluteUrl);
        if (parsed.hostname === 'hirist.tech' || parsed.hostname === 'www.hirist.tech') {
          parsed.hostname = 'www.hirist.com';
          return canonicalJob('hirist', parsed.toString());
        }
      } catch {
        // Fall through to original error.
      }
    }
    throw err;
  }
}

/**
 * Fan out discovered ATS jobs (from HiringCafe, OpeningsFirst, or --targets-file)
 * into per-site execution queues while respecting enableAts, enabledAtsSites, and maxPerSite.
 */
export function fanOutDiscoveredAtsJobs(
  jobs,
  targetsBySite,
  { enableAts = false, enabledAtsSites = [], maxPerSite = null } = {},
) {
  const allowedAts = new Set(['greenhouse', 'lever', 'ashby']);
  if (enableAts && (!Array.isArray(enabledAtsSites) || enabledAtsSites.length === 0 || enabledAtsSites.includes('workday'))) {
    allowedAts.add('workday');
  }
  for (const job of jobs || []) {
    const site = String(job?.site || job?.ats || '').toLowerCase();
    if (!allowedAts.has(site)) continue;
    if (Array.isArray(enabledAtsSites) && enabledAtsSites.length > 0 && !enabledAtsSites.includes(site)) {
      continue;
    }
    if (!targetsBySite.has(site)) targetsBySite.set(site, []);
    const list = targetsBySite.get(site);
    if (Number.isInteger(maxPerSite) && maxPerSite > 0 && list.length >= maxPerSite) {
      continue;
    }
    list.push({
      site,
      jobUrl: job.url || job.apply_url,
      expectedTitle: job.expectedTitle || job.title,
      source: job.source || 'discovery',
      source_key: job.source_key ?? null,
    });
  }
}

export async function discoverPortalJobs({
  context,
  page: existingPage = null,
  site,
  searchUrl,
  searchState,
  query,
  location,
  locations,
  workplaceTypes,
  seniorityLevels,
  ledgerPath,
  limit = 3,
  nativeOnly = true,
  directOnly = false,
  maxAgeHours = null,
  requireExactTimestamp = false,
  nowMs = Date.now(),
  tier1Only = true,
  persistAssistedQueue = true,
  verifyCardTitles = false,
  fastDiscovery = false,
  maxPages = 3,
  lowMemoryMode = false,
  enableAts = false,
  enabledAtsSites = [],
  promoteWorkdayToAutomated = false,
  allowLoopback = false,
} = {}) {
  const config = discoveryConfigs[site];
  if (!config) throw Error(`Unsupported discovery site: ${site}`);
  if (site === 'hiringcafe') {
    return discoverHiringCafeJobs({
      context,
      page: existingPage,
      searchUrl,
      searchState,
      query,
      locations: locations ?? (location ? [location] : null),
      workplaceTypes,
      seniorityLevels,
      ledgerPath,
      limit,
      tier1Only,
      persistAssistedQueue,
    });
  }
  if (site === 'openingsfirst') {
    return discoverOpeningsFirstJobs({
      context,
      page: existingPage,
      searchUrl,
      filters: { query, location },
      ledgerPath,
      limit,
      maxPages,
      lowMemoryMode,
      enableAts,
      enabledAtsSites,
      promoteWorkdayToAutomated,
      allowLoopback,
      persistAssistedQueue,
    });
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw Error('Discovery limit must be between 1 and 25');
  }
  const ledger = ledgerPath ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
  const seen = seenKeysFromLedger(ledger);
  const baseFilters = ledger?.job_filters || ledger?.candidate_facts?.job_filters || {};
  const effectiveDirectOnly = directOnly === true || baseFilters.direct_only === true;
  const effectiveMaxAgeHours = maxAgeHours != null && Number.isFinite(Number(maxAgeHours))
    ? Number(maxAgeHours)
    : (baseFilters.max_age_hours ?? null);
  const effectiveRequireExactTimestamp = requireExactTimestamp === true || baseFilters.require_exact_timestamp === true;
  const jobFilters = {
    ...baseFilters,
    ...(effectiveMaxAgeHours != null ? { max_age_hours: effectiveMaxAgeHours } : {}),
    ...(effectiveRequireExactTimestamp ? { require_exact_timestamp: true } : {}),
    ...(effectiveDirectOnly ? { direct_only: true } : {}),
  };
  const ownsPage = !existingPage;
  const page = existingPage ?? await context.newPage();
  page.setDefaultTimeout(15000);

  const interceptedMetaById = new Map();
  const interceptedMetaByPath = new Map();
  const pendingMetaParses = [];
  const onResponse = (response) => {
    try {
      const status = response.status();
      if (status < 200 || status >= 300) return;
      const contentType = String(response.headers?.()['content-type'] ?? '').toLowerCase();
      const respUrl = response.url();
      const looksJson = contentType.includes('json') ||
        /jobapi|\/api\/|search|opportunit|jobfeed|job-listings|jobs\.json/i.test(respUrl);
      if (!looksJson) return;
      const p = response.json()
        .then(json => extractJobMetadataFromJson(json, site, interceptedMetaById, interceptedMetaByPath))
        .catch(() => null);
      pendingMetaParses.push(p);
    } catch {
      // Non-fatal: response telemetry is best-effort.
    }
  };
  page.on('response', onResponse);

  const extractDomCardsAndJsonLd = async () => {
    const domData = await page.evaluate(({ linkSelector, siteName }) => {
      const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
      const cardSelector = 'article, [data-job-id], [class*="job-card" i], [class*="jobCard" i], [class*="job-tuple" i], [class*="jobTuple" i], [class*="tuple" i], [class*="card" i], [class*="listing" i], li';
      const titleSelector = 'h1, h2, h3, h4, [class*="title" i], [data-testid*="title" i], [data-qa*="title" i]';
      const companySelector = '[class*="company" i], [data-testid*="company" i], [class*="comp-name" i], [class*="org" i]';
      const salarySelector = '[class*="salary" i], [class*="ctc" i], [class*="package" i], [data-testid*="salary" i]';
      const badgeSelector = 'button, [role="button"], [class*="badge" i], [class*="status" i], [class*="applied" i]';
      const dateSelector = 'time[datetime], [data-created-date], [data-posted-at], [data-posted], [data-timestamp], [class*="date" i], [class*="posted" i], [class*="ago" i], .job-post-day';

      const jsonLdDates = [];
      for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const parsed = JSON.parse(script.textContent || '');
          const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.['@graph']) ? parsed['@graph'] : [parsed]);
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            if (item.datePosted || item.createdDate) {
              jsonLdDates.push({
                url: typeof item.url === 'string' ? item.url : null,
                id: item.identifier?.value ?? item.identifier ?? null,
                datePosted: item.datePosted ?? item.createdDate,
              });
            }
          }
        } catch {
          // Ignore malformed JSON-LD blocks.
        }
      }

      const readCardTimestamp = root => {
        if (!root) return { rawTimestamp: null, postedLabel: null };
        const attrTs =
          root.getAttribute?.('data-created-date') ||
          root.getAttribute?.('data-posted-at') ||
          root.getAttribute?.('data-posted') ||
          root.getAttribute?.('data-timestamp') ||
          null;
        const timeEl = root.querySelector('time[datetime]');
        const datetimeAttr = timeEl?.getAttribute('datetime') || null;
        const dataDateEl = root.querySelector('[data-created-date], [data-posted-at], [data-posted], [data-timestamp]');
        const nestedAttrTs =
          dataDateEl?.getAttribute('data-created-date') ||
          dataDateEl?.getAttribute('data-posted-at') ||
          dataDateEl?.getAttribute('data-posted') ||
          dataDateEl?.getAttribute('data-timestamp') ||
          null;
        const dateEl = root.querySelector(dateSelector);
        const postedLabel = norm(dateEl?.innerText || timeEl?.innerText || '') || null;
        return {
          rawTimestamp: datetimeAttr || attrTs || nestedAttrTs || null,
          postedLabel,
        };
      };

      const parseSalary = text => {
        const raw = String(text ?? '');
        const m = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:l\b|lpa|lacs?|lakhs?)?\s*(?:[-–to]+\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*)?(?:l(?:\s*\/\s*yr)?\b|lpa\b|lacs?(?:\s*p\.?a\.?)?|lakhs?(?:\s*p\.?a\.?)?)/i.exec(raw);
        if (!m || !/(?:l\s*\/\s*yr|lpa|lacs?|lakhs?|₹\s*\d+(?:\.\d+)?\s*l\b)/i.test(m[0])) {
          return { salary_lpa: null, max_salary_lpa: null };
        }
        const low = Number(m[1]);
        const high = m[2] != null ? Number(m[2]) : low;
        if (!Number.isFinite(low) || !Number.isFinite(high) || low < 1 || high > 300) {
          return { salary_lpa: null, max_salary_lpa: null };
        }
        return {
          salary_lpa: low,
          max_salary_lpa: Math.max(low, high),
        };
      };

      const parseExp = text => {
        const r = /\b(\d{1,2})\s*(?:-|–|to)\s*(\d{1,2})\s*(?:years?|yrs?)\b/i.exec(String(text ?? ''));
        if (!r) return { min_exp_years: null, max_exp_years: null };
        const lo = Number(r[1]);
        const hi = Number(r[2]);
        return Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi
          ? { min_exp_years: lo, max_exp_years: hi }
          : { min_exp_years: null, max_exp_years: null };
      };

      const anchors = [...document.querySelectorAll(linkSelector)];
      if (anchors.length === 0 && siteName === 'instahyre') {
        const cards = [...document.querySelectorAll('.employer-block')].map(block => {
          const skillsUl = block.querySelector('ul[id^="job-skills-"]');
          const idMatch = skillsUl?.id?.match(/^job-skills-(\d+)$/);
          if (!idMatch) return null;
          const jobId = idMatch[1];
          const nameEl = block.querySelector('.employer-job-name h2, .employer-job-name');
          const rawName = norm(nameEl?.getAttribute?.('title') || nameEl?.innerText || '');
          const parts = rawName.split(/\s+-\s+/);
          const company = parts.length > 1 ? parts[0].trim() : null;
          const title = rawName || `Instahyre Job ${jobId}`;
          const loc = norm(block.querySelector('.chip-location')?.innerText || '');
          const blockText = norm(block.innerText);
          const { salary_lpa, max_salary_lpa } = parseSalary(blockText);
          const { min_exp_years, max_exp_years } = parseExp(blockText);
          const applied = /\bapplied\b/i.test(norm(block.querySelector('.action-links')?.innerText || ''));
          const { rawTimestamp, postedLabel } = readCardTimestamp(block);
          return {
            rawHref: `/job-${jobId}`,
            title,
            company,
            location: loc || null,
            salary_lpa,
            max_salary_lpa,
            min_exp_years,
            max_exp_years,
            bodySnippet: blockText.slice(0, 600),
            alreadyApplied: applied,
            externalRedirect: false,
            cardExternalHref: null,
            nativeApply: true,
            hasStructuredCard: true,
            rawTimestamp,
            postedLabel,
          };
        }).filter(Boolean);
        return { cards, jsonLdDates };
      }

      const cards = anchors.map(anchor => {
        const rawHref = anchor.href || anchor.getAttribute('href') || '';
        let card = anchor.closest(cardSelector);
        if (card && (card === document.body || card === document.documentElement)) card = null;

        const titleEl = card ? card.querySelector(titleSelector) : null;
        const headingAncestor = anchor.closest('h1, h2, h3, h4');
        const title = norm(titleEl?.innerText || headingAncestor?.innerText || anchor.getAttribute('title') || anchor.innerText);
        const hasTitleEl = Boolean(titleEl || headingAncestor || /\btitle\b/i.test(anchor.className || ''));

        const companyEl = card ? card.querySelector(companySelector) : null;
        const company = norm(companyEl?.innerText) || null;

        const locEl = card ? card.querySelector('[class*="loc" i], [data-testid*="location" i]') : null;
        const location = norm(locEl?.innerText) || null;

        const salaryEl = card ? card.querySelector(salarySelector) : null;
        const cardTextFull = norm(card?.innerText || '');
        const salarySource = norm(salaryEl?.innerText || cardTextFull);
        const { salary_lpa, max_salary_lpa } = parseSalary(salarySource);
        const { min_exp_years, max_exp_years } = parseExp(cardTextFull);
        const { rawTimestamp, postedLabel } = readCardTimestamp(card || anchor);

        let alreadyApplied = false;
        let externalRedirect = false;
        let cardExternalHref = null;
        let nativeApply = false;
        if (card) {
          const cardText = norm(card.innerText);
          externalRedirect =
            /apply on company site|external apply/i.test(cardText) ||
            card.getAttribute?.('data-external') === 'true' ||
            card.getAttribute?.('data-external-apply') === 'true';
          const attrRedirect = card.getAttribute?.('data-redirect-url') || card.getAttribute?.('data-apply-url') || null;
          if (attrRedirect) cardExternalHref = attrRedirect;
          for (const el of card.querySelectorAll(badgeSelector)) {
            const t = norm(el.innerText);
            if (/\balready applied\b|\bapplied\b/i.test(t)) {
              alreadyApplied = true;
            }
            if (!externalRedirect && /^(?:apply|apply now|quick apply|apply to this job)$/i.test(t)) {
              nativeApply = true;
            }
          }
          if (!alreadyApplied) {
            for (const sp of card.querySelectorAll('span')) {
              if (/^(?:already )?applied$/i.test(norm(sp.innerText))) {
                alreadyApplied = true;
                break;
              }
            }
          }
          if (!nativeApply && !externalRedirect) {
            for (const link of card.querySelectorAll('a')) {
              if (/^(?:apply|apply now|quick apply|apply to this job)$/i.test(norm(link.innerText))) {
                const href = link.href || link.getAttribute('href') || '';
                if (href && /^https?:\/\//i.test(href) && !cardExternalHref) {
                  cardExternalHref = href;
                }
                nativeApply = true;
                break;
              }
            }
          }
        }

        const hasStructuredCard = Boolean(
          card && (hasTitleEl || company || salary_lpa != null || alreadyApplied || externalRedirect || nativeApply),
        );

        return {
          rawHref,
          title,
          company,
          location,
          salary_lpa,
          max_salary_lpa,
          min_exp_years,
          max_exp_years,
          bodySnippet: cardTextFull.slice(0, 600),
          alreadyApplied,
          externalRedirect,
          cardExternalHref,
          nativeApply,
          hasStructuredCard,
          rawTimestamp,
          postedLabel,
        };
      }).filter(item => item.rawHref);
      return { cards, jsonLdDates };
    }, { linkSelector: config.linkSelector, siteName: site });

    for (const item of domData.jsonLdDates ?? []) {
      if (!item?.datePosted) continue;
      const rec = { rawTimestamp: item.datePosted, postedLabel: null, redirectUrl: null, isExternalRedirect: false };
      if (item.id != null && String(item.id).trim()) {
        interceptedMetaById.set(String(item.id).trim(), rec);
      }
      if (item.url) {
        try {
          const cleanPath = new URL(item.url, 'https://example.invalid').pathname.replace(/\/$/, '').toLowerCase();
          if (cleanPath) interceptedMetaByPath.set(cleanPath, rec);
        } catch {}
      }
    }
    return domData.cards;
  };

  const waitForCardsOrAuthWall = async (waitSel, timeout = 15000) => {
    await page.waitForFunction((sel) => {
      const isVis = el => Boolean(
        el &&
        el.getClientRects().length > 0 &&
        getComputedStyle(el).visibility !== 'hidden' &&
        getComputedStyle(el).display !== 'none',
      );
      if ([...document.querySelectorAll(sel)].some(isVis)) return true;
      if (/\/(?:nlogin|login|signin|sign-in|candidate-login|jobseeker-login)\b/i.test(location.pathname)) return true;
      if ([...document.querySelectorAll('input[type="password"]')].some(isVis)) return true;
      const heading = [...document.querySelectorAll('h1, h2, h3, [role="heading"]')]
        .filter(isVis)
        .map(el => el.innerText || '')
        .join(' ');
      if (/\b(?:candidate login|jobseeker login|sign in to |login to |use otp to login)\b/i.test(heading)) return true;
      return false;
    }, waitSel, { timeout }).catch(() => null);
  };

  try {
    let feed = buildDiscoveryFeedUrl(site, { searchUrl, query, location, ledger });
    await page.goto(feed, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const waitSel = site === 'instahyre'
      ? `${config.linkSelector}, .employer-block ul[id^="job-skills-"]`
      : config.linkSelector;
    const canTryHiristFallback = Boolean(
      site === 'hirist' &&
      !searchUrl &&
      feed === 'https://www.hirist.com/jobfeed' &&
      config.fallbackFeedUrl,
    );
    await waitForCardsOrAuthWall(waitSel, canTryHiristFallback ? 3000 : 15000);
    await Promise.allSettled(pendingMetaParses);
    let extractedCards = await extractDomCardsAndJsonLd();
    let authWall = await detectDiscoveryAuthWall(page, site);

    if (authWall.isLoginUrl || (extractedCards.length === 0 && authWall.authRequired)) {
      return {
        site,
        feed_url: feed,
        auth_required: true,
        reason: 'portal_login_required',
        links_found: 0,
        skipped_seen: 0,
        skipped_applied: 0,
        skipped_filtered: 0,
        skipped_timestamp_unavailable: 0,
        skipped_external_redirect: 0,
        zero_reload_count: 0,
        jobs: [],
        candidates: [],
      };
    }

    if (
      site === 'hirist' &&
      !searchUrl &&
      feed === 'https://www.hirist.com/jobfeed' &&
      extractedCards.length === 0 &&
      config.fallbackFeedUrl
    ) {
      try {
        await page.goto(config.fallbackFeedUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForCardsOrAuthWall(waitSel);
        await Promise.allSettled(pendingMetaParses);
        const fallbackCards = await extractDomCardsAndJsonLd();
        const fallbackAuth = await detectDiscoveryAuthWall(page, site);
        if (fallbackAuth.isLoginUrl || (fallbackCards.length === 0 && fallbackAuth.authRequired)) {
          return {
            site,
            feed_url: config.fallbackFeedUrl,
            auth_required: true,
            reason: 'portal_login_required',
            links_found: 0,
            skipped_seen: 0,
            skipped_applied: 0,
            skipped_filtered: 0,
            skipped_timestamp_unavailable: 0,
            skipped_external_redirect: 0,
            zero_reload_count: 0,
            jobs: [],
            candidates: [],
          };
        }
        if (fallbackCards.length > 0) {
          feed = config.fallbackFeedUrl;
          extractedCards = fallbackCards;
        }
      } catch {
        // Fallback host unreachable (e.g., offline or loopback fixture without hirist.tech).
      }
    }

    const candidates = [];
    let skippedSeen = 0;
    let skippedApplied = 0;
    let skippedFiltered = 0;
    let skippedTimestampUnavailable = 0;
    let skippedExternalRedirect = 0;
    const scanCap = Math.max(limit * 4, 20);
    const companyCounts = new Map();
    const maxPerCompany = Number.isInteger(jobFilters.max_per_company_per_batch) && jobFilters.max_per_company_per_batch > 0
      ? jobFilters.max_per_company_per_batch
      : null;
    for (const card of extractedCards) {
      let job;
      let rawAbsolute;
      try {
        rawAbsolute = new URL(card.rawHref, feed).toString();
        job = canonicalJobForDiscovery(site, rawAbsolute);
      } catch {
        if (effectiveDirectOnly && typeof card.rawHref === 'string' && /^https?:\/\//i.test(card.rawHref)) {
          if (!isHostAllowedForSite(card.rawHref, site, { directOnly: true }).allowed) {
            skippedExternalRedirect += 1;
          }
        }
        continue;
      }
      if (seen.has(job.key) || (ledger && isAttemptKeyBlocked(ledger, job.key))) {
        skippedSeen += 1;
        continue;
      }
      seen.add(job.key);

      if (card.alreadyApplied) {
        skippedApplied += 1;
        continue;
      }

      const jobPathname = (() => {
        try {
          return new URL(job.url).pathname.replace(/\/$/, '').toLowerCase();
        } catch {
          return '';
        }
      })();
      const interceptedMeta =
        interceptedMetaById.get(String(job.posting_id)) ||
        (jobPathname ? interceptedMetaByPath.get(jobPathname) : null) ||
        null;

      const rawTs = interceptedMeta?.rawTimestamp ?? card.rawTimestamp ?? null;
      const parsedTs = parseExactPostedTimestamp(rawTs, nowMs);
      const posted_at = parsedTs ? parsedTs.iso : null;
      const posted_at_exact = Boolean(parsedTs);
      const posted_label =
        interceptedMeta?.postedLabel ||
        card.postedLabel ||
        (!parsedTs && typeof rawTs === 'string' && rawTs.trim() ? rawTs.trim() : null);

      const cardHrefExternal = Boolean(
        card.cardExternalHref && !isHostAllowedForSite(card.cardExternalHref, site, { directOnly: true }).allowed,
      );
      const isExternalRedirect = Boolean(
        card.externalRedirect || interceptedMeta?.isExternalRedirect || cardHrefExternal,
      );
      const hostCheck = isHostAllowedForSite(rawAbsolute, site, { directOnly: effectiveDirectOnly });

      if (effectiveDirectOnly && (isExternalRedirect || !hostCheck.allowed)) {
        skippedExternalRedirect += 1;
        continue;
      }
      if (nativeOnly && isExternalRedirect) {
        skippedExternalRedirect += 1;
        continue;
      }

      const candidate = {
        ...job,
        title: card.title,
        company: card.company,
        location: card.location,
        salary_lpa: card.salary_lpa,
        max_salary_lpa: card.max_salary_lpa,
        min_exp_years: card.min_exp_years,
        max_exp_years: card.max_exp_years,
        bodySnippet: card.bodySnippet,
        posted_at,
        posted_at_exact,
        posted_label,
        nativeApply: card.nativeApply,
        externalRedirect: isExternalRedirect,
        is_external_redirect: isExternalRedirect,
        hasStructuredCard: card.hasStructuredCard,
      };
      const filterCheck = matchesJobFilters(candidate, jobFilters, { nowMs });
      if (!filterCheck.allowed) {
        if (filterCheck.reason === 'timestamp_unavailable') {
          skippedTimestampUnavailable += 1;
        }
        skippedFiltered += 1;
        continue;
      }
      if (maxPerCompany && candidate.company) {
        const coKey = normalize(candidate.company).toLowerCase();
        const used = companyCounts.get(coKey) ?? 0;
        if (used >= maxPerCompany) {
          skippedFiltered += 1;
          continue;
        }
        companyCounts.set(coKey, used + 1);
      }

      candidates.push(candidate);
      if (candidates.length >= scanCap) break;
    }

    const resolved = [];
    let zeroReloadCount = 0;
    for (const candidate of candidates) {
      if (resolved.length >= limit) break;
      const usableTitle = Boolean(candidate.title && candidate.title.length >= 2);
      const canSkipGoto = !verifyCardTitles && usableTitle && (
        fastDiscovery === true ||
        (site === 'naukri' && nativeOnly
          ? (candidate.nativeApply || candidate.externalRedirect)
          : candidate.hasStructuredCard)
      );

      if (canSkipGoto) {
        zeroReloadCount += 1;
        resolved.push({
          site: candidate.site,
          posting_id: candidate.posting_id,
          key: candidate.key,
          url: candidate.url,
          expectedTitle: candidate.title,
          ...(candidate.company ? { company: candidate.company } : {}),
          ...(candidate.salary_lpa != null ? { salary_lpa: candidate.salary_lpa } : {}),
          ...(candidate.max_salary_lpa != null ? { max_salary_lpa: candidate.max_salary_lpa } : {}),
          posted_at: candidate.posted_at,
          posted_at_exact: candidate.posted_at_exact,
          posted_label: candidate.posted_label,
          ...(candidate.is_external_redirect ? { is_external_redirect: true } : {}),
          discovery_mode: 'zero_reload',
        });
        continue;
      }

      try {
        await page.goto(candidate.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.locator('h1').first().waitFor({ state: 'visible', timeout: 10000 });
        await Promise.allSettled(pendingMetaParses);
        if (effectiveDirectOnly && !isHostAllowedForSite(page.url(), site, { directOnly: true }).allowed) {
          skippedExternalRedirect += 1;
          continue;
        }
        const expectedTitle = normalize(await page.locator('h1').first().innerText());
        if (!expectedTitle) continue;
        if (site === 'naukri' && (nativeOnly || effectiveDirectOnly)) {
          const snapshot = await page.evaluate(() => {
            const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
            const vis = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
            return {
              headings: [...document.querySelectorAll('h1,h2')].filter(vis).map(e => norm(e.innerText)),
              buttons: [...document.querySelectorAll('button,[role="button"]')].filter(vis).map(e => norm(e.innerText)),
              inputs: [...document.querySelectorAll('input')].map(e => ({ type: e.type || 'text' })),
            };
          });
          const cls = classifyObservedPage(snapshot);
          if (cls.status !== 'native_apply_entry') {
            if (cls.status === 'employer_redirect_entry') skippedExternalRedirect += 1;
            continue;
          }
        }
        let posted_at = candidate.posted_at;
        let posted_at_exact = candidate.posted_at_exact;
        let posted_label = candidate.posted_label;
        if (!posted_at_exact) {
          const detailMeta = interceptedMetaById.get(String(candidate.posting_id)) || null;
          const pageDate = await page.evaluate(() => {
            const t = document.querySelector('time[datetime]')?.getAttribute('datetime') ||
              document.querySelector('[data-created-date]')?.getAttribute('data-created-date') ||
              null;
            if (t) return t;
            for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
              try {
                const parsed = JSON.parse(script.textContent || '');
                if (parsed?.datePosted) return parsed.datePosted;
              } catch {}
            }
            return null;
          }).catch(() => null);
          const parsedDetail = parseExactPostedTimestamp(detailMeta?.rawTimestamp ?? pageDate, nowMs);
          if (parsedDetail) {
            posted_at = parsedDetail.iso;
            posted_at_exact = true;
          }
          if (!posted_label && detailMeta?.postedLabel) {
            posted_label = detailMeta.postedLabel;
          }
        }
        if (effectiveMaxAgeHours != null || effectiveRequireExactTimestamp) {
          const detailCheck = matchesJobFilters({ ...candidate, title: expectedTitle, posted_at }, jobFilters, { nowMs });
          if (!detailCheck.allowed) {
            if (detailCheck.reason === 'timestamp_unavailable') skippedTimestampUnavailable += 1;
            skippedFiltered += 1;
            continue;
          }
        }
        resolved.push({
          site: candidate.site,
          posting_id: candidate.posting_id,
          key: candidate.key,
          url: candidate.url,
          expectedTitle,
          ...(candidate.company ? { company: candidate.company } : {}),
          ...(candidate.salary_lpa != null ? { salary_lpa: candidate.salary_lpa } : {}),
          ...(candidate.max_salary_lpa != null ? { max_salary_lpa: candidate.max_salary_lpa } : {}),
          posted_at,
          posted_at_exact,
          posted_label,
          ...(candidate.is_external_redirect ? { is_external_redirect: true } : {}),
          discovery_mode: 'page_inspected',
        });
      } catch {
        // Individual posting failure does not halt discovery.
      }
    }

    return {
      site,
      feed_url: feed,
      auth_required: false,
      links_found: extractedCards.length,
      skipped_seen: skippedSeen,
      skipped_applied: skippedApplied,
      skipped_filtered: skippedFiltered,
      skipped_timestamp_unavailable: skippedTimestampUnavailable,
      skipped_external_redirect: skippedExternalRedirect,
      zero_reload_count: zeroReloadCount,
      jobs: resolved,
    };
  } finally {
    page.off('response', onResponse);
    if (ownsPage) await page.close().catch(() => null);
  }
}

export async function runAutonomousBatch({
  context,
  ledgerPath,
  capture,
  benchmark = new PilotBenchmark(),
  command = {},
  requestHandover,
  rateGovernor: providedRateGovernor = null,
  onAuthRequired = null,
}) {
  const execute = Boolean(command.execute);
  const limit = command.limit ?? 3;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw Error('Batch limit must be between 1 and 100');
  }
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  const preBatchAttemptIds = new Set(
    (ledger.playwright_attempts ?? []).map(a => a?.id).filter(Boolean),
  );
  const rateGovernor = providedRateGovernor ?? new PortalRateGovernor({
    profile: command.paceProfile ?? ledger.rate_profile ?? 'balanced',
  });
  if (!providedRateGovernor && ledger.portal_rate_state && typeof rateGovernor.hydrateLearnedState === 'function') {
    rateGovernor.hydrateLearnedState(ledger.portal_rate_state);
  }

  const hasTargetsFile = typeof command.targetsFile === 'string' && command.targetsFile.trim().length > 0;
  const sites = Array.isArray(command.sites) && command.sites.length
    ? command.sites
    : (hasTargetsFile ? [] : ['hirist', 'cutshort', 'naukri']);

  let rawTargets = command.targets;
  let hasExternalTargetsFile = false;
  if (hasTargetsFile) {
    let parsedTargets = null;
    if (!command.targetsFile.trim().toLowerCase().endsWith('.jsonl')) {
      try {
        parsedTargets = JSON.parse(readFileSync(command.targetsFile, 'utf8'));
      } catch {
        parsedTargets = null;
      }
    }
    if (Array.isArray(parsedTargets) && parsedTargets.length > 0 && parsedTargets.every(t => t && t.site && t.jobUrl)) {
      rawTargets = parsedTargets;
    } else {
      hasExternalTargetsFile = true;
    }
  }
  const hasExplicitTargets = Array.isArray(rawTargets) && rawTargets.length > 0;
  const targetsBySite = new Map();
  const siteBudgets = new Map();

  if (hasExplicitTargets) {
    for (const target of rawTargets.slice(0, limit)) {
      if (!targetsBySite.has(target.site)) targetsBySite.set(target.site, []);
      targetsBySite.get(target.site).push(target);
    }
  } else {
    const defaultPerSite = command.perSiteLimit ?? Math.max(1, Math.ceil(limit / sites.length));
    let remaining = limit;
    for (const site of sites) {
      const budget = Math.min(defaultPerSite, remaining);
      if (budget > 0) {
        siteBudgets.set(site, budget);
        remaining -= budget;
      }
    }
  }

  const lowMemoryMode = resolveLowMemoryMode({
    lowMemory: command.lowMemory,
    ...(command.lowMemoryEnv !== undefined ? { env: command.lowMemoryEnv } : {}),
    ...(command.totalMemBytes !== undefined ? { totalMemBytes: command.totalMemBytes } : {}),
  });
  const effectiveTrimTrackers = lowMemoryMode.enabled ? true : command.trimTrackers === true;

  const deferHistoryReconciliation = command.fastReconcile !== false;
  const sessionIdentityCache = command.sessionIdentityCache instanceof Map
    ? command.sessionIdentityCache
    : createSessionIdentityCache();
  const reconcileAttemptFn = command.reconcileAttemptFn ?? autoReconcileUnconfirmedAttempt;

  const discoveryReports = [];
  const assistedAtsQueue = [];
  const results = [];
  const portalStatuses = {};
  const laneBenchmarks = [];
  let submittedCount = 0;
  let readyCount = 0;
  let blockedCount = 0;
  let draftAbortedCount = 0;
  let unconfirmedCount = 0;
  let discoveredCount = 0;

  // If HiringCafe is requested without explicit targets, discover its Tier-1 ATS jobs upfront
  // and fan them out into per-ATS lanes (greenhouse / lever / ashby) so each ATS gets its own rate limiter.
  if (!hasExplicitTargets && siteBudgets.has('hiringcafe')) {
    const hcBudget = siteBudgets.get('hiringcafe');
    siteBudgets.delete('hiringcafe');
    if (typeof rateGovernor.isPaused === 'function' && rateGovernor.isPaused('hiringcafe')) {
      const snap = rateGovernor.snapshot?.()?.hiringcafe;
      const pauseReason = snap?.lastReason || snap?.state || 'rate_governor_paused';
      portalStatuses.hiringcafe = {
        status: 'paused',
        paused: true,
        pause_reason: pauseReason,
        processed: 0,
        submitted: 0,
        draft_aborted: 0,
        unconfirmed: 0,
        blocked: 0,
      };
    } else {
      try {
        const hcPage = await context.newPage();
        try {
          if (effectiveTrimTrackers) await attachSafeTrackerTrimming(hcPage);
          const promoteWorkday = Boolean(
            command.enableAts && (!Array.isArray(command.enabledAtsSites) || command.enabledAtsSites.length === 0 || command.enabledAtsSites.includes('workday')),
          );
          const hcReport = await benchmark.measure('discover.hiringcafe', () => discoverHiringCafeJobs({
            context,
            page: hcPage,
            searchUrl: command.searchUrls?.hiringcafe,
            searchState: command.hiringCafeSearchState,
            query: command.query ?? undefined,
            ledgerPath,
            limit: hcBudget,
            maxPages: command.maxPages ?? 3,
            lowMemoryMode: lowMemoryMode.enabled,
            promoteWorkdayToAutomated: promoteWorkday,
            enabledAtsSites: command.enabledAtsSites ?? [],
            tier1Only: true,
            persistAssistedQueue: true,
          }), { category: 'setup' });
          discoveryReports.push(hcReport);
          discoveredCount += hcReport.jobs.length;
          if (Array.isArray(hcReport.assisted_queue)) {
            assistedAtsQueue.push(...hcReport.assisted_queue);
          }
          fanOutDiscoveredAtsJobs(hcReport.jobs, targetsBySite, {
            enableAts: Boolean(command.enableAts),
            enabledAtsSites: command.enabledAtsSites ?? [],
            maxPerSite: command.maxPerAtsSite ?? null,
          });
        } finally {
          await hcPage.close().catch(() => null);
        }
      } catch (error) {
        blockedCount += 1;
        portalStatuses.hiringcafe = {
          status: 'blocked',
          paused: false,
          pause_reason: null,
          error_type: error?.name ?? 'Error',
          error_message: String(error?.message ?? error ?? '').slice(0, 200),
          processed: 0,
          submitted: 0,
          draft_aborted: 0,
          unconfirmed: 0,
          blocked: 1,
        };
      }
    }
  }

  if (!hasExplicitTargets && siteBudgets.has('openingsfirst')) {
    const ofBudget = siteBudgets.get('openingsfirst') ?? 0;
    siteBudgets.delete('openingsfirst');
    if (ofBudget > 0) {
      if (typeof rateGovernor.isPaused === 'function' && rateGovernor.isPaused('openingsfirst')) {
        const snap = rateGovernor.snapshot?.()?.openingsfirst;
        portalStatuses.openingsfirst = {
          status: 'paused',
          paused: true,
          pause_reason: snap?.lastReason || snap?.state || 'rate_governor_paused',
          processed: 0,
          submitted: 0,
          draft_aborted: 0,
          unconfirmed: 0,
          blocked: 0,
        };
      } else {
        const promoteWorkday = Boolean(
          command.enableAts && (!Array.isArray(command.enabledAtsSites) || command.enabledAtsSites.length === 0 || command.enabledAtsSites.includes('workday')),
        );
        const ofPage = await context.newPage();
        try {
          if (effectiveTrimTrackers) await attachSafeTrackerTrimming(ofPage);
          let ofReport = await benchmark.measure('discover.openingsfirst', () => discoverOpeningsFirstJobs({
            context,
            page: ofPage,
            searchUrl: command.searchUrls?.openingsfirst,
            ledgerPath,
            limit: ofBudget,
            maxPages: command.maxPages ?? 3,
            lowMemoryMode: lowMemoryMode.enabled,
            enableAts: Boolean(command.enableAts),
            enabledAtsSites: command.enabledAtsSites ?? [],
            promoteWorkdayToAutomated: promoteWorkday,
            allowLoopback: Boolean(command.allowLoopback),
            persistAssistedQueue: true,
          }), { category: 'setup' });

          if (ofReport.status === 'auth_required' && typeof onAuthRequired === 'function') {
            const resumed = await onAuthRequired({
              site: 'openingsfirst',
              feedUrl: ofReport.handover?.url || ofReport.feed_url,
            });
            if (resumed?.resume === true) {
              ofReport = await discoverOpeningsFirstJobs({
                context,
                page: ofPage,
                searchUrl: command.searchUrls?.openingsfirst,
                ledgerPath,
                limit: ofBudget,
                maxPages: command.maxPages ?? 3,
                lowMemoryMode: lowMemoryMode.enabled,
                enableAts: Boolean(command.enableAts),
                enabledAtsSites: command.enabledAtsSites ?? [],
                promoteWorkdayToAutomated: promoteWorkday,
                allowLoopback: Boolean(command.allowLoopback),
                persistAssistedQueue: true,
              });
            }
          }

          discoveryReports.push(ofReport);
          if (ofReport.status === 'auth_required' || ofReport.status === 'captcha_required') {
            blockedCount += 1;
            portalStatuses.openingsfirst = {
              status: 'blocked',
              auth_required: ofReport.status === 'auth_required',
              paused: false,
              pause_reason: ofReport.handover?.reason ?? ofReport.status,
              processed: 0,
              submitted: 0,
              draft_aborted: 0,
              unconfirmed: 0,
              blocked: 1,
            };
          } else {
            discoveredCount += ofReport.tier1Jobs.length;
            if (Array.isArray(ofReport.assistedQueue)) {
              assistedAtsQueue.push(...ofReport.assistedQueue);
            }
            fanOutDiscoveredAtsJobs(ofReport.tier1Jobs, targetsBySite, {
              enableAts: Boolean(command.enableAts),
              enabledAtsSites: command.enabledAtsSites ?? [],
              maxPerSite: command.maxPerAtsSite ?? null,
            });
          }
        } catch (error) {
          blockedCount += 1;
          portalStatuses.openingsfirst = {
            status: 'blocked',
            paused: false,
            pause_reason: null,
            error_type: error?.name ?? 'Error',
            error_message: String(error?.message ?? error ?? '').slice(0, 200),
            processed: 0,
            submitted: 0,
            draft_aborted: 0,
            unconfirmed: 0,
            blocked: 1,
          };
        } finally {
          await ofPage.close().catch(() => null);
        }
      }
    }
  }

  if (!hasExplicitTargets && hasExternalTargetsFile) {
    const promoteWorkday = Boolean(
      command.enableAts && (!Array.isArray(command.enabledAtsSites) || command.enabledAtsSites.length === 0 || command.enabledAtsSites.includes('workday')),
    );
    const targetsReport = loadExternalTargetsFile(command.targetsFile, {
      ledgerPath,
      enableAts: Boolean(command.enableAts),
      enabledAtsSites: command.enabledAtsSites ?? [],
      promoteWorkdayToAutomated: promoteWorkday,
      allowLoopback: Boolean(command.allowLoopback),
      persistAssistedQueue: true,
    });
    discoveryReports.push({ site: 'targets_file', ...targetsReport });
    discoveredCount += targetsReport.tier1Jobs.length;
    if (Array.isArray(targetsReport.assistedQueue)) {
      assistedAtsQueue.push(...targetsReport.assistedQueue);
    }
    fanOutDiscoveredAtsJobs(targetsReport.tier1Jobs, targetsBySite, {
      enableAts: Boolean(command.enableAts),
      enabledAtsSites: command.enabledAtsSites ?? [],
      maxPerSite: command.maxPerAtsSite ?? null,
    });
  }

  const effectiveActiveSites = [...new Set([...targetsBySite.keys(), ...siteBudgets.keys()])];
  const effectiveParallel = !lowMemoryMode.enabled && command.parallelPortals !== false && effectiveActiveSites.length > 1;

  async function runPortalLane(site) {
    if (!targetsBySite.has(site) && typeof rateGovernor.isPaused === 'function' && rateGovernor.isPaused(site)) {
      const snap = rateGovernor.snapshot?.()?.[site];
      const pauseReason = snap?.lastReason || snap?.state || 'rate_governor_paused';
      portalStatuses[site] = {
        status: 'paused',
        paused: true,
        pause_reason: pauseReason,
        processed: 0,
        submitted: 0,
        draft_aborted: 0,
        unconfirmed: 0,
        blocked: 0,
      };
      return;
    }

    const laneBenchmark = effectiveParallel ? new PilotBenchmark() : benchmark;
    if (effectiveParallel) laneBenchmarks.push(laneBenchmark);
    let lanePage = null;
    let laneError = null;
    const laneResults = [];
    let lanePaused = false;
    let lanePauseReason = null;
    let laneAuthRequired = false;

    try {
      lanePage = await context.newPage();
      if (effectiveTrimTrackers) {
        await attachSafeTrackerTrimming(lanePage);
      }

      let siteQueue = [];
      if (targetsBySite.has(site)) {
        siteQueue = targetsBySite.get(site) ?? [];
      } else {
        const siteLimit = siteBudgets.get(site) ?? 1;
        const discoverOpts = {
          context,
          page: lanePage,
          site,
          searchUrl: command.searchUrls?.[site],
          ...(command.query !== undefined ? { query: command.query } : {}),
          ...(command.location !== undefined ? { location: command.location } : {}),
          ledgerPath,
          limit: siteLimit,
          directOnly: command.directOnly === true,
          ...(command.maxAgeHours !== undefined ? { maxAgeHours: command.maxAgeHours } : {}),
          requireExactTimestamp: command.requireExactTimestamp === true,
          verifyCardTitles: command.verifyCardTitles,
          fastDiscovery: command.fastDiscovery,
        };
        let report = await laneBenchmark.measure(
          `discover.${site}`,
          () => discoverPortalJobs(discoverOpts),
          { category: 'setup' },
        );
        if (report?.auth_required === true && typeof onAuthRequired === 'function') {
          const authReply = await onAuthRequired({
            site,
            feedUrl: report.feed_url,
          });
          if (authReply?.resume === true) {
            report = await laneBenchmark.measure(
              `discover.${site}.retry_after_auth`,
              () => discoverPortalJobs(discoverOpts),
              { category: 'setup' },
            );
          }
        }
        if (report?.auth_required === true) {
          laneAuthRequired = true;
        }
        discoveryReports.push(report);
        discoveredCount += report.jobs.length;
        siteQueue = report.jobs.map(job => ({ site: job.site ?? site, jobUrl: job.url, expectedTitle: job.expectedTitle }));
      }

      for (const item of siteQueue) {
        if (typeof rateGovernor.isPaused === 'function' && rateGovernor.isPaused(item.site)) {
          lanePaused = true;
          const snap = rateGovernor.snapshot?.()?.[item.site];
          lanePauseReason = snap?.lastReason || snap?.state || 'rate_governor_paused';
          blockedCount += 1;
          laneResults.push({
            site: item.site,
            job_url: item.jobUrl,
            expected_title: item.expectedTitle,
            status: 'blocked',
            paused: true,
            pause_reason: lanePauseReason,
            error_type: 'PortalPausedError',
            error_message: `Portal ${item.site} is paused (${lanePauseReason})`,
            elapsed_ms: 0,
            stage_report: null,
          });
          break;
        }

        const resumeSpec = command.resumeBySite?.[item.site] ?? {
          resumePath: item.resumePath ?? command.resumePath,
          resumeSha256: item.resumeSha256 ?? command.resumeSha256,
        };
        const jobBenchmark = new PilotBenchmark();
        const sourceKey = item.source_key ?? item.sourceKey ?? null;
        const jobCommand = {
          op: 'run',
          site: item.site,
          execute,
          batchId: command.batchId ?? ledger.playwright_batch?.id,
          jobUrl: item.jobUrl,
          expectedTitle: item.expectedTitle,
          ...(sourceKey != null ? { sourceKey } : {}),
          resumePath: resumeSpec.resumePath,
          resumeSha256: resumeSpec.resumeSha256,
          allowIncompleteOnboarding: command.allowIncompleteOnboarding,
          allowMixedProfile: command.allowMixedProfile,
          skipDashboardResumeUpload: command.skipDashboardResumeUpload,
          forceResumeUpload: command.forceResumeUpload,
          forceProfileCheck: command.forceProfileCheck,
          trimTrackers: effectiveTrimTrackers,
          deferHistoryReconciliation,
          sessionIdentityCache,
          ...(command.directOnly !== undefined ? { directOnly: command.directOnly } : {}),
          ...(command.maxAgeHours !== undefined ? { maxAgeHours: command.maxAgeHours } : {}),
          ...(command.requireExactTimestamp !== undefined ? { requireExactTimestamp: command.requireExactTimestamp } : {}),
          ...(command.useSpaOpportunities !== undefined ? { useSpaOpportunities: command.useSpaOpportunities } : {}),
          ...(command.fillPostApplyQuestionnaire !== undefined ? { fillPostApplyQuestionnaire: command.fillPostApplyQuestionnaire } : {}),
          ...(command.handoverPostApply !== undefined ? { handoverPostApply: command.handoverPostApply } : {}),
          ...(command.atsMode !== undefined ? { atsMode: command.atsMode } : {}),
          ...(command.allowAccountCreation === true ? { allowAccountCreation: true } : {}),
          ...(command.simplifyMode !== undefined ? { simplifyMode: command.simplifyMode } : {}),
          ...(command.simplifyQuietWindowMs !== undefined ? { simplifyQuietWindowMs: command.simplifyQuietWindowMs } : {}),
          ...(command.simplifySettleTimeoutMs !== undefined ? { simplifySettleTimeoutMs: command.simplifySettleTimeoutMs } : {}),
          ...(command.openRouterKey !== undefined ? { openRouterKey: command.openRouterKey } : {}),
          ...(command.openRouterFetcher !== undefined ? { openRouterFetcher: command.openRouterFetcher } : {}),
          ...(command.openRouterModelId !== undefined ? { openRouterModelId: command.openRouterModelId } : {}),
        };

        const t0 = performance.now();
        try {
          const adapter = await adapters[item.site]();
          const outcome = await laneBenchmark.measure(
            `job.${item.site}`,
            () => adapter.run({
              context,
              page: lanePage,
              ledgerPath,
              capture,
              benchmark: jobBenchmark,
              command: jobCommand,
              requestHandover,
              rateGovernor,
            }),
            { category: 'execution' },
          );
          const elapsed_ms = performance.now() - t0;
          if (outcome.status === 'submitted') submittedCount += 1;
          else if (outcome.status === 'ready') readyCount += 1;
          else if (outcome.status === 'draft_aborted') draftAbortedCount += 1;
          else if (outcome.status === 'unconfirmed') unconfirmedCount += 1;
          else if (outcome.status === 'blocked') blockedCount += 1;
          laneResults.push({
            site: item.site,
            job_url: item.jobUrl,
            expected_title: item.expectedTitle,
            status: outcome.status,
            attempt_id: outcome.attemptId ?? null,
            evidence_path: outcome.evidencePath ?? null,
            simplify_detected: Boolean(outcome.simplify_detected),
            simplify_assisted: Boolean(outcome.simplify_assisted),
            simplify_filled_count: Number(outcome.simplify_filled_count || 0),
            elapsed_ms,
            stage_report: jobBenchmark.report(),
          });
        } catch (error) {
          blockedCount += 1;
          const isPausedNow = typeof rateGovernor.isPaused === 'function' && rateGovernor.isPaused(item.site);
          if (isPausedNow) {
            lanePaused = true;
            const snap = rateGovernor.snapshot?.()?.[item.site];
            lanePauseReason = snap?.lastReason || snap?.state || String(error.message ?? '').slice(0, 120);
          }
          laneResults.push({
            site: item.site,
            job_url: item.jobUrl,
            expected_title: item.expectedTitle,
            status: 'blocked',
            ...(isPausedNow ? { paused: true, pause_reason: lanePauseReason } : {}),
            error_type: error.name,
            error_message: String(error.message ?? '').slice(0, 200),
            elapsed_ms: performance.now() - t0,
            stage_report: jobBenchmark.report(),
          });
          if (isPausedNow) break;
        }
      }
    } catch (error) {
      blockedCount += 1;
      laneError = error;
    } finally {
      if (lanePage) await lanePage.close().catch(() => null);
    }

    results.push(...laneResults);
    const laneSubmitted = laneResults.filter(r => r.status === 'submitted').length;
    const laneReady = laneResults.filter(r => r.status === 'ready').length;
    const laneDraftAborted = laneResults.filter(r => r.status === 'draft_aborted').length;
    const laneUnconfirmed = laneResults.filter(r => r.status === 'unconfirmed').length;
    const laneBlocked = laneResults.filter(r => r.status === 'blocked').length;

    if (laneError) {
      portalStatuses[site] = {
        status: 'blocked',
        paused: lanePaused,
        pause_reason: lanePauseReason,
        error_type: laneError?.name ?? 'Error',
        error_message: String(laneError?.message ?? laneError ?? '').slice(0, 200),
        processed: laneResults.length,
        submitted: laneSubmitted,
        draft_aborted: laneDraftAborted,
        unconfirmed: laneUnconfirmed,
        blocked: laneBlocked + 1,
      };
      return;
    }

    portalStatuses[site] = {
      status: lanePaused
        ? 'paused'
        : laneSubmitted > 0
          ? 'submitted'
          : laneUnconfirmed > 0
            ? 'unconfirmed'
            : laneReady > 0
              ? 'ready'
              : laneDraftAborted > 0
                ? 'draft_aborted'
                : 'blocked',
      ...(laneAuthRequired ? { auth_required: true } : {}),
      paused: lanePaused,
      pause_reason: lanePauseReason,
      processed: laneResults.length,
      submitted: laneSubmitted,
      draft_aborted: laneDraftAborted,
      unconfirmed: laneUnconfirmed,
      blocked: laneBlocked,
    };
  }

  if (effectiveParallel) {
    await Promise.allSettled(effectiveActiveSites.map(site => runPortalLane(site)));
  } else {
    for (const site of effectiveActiveSites) {
      await runPortalLane(site);
    }
  }

  let reconciledAtEnd = 0;
  if (deferHistoryReconciliation === true && execute === true && command.reconcileAtEnd !== false) {
    let latestLedger = null;
    try {
      latestLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    } catch {
      latestLedger = null;
    }
    const alreadyReconciledIds = new Set(
      (latestLedger?.reconciliations ?? []).map(rec => rec?.attempt_id).filter(Boolean),
    );
    const seenAttemptIds = new Set();
    const toReconcile = [];
    for (const a of latestLedger?.playwright_attempts ?? []) {
      if (!a || !a.id || a.status !== 'unconfirmed') continue;
      if (preBatchAttemptIds.has(a.id) || alreadyReconciledIds.has(a.id) || seenAttemptIds.has(a.id)) {
        continue;
      }
      seenAttemptIds.add(a.id);
      toReconcile.push({
        attemptId: a.id,
        site: a.site,
        jobUrl: a.job_url,
      });
    }
    if (toReconcile.length > 0) {
      const reconcilePage = await context.newPage().catch(() => null);
      try {
        for (const item of toReconcile) {
          try {
            await reconcileAttemptFn({
              context,
              page: reconcilePage,
              ledgerPath,
              attemptId: item.attemptId,
              site: item.site,
              jobUrl: item.jobUrl,
            });
            reconciledAtEnd += 1;
          } catch {
            // Non-fatal: ambiguous/gated attempts remain unconfirmed for manual review.
          }
        }
      } finally {
        if (reconcilePage) await reconcilePage.close().catch(() => null);
      }
    }
  }

  const batchReport = benchmark.report();
  const categoryElapsed = effectiveParallel
    ? laneBenchmarks.reduce((acc, lb) => {
        const rep = lb.report();
        for (const [k, v] of Object.entries(rep.category_elapsed_ms ?? {})) {
          acc[k] = (acc[k] ?? 0) + v;
        }
        return acc;
      }, {})
    : batchReport.category_elapsed_ms;
  const completedCount = results.filter(r => r.status === 'submitted' || r.status === 'ready').length;
  const meanMsPerJob = completedCount > 0
    ? results.filter(r => r.status === 'submitted' || r.status === 'ready')
      .reduce((sum, r) => sum + r.elapsed_ms, 0) / completedCount
    : null;

  const batchStatus = !execute
    ? 'batch_preflight_complete'
    : submittedCount > 0
      ? 'batch_executed'
      : unconfirmedCount > 0
        ? 'batch_unconfirmed'
        : draftAbortedCount > 0
          ? 'batch_draft_aborted'
          : 'batch_blocked';

  const simplifyDetected = results.some(r => Boolean(r?.simplify_detected));
  const simplifyAssistedCount = results.filter(r => Boolean(r?.simplify_assisted)).length;

  return {
    status: batchStatus,
    execute,
    parallel_portals: effectiveParallel,
    trim_trackers: effectiveTrimTrackers,
    low_memory_mode: lowMemoryMode,
    simplify_detected: simplifyDetected,
    simplify_assisted_count: simplifyAssistedCount,
    jobs_discovered: hasExplicitTargets ? targetsBySite.size && [...targetsBySite.values()].reduce((s, a) => s + a.length, 0) : discoveredCount,
    jobs_processed: results.length,
    jobs_submitted: submittedCount,
    jobs_ready: readyCount,
    jobs_draft_aborted: draftAbortedCount,
    jobs_unconfirmed: unconfirmedCount,
    jobs_blocked: blockedCount,
    reconciled_at_end: reconciledAtEnd,
    portal_statuses: portalStatuses,
    rate_telemetry: typeof rateGovernor.snapshot === 'function' ? rateGovernor.snapshot() : {},
    discovery: discoveryReports,
    assisted_ats_queue: assistedAtsQueue,
    results,
    timing_summary: {
      scope: results.length === 3 ? 'observed_3_job_batch' : 'partial_batch',
      total_elapsed_ms: batchReport.elapsed_ms,
      category_elapsed_ms: categoryElapsed,
      mean_ms_per_job: meanMsPerJob,
      observed_3_jobs_ms: results.length >= 3 ? batchReport.elapsed_ms : null,
      projected_3_jobs_ms: results.length < 3 && meanMsPerJob !== null ? meanMsPerJob * 3 : null,
    },
  };
}
