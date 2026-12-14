import os from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runPlaybook } from './runtime/playbook_runner.mjs';
import * as axPrimitives from './runtime/ax_primitives.mjs';
import * as circuitBreaker from './runtime/circuit_breaker.mjs';
import { openAutoApplyStore } from './store.mjs';
import { classifyObservedPage } from './naukri.mjs';
import {
  TIER1_ATS_SITES,
  TIER2_ATS_SITES,
  canonicalJob,
  classifySiteAndUrl,
  getBlockedAttemptKeys,
  isAttemptKeyBlocked,
  recordPendingUnknownQuestions,
  recordRedirectLineage,
  recordSimplifyMetrics,
  upsertAssistedAtsQueueItems,
} from './pilot_guard.mjs';
import { PilotBenchmark } from './pilot_benchmark.mjs';
import { attachSafeTrackerTrimming, normalize } from './pilot_adapters/_shared.mjs';
import { buildHiringCafeSearchUrl, discoverHiringCafeJobs } from './pilot_adapters/hiringcafe.mjs';
import { discoverOpeningsFirstJobs, loadExternalTargetsFile } from './pilot_adapters/openingsfirst.mjs';
import { matchesJobFilters } from './form_answers.mjs';
import { PortalRateGovernor } from './rate_governor.mjs';

export const FRESHNESS_WINDOWS = Object.freeze([
  { id: '24h', maxDays: 1 },
  { id: '3d', maxDays: 3 },
  { id: '7d', maxDays: 7 },
  { id: '15d', maxDays: 15 },
]);

export function computeSafeConcurrency({
  totalMemBytes = os.totalmem(),
  requestedConcurrency = null,
  lowMemory = false,
} = {}) {
  const totalMemGb = Math.round((Number(totalMemBytes) / (1024 ** 3)) * 100) / 100;
  if (lowMemory === true || totalMemBytes <= 8.5 * (1024 ** 3)) {
    return {
      maxConcurrentPages: 1,
      sequential: true,
      profile: 'low_memory_8gb',
      totalMemGb,
    };
  }
  const req = requestedConcurrency == null ? null : Math.max(1, Math.floor(Number(requestedConcurrency) || 1));
  if (totalMemBytes <= 12.5 * (1024 ** 3)) {
    const maxConcurrentPages = Math.min(req ?? 2, 2);
    return {
      maxConcurrentPages,
      sequential: maxConcurrentPages === 1,
      profile: 'medium_memory_12gb',
      totalMemGb,
    };
  }
  const maxConcurrentPages = Math.min(req ?? 3, 4);
  return {
    maxConcurrentPages,
    sequential: maxConcurrentPages === 1,
    profile: 'standard_memory',
    totalMemGb,
  };
}

export function createConcurrencyLimiter(maxConcurrent = 1) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrent) || 1));
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || queue.length === 0) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return function runWithLimit(fn) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
  };
}

function classifyAgeDaysWindow(ageDays) {
  if (ageDays == null || !Number.isFinite(ageDays) || ageDays < 0) return 'unknown';
  if (ageDays <= 1) return '24h';
  if (ageDays <= 3) return '3d';
  if (ageDays <= 7) return '7d';
  if (ageDays <= 15) return '15d';
  return '>15d';
}

export function parsePostedAgeDays(rawText, { nowMs = Date.now() } = {}) {
  const raw = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return { ageDays: null, window: 'unknown', raw: '' };
  const lower = raw.toLowerCase();

  if (/\b(just now|few seconds? ago|moments? ago|today|few hours? ago|hours? ago|mins? ago|minutes? ago)\b/i.test(lower)) {
    return { ageDays: 0, window: '24h', raw };
  }
  if (/\byesterday\b/i.test(lower)) {
    return { ageDays: 1, window: '24h', raw };
  }

  let match = lower.match(/\b(\d+)\s*(?:hr|hrs|hour|hours|h|min|mins|minute|minutes|m)\s*(?:ago)?\b/i);
  if (match && /\bago\b/i.test(lower)) {
    const num = Number(match[1]);
    const isHour = /h/i.test(match[0]);
    const ageDays = isHour ? Math.round((num / 24) * 100) / 100 : 0;
    return { ageDays, window: classifyAgeDaysWindow(ageDays), raw };
  }

  match = lower.match(/\b(\d+)\+?\s*(?:d|day|days)\s*(?:ago)?\b/i);
  if (match) {
    const ageDays = Number(match[1]);
    return { ageDays, window: classifyAgeDaysWindow(ageDays), raw };
  }

  match = lower.match(/\b(\d+)\+?\s*(?:w|wk|wks|week|weeks)\s*(?:ago)?\b/i);
  if (match) {
    const ageDays = Number(match[1]) * 7;
    return { ageDays, window: classifyAgeDaysWindow(ageDays), raw };
  }

  match = lower.match(/\b(\d+)\+?\s*(?:mo|mos|month|months)\s*(?:ago)?\b/i);
  if (match) {
    const ageDays = Number(match[1]) * 30;
    return { ageDays, window: classifyAgeDaysWindow(ageDays), raw };
  }

  const isoMatch = raw.match(/\b(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?)\b/);
  if (isoMatch) {
    const parsedMs = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsedMs)) {
      const ageDays = Math.max(0, Math.round(((nowMs - parsedMs) / 86_400_000) * 100) / 100);
      return { ageDays, window: classifyAgeDaysWindow(ageDays), raw };
    }
  }

  return { ageDays: null, window: 'unknown', raw };
}

export function groupAndDedupeByFreshness(jobs = [], { windows = FRESHNESS_WINDOWS, maxWindowDays = 15 } = {}) {
  const grouped = {};
  for (const w of windows) grouped[w.id] = [];
  grouped.unknown = [];

  const seenKeys = new Set();
  const seenSignatures = new Set();
  let duplicatesRemoved = 0;

  for (const job of jobs) {
    if (!job || typeof job !== 'object') continue;
    const key = job.key ? String(job.key).trim() : '';
    const companyNorm = normalize(job.company || '').toLowerCase();
    const titleNorm = normalize(job.expectedTitle || job.title || '').toLowerCase();
    const sig = companyNorm && titleNorm ? `${companyNorm}::${titleNorm}` : '';

    if ((key && seenKeys.has(key)) || (sig && seenSignatures.has(sig))) {
      duplicatesRemoved += 1;
      continue;
    }
    if (key) seenKeys.add(key);
    if (sig) seenSignatures.add(sig);

    const parsed = job.freshness_window
      ? { ageDays: job.posted_age_days ?? null, window: job.freshness_window }
      : parsePostedAgeDays(job.posted_at_raw || '');

    if (parsed.ageDays != null && parsed.ageDays > maxWindowDays) {
      continue;
    }
    const bucket = grouped[parsed.window] ? parsed.window : 'unknown';
    grouped[bucket].push(job);
  }

  const ordered = [];
  const counts = {};
  for (const w of windows) {
    counts[w.id] = grouped[w.id].length;
    ordered.push(...grouped[w.id]);
  }
  counts.unknown = grouped.unknown.length;
  ordered.push(...grouped.unknown);

  return {
    ordered,
    grouped,
    counts,
    duplicates_removed: duplicatesRemoved,
  };
}

