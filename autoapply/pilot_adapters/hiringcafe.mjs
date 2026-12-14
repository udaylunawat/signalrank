import { readFileSync } from 'node:fs';
import {
  matchesJobFilters,
  parseExperienceRangeFromText,
  parseSalaryLpaFromText,
} from '../form_answers.mjs';
import {
  canonicalJob,
  isAttemptKeyBlocked,
  upsertAssistedAtsQueueItems,
} from '../pilot_guard.mjs';
import { classifyExternalPortalUrl, normalize } from './_shared.mjs';

export { classifyExternalPortalUrl };

const TIER1_HOST_PATTERNS = [
  { ats: 'greenhouse', re: /(?:^|\.)greenhouse\.io$/i },
  { ats: 'lever', re: /(?:^|\.)lever\.co$/i },
  { ats: 'ashby', re: /(?:^|\.)ashbyhq\.com$/i },
];

const WORKDAY_HOST_RE = /(?:^|\.)(?:myworkdayjobs\.com|myworkdaysite\.com|workday\.com)$/i;

const TIER2_HOST_PATTERNS = [
  { ats: 'workday', re: WORKDAY_HOST_RE, reason: 'tier2_account_wall_ats' },
  { ats: 'icims', re: /(?:^|\.)icims\.com$/i, reason: 'tier2_account_wall_ats' },
  { ats: 'taleo', re: /(?:^|\.)taleo\.net$/i, reason: 'tier2_account_wall_ats' },
  { ats: 'successfactors', re: /(?:^|\.)successfactors\.(?:com|eu)$/i, reason: 'tier2_account_wall_ats' },
  { ats: 'smartrecruiters', re: /(?:^|\.)smartrecruiters\.com$/i, reason: 'tier2_custom_ats' },
  { ats: 'bamboohr', re: /(?:^|\.)bamboohr\.com$/i, reason: 'tier2_custom_ats' },
  { ats: 'workable', re: /(?:^|\.)workable\.com$/i, reason: 'tier2_custom_ats' },
];

/**
 * Build a structured HiringCafe search URL encoding `searchState` JSON.
 */
export function buildHiringCafeSearchUrl({
  searchState = null,
  query = '',
  locations = null,
  workplaceTypes = null,
  seniorityLevels = null,
  dateFetchedPastNDays = 14,
  minSalary = null,
  excludedCompanies = null,
  baseUrl = 'https://hiring.cafe/',
} = {}) {
  const url = new URL(baseUrl);
  const state = searchState && typeof searchState === 'object' && !Array.isArray(searchState)
    ? { ...searchState }
    : {};

  if (typeof query === 'string' && query.trim()) {
    state.searchQuery = query.trim();
  }
  if (Array.isArray(locations) && locations.length > 0) {
    state.locations = locations
      .map(loc => (typeof loc === 'string' ? loc.trim() : loc))
      .filter(Boolean);
  }
  if (Array.isArray(workplaceTypes) && workplaceTypes.length > 0) {
    state.workplaceTypes = workplaceTypes.map(w => String(w).trim()).filter(Boolean);
  }
  if (Array.isArray(seniorityLevels) && seniorityLevels.length > 0) {
    state.seniorityLevel = seniorityLevels.map(s => String(s).trim()).filter(Boolean);
  }
  if (Number.isInteger(dateFetchedPastNDays) && dateFetchedPastNDays > 0 && state.dateFetchedPastNDays === undefined) {
    state.dateFetchedPastNDays = dateFetchedPastNDays;
  }
  if (Number.isFinite(Number(minSalary)) && Number(minSalary) > 0) {
    state.minCompensationLowEnd = Number(minSalary);
  }
  if (Array.isArray(excludedCompanies) && excludedCompanies.length > 0) {
    state.excludedCompanies = excludedCompanies.map(c => String(c).trim()).filter(Boolean);
  }

  if (Object.keys(state).length > 0) {
    url.searchParams.set('searchState', JSON.stringify(state));
  }
  return url.toString();
}

/**
 * Classify an external job apply URL into Tier-1 (automated ATS) vs Tier-2 (assisted queue).
 */
