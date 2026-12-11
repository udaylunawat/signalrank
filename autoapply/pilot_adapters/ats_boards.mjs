import { readFileSync } from 'node:fs';
import { matchesJobFilters } from '../form_answers.mjs';
import { canonicalJob, isAttemptKeyBlocked } from '../pilot_guard.mjs';
import { groupAndDedupeByFreshness, parsePostedAgeDays } from '../autonomous_pilot.mjs';

export const DEFAULT_INDIA_REMOTE_ATS_BOARDS = {
  greenhouse: [
    'stripe', 'razorpay', 'postman', 'browserstack', 'gitlab',
    'coinbase', 'databricks', 'airbnb', 'figma', 'twilio',
    'okta', 'datadog', 'cloudflare', 'atlassian', 'hashicorp',
    'mongodb', 'elastic', 'rubrik', 'confluent', 'gusto',
  ],
  lever: [
    'atlassian', 'plaid', 'spotify', 'palantir', 'wealthfront',
    'ro', 'nielsen', 'zoox',
  ],
  ashby: [
    'linear', 'notion', 'ramp', 'replit', 'vanta',
    'anthropic', 'openai', 'supabase', 'vercel', 'perplexity',
  ],
};

function stripHtml(html = '') {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeAgeDays(isoOrMs) {
  if (isoOrMs == null || isoOrMs === '') return { postedAt: '', postedAgeDays: null, freshnessWindow: 'unknown' };
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs));
  if (!Number.isFinite(ms)) {
    const parsed = parsePostedAgeDays(String(isoOrMs));
    return { postedAt: String(isoOrMs), postedAgeDays: parsed.ageDays, freshnessWindow: parsed.window };
  }
  const postedAt = new Date(ms).toISOString();
  const ageDays = Math.max(0, (Date.now() - ms) / 86400000);
  const freshnessWindow = ageDays <= 1 ? '24h'
    : ageDays <= 3 ? '3d'
      : ageDays <= 7 ? '7d'
        : ageDays <= 15 ? '15d'
          : 'older';
  return { postedAt, postedAgeDays: Math.round(ageDays * 100) / 100, freshnessWindow };
}

async function fetchJsonWithTimeout(url, { fetcher = fetch, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetcher(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      const status = res?.status ?? 'network_error';
      throw new Error(`HTTP ${status} for ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function normalizeCompanyName(slug) {
  return String(slug || '').trim().replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

export async function fetchGreenhouseBoardJobs(slug, { fetcher = fetch, timeoutMs = 15000 } = {}) {
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug) return [];
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(cleanSlug)}/jobs?content=true`;
  const data = await fetchJsonWithTimeout(url, { fetcher, timeoutMs });
  const rawJobs = Array.isArray(data?.jobs) ? data.jobs : [];
  const company = normalizeCompanyName(cleanSlug);
  const out = [];
  for (const item of rawJobs) {
    const rawUrl = item?.absolute_url || (item?.id ? `https://boards.greenhouse.io/${cleanSlug}/jobs/${item.id}` : '');
    if (!rawUrl) continue;
    let canonical;
    try {
      canonical = canonicalJob('greenhouse', rawUrl);
    } catch {
      continue;
    }
    const { postedAt, postedAgeDays, freshnessWindow } = computeAgeDays(item?.updated_at || item?.first_published || '');
    const bodySnippet = stripHtml(item?.content || '').slice(0, 600);
    out.push({
      site: 'greenhouse',
      key: canonical.key,
      url: canonical.url,
      jobUrl: canonical.url,
      title: String(item?.title || '').trim(),
      company,
      location: String(item?.location?.name || '').trim(),
      bodySnippet,
      postedAt,
      postedAgeDays,
      posted_at_raw: postedAt,
      posted_age_days: postedAgeDays,
      freshness_window: freshnessWindow,
      source: 'ats_boards:greenhouse',
    });
  }
  return out;
}

export async function fetchLeverBoardJobs(slug, { fetcher = fetch, timeoutMs = 15000 } = {}) {
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug) return [];
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(cleanSlug)}?mode=json`;
  const data = await fetchJsonWithTimeout(url, { fetcher, timeoutMs });
  const rawJobs = Array.isArray(data) ? data : (Array.isArray(data?.postings) ? data.postings : []);
  const company = normalizeCompanyName(cleanSlug);
  const out = [];
  for (const item of rawJobs) {
    const rawUrl = item?.hostedUrl || item?.applyUrl || (item?.id ? `https://jobs.lever.co/${cleanSlug}/${item.id}` : '');
    if (!rawUrl) continue;
    let canonical;
    try {
      canonical = canonicalJob('lever', rawUrl);
    } catch {
      continue;
    }
    const { postedAt, postedAgeDays, freshnessWindow } = computeAgeDays(item?.createdAt ?? '');
    const bodySnippet = stripHtml(item?.descriptionPlain || item?.description || '').slice(0, 600);
    out.push({
      site: 'lever',
      key: canonical.key,
      url: canonical.url,
      jobUrl: canonical.url,
      title: String(item?.text || item?.title || '').trim(),
      company,
      location: String(item?.categories?.location || '').trim(),
      bodySnippet,
      postedAt,
      postedAgeDays,
      posted_at_raw: postedAt,
      posted_age_days: postedAgeDays,
      freshness_window: freshnessWindow,
      source: 'ats_boards:lever',
    });
  }
  return out;
}