export const discoveryConfigs = {
  hirist: {
    feedUrl: 'https://www.hirist.com/jobfeed',
    linkSelector: 'a[href*="/j/"]',
  },
  cutshort: {
    feedUrl: 'https://cutshort.io/profile/all-jobs',
    linkSelector: 'a[href*="/job/"], a[href*="/jobs/"]',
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
  hirist: () => import('./pilot_adapters/hirist.mjs'),
  cutshort: () => import('./pilot_adapters/cutshort.mjs'),
  naukri: () => import('./pilot_adapters/naukri.mjs'),
  instahyre: () => import('./pilot_adapters/instahyre.mjs'),
  greenhouse: () => import('./pilot_adapters/greenhouse.mjs'),
  lever: () => import('./pilot_adapters/lever.mjs'),
  ashby: () => import('./pilot_adapters/ashby.mjs'),
  workday: () => import('./pilot_adapters/workday.mjs'),
};

async function loadExternalPortalRunner(adapterLoaders = null) {
  if (typeof adapterLoaders?.externalPortal === 'function') {
    return adapterLoaders.externalPortal;
  }
  if (typeof adapterLoaders?.company_portal === 'function') {
    const mod = await adapterLoaders.company_portal();
    return typeof mod === 'function' ? mod : (mod?.runExternalPortalAutofill ?? mod?.run ?? null);
  }
  try {
    const mod = await import('./pilot_adapters/_ats_engine.mjs');
    if (typeof mod?.runExternalPortalAutofill === 'function') {
      return mod.runExternalPortalAutofill;
    }
  } catch {
    // Graceful fallback if _ats_engine does not yet export runExternalPortalAutofill.
  }
  return null;
}

async function resolveAdapterModule(site, adapterLoaders = null) {
  if (adapterLoaders && typeof adapterLoaders[site] === 'function') {
    return adapterLoaders[site]();
  }
  if (typeof adapters[site] === 'function') {
    return adapters[site]();
  }
  return null;
}

function stripNonSerializableHandles(value) {
  if (!value || typeof value !== 'object') return value;
  const out = { ...value };
  delete out.targetPage;
  delete out.page;
  delete out.context;
  delete out.cdpBridge;
  return out;
}

function isTier2OrGenericSite(site) {
  const s = String(site || '').trim().toLowerCase();
  return s === 'company_portal' || s === 'custom' || TIER2_ATS_SITES.has(s);
}

function sanitizeUrlForTelemetry(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? '').trim());
    return `${u.origin}${u.pathname}`;
  } catch {
    return '';
  }
}

function registerAllowedHostOnBridge(cdpBridge, rawUrl, { allowLoopback = false } = {}) {
  if (!cdpBridge || typeof cdpBridge.addAllowedHost !== 'function') return;
  try {
    const parsed = new URL(String(rawUrl ?? '').trim());
    const host = parsed.hostname.toLowerCase();
    const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
    if (parsed.protocol === 'https:' || (allowLoopback && isLoopback)) {
      cdpBridge.addAllowedHost(host);
    }
  } catch {
    // Ignore invalid URLs.
  }
}

export function shouldUseV2Engine(site, command = {}) {
  if (!command || typeof command !== 'object') return false;
  if (command.engine === 'v2') return true;
  return Array.isArray(command.v2Sites) && command.v2Sites.includes(site);
}

/**
 * Execute a single application target through the unified AutoApply orchestration pipeline:
 * - Auto-detects site & job type when omitted
 * - Enables Simplify-first by default (override via `simplifyFirst: false`)
 * - Chains Naukri/portal external company-portal redirects seamlessly to Tier-1 ATS or Tier-2/generic draft handler
 * - Strictly enforces draft-only on Tier-2 ATS & generic company portals, and opt-in Workday account creation
 * - Records full PII-free redirect lineage, Simplify vs AutoApply metrics, and unknown questions in pilot-ledger.json
 */