export function classifyAtsDestination(rawUrl, { includeWorkdayInTier1 = false, promoteWorkdayToAutomated = false } = {}) {
  const promoteWorkday = includeWorkdayInTier1 || promoteWorkdayToAutomated;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ats: 'unknown', tier: 2, canonicalKey: null, canonicalUrl: null, applyUrl: '', reason: 'missing_apply_url' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ats: 'unknown', tier: 2, canonicalKey: null, canonicalUrl: null, applyUrl: rawUrl.trim(), reason: 'invalid_apply_url' };
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    return { ats: 'unknown', tier: 2, canonicalKey: null, canonicalUrl: null, applyUrl: parsed.toString(), reason: 'unsupported_protocol' };
  }
  if (parsed.username || parsed.password) {
    return { ats: 'unknown', tier: 2, canonicalKey: null, canonicalUrl: null, applyUrl: '', reason: 'credential_bearing_url' };
  }

  const host = parsed.hostname.toLowerCase();
  const tier1Match = TIER1_HOST_PATTERNS.find(entry => entry.re.test(host))
    ?? (promoteWorkday && WORKDAY_HOST_RE.test(host) ? { ats: 'workday' } : null);
  if (tier1Match) {
    const tier1Ats = tier1Match.ats;
    try {
      const canonical = canonicalJob(tier1Ats, parsed.toString());
      return {
        ats: tier1Ats,
        tier: 1,
        canonicalKey: canonical.key,
        canonicalUrl: canonical.url,
        postingId: canonical.posting_id,
        applyUrl: canonical.url,
        reason: null,
      };
    } catch {
      return {
        ats: tier1Ats,
        tier: 2,
        canonicalKey: null,
        canonicalUrl: null,
        applyUrl: parsed.toString(),
        reason: 'tier1_non_posting_path',
      };
    }
  }

  for (const pattern of TIER2_HOST_PATTERNS) {
    if (pattern.re.test(host)) {
      return {
        ats: pattern.ats,
        tier: 2,
        canonicalKey: null,
        canonicalUrl: null,
        applyUrl: parsed.toString(),
        reason: pattern.reason,
      };
    }
  }

  return {
    ats: 'custom',
    tier: 2,
    canonicalKey: null,
    canonicalUrl: null,
    applyUrl: parsed.toString(),
    reason: 'tier2_custom_ats',
  };
}

function toLpaIfInr(amount, currency) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return null;
  const cur = String(currency ?? '').trim().toUpperCase();
  if (cur === 'INR' || cur === '₹' || cur === 'RS') {
    const lpa = num >= 100000 ? Number((num / 100000).toFixed(1)) : num;
    return lpa >= 1 && lpa <= 300 ? lpa : null;
  }
  return null;
}

/**
 * Normalize a HiringCafe job object from either `/api/search-jobs` JSON or DOM cards.
 */
