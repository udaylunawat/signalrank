import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { matchesJobFilters } from '../form_answers.mjs';
import {
  isAttemptKeyBlocked,
  upsertAssistedAtsQueueItems,
} from '../pilot_guard.mjs';
import { classifyAtsDestination } from './hiringcafe.mjs';
import { normalize } from './_shared.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * Build a clean search URL for openingsfirst.com.
 */
export function buildOpeningsFirstSearchUrl({
  query = '',
  location = '',
  remoteOnly = false,
  page = null,
  baseUrl = 'https://openingsfirst.com/jobs',
} = {}) {
  const url = new URL(baseUrl);
  if (typeof query === 'string' && query.trim()) {
    url.searchParams.set('q', query.trim());
  }
  if (typeof location === 'string' && location.trim()) {
    url.searchParams.set('location', location.trim());
  }
  if (remoteOnly) {
    url.searchParams.set('remote', 'true');
  }
  if (Number.isInteger(page) && page > 1) {
    url.searchParams.set('page', String(page));
  }
  return url.toString();
}

function normalizeApplyUrl(raw) {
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

function seenKeysFromLedger(ledger) {
  const seen = new Set();
  if (!ledger || typeof ledger !== 'object') return seen;
  for (const collection of [ledger.attempts, ledger.jobs, ledger.submissions]) {
    if (!Array.isArray(collection)) continue;
    for (const item of collection) {
      if (item?.key) seen.add(String(item.key));
      if (item?.source_key) seen.add(String(item.source_key));
      if (item?.canonical_key) seen.add(String(item.canonical_key));
    }
  }
  return seen;
}

function closedAssistedFromLedger(ledger) {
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

function isUrlPermittedForIngestion(rawUrl, { allowLoopback = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:' && allowLoopback) {
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return LOOPBACK_HOSTS.has(host);
  }
  return false;
}

function extractJobsFromJsonPayload(body) {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') return [];
  for (const key of ['jobs', 'results', 'items', 'listings', 'targets', 'data']) {
    if (Array.isArray(body[key])) return body[key];
  }
  return [];
}

function normalizeOpeningsFirstItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = normalize(raw.id || raw.job_id || raw.jobId || raw.slug || '');
  const title = normalize(raw.title || raw.job_title || raw.role || '');
  const company = normalize(raw.company || raw.company_name || raw.org || '');
  const location = normalize(raw.location || raw.city || '');
  const applyUrl = normalize(raw.apply_url || raw.applyUrl || raw.url || raw.direct_url || '');
  if (!applyUrl) return null;
  const source = normalize(raw.source || 'openingsfirst') || 'openingsfirst';
  const sourceKey = id ? `${source}:${id}` : null;
  return {
    id,
    source,
    sourceKey,
    title: title || 'OpeningsFirst Role',
    company,
    location,
    apply_url: applyUrl,
    description: normalize(raw.description || ''),
  };
}

function classifyAndPartitionItems(rawItems, {
  ledger = null,
  limit = 20,
  filters = {},
  enableAts = false,
  enabledAtsSites = [],
  promoteWorkdayToAutomated = false,
  allowLoopback = false,
  defaultSource = 'openingsfirst',
} = {}) {
  const seen = seenKeysFromLedger(ledger);
  const { closedKeys, closedUrls } = closedAssistedFromLedger(ledger);
  const effectivePromoteWorkday = Boolean(
    promoteWorkdayToAutomated || (enableAts && Array.isArray(enabledAtsSites) && enabledAtsSites.includes('workday')),
  );

  const tier1Jobs = [];
  const assistedQueue = [];
  let skippedSeen = 0;
  let skippedFiltered = 0;

  for (const raw of rawItems) {
    const normalized = normalizeOpeningsFirstItem({ source: defaultSource, ...raw });
    if (!normalized) {
      skippedFiltered += 1;
      continue;
    }
    if (!isUrlPermittedForIngestion(normalized.apply_url, { allowLoopback })) {
      skippedFiltered += 1;
      continue;
    }

    const atsInfo = classifyAtsDestination(normalized.apply_url, {
      promoteWorkdayToAutomated: effectivePromoteWorkday,
    });
    if (['missing_apply_url', 'invalid_apply_url', 'unsupported_protocol', 'credential_bearing_url'].includes(atsInfo.reason)) {
      skippedFiltered += 1;
      continue;
    }

    const keysToCheck = [normalized.sourceKey, atsInfo.canonicalKey].filter(Boolean);
    const normUrl = normalizeApplyUrl(normalized.apply_url);
    const isClosedAssisted = keysToCheck.some(k => closedKeys.has(k))
      || (normUrl && closedUrls.has(normUrl));
    const isDuplicate = isClosedAssisted
      || keysToCheck.some(k => seen.has(k) || (ledger && isAttemptKeyBlocked(ledger, k)));
    if (isDuplicate) {
      skippedSeen += 1;
      continue;
    }

    if (filters && Object.keys(filters).length > 0) {
      const filterCheck = matchesJobFilters(normalized, filters);
      if (!filterCheck.allowed) {
        skippedFiltered += 1;
        continue;
      }
    }

    for (const k of keysToCheck) seen.add(k);

    const siteEnabled = !Array.isArray(enabledAtsSites)
      || enabledAtsSites.length === 0
      || enabledAtsSites.includes(atsInfo.ats);

    if (atsInfo.tier === 1 && siteEnabled) {
      if (tier1Jobs.length < limit) {
        tier1Jobs.push({
          site: atsInfo.ats,
          ats: atsInfo.ats,
          tier: 1,
          posting_id: atsInfo.postingId,
          key: atsInfo.canonicalKey,
          source_key: normalized.sourceKey,
          url: atsInfo.canonicalUrl,
          expectedTitle: normalized.title,
          company: normalized.company,
          location: normalized.location,
          source: normalized.source,
        });
      }
    } else {
      assistedQueue.push({
        key: normalized.sourceKey || atsInfo.canonicalKey || normUrl,
        source_key: normalized.sourceKey,
        ats: atsInfo.ats,
        tier: 2,
        title: normalized.title,
        company: normalized.company,
        location: normalized.location,
        apply_url: atsInfo.applyUrl || normalized.apply_url,
        reason: atsInfo.reason || 'ats_site_disabled',
        source: normalized.source,
        status: 'manual_apply_recommended',
      });
    }
  }

  return {
    tier1Jobs,
    assistedQueue,
    skippedSeen,
    skippedFiltered,
  };
}

async function detectOpeningsFirstGate(page) {
  return page.evaluate(() => {
    const text = (document.body?.innerText || '').toLowerCase();
    const hasCaptcha = Boolean(
      document.querySelector('[class*="cf-turnstile" i], [id*="turnstile" i], iframe[src*="challenges.cloudflare.com"], .g-recaptcha, .h-captcha')
      || /verify you are human|attention required|cloudflare/i.test(text),
    );
    if (hasCaptcha) {
      return { gate: 'captcha_required', reason: 'cloudflare_or_captcha_detected' };
    }
    const hasCards = document.querySelectorAll('[data-job-id], [data-testid="job-card"], article[class*="job" i], [class*="job-card" i]').length > 0;
    const hasAuthWall = Boolean(
      document.querySelector('[data-testid="member-gate"], [class*="member-gate" i], [class*="paywall" i], form[action*="login" i]')
      || /sign in to view|member[- ]only|join openingsfirst|upgrade to unlock|memberships? required/i.test(text),
    );
    if (hasAuthWall && !hasCards) {
      return { gate: 'auth_required', reason: 'openingsfirst_member_gate' };
    }
    return null;
  }).catch(() => null);
}

/**
 * Discover direct ATS job URLs from openingsfirst.com using a reused CDP page.
 * Never bypasses member gates, Cloudflare, or CAPTCHAs.
 */
export async function discoverOpeningsFirstJobs({
  page: existingPage = null,
  context = null,
  ledgerPath = null,
  filters = {},
  limit = 20,
  maxPages = 3,
  enableAts = false,
  enabledAtsSites = [],
  promoteWorkdayToAutomated = false,
  lowMemoryMode = false,
  searchUrl = null,
  allowLoopback = false,
  persistAssistedQueue = true,
} = {}) {
  const ledger = ledgerPath ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
  const effectiveMaxPages = lowMemoryMode
    ? 1
    : Math.max(1, Number.isInteger(maxPages) ? maxPages : 3);
  const feedUrl = typeof searchUrl === 'string' && searchUrl.trim()
    ? searchUrl.trim()
    : buildOpeningsFirstSearchUrl({
        query: filters?.query || '',
        location: filters?.location || '',
        remoteOnly: Boolean(filters?.remoteOnly),
      });

  const ownsPage = !existingPage;
  const page = existingPage ?? await context.newPage();
  page.setDefaultTimeout(15000);

  const capturedApiItems = [];
  let apiCapturedResolve = null;
  const apiCapturedPromise = new Promise(resolve => { apiCapturedResolve = resolve; });
  let apiPageResolve = null;

  const onResponse = async response => {
    try {
      if (response.status() < 200 || response.status() >= 300) return;
      const ct = response.headers()['content-type'] || '';
      if (!ct.includes('json')) return;
      const body = await response.json().catch(() => null);
      const items = extractJobsFromJsonPayload(body);
      if (items.length > 0) {
        capturedApiItems.push(...items);
        apiCapturedResolve?.(true);
        apiPageResolve?.(true);
        apiPageResolve = null;
      }
    } catch {
      // Passive observer only.
    }
  };

  page.on('response', onResponse);
  try {
    await page.goto(feedUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await Promise.race([
      apiCapturedPromise,
      page.locator('[data-job-id], [data-testid="job-card"], article[class*="job" i], [class*="job-card" i], input[type="password"], [class*="captcha" i], [id*="captcha" i], h1, h2, form').first()
        .waitFor({ state: 'visible', timeout: 12000 })
        .catch(() => null),
    ]);
    if (capturedApiItems.length === 0) {
      await Promise.race([
        apiCapturedPromise,
        new Promise(resolve => setTimeout(resolve, 100)),
      ]);
    }

    const gate = await detectOpeningsFirstGate(page);
    if (gate) {
      return {
        status: gate.gate,
        handover: {
          reason: gate.reason,
          url: page.url(),
          message: gate.gate === 'auth_required'
            ? 'OpeningsFirst member sign-in required in attached Chrome'
            : 'CAPTCHA/Cloudflare challenge detected on OpeningsFirst',
        },
        tier1Jobs: [],
        assistedQueue: [],
        skippedSeen: 0,
        skippedFiltered: 0,
        pagesScanned: 1,
        jobs: [],
        auth_required: gate.gate === 'auth_required',
        feed_url: feedUrl,
      };
    }

    const countDomCards = () => page.evaluate(() => document.querySelectorAll(
      '[data-job-id], [data-testid="job-card"], article[class*="job" i], [class*="job-card" i]',
    ).length).catch(() => 0);

    let pagesScanned = 1;
    if (effectiveMaxPages > 1) {
      for (let pageNum = 2; pageNum <= effectiveMaxPages; pageNum += 1) {
        if (capturedApiItems.length >= limit) break;
        const prevApiCount = capturedApiItems.length;
        const prevDomCount = prevApiCount === 0 ? await countDomCards() : 0;
        const pagePromise = new Promise(resolve => { apiPageResolve = resolve; });
        const nextBtn = page.locator(
          'button:has-text("Load More"), button:has-text("Next"), a:has-text("Next")',
        ).first();
        if (await nextBtn.isVisible().catch(() => false)) {
          await nextBtn.click().catch(() => null);
        } else {
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => null);
        }
        await Promise.race([
          pagePromise,
          prevApiCount === 0
            ? page.waitForFunction(
                prev => document.querySelectorAll('[data-job-id], [data-testid="job-card"], article[class*="job" i], [class*="job-card" i]').length > prev,
                prevDomCount,
                { timeout: 1000 },
              ).catch(() => null)
            : new Promise(() => {}),
          new Promise(resolve => setTimeout(resolve, 1000)),
        ]);
        apiPageResolve = null;
        const newApiCount = capturedApiItems.length;
        const newDomCount = newApiCount === 0 ? await countDomCards() : 0;
        if (newApiCount <= prevApiCount && newDomCount <= prevDomCount) break;
        pagesScanned += 1;
      }
    }

    let rawItems = capturedApiItems;
    if (rawItems.length === 0) {
      rawItems = await page.evaluate(() => {
        const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
        const cards = [...document.querySelectorAll(
          '[data-job-id], [data-testid="job-card"], article[class*="job" i], [class*="job-card" i]',
        )];
        return cards.map(card => {
          const id = norm(card.getAttribute('data-job-id') || '');
          const titleEl = card.querySelector('h1, h2, h3, h4, [class*="title" i], [data-testid*="title" i]');
          const companyEl = card.querySelector('[class*="company" i], [data-testid*="company" i]');
          const locEl = card.querySelector('[class*="location" i], [data-testid*="location" i]');
          const applyAnchor = card.querySelector(
            'a[data-apply-url], a[href*="greenhouse.io"], a[href*="lever.co"], a[href*="ashbyhq.com"], a[href*="myworkdayjobs.com"], a[class*="apply" i], a[target="_blank"]',
          );
          const applyUrl = norm(applyAnchor?.getAttribute('data-apply-url') || applyAnchor?.href || '');
          return {
            id,
            title: norm(titleEl?.innerText || ''),
            company: norm(companyEl?.innerText || ''),
            location: norm(locEl?.innerText || ''),
            apply_url: applyUrl,
          };
        }).filter(item => item.apply_url);
      });
    }

    const partitioned = classifyAndPartitionItems(rawItems, {
      ledger,
      limit,
      filters,
      enableAts,
      enabledAtsSites,
      promoteWorkdayToAutomated,
      allowLoopback,
      defaultSource: 'openingsfirst',
    });

    if (ledgerPath && persistAssistedQueue && partitioned.assistedQueue.length > 0) {
      upsertAssistedAtsQueueItems(ledgerPath, partitioned.assistedQueue);
    }

    return {
      status: 'ok',
      ...partitioned,
      jobs: partitioned.tier1Jobs,
      auth_required: false,
      feed_url: feedUrl,
      pagesScanned,
    };
  } finally {
    page.off('response', onResponse);
    if (ownsPage) {
      await page.close().catch(() => null);
    }
  }
}

/**
 * Load and classify external job targets from a local JSON or JSONL file
 * (e.g., exported from OpeningsFirst MCP).
 */
export function loadExternalTargetsFile(filePath, {
  ledgerPath = null,
  enableAts = false,
  enabledAtsSites = [],
  promoteWorkdayToAutomated = false,
  allowLoopback = false,
  persistAssistedQueue = false,
  limit = 100,
} = {}) {
  const rawText = readFileSync(filePath, 'utf8');
  const ext = extname(String(filePath)).toLowerCase();
  let rawItems = [];

  if (ext === '.jsonl') {
    rawItems = rawText
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } else {
    const parsed = JSON.parse(rawText);
    rawItems = extractJobsFromJsonPayload(parsed);
  }

  const ledger = ledgerPath ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
  const partitioned = classifyAndPartitionItems(rawItems, {
    ledger,
    limit,
    enableAts,
    enabledAtsSites,
    promoteWorkdayToAutomated,
    allowLoopback,
    defaultSource: 'openingsfirst',
  });

  if (ledgerPath && persistAssistedQueue && partitioned.assistedQueue.length > 0) {
    upsertAssistedAtsQueueItems(ledgerPath, partitioned.assistedQueue);
  }

  return {
    status: 'ok',
    totalRead: rawItems.length,
    ...partitioned,
  };
}