export async function executeUnifiedTarget({
  context,
  page = null,
  ledgerPath,
  capture,
  benchmark = new PilotBenchmark(),
  command = {},
  requestHandover,
  rateGovernor = null,
  cdpBridge = null,
  adapterLoaders = null,
  onQueueHop = null,
} = {}) {
  const allowLoopback = Boolean(command.allowLoopback || command.allowLoopbackTargets);
  const rawUrl = String(command.jobUrl ?? command.url ?? '').trim();
  const inferred = rawUrl
    ? classifySiteAndUrl(rawUrl, { allowLoopback })
    : null;
  const requestedSite = String(command.site ?? '').trim().toLowerCase();
  const site = requestedSite && requestedSite !== 'auto'
    ? requestedSite
    : (inferred?.site || '');
  if (!site) throw Error('Target site or valid jobUrl is required');

  const simplifyFirst = command.simplifyFirst !== false;
  const allowAccountCreation = Boolean(command.allowAccountCreation);
  const execute = Boolean(command.execute);
  const tier2OrGeneric = isTier2OrGenericSite(site);

  if (rawUrl) {
    registerAllowedHostOnBridge(cdpBridge, rawUrl, { allowLoopback });
  }

  if (shouldUseV2Engine(site, command)) {
    let activePage = page;
    let openedPage = false;
    let activeStore = command.store ?? null;
    let openedStore = false;
    try {
      if (!activePage && context && typeof context.newPage === 'function') {
        activePage = await context.newPage();
        openedPage = true;
      }
      if (activePage && rawUrl && typeof activePage.goto === 'function') {
        const currentUrl = typeof activePage.url === 'function' ? activePage.url() : '';
        if (currentUrl !== rawUrl) {
          await activePage.goto(rawUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        }
      }
      if (!activeStore && ledgerPath) {
        const dbPath = join(dirname(ledgerPath), 'autoapply.db');
        if (existsSync(dbPath)) {
          activeStore = openAutoApplyStore(dbPath);
          openedStore = true;
        }
      }
      const ledger = ledgerPath && existsSync(ledgerPath)
        ? JSON.parse(readFileSync(ledgerPath, 'utf8'))
        : null;
      const playbookResult = await runPlaybook({
        page: activePage,
        context,
        site,
        job: {
          key: command.sourceKey || inferred?.canonicalKey || rawUrl,
          url: rawUrl,
          title: command.expectedTitle || '',
          id: command.jobId,
        },
        ledger,
        store: activeStore,
        command: {
          ...command,
          site,
          execute,
          simplifyFirst,
          allowAccountCreation,
          allowLoopback,
        },
        axPrimitives,
        circuitBreaker,
        requestHandover,
      });
      return {
        ...playbookResult,
        engine: 'v2',
        site: playbookResult.site || site,
        status: playbookResult.status || 'unknown',
        simplify: playbookResult.simplify ?? { filledCount: playbookResult.simplify_filled ?? 0 },
        autoapply: playbookResult.autoapply ?? {
          filledCount: playbookResult.autoapply_filled ?? 0,
          unknownQuestions: playbookResult.unknown_questions ?? [],
        },
        crystallization_event: playbookResult.crystallization_event ?? {
          site: playbookResult.site || site,
          tier_used: playbookResult.tier ?? null,
          simplify_filled: playbookResult.simplify_filled ?? 0,
          autoapply_filled: playbookResult.autoapply_filled ?? 0,
          demoted: playbookResult.demoted ? 1 : 0,
        },
      };
    } finally {
      if (openedPage && activePage && typeof activePage.close === 'function') {
        await activePage.close().catch(() => null);
      }
      if (openedStore && activeStore && typeof activeStore.close === 'function') {
        activeStore.close();
      }
    }
  }

  // Direct Tier-2 ATS or generic company portal -> strictly draft/assisted-only, never autonomous submit.
  // Forward `execute` so `runExternalPortalAutofill` runs Simplify-first + AutoApply draft pre-fill when execute=true
  // (it has zero submit click path and always returns submitted: false).
  if (tier2OrGeneric) {
    const runner = await loadExternalPortalRunner(adapterLoaders);
    const effectiveCommand = {
      ...command,
      site,
      ats: command.ats || site,
      portalType: command.portalType || inferred?.portalType || (TIER2_ATS_SITES.has(site) ? 'tier2_ats' : 'company_portal'),
      jobUrl: rawUrl,
      execute,
      atsMode: 'draft',
      simplifyFirst,
      allowAccountCreation: false,
      allowLoopback,
      allowLoopbackTargets: allowLoopback,
    };

    let outcome;
    if (runner) {
      outcome = await runner({
        context,
        page,
        ledgerPath,
        capture,
        benchmark,
        command: effectiveCommand,
        requestHandover: command.nonBlockingAssisted === true ? undefined : requestHandover,
        rateGovernor,
      });
    } else {
      outcome = {
        status: 'assisted_queue',
        site,
        portal_type: effectiveCommand.portalType,
        autonomous_submit_allowed: false,
        submitted: false,
        reason: 'external_portal_draft_queued',
      };
    }

    const cleanOutcome = stripNonSerializableHandles(outcome);
    if (ledgerPath && rawUrl) {
      try {
        upsertAssistedAtsQueueItems(ledgerPath, [{
          key: command.sourceKey || inferred?.canonicalKey || `${site}:${sanitizeUrlForTelemetry(rawUrl)}`,
          source: command.source || 'direct',
          source_site: command.sourceSite || null,
          source_key: command.sourceKey || null,
          source_url: command.sourceUrl || null,
          portal_type: effectiveCommand.portalType,
          ats: site,
          title: command.expectedTitle || '',
          company: command.company || '',
          location: command.location || '',
          apply_url: rawUrl,
          reason: cleanOutcome?.reason || 'tier2_or_company_portal_draft_only',
          simplify_summary: cleanOutcome?.simplify
            ? {
              detected: Boolean(cleanOutcome.simplify.detected),
              filledCount: Number(cleanOutcome.simplify.filledCount) || 0,
              autoapplyFilledCount: Number(cleanOutcome.autoapply?.filledCount) || 0,
              status: cleanOutcome.simplify.status || 'unknown',
            }
            : undefined,
        }]);
      } catch {
        // Non-fatal telemetry/queue persistence failure.
      }
      try {
        recordSimplifyMetrics(ledgerPath, {
          site,
          simplify: cleanOutcome?.simplify,
          autoapply: cleanOutcome?.autoapply,
        });
      } catch {}
      if (Array.isArray(cleanOutcome?.autoapply?.unknownQuestions) && cleanOutcome.autoapply.unknownQuestions.length > 0) {
        try {
          recordPendingUnknownQuestions(ledgerPath, cleanOutcome.autoapply.unknownQuestions, {
            site,
            jobKey: inferred?.canonicalKey ?? null,
            jobTitle: command.expectedTitle || '',
          });
        } catch {}
      }
    }

    return {
      ...cleanOutcome,
      site,
      portal_type: effectiveCommand.portalType,
      autonomous_submit_allowed: false,
      submitted: false,
    };
  }

  // Standard Indian portal or Tier-1 ATS adapter
  const adapter = await resolveAdapterModule(site, adapterLoaders);
  if (!adapter || typeof adapter.run !== 'function') {
    throw Error(`Unsupported adapter site: ${site}`);
  }

  const adapterCommand = {
    ...command,
    site,
    execute,
    simplifyFirst,
    allowAccountCreation,
    ...(allowLoopback ? { allowLoopback: true, allowLoopbackTargets: true } : {}),
    ...(TIER1_ATS_SITES.has(site) && command.atsMode === undefined ? { atsMode: 'draft' } : {}),
  };

  const effectiveRequestHandover = (site === 'workday' && command.nonBlockingAssisted === true)
    ? undefined
    : requestHandover;

  const initialOutcome = await adapter.run({
    context,
    page,
    ledgerPath,
    capture,
    benchmark,
    command: adapterCommand,
    requestHandover: effectiveRequestHandover,
    rateGovernor,
  });

  if (site === 'workday' && command.nonBlockingAssisted === true &&
      ['blocked', 'draft_aborted', 'paused', 'auth_required'].includes(initialOutcome?.status)) {
    const queueKey = command.sourceKey || inferred?.canonicalKey || `workday:${sanitizeUrlForTelemetry(rawUrl)}`;
    if (ledgerPath && rawUrl) {
      try {
        upsertAssistedAtsQueueItems(ledgerPath, [{
          key: queueKey,
          source: command.source || 'direct',
          source_site: command.sourceSite || null,
          source_key: command.sourceKey || null,
          source_url: command.sourceUrl || null,
          portal_type: 'tier1_ats',
          ats: 'workday',
          title: command.expectedTitle || '',
          company: command.company || '',
          location: command.location || '',
          apply_url: rawUrl,
          reason: initialOutcome?.reason || 'workday_signin_wall_non_blocking',
          status: 'manual_apply_recommended',
        }]);
      } catch {}
    }
    return stripNonSerializableHandles({
      ...initialOutcome,
      status: 'assisted_queue',
      site: 'workday',
      autonomous_submit_allowed: false,
      submitted: false,
      reason: initialOutcome?.reason || 'workday_signin_wall_non_blocking',
    });
  }

  // Handle seamless portal -> external company portal chaining!
  if (initialOutcome?.status === 'external_company_portal' && initialOutcome.targetUrl) {
    const sourceSite = initialOutcome.sourceSite || site;
    const sourceKey = initialOutcome.sourceKey || initialOutcome.job?.key || command.sourceKey || inferred?.canonicalKey || null;
    const sourceUrl = initialOutcome.sourceUrl || rawUrl;
    const targetUrl = String(initialOutcome.targetUrl).trim();
    const expectedTitle = initialOutcome.expectedTitle || command.expectedTitle || '';
    const company = initialOutcome.company || command.company || '';
    const location = initialOutcome.location || command.location || '';
    const popupOpened = Boolean(initialOutcome.popupOpened);
    const targetPage = initialOutcome.targetPage ?? null;

    const dest = initialOutcome.destination && initialOutcome.destination.ats
      ? initialOutcome.destination
      : classifySiteAndUrl(targetUrl, { allowLoopback });
    const destSite = String(initialOutcome.atsSite || dest.ats || dest.site || 'company_portal').toLowerCase();
    const destPortalType = String(
      initialOutcome.portalType || dest.portalType || dest.category || (TIER1_ATS_SITES.has(destSite) ? 'tier1_ats' : (TIER2_ATS_SITES.has(destSite) ? 'tier2_ats' : 'company_portal')),
    );
    const destCanonicalKey = dest.canonicalKey || null;
    const destUrl = dest.canonicalUrl || dest.applyUrl || targetUrl;
    const isTier1Eligible = TIER1_ATS_SITES.has(destSite) && dest.tier === 1 && dest.autoSubmitAllowed !== false;

    registerAllowedHostOnBridge(cdpBridge, destUrl, { allowLoopback });

    let downstreamOutcome = null;
    try {
      // Check ledger dedupe by sourceKey or destCanonicalKey before downstream execution
      let ledger = null;
      try {
        if (ledgerPath) ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      } catch {}
      if (execute && ledger && ((sourceKey && isAttemptKeyBlocked(ledger, sourceKey)) || (destCanonicalKey && isAttemptKeyBlocked(ledger, destCanonicalKey)))) {
        throw Error(`External target already attempted or blocked in ledger (${sourceKey || destCanonicalKey})`);
      }

      const downstreamPage = targetPage ?? page;
      const useCurrentPage = Boolean(targetPage);

      if (isTier1Eligible) {
        const tier1Adapter = await resolveAdapterModule(destSite, adapterLoaders);
        if (!tier1Adapter || typeof tier1Adapter.run !== 'function') {
          throw Error(`Missing Tier-1 ATS adapter for ${destSite}`);
        }
        const tier1BatchLimit = ledger?.playwright_batch?.limits?.[destSite];
        const tier1ExecuteAuthorized = Boolean(
          execute &&
          command.batchId &&
          ledger?.playwright_batch?.id === command.batchId &&
          Number.isInteger(tier1BatchLimit) &&
          tier1BatchLimit > 0 &&
          !ledger?.playwright_batch?.deferred?.includes(destSite),
        );
        const tier1Command = {
          ...command,
          op: 'run',
          site: destSite,
          jobUrl: destUrl,
          expectedTitle,
          sourceKey: sourceKey ?? undefined,
          execute: tier1ExecuteAuthorized,
          atsMode: command.atsMode ?? 'draft',
          simplifyFirst,
          allowAccountCreation,
          ...(allowLoopback ? { allowLoopback: true, allowLoopbackTargets: true } : {}),
          useCurrentPage,
        };
        downstreamOutcome = await tier1Adapter.run({
          context,
          page: downstreamPage,
          ledgerPath,
          capture,
          benchmark,
          command: tier1Command,
          requestHandover: (destSite === 'workday' && command.nonBlockingAssisted === true)
            ? undefined
            : requestHandover,
          rateGovernor,
        });
      } else {
        const externalRunner = await loadExternalPortalRunner(adapterLoaders);
        const extCommand = {
          ...command,
          op: 'run',
          site: destSite,
          ats: destSite,
          portalType: destPortalType,
          jobUrl: destUrl,
          expectedTitle,
          sourceSite,
          sourceKey: sourceKey ?? undefined,
          sourceUrl,
          execute,
          atsMode: 'draft',
          simplifyFirst,
          allowAccountCreation: false,
          ...(allowLoopback ? { allowLoopback: true, allowLoopbackTargets: true } : {}),
          useCurrentPage,
        };
        if (externalRunner) {
          downstreamOutcome = await externalRunner({
            context,
            page: downstreamPage,
            ledgerPath,
            capture,
            benchmark,
            command: extCommand,
            requestHandover: command.nonBlockingAssisted === true ? undefined : requestHandover,
            rateGovernor,
          });
        } else {
          downstreamOutcome = {
            status: 'assisted_queue',
            site: destSite,
            portal_type: destPortalType,
            autonomous_submit_allowed: false,
            submitted: false,
            reason: dest.reason || 'tier2_or_company_portal_draft_only',
          };
        }

        // Always persist Tier-2 / generic external redirects into assisted_ats_queue with full Naukri lineage
        if (ledgerPath) {
          try {
            upsertAssistedAtsQueueItems(ledgerPath, [{
              key: destCanonicalKey || `${destSite}:${sanitizeUrlForTelemetry(destUrl)}`,
              source: sourceSite,
              source_site: sourceSite,
              source_key: sourceKey,
              source_url: sanitizeUrlForTelemetry(sourceUrl),
              portal_type: destPortalType,
              ats: destSite,
              title: expectedTitle,
              company,
              location,
              apply_url: destUrl,
              reason: dest.reason || `redirected_from_${sourceSite}`,
              simplify_summary: downstreamOutcome?.simplify
                ? {
                  detected: Boolean(downstreamOutcome.simplify.detected),
                  filledCount: Number(downstreamOutcome.simplify.filledCount) || 0,
                  autoapplyFilledCount: Number(downstreamOutcome.autoapply?.filledCount) || 0,
                  status: downstreamOutcome.simplify.status || 'unknown',
                }
                : undefined,
            }]);
          } catch {}
        }
      }
    } finally {
      if (popupOpened && targetPage && targetPage !== page && !command.keepExternalTabOpen) {
        await targetPage.close().catch(() => null);
      }
    }

    const cleanDownstream = stripNonSerializableHandles(downstreamOutcome || {});
    const finalStatus = cleanDownstream.status || 'assisted_queue';

    if (ledgerPath) {
      try {
        recordRedirectLineage(ledgerPath, {
          sourceSite,
          sourceKey,
          sourceUrl,
          targetSite: destSite,
          targetKey: destCanonicalKey,
          targetUrl: destUrl,
          portalType: destPortalType,
          expectedTitle,
          company,
          status: finalStatus,
          attemptId: cleanDownstream.attemptId ?? null,
          simplify: cleanDownstream.simplify ?? null,
          autoapply: cleanDownstream.autoapply ?? null,
        });
      } catch {}
      if (Array.isArray(cleanDownstream.autoapply?.unknownQuestions) && cleanDownstream.autoapply.unknownQuestions.length > 0) {
        try {
          recordPendingUnknownQuestions(ledgerPath, cleanDownstream.autoapply.unknownQuestions, {
            site: destSite,
            jobKey: destCanonicalKey || sourceKey,
            jobTitle: expectedTitle,
          });
        } catch {}
      }
    }

    if (typeof onQueueHop === 'function' && sourceKey) {
      try {
        onQueueHop({
          sourceKey,
          targetUrl: sanitizeUrlForTelemetry(destUrl),
          targetSite: destSite,
          targetKey: destCanonicalKey,
          portalType: destPortalType,
          status: finalStatus,
          simplifyFilled: cleanDownstream.simplify?.filledCount ?? null,
          autoapplyFilled: cleanDownstream.autoapply?.filledCount ?? null,
        });
      } catch {}
    }

    return {
      ...cleanDownstream,
      status: finalStatus,
      chained_external_portal: true,
      source_site: sourceSite,
      source_key: sourceKey,
      source_url: sanitizeUrlForTelemetry(sourceUrl),
      target_site: destSite,
      target_key: destCanonicalKey,
      target_url: sanitizeUrlForTelemetry(destUrl),
      portal_type: destPortalType,
      popup_opened: popupOpened,
      autonomous_submit_allowed: isTier1Eligible,
    };
  }

  const cleanInitial = stripNonSerializableHandles(initialOutcome || {});
  if (ledgerPath) {
    if (cleanInitial.simplify || cleanInitial.autoapply) {
      try {
        recordSimplifyMetrics(ledgerPath, {
          site,
          simplify: cleanInitial.simplify ?? null,
          autoapply: cleanInitial.autoapply ?? null,
        });
      } catch {}
    }
    if (Array.isArray(cleanInitial.autoapply?.unknownQuestions) && cleanInitial.autoapply.unknownQuestions.length > 0) {
      try {
        recordPendingUnknownQuestions(ledgerPath, cleanInitial.autoapply.unknownQuestions, {
          site,
          jobKey: inferred?.canonicalKey ?? command.sourceKey ?? null,
          jobTitle: command.expectedTitle || '',
        });
      } catch {}
    }
  }
  return cleanInitial;
}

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

  if (site === 'cutshort') {
    const q = String(query ?? '').trim();
    const loc = String(location ?? '').trim();
    const qSlug = slugify(q);
    const locSlug = slugify(loc);
    if (q && loc && qSlug && locSlug) {
      return `https://cutshort.io/jobs/${qSlug}-jobs-in-${locSlug}`;
    }
    if (q && qSlug) {
      return `https://cutshort.io/jobs/${qSlug}-jobs`;
    }
    if (loc && locSlug) {
      return `https://cutshort.io/jobs/jobs-in-${locSlug}`;
    }
    return ledger?.discovery?.cutshort?.feed_url || config.feedUrl;
  }

  if (site === 'hirist') {
    const q = String(query ?? '').trim();
    const loc = String(location ?? '').trim();
    const jobFilters = ledger?.job_filters || ledger?.candidate_facts?.job_filters || {};
    const minExp = jobFilters.min_job_max_exp_years ?? '';
    const maxExp = jobFilters.max_job_min_exp_years ?? '';
    const qSlug = slugify(q).replace(/-jobs$/i, '');
    if (qSlug) {
      return `https://www.hirist.com/search/${qSlug}-jobs?loc=${encodeURIComponent(loc)}&minexp=${encodeURIComponent(String(minExp))}&maxexp=${encodeURIComponent(String(maxExp))}&posting=&category=&searchType=&method=`;
    }
    if (loc) {
      return `https://www.hirist.com/search?loc=${encodeURIComponent(loc)}`;
    }
    return ledger?.discovery?.hirist?.feed_url || config.feedUrl;
  }

  return ledger?.discovery?.[site]?.feed_url || config.feedUrl;
}