export function normalizeHiringCafeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const info = raw.job_information && typeof raw.job_information === 'object' ? raw.job_information : {};
  const v5 = raw.v5_processed_job_data && typeof raw.v5_processed_job_data === 'object' ? raw.v5_processed_job_data : {};
  const companyData = raw.v5_processed_company_data && typeof raw.v5_processed_company_data === 'object'
    ? raw.v5_processed_company_data
    : {};

  const id = normalize(raw.id ?? raw.objectID ?? raw.job_id ?? raw.requisition_id ?? '');
  const title = normalize(raw.title ?? v5.core_job_title ?? info.title ?? '');
  const company = normalize(raw.company ?? v5.company_name ?? companyData.name ?? '');
  const applyUrl = normalize(raw.apply_url ?? raw.applyUrl ?? info.apply_url ?? raw.url ?? '');
  if (!applyUrl) return null;

  const location = normalize(
    Array.isArray(raw.locations)
      ? raw.locations.join(', ')
      : (raw.location ?? v5.formatted_workplace_location ?? ''),
  );
  const workplaceType = normalize(raw.workplace_type ?? raw.workplaceType ?? v5.workplace_type ?? '');
  const employmentType = normalize(
    raw.employment_type ??
    (Array.isArray(v5.commitment) ? v5.commitment.join(', ') : v5.commitment) ??
    '',
  );
  const description = normalize(raw.description ?? raw.bodySnippet ?? info.description ?? '');
  const salaryText = normalize(raw.salary_text ?? raw.salary ?? '');

  const currency = v5.listed_compensation_currency ?? raw.currency ?? '';
  let salaryLpa = typeof raw.salary_lpa === 'number' && Number.isFinite(raw.salary_lpa)
    ? raw.salary_lpa
    : toLpaIfInr(v5.yearly_min_compensation ?? raw.yearly_min_compensation, currency);
  let maxSalaryLpa = typeof raw.max_salary_lpa === 'number' && Number.isFinite(raw.max_salary_lpa)
    ? raw.max_salary_lpa
    : toLpaIfInr(v5.yearly_max_compensation ?? raw.yearly_max_compensation, currency);
  if (salaryLpa === null && maxSalaryLpa === null) {
    const parsedSal = parseSalaryLpaFromText(`${salaryText} ${description.slice(0, 800)}`);
    salaryLpa = parsedSal.salary_lpa;
    maxSalaryLpa = parsedSal.max_salary_lpa;
  }

  let minExp = typeof raw.min_exp_years === 'number' && Number.isFinite(raw.min_exp_years)
    ? raw.min_exp_years
    : (Number.isFinite(Number(v5.min_industry_and_role_yoe)) && v5.min_industry_and_role_yoe !== null
      ? Number(v5.min_industry_and_role_yoe)
      : null);
  let maxExp = typeof raw.max_exp_years === 'number' && Number.isFinite(raw.max_exp_years)
    ? raw.max_exp_years
    : null;
  if (minExp === null && maxExp === null) {
    const parsedExp = parseExperienceRangeFromText(`${title} ${description.slice(0, 800)}`);
    minExp = parsedExp.min_exp_years;
    maxExp = parsedExp.max_exp_years;
  }

  let hiringCafeKey = null;
  if (id && /^[A-Za-z0-9_-]+$/.test(id)) {
    hiringCafeKey = `hiringcafe:${id}`;
  } else if (typeof raw.hiringcafe_url === 'string' && raw.hiringcafe_url.trim()) {
    try {
      hiringCafeKey = canonicalJob('hiringcafe', raw.hiringcafe_url).key;
    } catch {
      hiringCafeKey = null;
    }
  }

  return {
    id: id || null,
    hiringCafeKey,
    title,
    company,
    location,
    workplace_type: workplaceType || null,
    employment_type: employmentType || null,
    apply_url: applyUrl,
    salary_lpa: salaryLpa,
    max_salary_lpa: maxSalaryLpa,
    min_exp_years: minExp,
    max_exp_years: maxExp,
    bodySnippet: `${salaryText} ${description}`.trim().slice(0, 1000),
  };
}

function extractJobsArrayFromApiPayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload)) return payload;
  for (const key of ['results', 'jobs', 'hits', 'data', 'items', 'listings']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  if (payload.data && typeof payload.data === 'object') {
    for (const key of ['results', 'jobs', 'hits']) {
      if (Array.isArray(payload.data[key])) return payload.data[key];
    }
  }
  const pageProps = payload?.props?.pageProps;
  if (pageProps && typeof pageProps === 'object') {
    for (const key of ['jobs', 'initialJobs', 'results']) {
      if (Array.isArray(pageProps[key])) return pageProps[key];
    }
  }
  return [];
}

export function normalizeApplyUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    u.hash = '';
    return u.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return s.replace(/\/+$/, '').toLowerCase();
  }
}

export function closedAssistedFromLedger(ledger) {
  const closedKeys = new Set();
  const closedUrls = new Set();
  if (Array.isArray(ledger?.assisted_ats_queue)) {
    for (const entry of ledger.assisted_ats_queue) {
      if (entry?.status === 'applied_manual' || entry?.status === 'dismissed') {
        if (entry.key) closedKeys.add(String(entry.key));
        const normUrl = normalizeApplyUrl(entry.apply_url);
        if (normUrl) closedUrls.add(normUrl);
      }
    }
  }
  return { closedKeys, closedUrls };
}

export function seenKeysFromLedger(ledger) {
  const seen = new Set();
  if (!ledger) return seen;
  for (const attempt of ledger.playwright_attempts ?? []) {
    if (attempt?.key && isAttemptKeyBlocked(ledger, attempt.key)) {
      seen.add(attempt.key);
    }
    if (attempt?.source_key && isAttemptKeyBlocked(ledger, attempt.key)) {
      seen.add(attempt.source_key);
    }
  }
  for (const [site, info] of Object.entries(ledger.sites ?? {})) {
    if (info?.job_url && (info.submissions > 0 || /submit|unconfirmed/i.test(info.status ?? ''))) {
      try { seen.add(canonicalJob(site, info.job_url).key); } catch {}
    }
  }
  return seen;
}

/**
 * Passively discover HiringCafe jobs from the browser's `/api/search-jobs` JSON response
 * (with DOM card fallback), classify Tier-1 ATS vs Tier-2 Assisted Queue, deduplicate on
 * both HiringCafe ID and ATS canonical key, and apply `matchesJobFilters`.
 */