export async function fetchAshbyBoardJobs(slug, { fetcher = fetch, timeoutMs = 15000 } = {}) {
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug) return [];
  const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(cleanSlug)}`;
  const data = await fetchJsonWithTimeout(url, { fetcher, timeoutMs });
  const rawJobs = Array.isArray(data?.jobs) ? data.jobs : [];
  const company = normalizeCompanyName(cleanSlug);
  const out = [];
  for (const item of rawJobs) {
    const rawUrl = item?.jobUrl || item?.applyUrl || (item?.id ? `https://jobs.ashbyhq.com/${cleanSlug}/${item.id}` : '');
    if (!rawUrl) continue;
    let canonical;
    try {
      canonical = canonicalJob('ashby', rawUrl);
    } catch {
      continue;
    }
    const { postedAt, postedAgeDays, freshnessWindow } = computeAgeDays(item?.publishedAt || item?.updatedAt || '');
    const bodySnippet = stripHtml(item?.descriptionPlain || item?.descriptionHtml || '').slice(0, 600);
    out.push({
      site: 'ashby',
      key: canonical.key,
      url: canonical.url,
      jobUrl: canonical.url,
      title: String(item?.title || '').trim(),
      company,
      location: String(item?.location || item?.locationName || '').trim(),
      bodySnippet,
      postedAt,
      postedAgeDays,
      posted_at_raw: postedAt,
      posted_age_days: postedAgeDays,
      freshness_window: freshnessWindow,
      source: 'ats_boards:ashby',
    });
  }
  return out;
}

function seenKeysFromLedger(ledger) {
  const seen = new Set();
  if (!ledger || typeof ledger !== 'object') return seen;
  for (const attempt of (ledger.attempts || [])) {
    if (attempt?.key && isAttemptKeyBlocked(ledger, attempt.key)) seen.add(attempt.key);
    if (attempt?.source_key && isAttemptKeyBlocked(ledger, attempt.source_key)) seen.add(attempt.source_key);
  }
  for (const [site, info] of Object.entries(ledger.latest_by_site || {})) {
    if (info?.job_url) {
      try { seen.add(canonicalJob(site, info.job_url).key); } catch {}
    }
  }
  return seen;
}

function resolveBoardsConfig(boards, boardsFile) {
  let raw = boards;
  if (!raw && boardsFile) {
    raw = JSON.parse(readFileSync(boardsFile, 'utf8'));
  }
  if (!raw) raw = DEFAULT_INDIA_REMOTE_ATS_BOARDS;

  const entries = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item?.site && item?.slug) {
        entries.push({ site: String(item.site).toLowerCase(), slug: String(item.slug).trim() });
      }
    }
    return entries;
  }
  for (const site of ['greenhouse', 'lever', 'ashby']) {
    for (const slug of (raw[site] || [])) {
      const clean = String(slug || '').trim();
      if (clean) entries.push({ site, slug: clean });
    }
  }
  return entries;
}

