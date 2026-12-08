import { readFileSync } from 'node:fs';
import { resolveLowMemoryMode } from './browser_config.mjs';
import { classifyObservedPage } from './naukri.mjs';
import { canonicalJob, isAttemptKeyBlocked } from './pilot_guard.mjs';
import { PilotBenchmark } from './pilot_benchmark.mjs';
import { attachSafeTrackerTrimming, normalize } from './pilot_adapters/_shared.mjs';
import { buildHiringCafeSearchUrl, discoverHiringCafeJobs } from './pilot_adapters/hiringcafe.mjs';
import { matchesJobFilters } from './form_answers.mjs';
import { PortalRateGovernor } from './rate_governor.mjs';

export const discoveryConfigs = {
  hirist: {
    feedUrl: 'https://www.hirist.com/jobfeed',
    linkSelector: 'a[href*="/j/"]',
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
  tier1Only = true,
  persistAssistedQueue = true,
  verifyCardTitles = false,
  fastDiscovery = false,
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
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw Error('Discovery limit must be between 1 and 25');
  }
  const ledger = ledgerPath ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
  const seen = seenKeysFromLedger(ledger);
  const jobFilters = ledger?.job_filters || ledger?.candidate_facts?.job_filters || {};
  const ownsPage = !existingPage;
  const page = existingPage ?? await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    const feed = buildDiscoveryFeedUrl(site, { searchUrl, query, location, ledger });
    await page.goto(feed, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const waitSel = site === 'instahyre'
      ? `${config.linkSelector}, .employer-block ul[id^="job-skills-"]`
      : config.linkSelector;
    await page.locator(waitSel).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => null);
    const extractedCards = await page.evaluate(({ linkSelector, siteName }) => {
      const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
      const cardSelector = 'article, [data-job-id], [class*="job-card" i], [class*="jobCard" i], [class*="job-tuple" i], [class*="jobTuple" i], [class*="tuple" i], [class*="card" i], [class*="listing" i], li';
      const titleSelector = 'h1, h2, h3, h4, [class*="title" i], [data-testid*="title" i], [data-qa*="title" i]';
      const companySelector = '[class*="company" i], [data-testid*="company" i], [class*="comp-name" i], [class*="org" i]';
      const salarySelector = '[class*="salary" i], [class*="ctc" i], [class*="package" i], [data-testid*="salary" i]';
      const badgeSelector = 'button, [role="button"], [class*="badge" i], [class*="status" i], [class*="applied" i]';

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
        return [...document.querySelectorAll('.employer-block')].map(block => {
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
            nativeApply: true,
            hasStructuredCard: true,
          };
        }).filter(Boolean);
      }

      return anchors.map(anchor => {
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

        let alreadyApplied = false;
        let externalRedirect = false;
        let nativeApply = false;
        if (card) {
          const cardText = norm(card.innerText);
          externalRedirect = /apply on company site|external apply/i.test(cardText);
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
          nativeApply,
          hasStructuredCard,
        };
      }).filter(item => item.rawHref);
    }, { linkSelector: config.linkSelector, siteName: site });

    const candidates = [];
    let skippedSeen = 0;
    let skippedApplied = 0;
    let skippedFiltered = 0;
    const scanCap = Math.max(limit * 4, 20);
    const companyCounts = new Map();
    const maxPerCompany = Number.isInteger(jobFilters.max_per_company_per_batch) && jobFilters.max_per_company_per_batch > 0
      ? jobFilters.max_per_company_per_batch
      : null;
    for (const card of extractedCards) {
      let job;
      try {
        const absolute = new URL(card.rawHref, feed).toString();
        job = canonicalJob(site, absolute);
      } catch {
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
      if (nativeOnly && card.externalRedirect) {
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
        nativeApply: card.nativeApply,
        externalRedirect: card.externalRedirect,
        hasStructuredCard: card.hasStructuredCard,
      };
      const filterCheck = matchesJobFilters(candidate, jobFilters);
      if (!filterCheck.allowed) {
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
          discovery_mode: 'zero_reload',
        });
        continue;
      }

      try {
        await page.goto(candidate.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.locator('h1').first().waitFor({ state: 'visible', timeout: 10000 });
        const expectedTitle = normalize(await page.locator('h1').first().innerText());
        if (!expectedTitle) continue;
        if (site === 'naukri' && nativeOnly) {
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
          if (cls.status !== 'native_apply_entry') continue;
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
          discovery_mode: 'page_inspected',
        });
      } catch {
        // Individual posting failure does not halt discovery.
      }
    }

    return {
      site,
      feed_url: feed,
      links_found: extractedCards.length,
      skipped_seen: skippedSeen,
      skipped_applied: skippedApplied,
      skipped_filtered: skippedFiltered,
      zero_reload_count: zeroReloadCount,
      jobs: resolved,
    };
  } finally {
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
}) {
  const execute = Boolean(command.execute);
  const limit = command.limit ?? 3;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw Error('Batch limit must be between 1 and 100');
  }
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  const rateGovernor = providedRateGovernor ?? new PortalRateGovernor({
    profile: command.paceProfile ?? ledger.rate_profile ?? 'balanced',
  });
  if (!providedRateGovernor && ledger.portal_rate_state && typeof rateGovernor.hydrateLearnedState === 'function') {
    rateGovernor.hydrateLearnedState(ledger.portal_rate_state);
  }

  const sites = Array.isArray(command.sites) && command.sites.length
    ? command.sites
    : ['hirist', 'cutshort', 'naukri'];

  const rawTargets = typeof command.targetsFile === 'string' && command.targetsFile.trim()
    ? JSON.parse(readFileSync(command.targetsFile, 'utf8'))
    : command.targets;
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
          const hcReport = await benchmark.measure('discover.hiringcafe', () => discoverHiringCafeJobs({
            context,
            page: hcPage,
            searchUrl: command.searchUrls?.hiringcafe,
            searchState: command.hiringCafeSearchState,
            ledgerPath,
            limit: hcBudget,
            tier1Only: true,
            persistAssistedQueue: true,
          }), { category: 'setup' });
          discoveryReports.push(hcReport);
          discoveredCount += hcReport.jobs.length;
          if (Array.isArray(hcReport.assisted_queue)) {
            assistedAtsQueue.push(...hcReport.assisted_queue);
          }
          for (const job of hcReport.jobs) {
            if (!targetsBySite.has(job.site)) targetsBySite.set(job.site, []);
            targetsBySite.get(job.site).push({
              site: job.site,
              jobUrl: job.url,
              expectedTitle: job.expectedTitle,
              source: 'hiringcafe',
              source_key: job.source_key ?? null,
            });
          }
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
        const report = await laneBenchmark.measure(`discover.${site}`, () => discoverPortalJobs({
          context,
          page: lanePage,
          site,
          searchUrl: command.searchUrls?.[site],
          ledgerPath,
          limit: siteLimit,
          verifyCardTitles: command.verifyCardTitles,
          fastDiscovery: command.fastDiscovery,
        }), { category: 'setup' });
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
          ...(command.useSpaOpportunities !== undefined ? { useSpaOpportunities: command.useSpaOpportunities } : {}),
          ...(command.fillPostApplyQuestionnaire !== undefined ? { fillPostApplyQuestionnaire: command.fillPostApplyQuestionnaire } : {}),
          ...(command.handoverPostApply !== undefined ? { handoverPostApply: command.handoverPostApply } : {}),
          ...(command.atsMode !== undefined ? { atsMode: command.atsMode } : {}),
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

  return {
    status: batchStatus,
    execute,
    parallel_portals: effectiveParallel,
    trim_trackers: effectiveTrimTrackers,
    low_memory_mode: lowMemoryMode,
    jobs_discovered: hasExplicitTargets ? targetsBySite.size && [...targetsBySite.values()].reduce((s, a) => s + a.length, 0) : discoveredCount,
    jobs_processed: results.length,
    jobs_submitted: submittedCount,
    jobs_ready: readyCount,
    jobs_draft_aborted: draftAbortedCount,
    jobs_unconfirmed: unconfirmedCount,
    jobs_blocked: blockedCount,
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