export async function discoverHiringCafeJobs({
  context,
  page: existingPage = null,
  searchUrl = '',
  searchState = null,
  query = '',
  locations = null,
  workplaceTypes = null,
  seniorityLevels = null,
  dateFetchedPastNDays = 14,
  minSalary = null,
  excludedCompanies = null,
  ledgerPath = null,
  limit = 15,
  tier1Only = true,
  includeWorkdayInTier1 = false,
  persistAssistedQueue = true,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw Error('Discovery limit must be between 1 and 25');
  }
  const ledger = ledgerPath ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
  const seen = seenKeysFromLedger(ledger);
  const jobFilters = ledger?.job_filters || ledger?.candidate_facts?.job_filters || {};

  const feedUrl = typeof searchUrl === 'string' && searchUrl.trim()
    ? searchUrl.trim()
    : (ledger?.discovery?.hiringcafe?.feed_url && !searchState && !query
      ? ledger.discovery.hiringcafe.feed_url
      : buildHiringCafeSearchUrl({
          searchState: searchState ?? ledger?.discovery?.hiringcafe?.search_state ?? null,
          query: query || ledger?.discovery?.hiringcafe?.query || ledger?.candidate_facts?.target_role || '',
          locations: locations ?? ledger?.discovery?.hiringcafe?.locations ?? null,
          workplaceTypes: workplaceTypes ?? ledger?.discovery?.hiringcafe?.workplace_types ?? null,
          seniorityLevels: seniorityLevels ?? ledger?.discovery?.hiringcafe?.seniority_levels ?? null,
          dateFetchedPastNDays,
          minSalary,
          excludedCompanies: excludedCompanies ?? jobFilters.excluded_companies ?? null,
        }));

  const ownsPage = !existingPage;
  const page = existingPage ?? await context.newPage();
  page.setDefaultTimeout(15000);

  const capturedApiItems = [];
  const observedJsonResponses = [];
  let apiCapturedResolve = null;
  const apiCapturedPromise = new Promise(resolve => { apiCapturedResolve = resolve; });

  const pendingResponseTasks = new Set();
  const onResponse = response => {
    const task = (async () => {
      try {
        const url = response.url();
        const status = response.status();
        const contentType = response.headers()['content-type'] || '';
        const isApiOrNextData = /\/api\/|\/_next\/data\//i.test(url);
        if (!isApiOrNextData && (status < 200 || status >= 300 || !contentType.includes('json'))) return;
        if (!/hiring\.cafe|hiringcafe\.com|127\.0\.0\.1|localhost|\/api\//i.test(url)) return;
        const body = contentType.includes('json') ? await response.json().catch(() => null) : null;
        if (observedJsonResponses.length < 15) {
          const u = new URL(url);
          observedJsonResponses.push({
            path: u.pathname,
            status,
            contentType: contentType.split(';')[0].trim(),
            keys: body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).slice(0, 10) : (Array.isArray(body) ? [`array(${body.length})`] : []),
          });
        }
        if (status < 200 || status >= 300 || !body) return;
        const items = extractJobsArrayFromApiPayload(body);
        if (items.length > 0 && items.some(it => it && typeof it === 'object' && (
          it.apply_url || it.applyUrl || it.job_information || it.v5_processed_job_data ||
          it.requisition_id || it.job_title || it.url
        ))) {
          capturedApiItems.push(...items);
          apiCapturedResolve?.(true);
        }
      } catch {
        // Passive observer must never break navigation.
      }
    })();
    pendingResponseTasks.add(task);
    task.finally(() => pendingResponseTasks.delete(task));
  };

  page.on('response', onResponse);
  try {
    await page.goto(feedUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await Promise.race([
      apiCapturedPromise,
      page.locator('[data-job-id], a[data-apply-url], a[href*="/job/"], a[href*="/viewjob/"], a:has-text("Apply Directly"), button:has-text("Apply Directly")').first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .catch(() => null),
    ]);
    // Drain any in-flight JSON parse callbacks deterministically (0ms on SSR pages with no XHR).
    if (capturedApiItems.length === 0 && pendingResponseTasks.size > 0) {
      await Promise.race([
        Promise.all([...pendingResponseTasks]),
        new Promise(r => setTimeout(r, 1500)),
      ]);
    }

    let rawItems = capturedApiItems;
    let discoverySource = 'passive_api';

    if (rawItems.length === 0) {
      let currentHost = '';
      try {
        currentHost = new URL(page.url() || feedUrl).hostname.toLowerCase();
      } catch {}
      const isLiveHiringCafe = currentHost === 'hiring.cafe' || currentHost.endsWith('.hiring.cafe')
        || currentHost === 'hiringcafe.com' || currentHost.endsWith('.hiringcafe.com');

      if (isLiveHiringCafe) {
        let stateObj = null;
        try {
          const rawParam = new URL(page.url() || feedUrl).searchParams.get('searchState');
          if (rawParam) stateObj = JSON.parse(rawParam);
        } catch {}
        if (!stateObj || typeof stateObj !== 'object') {
          stateObj = { searchQuery: query || '', dateFetchedPastNDays };
        }

        const apiAttempt = await page.evaluate(async ({ initialState }) => {
          const postSearch = async state => {
            try {
              const res = await fetch('/api/search-jobs', {
                method: 'POST',
                credentials: 'include',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ size: 40, page: 0, searchState: state }),
              });
              const payload = await res.json().catch(() => null);
              return { status: res.status, ok: res.ok, payload };
            } catch {
              return { status: 0, ok: false, payload: null };
            }
          };

          const first = await postSearch(initialState);
          return { first, hasExcluded: Boolean(initialState?.excludedCompanies) };
        }, { initialState: stateObj }).catch(() => null);

        let sameOriginStatus = apiAttempt?.first?.status ?? 0;
        let sameOriginItems = extractJobsArrayFromApiPayload(apiAttempt?.first?.payload);

        if (sameOriginItems.length === 0 && apiAttempt?.hasExcluded) {
          const { excludedCompanies: _omitted, ...stateWithoutExcluded } = stateObj;
          const retryAttempt = await page.evaluate(async ({ retryState }) => {
            try {
              const res = await fetch('/api/search-jobs', {
                method: 'POST',
                credentials: 'include',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ size: 40, page: 0, searchState: retryState }),
              });
              const payload = await res.json().catch(() => null);
              return { status: res.status, payload };
            } catch {
              return { status: 0, payload: null };
            }
          }, { retryState: stateWithoutExcluded }).catch(() => null);
          if (retryAttempt) {
            sameOriginStatus = retryAttempt.status ?? sameOriginStatus;
            sameOriginItems = extractJobsArrayFromApiPayload(retryAttempt.payload);
          }
        }

        observedJsonResponses.push({
          path: '/api/search-jobs(post)',
          status: sameOriginStatus,
          count: sameOriginItems.length,
        });

        if (sameOriginItems.length > 0) {
          rawItems = sameOriginItems;
          discoverySource = 'same_origin_api';
        }
      }
    }

    if (rawItems.length === 0) {
      discoverySource = 'dom_fallback';
      rawItems = await page.evaluate(() => {
        const nextDataEl = document.querySelector('#__NEXT_DATA__');
        if (nextDataEl?.textContent) {
          try {
            const nextPayload = JSON.parse(nextDataEl.textContent);
            const pp = nextPayload?.props?.pageProps;
            for (const key of ['jobs', 'initialJobs', 'results']) {
              if (Array.isArray(pp?.[key]) && pp[key].length > 0) {
                return pp[key];
              }
            }
          } catch {}
        }
        const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
        const cards = [...document.querySelectorAll(
          '[data-job-id], [data-testid="job-card"], article[class*="job" i], [class*="job-card" i], [class*="jobCard" i]',
        )];
        if (cards.length > 0) {
          return cards.map(card => {
            const id = norm(card.getAttribute('data-job-id') || '');
            const titleEl = card.querySelector('h1, h2, h3, h4, [class*="title" i], [data-testid*="title" i]');
            const companyEl = card.querySelector('[class*="company" i], [data-testid*="company" i]');
            const locEl = card.querySelector('[class*="location" i], [data-testid*="location" i]');
            const salaryEl = card.querySelector('[class*="salary" i], [class*="comp" i], [data-testid*="salary" i]');
            const applyAnchor = card.querySelector(
              'a[data-apply-url], a[href*="greenhouse.io"], a[href*="lever.co"], a[href*="ashbyhq.com"], a[href*="myworkdayjobs.com"], a[class*="apply" i], a[target="_blank"]',
            );
            const hcAnchor = card.querySelector('a[href*="/job/"], a[href*="/viewjob/"]');
            const applyUrl = norm(applyAnchor?.getAttribute('data-apply-url') || applyAnchor?.href || '');
            const hcHref = norm(hcAnchor?.href || '');
            let derivedId = id;
            if (!derivedId && hcHref) {
              const m = /\/(?:job|viewjob)\/([A-Za-z0-9_-]+)/.exec(hcHref);
              if (m) derivedId = m[1];
            }
            return {
              id: derivedId,
              hiringcafe_url: hcHref,
              title: norm(titleEl?.innerText || ''),
              company: norm(companyEl?.innerText || ''),
              location: norm(locEl?.innerText || ''),
              salary_text: norm(salaryEl?.innerText || ''),
              apply_url: applyUrl,
              description: norm(card.innerText || '').slice(0, 800),
            };
          }).filter(item => item.apply_url);
        }

        // Fallback 2: HiringCafe.com "Apply Directly" anchors (use textContent to handle nested SVG/spans)
        const directAnchors = [...document.querySelectorAll('a[href]')]
          .filter(a => {
            const txt = norm(a.textContent || a.innerText);
            const href = a.href || '';
            return /\bapply\s+directly\b/i.test(txt) ||
              /\/viewjob\//i.test(href) ||
              /greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs\.com/i.test(href);
          });
        const seenHref = new Set();
        return directAnchors.map(anchor => {
          const applyUrl = norm(anchor.href || '');
          if (!applyUrl || seenHref.has(applyUrl)) return null;
          seenHref.add(applyUrl);
          // Walk up to the enclosing job card (bounded to avoid grabbing whole page)
          let card = anchor.parentElement;
          for (let depth = 0; depth < 6 && card && card !== document.body; depth += 1) {
            const txt = norm(card.innerText || '');
            if (txt.length >= 60 && txt.length <= 2500) break;
            card = card.parentElement;
          }
          const cardText = norm(card?.innerText || '');
          const lines = (card?.innerText || '').split('\n').map(l => norm(l)).filter(Boolean);
          const title = lines.find(l => l.length >= 4 && l.length <= 120 && !/^(?:\d+[hdm]|apply directly|save|mark applied|job posting|view all)$/i.test(l)) || '';
          const hcAnchor = card?.querySelector('a[href*="/job/"], a[href*="/viewjob/"]');
          const hcHref = norm(hcAnchor?.href || '');
          const m = /\/(?:job|viewjob)\/([A-Za-z0-9_-]+)/.exec(hcHref);
          return {
            id: m ? m[1] : '',
            hiringcafe_url: hcHref,
            title,
            company: '',
            location: '',
            salary_text: '',
            apply_url: applyUrl,
            description: cardText.slice(0, 800),
          };
        }).filter(Boolean);
      });
    }

    const tier1Jobs = [];
    const tier2Queue = [];
    let skippedSeen = 0;
    let skippedFiltered = 0;
    const companyCounts = new Map();
    const maxPerCompany = Number.isInteger(jobFilters.max_per_company_per_batch) && jobFilters.max_per_company_per_batch > 0
      ? jobFilters.max_per_company_per_batch
      : null;

    const closedAssistedKeys = new Set();
    const closedAssistedUrls = new Set();
    const normalizeApplyUrl = rawUrl => {
      const s = String(rawUrl ?? '').trim();
      if (!s) return '';
      try {
        const u = new URL(s);
        u.hash = '';
        return u.toString().replace(/\/+$/, '').toLowerCase();
      } catch {
        return s.replace(/\/+$/, '').toLowerCase();
      }
    };
    if (Array.isArray(ledger?.assisted_ats_queue)) {
      for (const entry of ledger.assisted_ats_queue) {
        if (entry?.status === 'applied_manual' || entry?.status === 'dismissed') {
          if (entry.key) closedAssistedKeys.add(String(entry.key));
          const normUrl = normalizeApplyUrl(entry.apply_url);
          if (normUrl) closedAssistedUrls.add(normUrl);
        }
      }
    }

    for (const raw of rawItems) {
      const normalized = normalizeHiringCafeItem(raw);
      if (!normalized) continue;

      const atsInfo = classifyAtsDestination(normalized.apply_url, { includeWorkdayInTier1 });
      if (['missing_apply_url', 'invalid_apply_url', 'unsupported_protocol', 'credential_bearing_url'].includes(atsInfo.reason)) {
        skippedFiltered += 1;
        continue;
      }

      // Dual-key deduplication: skip if EITHER HiringCafe ID OR destination ATS canonical key was seen/blocked,
      // or if already closed in assisted_ats_queue (applied_manual / dismissed) by key or normalized apply_url.
      const keysToCheck = [normalized.hiringCafeKey, atsInfo.canonicalKey].filter(Boolean);
      const normalizedApplyUrl = normalizeApplyUrl(normalized.apply_url);
      const isClosedAssisted = keysToCheck.some(k => closedAssistedKeys.has(k))
        || (normalizedApplyUrl && closedAssistedUrls.has(normalizedApplyUrl));
      const isDuplicate = isClosedAssisted
        || keysToCheck.some(k => seen.has(k) || (ledger && isAttemptKeyBlocked(ledger, k)));
      if (isDuplicate) {
        skippedSeen += 1;
        continue;
      }

      const filterCheck = matchesJobFilters(normalized, jobFilters);
      if (!filterCheck.allowed) {
        skippedFiltered += 1;
        continue;
      }

      if (maxPerCompany && normalized.company) {
        const coKey = normalized.company.toLowerCase();
        const used = companyCounts.get(coKey) ?? 0;
        if (used >= maxPerCompany) {
          skippedFiltered += 1;
          continue;
        }
        companyCounts.set(coKey, used + 1);
      }

      for (const k of keysToCheck) seen.add(k);

      if (atsInfo.tier === 1) {
        if (tier1Jobs.length < limit) {
          tier1Jobs.push({
            site: atsInfo.ats,
            ats: atsInfo.ats,
            tier: 1,
            posting_id: atsInfo.postingId,
            key: atsInfo.canonicalKey,
            url: atsInfo.canonicalUrl,
            expectedTitle: normalized.title || `${atsInfo.ats} Role`,
            source: 'hiringcafe',
            ...(normalized.hiringCafeKey ? { source_key: normalized.hiringCafeKey } : {}),
            ...(normalized.id ? { source_job_id: normalized.id } : {}),
            ...(normalized.company ? { company: normalized.company } : {}),
            ...(normalized.location ? { location: normalized.location } : {}),
            ...(normalized.workplace_type ? { workplace_type: normalized.workplace_type } : {}),
            ...(normalized.salary_lpa != null ? { salary_lpa: normalized.salary_lpa } : {}),
            ...(normalized.max_salary_lpa != null ? { max_salary_lpa: normalized.max_salary_lpa } : {}),
            discovery_mode: discoverySource,
          });
        }
      } else {
        tier2Queue.push({
          key: normalized.hiringCafeKey || atsInfo.applyUrl,
          source: 'hiringcafe',
          source_job_id: normalized.id,
          ats: atsInfo.ats,
          title: normalized.title,
          company: normalized.company,
          location: normalized.location,
          apply_url: atsInfo.applyUrl,
          salary_lpa: normalized.salary_lpa,
          max_salary_lpa: normalized.max_salary_lpa,
          reason: atsInfo.reason || 'tier2_account_wall_or_custom_ats',
          status: 'manual_apply_recommended',
        });
      }
    }

    if (persistAssistedQueue && ledgerPath && tier2Queue.length > 0) {
      upsertAssistedAtsQueueItems(ledgerPath, tier2Queue);
    }

    const combinedJobs = tier1Only
      ? tier1Jobs
      : [
          ...tier1Jobs,
          ...tier2Queue.map(item => ({
            site: item.ats === 'custom' ? 'company_portal' : item.ats,
            ats: item.ats === 'custom' ? 'company_portal' : item.ats,
            tier: 2,
            assisted_only: true,
            key: item.key,
            url: item.apply_url,
            expectedTitle: item.title || `${item.ats} Role`,
            source: 'hiringcafe',
            ...(item.source_job_id ? { source_job_id: item.source_job_id } : {}),
            ...(item.company ? { company: item.company } : {}),
            ...(item.location ? { location: item.location } : {}),
            ...(item.salary_lpa != null ? { salary_lpa: item.salary_lpa } : {}),
            ...(item.max_salary_lpa != null ? { max_salary_lpa: item.max_salary_lpa } : {}),
            reason: item.reason,
            discovery_mode: discoverySource,
          })),
        ].slice(0, limit);

    const finalUrl = page.url() || feedUrl;
    let diagnostic = null;
    if (rawItems.length === 0) {
      const pageTitle = await page.title().catch(() => '');
      const bodySample = await page.evaluate(() => String(document.body?.innerText || '').slice(0, 600)).catch(() => '');
      const combinedText = `${pageTitle} ${bodySample}`;
      if (/cloudflare|turnstile|just a moment/i.test(combinedText)) {
        diagnostic = 'cloudflare_or_bot_gate';
      } else if (/login|sign[-_]?in|otp/i.test(finalUrl)) {
        diagnostic = 'auth_gate_redirect';
      } else {
        const uiHint = await page.evaluate(() => {
          const norm = s => String(s ?? '')
            .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
            .replace(/\s+/g, ' ')
            .trim();
          const headings = [...document.querySelectorAll('h1, h2')]
            .map(el => norm(el.innerText || el.textContent))
            .filter(Boolean);
          const buttons = [...document.querySelectorAll('button')]
            .slice(0, 5)
            .map(el => norm(el.innerText || el.textContent))
            .filter(Boolean);
          return [...new Set([...headings, ...buttons])].join(' | ').slice(0, 100);
        }).catch(() => '');
        diagnostic = uiHint ? `no_api_or_dom_jobs:${uiHint}` : 'no_api_or_dom_jobs';
      }
    }

    return {
      site: 'hiringcafe',
      feed_url: feedUrl,
      final_url: finalUrl,
      ...(diagnostic ? { diagnostic } : {}),
      discovery_source: discoverySource,
      total_observed: rawItems.length,
      links_found: rawItems.length,
      skipped_seen: skippedSeen,
      skipped_filtered: skippedFiltered,
      jobs: combinedJobs,
      assisted_queue: tier2Queue,
      ...(rawItems.length === 0 && observedJsonResponses.length > 0 ? { observed_json: observedJsonResponses } : {}),
    };
  } finally {
    page.off('response', onResponse);
    if (ownsPage) await page.close().catch(() => null);
  }
}