function matchesSearchTerms(job, queryTerms, locationTerms) {
  if (queryTerms.length > 0) {
    const haystack = `${job.title || ''} ${job.bodySnippet || ''}`.toLowerCase();
    if (!queryTerms.some(q => haystack.includes(q))) return false;
  }
  if (locationTerms.length > 0) {
    const loc = `${job.location || ''} ${job.bodySnippet || ''}`.toLowerCase();
    if (!locationTerms.some(l => loc.includes(l))) return false;
  }
  return true;
}

export async function discoverAtsBoardJobs({
  boards = null,
  boardsFile = null,
  query = null,
  queries = null,
  location = null,
  locations = null,
  freshnessWindows = true,
  ledgerPath = null,
  limit = 25,
  fetcher = fetch,
  concurrency = 4,
  timeoutMs = 15000,
} = {}) {
  const boardEntries = resolveBoardsConfig(boards, boardsFile);
  const ledger = ledgerPath ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
  const seen = seenKeysFromLedger(ledger);
  const jobFilters = ledger?.job_filters || ledger?.candidate_facts?.job_filters || {};

  const queryTerms = (Array.isArray(queries) && queries.length > 0 ? queries : (query ? [query] : []))
    .map(q => String(q || '').trim().toLowerCase())
    .filter(Boolean);
  const locationTerms = (Array.isArray(locations) && locations.length > 0 ? locations : (location ? [location] : []))
    .map(l => String(l || '').trim().toLowerCase())
    .filter(Boolean);

  const boardDiagnostics = [];
  const rawJobs = [];

  const fetchersBySite = {
    greenhouse: fetchGreenhouseBoardJobs,
    lever: fetchLeverBoardJobs,
    ashby: fetchAshbyBoardJobs,
  };

  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, boardEntries.length || 1));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < boardEntries.length) {
      const idx = cursor++;
      const { site, slug } = boardEntries[idx];
      const fn = fetchersBySite[site];
      if (!fn) {
        boardDiagnostics.push({ site, slug, status: 'unsupported_site', count: 0 });
        continue;
      }
      try {
        const jobs = await fn(slug, { fetcher, timeoutMs });
        boardDiagnostics.push({ site, slug, status: 'ok', count: jobs.length });
        rawJobs.push(...jobs);
      } catch (err) {
        boardDiagnostics.push({ site, slug, status: 'error', error: err?.message || String(err), count: 0 });
      }
    }
  }));

  let skippedSeen = 0;
  let skippedFiltered = 0;
  const eligible = [];

  for (const job of rawJobs) {
    if (seen.has(job.key) || (ledger && isAttemptKeyBlocked(ledger, job.key))) {
      skippedSeen += 1;
      continue;
    }
    if (!matchesSearchTerms(job, queryTerms, locationTerms)) {
      skippedFiltered += 1;
      continue;
    }
    const filterCheck = matchesJobFilters(job, jobFilters);
    if (!filterCheck.allowed) {
      skippedFiltered += 1;
      continue;
    }
    eligible.push(job);
  }

  const freshnessResult = freshnessWindows ? groupAndDedupeByFreshness(eligible) : null;
  const ordered = freshnessResult ? freshnessResult.ordered : eligible;
  const finalJobs = ordered.slice(0, limit);

  return {
    site: 'ats_boards',
    boards_queried: boardEntries.length,
    total_observed: rawJobs.length,
    skipped_seen: skippedSeen,
    skipped_filtered: skippedFiltered,
    ...(freshnessResult ? { freshness_counts: freshnessResult.counts, duplicates_removed: freshnessResult.duplicates_removed } : {}),
    board_diagnostics: boardDiagnostics,
    jobs: finalJobs,
  };
}