function seenKeysFromLedger(ledger) {
  if (!ledger) return new Set();
  const seen = getBlockedAttemptKeys(ledger);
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
  queries,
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
  freshnessWindows = false,
  boards = null,
  boardsFile = null,
  fetcher = undefined,
  concurrency = 4,
} = {}) {
  if (site === 'ats_boards') {
    const { discoverAtsBoardJobs } = await import('./pilot_adapters/ats_boards.mjs');
    return discoverAtsBoardJobs({
      boards,
      boardsFile,
      query,
      queries,
      location,
      locations,
      freshnessWindows: freshnessWindows !== false,
      ledgerPath,
      limit,
      ...(fetcher ? { fetcher } : {}),
      concurrency,
    });
  }
  const config = discoveryConfigs[site];
  if (!config) throw Error(`Unsupported discovery site: ${site}`);
  if (site === 'hiringcafe') {
    const hcQueries = Array.isArray(queries) && queries.length > 0
      ? queries.map(q => String(q ?? '').trim()).filter(Boolean)
      : [String(query ?? '').trim()];
    // HiringCafe searchState.locations expects structured geo objects, not raw city strings.
    const hcLocations = Array.isArray(locations) && locations.every(l => l && typeof l === 'object')
      ? locations
      : (Array.isArray(location) ? location : null);
    const mergedJobs = [];
    const seenKeys = new Set();
    let lastReport = null;
    let totalLinksFound = 0;
    let totalObserved = 0;
    let totalSkippedSeen = 0;
    let totalSkippedFiltered = 0;
    let lastFinalUrl = '';
    let lastDiagnostic = null;
    const allObservedJson = [];
    for (const qItem of hcQueries) {
      if (mergedJobs.length >= limit) break;
      const rep = await discoverHiringCafeJobs({
        context,
        page: existingPage,
        searchUrl,
        searchState,
        query: qItem,
        locations: hcLocations,
        workplaceTypes,
        seniorityLevels,
        ledgerPath,
        limit: Math.min(25, limit - mergedJobs.length),
        tier1Only,
        persistAssistedQueue,
      });
      lastReport = rep;
      totalLinksFound += Number(rep?.links_found ?? 0);
      totalObserved += Number(rep?.total_observed ?? 0);
      totalSkippedSeen += Number(rep?.skipped_seen ?? 0);
      totalSkippedFiltered += Number(rep?.skipped_filtered ?? 0);
      if (rep?.final_url) lastFinalUrl = rep.final_url;
      if (rep?.diagnostic) lastDiagnostic = rep.diagnostic;
      if (Array.isArray(rep?.observed_json) && allObservedJson.length < 10) {
        allObservedJson.push(...rep.observed_json.slice(0, 10 - allObservedJson.length));
      }
      for (const job of (rep?.jobs ?? [])) {
        const k = job.key || job.jobUrl || job.url;
        if (k && !seenKeys.has(k)) {
          seenKeys.add(k);
          mergedJobs.push(job);
        }
      }
      if (searchUrl) break;
    }
    return {
      ...(lastReport || { site: 'hiringcafe' }),
      links_found: totalLinksFound,
      total_observed: totalObserved,
      skipped_seen: totalSkippedSeen,
      skipped_filtered: totalSkippedFiltered,
      ...(lastFinalUrl ? { final_url: lastFinalUrl } : {}),
      ...(lastDiagnostic ? { diagnostic: lastDiagnostic } : {}),
      ...(allObservedJson.length > 0 ? { observed_json: allObservedJson } : {}),
      jobs: mergedJobs.slice(0, limit),
    };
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
    const queryList = Array.isArray(queries) && queries.length > 0
      ? queries.map(q => String(q ?? '').trim()).filter(Boolean)
      : [query ?? null];
    const locationList = Array.isArray(locations) && locations.length > 0
      ? locations.map(l => String(l ?? '').trim()).filter(Boolean)
      : [location ?? null];
    const searchCombos = [];
    for (const q of queryList) {
      for (const loc of locationList) {
        searchCombos.push({ query: q, location: loc });
      }
    }

    const resolved = [];
    let totalLinksFound = 0;
    let skippedSeen = 0;
    let skippedApplied = 0;
    let skippedFiltered = 0;
    let zeroReloadCount = 0;
    let lastFeedUrl = null;
    let lastFinalUrl = null;
    let lastPageSignature = null;
    const companyCounts = new Map();
    const maxPerCompany = Number.isInteger(jobFilters.max_per_company_per_batch) && jobFilters.max_per_company_per_batch > 0
      ? jobFilters.max_per_company_per_batch
      : null;

    const feedUrlsToScan = [];
    // Always include the portal's primary logged-in feed first for Hirist (/jobfeed) and Cutshort (/profile/all-jobs),
    // which return live personalized postings reliably even when SEO search routes hang or return 0 cards.
    if (!searchUrl && (site === 'hirist' || site === 'cutshort')) {
      feedUrlsToScan.push(ledger?.discovery?.[site]?.feed_url || config.feedUrl);
    }
    if (site === 'hirist' && !searchUrl) {
      // /jobfeed (+ page 2) is fast; user queries and /search/<slug>-jobs?... routes are used instead of broken /k/...-jobs.html.
      try {
        const p2 = new URL(ledger?.discovery?.hirist?.feed_url || config.feedUrl);
        p2.searchParams.set('page', '2');
        const p2Str = p2.toString();
        if (!feedUrlsToScan.includes(p2Str)) feedUrlsToScan.push(p2Str);
      } catch {}
      if (Array.isArray(queries) && queries.length > 0) {
        for (const q of queries) {
          const qUrl = buildDiscoveryFeedUrl('hirist', { query: q, ledger });
          if (!feedUrlsToScan.includes(qUrl)) feedUrlsToScan.push(qUrl);
        }
        const minExp = jobFilters.min_job_max_exp_years ?? '';
        const maxExp = jobFilters.max_job_min_exp_years ?? '';
        const hiristSearchSlugs = [
          'sdet',
          'playwright',
          'qa-automation',
          'automation-testing',
          'qa-lead',
          'qa-manager',
          'test-architect',
          'selenium',
          'cypress',
          'api-testing',
          'performance-testing',
          'quality-engineering',
          'qa-architect',
          'test-lead',
          'appium',
          'rest-assured',
        ];
        const extraHiristFeeds = [
          ...hiristSearchSlugs.map(
            (slug) => `https://www.hirist.com/search/${slug}-jobs?loc=&minexp=${encodeURIComponent(String(minExp))}&maxexp=${encodeURIComponent(String(maxExp))}&posting=&category=&searchType=&method=`,
          ),
          'https://www.hirist.tech/c/qa-testing-jobs.html',
          'https://www.hirist.tech/c/automation-testing-jobs.html',
        ];
        for (const extra of extraHiristFeeds) {
          if (!feedUrlsToScan.includes(extra)) feedUrlsToScan.push(extra);
        }
      }
    } else if (site === 'instahyre' && !searchUrl) {
      feedUrlsToScan.push(
        'https://www.instahyre.com/candidate/opportunities/?matching=true',
        'https://www.instahyre.com/candidate/opportunities/',
      );
    } else {
      const effectiveCombos = site === 'cutshort' ? searchCombos.slice(0, 3) : searchCombos;
      for (const combo of effectiveCombos) {
        const baseFeed = buildDiscoveryFeedUrl(site, {
          searchUrl,
          query: combo.query,
          location: combo.location,
          ledger,
        });
        if (!feedUrlsToScan.includes(baseFeed)) feedUrlsToScan.push(baseFeed);
        if (site === 'naukri' && !searchUrl) {
          try {
            const p2 = new URL(baseFeed);
            p2.searchParams.set('page', '2');
            const p2Str = p2.toString();
            if (!feedUrlsToScan.includes(p2Str)) feedUrlsToScan.push(p2Str);
          } catch {}
        }
      }
      if (site === 'cutshort' && !searchUrl && Array.isArray(queries) && queries.length > 0) {
        const seniorCutshortFeeds = [
          'https://cutshort.io/profile/all-jobs',
          'https://cutshort.io/jobs/sdet-jobs',
          'https://cutshort.io/jobs/automation-testing-jobs',
          'https://cutshort.io/jobs/qa-automation-jobs',
          'https://cutshort.io/jobs/playwright-jobs',
          'https://cutshort.io/jobs/selenium-jobs',
          'https://cutshort.io/jobs/lead-qa-jobs',
          'https://cutshort.io/jobs/senior-sdet-jobs',
          'https://cutshort.io/jobs/qa-architect-jobs',
          'https://cutshort.io/jobs/qa-manager-jobs',
        ];
        for (const extra of seniorCutshortFeeds) {
          if (feedUrlsToScan.length >= 12) break;
          if (!feedUrlsToScan.includes(extra)) feedUrlsToScan.push(extra);
        }
      }
    }

    let consecutiveGotoFailures = 0;
    for (const feed of feedUrlsToScan) {
      if (resolved.length >= limit) break;
      lastFeedUrl = feed;
      try {
        await page.goto(feed, { waitUntil: 'domcontentloaded', timeout: 15000 });
        lastFinalUrl = page.url();
        consecutiveGotoFailures = 0;
      } catch {
        lastFinalUrl = page.url() || lastFinalUrl;
        consecutiveGotoFailures += 1;
        if (consecutiveGotoFailures >= 2) break;
        continue;
      }
      const maxPagesForFeed = site === 'instahyre' ? 3 : 1;
      for (let pageIdx = 0; pageIdx < maxPagesForFeed; pageIdx += 1) {
        if (resolved.length >= limit) break;
        if (pageIdx > 0) {
          if (!page.url().includes('/candidate/opportunities/')) break;
          const nextBtn = page.locator('button:has-text("Next"), a:has-text("Next"), .pagination button:has-text("Next"), .pagination a:has-text("Next")').first();
          const canNext = await nextBtn.isVisible().catch(() => false) && await nextBtn.isEnabled().catch(() => false);
          if (!canNext) break;
          await nextBtn.click().catch(() => null);
          await page.waitForTimeout(1200);
          lastFinalUrl = page.url();
        }
      const waitSel = site === 'instahyre'
        ? `${config.linkSelector}, .employer-block ul[id^="job-skills-"]`
        : config.linkSelector;
      await page.locator(waitSel).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => null);
      if (site === 'cutshort' || site === 'instahyre' || site === 'hirist') {
        for (let scrollStep = 0; scrollStep < 3; scrollStep += 1) {
          const prevCount = await page.locator(waitSel).count().catch(() => 0);
          await page.evaluate(() => window.scrollBy(0, 1600)).catch(() => null);
          await page.waitForFunction(
            ({ sel, prev }) => document.querySelectorAll(sel).length > prev,
            { sel: waitSel, prev: prevCount },
            { timeout: 1200 },
          ).catch(() => null);
        }
      }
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
        if (!m || !/(?:l\s*\/\s*yr|lpa|lacs?|lakhs?|\d\s*l\b)/i.test(m[0])) {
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
        const dateEl = card ? card.querySelector('time, [class*="date" i], [class*="time" i], [class*="ago" i], [class*="post" i]') : null;
        const postedAtRaw = norm(dateEl?.getAttribute?.('datetime') || dateEl?.innerText || '');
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

    const pageSig = extractedCards.map(c => c.rawHref).sort().join('|');
    if (lastPageSignature !== null && pageSig === lastPageSignature) {
      continue;
    }
    lastPageSignature = pageSig;
    totalLinksFound += extractedCards.length;
    const candidates = [];
    const scanCap = Math.max(limit * 4, 20);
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

    for (const candidate of candidates) {
      if (resolved.length >= limit) break;
      const usableTitle = Boolean(candidate.title && candidate.title.length >= 2);
      const canSkipGoto = !verifyCardTitles && usableTitle && (
        fastDiscovery === true ||
        (site === 'naukri' && nativeOnly
          ? (candidate.nativeApply || candidate.externalRedirect)
          : candidate.hasStructuredCard)
      );

      const parsedAge = parsePostedAgeDays(candidate.postedAtRaw || '');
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
          ...(candidate.externalRedirect ? { external_redirect: true, portal_type: 'external_redirect' } : {}),
          posted_at_raw: parsedAge.raw,
          posted_age_days: parsedAge.ageDays,
          freshness_window: parsedAge.window,
          discovery_mode: 'zero_reload',
        });
        continue;
      }

      try {
        await page.goto(candidate.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.locator('h1').first().waitFor({ state: 'visible', timeout: 10000 });
        const expectedTitle = normalize(await page.locator('h1').first().innerText());
        if (!expectedTitle) continue;
        let isExternalRedirect = Boolean(candidate.externalRedirect);
        if (site === 'naukri') {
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
          if (nativeOnly && cls.status !== 'native_apply_entry') continue;
          if (!nativeOnly && !['native_apply_entry', 'employer_redirect_entry'].includes(cls.status)) continue;
          if (cls.status === 'employer_redirect_entry') isExternalRedirect = true;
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
          ...(isExternalRedirect ? { external_redirect: true, portal_type: 'external_redirect' } : {}),
          posted_at_raw: parsedAge.raw,
          posted_age_days: parsedAge.ageDays,
          freshness_window: parsedAge.window,
          discovery_mode: 'page_inspected',
        });
      } catch {
        // Individual posting failure does not halt discovery.
      }
    }
      }
    }

    const finalUrl = lastFinalUrl || page.url() || lastFeedUrl || '';
    let diagnostic = null;
    if (/login|sign[-_]?in|otp/i.test(finalUrl)) {
      diagnostic = 'auth_gate_redirect';
    } else if (/verify_mobile_number|change_mobile_number/i.test(finalUrl)) {
      diagnostic = 'mobile_otp_gate';
    } else if (totalLinksFound === 0) {
      diagnostic = 'zero_cards_on_page';
    }

    const freshnessResult = freshnessWindows ? groupAndDedupeByFreshness(resolved) : null;
    const finalJobs = freshnessResult ? freshnessResult.ordered : resolved;

    return {
      site,
      feed_url: lastFeedUrl,
      final_url: finalUrl,
      ...(diagnostic ? { diagnostic } : {}),
      links_found: totalLinksFound,
      skipped_seen: skippedSeen,
      skipped_applied: skippedApplied,
      skipped_filtered: skippedFiltered,
      zero_reload_count: zeroReloadCount,
      ...(freshnessResult ? {
        freshness_grouped: freshnessResult.grouped,
        freshness_counts: freshnessResult.counts,
        duplicates_removed: freshnessResult.duplicates_removed,
      } : {}),
      jobs: finalJobs,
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
  cdpBridge = null,
  adapterLoaders = null,
}) {
  const execute = Boolean(command.execute);
  const simplifyFirst = command.simplifyFirst !== false;
  const allowExternalRedirect = command.allowExternalRedirect !== undefined
    ? Boolean(command.allowExternalRedirect)
    : Boolean(command.enableAts || command.enableExternalPortals);
  const allowAccountCreation = Boolean(command.allowAccountCreation);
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
    const batchAllowLoopback = Boolean(command.allowLoopback || command.allowLoopbackTargets);
    for (const rawTarget of rawTargets.slice(0, limit)) {
      const targetUrl = String(rawTarget.jobUrl ?? rawTarget.url ?? '').trim();
      let resolvedSite = String(rawTarget.site ?? '').trim().toLowerCase();
      if ((!resolvedSite || resolvedSite === 'auto') && targetUrl) {
        resolvedSite = classifySiteAndUrl(targetUrl, { allowLoopback: batchAllowLoopback }).site;
      }
      const normalizedTarget = {
        ...rawTarget,
        site: resolvedSite,
        jobUrl: targetUrl || rawTarget.jobUrl,
        expectedTitle: rawTarget.expectedTitle ?? rawTarget.title ?? '',
      };
      if (!targetsBySite.has(resolvedSite)) targetsBySite.set(resolvedSite, []);
      targetsBySite.get(resolvedSite).push(normalizedTarget);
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
  let assistedQueueCount = 0;
  let externalPortalHops = 0;
  let discoveredCount = 0;
  const simplifyTotals = {
    enabled: simplifyFirst,
    detected_runs: 0,
    triggered_runs: 0,
    simplify_filled_fields: 0,
    autoapply_filled_fields: 0,
    residual_fields: 0,
  };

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
          if (command.trimTrackers === true) await attachSafeTrackerTrimming(hcPage);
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

  // Optional OpeningsFirst discovery aggregator (routes Tier-1 ATS + Workday jobs)
  if (siteBudgets.has('openingsfirst')) {
    const ofBudget = siteBudgets.get('openingsfirst') ?? 5;
    siteBudgets.delete('openingsfirst');
    try {
      const ofPage = await context.newPage();
      try {
        if (command.trimTrackers === true) await attachSafeTrackerTrimming(ofPage);
        const ofReport = await benchmark.measure('discover.openingsfirst', () => discoverOpeningsFirstJobs({
          page: ofPage,
          searchUrl: command.searchUrls?.openingsfirst,
          query: command.openingsFirstQuery || command.query,
          location: command.openingsFirstLocation || command.location,
          ledgerPath,
          limit: ofBudget,
          enableAts: command.enableAts !== false,
          enabledAtsSites: command.enabledAtsSites,
          promoteWorkdayToAutomated: true,
          allowLoopback: command.allowLoopback === true,
          persistAssistedQueue: true,
        }), { category: 'setup' });
        discoveryReports.push({ site: 'openingsfirst', ...ofReport });
        if (Array.isArray(ofReport.assistedQueue)) assistedAtsQueue.push(...ofReport.assistedQueue);
        for (const job of ofReport.tier1Jobs ?? []) {
          discoveredCount += 1;
          const destSite = job.ats || job.site;
          if (!targetsBySite.has(destSite)) targetsBySite.set(destSite, []);
          targetsBySite.get(destSite).push({
            site: destSite,
            jobUrl: job.applyUrl || job.url,
            expectedTitle: job.title || job.expectedTitle || '',
            source: 'openingsfirst',
            source_key: job.key ?? job.source_key ?? null,
          });
        }
      } finally {
        await ofPage.close().catch(() => null);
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
    }
  }

  // Optional external targets file (.json / .jsonl) ingestion (OpeningsFirst / MCP exports)
  if (command.targetsFile) {
    const extReport = loadExternalTargetsFile(command.targetsFile, {
      ledgerPath,
      enableAts: command.enableAts !== false,
      enabledAtsSites: command.enabledAtsSites,
      promoteWorkdayToAutomated: true,
      persistAssistedQueue: true,
    });
    discoveryReports.push({ site: 'targets_file', ...extReport });
    if (Array.isArray(extReport.assistedQueue)) assistedAtsQueue.push(...extReport.assistedQueue);
    for (const job of extReport.tier1Jobs ?? []) {
      discoveredCount += 1;
      const destSite = job.ats || job.site;
      if (!targetsBySite.has(destSite)) targetsBySite.set(destSite, []);
      targetsBySite.get(destSite).push({
        site: destSite,
        jobUrl: job.applyUrl || job.url,
        expectedTitle: job.title || job.expectedTitle || '',
        source: 'targets_file',
        source_key: job.key ?? job.source_key ?? null,
      });
    }
  }

  const effectiveActiveSites = [...new Set([...targetsBySite.keys(), ...siteBudgets.keys()])];
  const concurrency = computeSafeConcurrency({
    requestedConcurrency: command.maxConcurrentPages ?? command.concurrency ?? null,
    lowMemory: Boolean(command.lowMemory),
  });
  const effectiveParallel = !concurrency.sequential && command.parallelPortals !== false && effectiveActiveSites.length > 1;
  const limiter = createConcurrencyLimiter(concurrency.maxConcurrentPages);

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
      if (command.trimTrackers === true) {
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
          nativeOnly: command.nativeOnly !== undefined ? Boolean(command.nativeOnly) : !allowExternalRedirect,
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
          pilotDir: dirname(resolve(ledgerPath)),
          tailorResume: command.tailorResume !== false,
          ...(command.resumeProfilePath ? { resumeProfilePath: command.resumeProfilePath } : {}),
          ...(command.resumeProfile ? { resumeProfile: command.resumeProfile } : {}),
          ...(item.description || item.bodySnippet || item.jdText
            ? { jobDescription: item.description ?? item.bodySnippet ?? item.jdText }
            : {}),
          allowIncompleteOnboarding: command.allowIncompleteOnboarding,
          allowMixedProfile: command.allowMixedProfile,
          skipDashboardResumeUpload: command.skipDashboardResumeUpload,
          forceResumeUpload: command.forceResumeUpload,
          forceProfileCheck: command.forceProfileCheck,
          trimTrackers: command.trimTrackers,
          deferHistoryReconciliation,
          ...(command.useSpaOpportunities !== undefined ? { useSpaOpportunities: command.useSpaOpportunities } : {}),
          ...(command.fillPostApplyQuestionnaire !== undefined ? { fillPostApplyQuestionnaire: command.fillPostApplyQuestionnaire } : {}),
          ...(command.handoverPostApply !== undefined ? { handoverPostApply: command.handoverPostApply } : {}),
          ...(command.atsMode !== undefined ? { atsMode: command.atsMode } : {}),
          simplifyFirst,
          allowExternalRedirect,
          allowAccountCreation,
          ...(command.simplifyTimeoutMs !== undefined ? { simplifyTimeoutMs: command.simplifyTimeoutMs } : {}),
          ...(command.simplifySettleMs !== undefined ? { simplifySettleMs: command.simplifySettleMs } : {}),
          ...(command.allowLoopback !== undefined || command.allowLoopbackTargets !== undefined
            ? {
              allowLoopback: Boolean(command.allowLoopback || command.allowLoopbackTargets),
              allowLoopbackTargets: Boolean(command.allowLoopback || command.allowLoopbackTargets),
            }
            : {}),
          ...(command.openRouterKey !== undefined ? { openRouterKey: command.openRouterKey } : {}),
          ...(command.openRouterFetcher !== undefined ? { openRouterFetcher: command.openRouterFetcher } : {}),
          ...(command.openRouterModelId !== undefined ? { openRouterModelId: command.openRouterModelId } : {}),
        };

        const t0 = performance.now();
        try {
          const outcome = await laneBenchmark.measure(
            `job.${item.site}`,
            () => executeUnifiedTarget({
              context,
              page: lanePage,
              ledgerPath,
              capture,
              benchmark: jobBenchmark,
              command: jobCommand,
              requestHandover,
              rateGovernor,
              cdpBridge,
              adapterLoaders: adapterLoaders ?? command.adapterLoaders ?? null,
            }),
            { category: 'execution' },
          );
          const elapsed_ms = performance.now() - t0;
          if (outcome.status === 'submitted') submittedCount += 1;
          else if (outcome.status === 'ready' || outcome.status === 'draft_ready_for_review') readyCount += 1;
          else if (outcome.status === 'assisted_queue') assistedQueueCount += 1;
          else if (outcome.status === 'draft_aborted') draftAbortedCount += 1;
          else if (outcome.status === 'unconfirmed') unconfirmedCount += 1;
          else if (outcome.status === 'blocked') blockedCount += 1;
          if (outcome.chained_external_portal) externalPortalHops += 1;
          if (outcome.simplify) {
            if (outcome.simplify.detected) simplifyTotals.detected_runs += 1;
            if (outcome.simplify.triggered) simplifyTotals.triggered_runs += 1;
            simplifyTotals.simplify_filled_fields += Number(outcome.simplify.filledCount) || 0;
          }
          if (outcome.autoapply) {
            simplifyTotals.autoapply_filled_fields += Number(outcome.autoapply.filledCount) || 0;
            simplifyTotals.residual_fields += Number(outcome.autoapply.residualCount) || 0;
          }
          laneResults.push({
            site: item.site,
            job_url: item.jobUrl,
            expected_title: item.expectedTitle,
            status: outcome.status,
            attempt_id: outcome.attemptId ?? null,
            evidence_path: outcome.evidencePath ?? null,
            ...(outcome.chained_external_portal ? {
              chained_external_portal: true,
              target_site: outcome.target_site,
              target_url: outcome.target_url,
              portal_type: outcome.portal_type,
            } : {}),
            ...(outcome.simplify ? { simplify: outcome.simplify } : {}),
            ...(outcome.autoapply ? { autoapply: outcome.autoapply } : {}),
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
    const laneReady = laneResults.filter(r => r.status === 'ready' || r.status === 'draft_ready_for_review').length;
    const laneAssisted = laneResults.filter(r => r.status === 'assisted_queue').length;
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
        assisted_queue: laneAssisted,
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
              : laneAssisted > 0
                ? 'assisted_queue'
                : laneDraftAborted > 0
                  ? 'draft_aborted'
                  : 'blocked',
      paused: lanePaused,
      pause_reason: lanePauseReason,
      processed: laneResults.length,
      submitted: laneSubmitted,
      draft_aborted: laneDraftAborted,
      unconfirmed: laneUnconfirmed,
      assisted_queue: laneAssisted,
      blocked: laneBlocked,
    };
  }

  if (effectiveParallel) {
    await Promise.allSettled(effectiveActiveSites.map(site => limiter(() => runPortalLane(site))));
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
          : assistedQueueCount > 0
            ? 'batch_assisted_queued'
            : 'batch_blocked';

  return {
    status: batchStatus,
    execute,
    simplify_first: simplifyFirst,
    allow_external_redirect: allowExternalRedirect,
    parallel_portals: effectiveParallel,
    jobs_discovered: hasExplicitTargets ? targetsBySite.size && [...targetsBySite.values()].reduce((s, a) => s + a.length, 0) : discoveredCount,
    jobs_processed: results.length,
    jobs_submitted: submittedCount,
    jobs_ready: readyCount,
    jobs_assisted_queued: assistedQueueCount,
    jobs_draft_aborted: draftAbortedCount,
    jobs_unconfirmed: unconfirmedCount,
    jobs_blocked: blockedCount,
    external_portal_hops: externalPortalHops,
    simplify_detected: Boolean(simplifyTotals?.detected_count > 0 || simplifyTotals?.simplify_detected),
    simplify_assisted_count: Number(simplifyTotals?.simplify_filled_fields ?? 0),
    simplify_summary: simplifyTotals,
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