/**
 * Normalize & classify exported OpeningsFirst (openingsfirst.com / MCP --targets-file) job items
 * into Tier-1 automated ATS targets vs Tier-2 assisted/company-portal targets.
 */
export function normalizeOpeningsFirstTargets(rawItems, { allowLoopback = false } = {}) {
  const list = Array.isArray(rawItems) ? rawItems : extractJobsArrayFromApiPayload(rawItems);
  const tier1Jobs = [];
  const assistedQueue = [];
  let skipped = 0;
  const seen = new Set();

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') {
      skipped += 1;
      continue;
    }
    const applyUrl = normalize(raw.apply_url ?? raw.applyUrl ?? raw.jobUrl ?? raw.url ?? '');
    const dest = classifyExternalPortalUrl(applyUrl, { allowLoopback, sourceSite: 'openingsfirst' });
    if (!dest.valid) {
      skipped += 1;
      continue;
    }
    const dedupeKey = dest.canonicalKey || dest.applyUrl.replace(/\/+$/, '').toLowerCase();
    if (seen.has(dedupeKey)) {
      skipped += 1;
      continue;
    }
    seen.add(dedupeKey);

    const id = normalize(raw.id ?? raw.job_id ?? raw.source_job_id ?? '');
    const sourceKey = id && /^[A-Za-z0-9_-]+$/.test(id) ? `openingsfirst:${id}` : null;
    const title = normalize(raw.expectedTitle ?? raw.title ?? raw.role ?? '') || `${dest.ats} Role`;
    const company = normalize(raw.company ?? raw.company_name ?? '');
    const location = normalize(raw.location ?? '');

    if (dest.tier === 1 && dest.canonicalKey) {
      tier1Jobs.push({
        site: dest.ats,
        ats: dest.ats,
        tier: 1,
        posting_id: dest.postingId,
        key: dest.canonicalKey,
        url: dest.canonicalUrl,
        expectedTitle: title,
        source: 'openingsfirst',
        ...(sourceKey ? { source_key: sourceKey } : {}),
        ...(company ? { company } : {}),
        ...(location ? { location } : {}),
      });
    } else {
      assistedQueue.push({
        key: sourceKey || dest.applyUrl,
        source: 'openingsfirst',
        ...(id ? { source_job_id: id } : {}),
        ats: dest.ats,
        portal_type: dest.portalType,
        title,
        company,
        location,
        apply_url: dest.applyUrl,
        reason: dest.reason || 'tier2_assisted_ats',
        status: 'manual_apply_recommended',
      });
    }
  }

  return {
    site: 'openingsfirst',
    total_observed: list.length,
    skipped,
    jobs: tier1Jobs,
    assisted_queue: assistedQueue,
  };
}
