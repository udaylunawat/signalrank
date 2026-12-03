import { readFileSync } from 'node:fs';
import { classifyObservedPage } from './naukri.mjs';
import { canonicalJob } from './pilot_guard.mjs';
import { PilotBenchmark } from './pilot_benchmark.mjs';
import { normalize } from './pilot_adapters/_shared.mjs';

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
};

const adapters = {
  hirist: () => import('./pilot_adapters/hirist.mjs'),
  cutshort: () => import('./pilot_adapters/cutshort.mjs'),
  naukri: () => import('./pilot_adapters/naukri.mjs'),
  instahyre: () => import('./pilot_adapters/instahyre.mjs'),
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

  return ledger?.discovery?.[site]?.feed_url || config.feedUrl;
}

function seenKeysFromLedger(ledger) {
  const seen = new Set();
  if (!ledger) return seen;
  for (const attempt of ledger.playwright_attempts ?? []) {
    if (attempt?.key) seen.add(attempt.key);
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
  site,
  searchUrl,
  query,
  location,
  ledgerPath,
  limit = 3,
  nativeOnly = true,
} = {}) {
  const config = discoveryConfigs[site];
  if (!config) throw Error(`Unsupported discovery site: ${site}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw Error('Discovery limit must be between 1 and 10');
  }
  const ledger = ledgerPath ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
  const seen = seenKeysFromLedger(ledger);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    const feed = buildDiscoveryFeedUrl(site, { searchUrl, query, location, ledger });
    await page.goto(feed, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.locator(config.linkSelector).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => null);
    const rawHrefs = await page.locator(config.linkSelector).evaluateAll(
      nodes => nodes.map(n => n.href || n.getAttribute('href') || '').filter(Boolean),
    );

    const candidates = [];
    let skippedSeen = 0;
    const scanCap = Math.min(rawHrefs.length, limit * 4);
    for (const rawHref of rawHrefs) {
      let job;
      try {
        const absolute = new URL(rawHref, feed).toString();
        job = canonicalJob(site, absolute);
      } catch {
        continue;
      }
      if (seen.has(job.key)) {
        skippedSeen += 1;
        continue;
      }
      seen.add(job.key);
      candidates.push(job);
      if (candidates.length >= scanCap) break;
    }

    const resolved = [];
    for (const job of candidates) {
      if (resolved.length >= limit) break;
      try {
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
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
        resolved.push({ ...job, expectedTitle });
      } catch {
        // Individual posting failure does not halt discovery.
      }
    }

    return {
      site,
      feed_url: feed,
      links_found: rawHrefs.length,
      skipped_seen: skippedSeen,
      jobs: resolved,
    };
  } finally {
    await page.close().catch(() => null);
  }
}

export async function runAutonomousBatch({
  context,
  ledgerPath,
  capture,
  benchmark = new PilotBenchmark(),
  command = {},
  requestHandover,
}) {
  const execute = Boolean(command.execute);
  const limit = command.limit ?? 3;
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw Error('Batch limit must be between 1 and 10');
  }
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  const sites = Array.isArray(command.sites) && command.sites.length
    ? command.sites
    : ['hirist', 'cutshort', 'naukri'];

  const queue = [];
  const discoveryReports = [];
  if (Array.isArray(command.targets) && command.targets.length) {
    for (const target of command.targets.slice(0, limit)) {
      queue.push(target);
    }
  } else {
    const perSiteLimit = command.perSiteLimit ?? 1;
    for (const site of sites) {
      if (queue.length >= limit) break;
      const report = await benchmark.measure(`discover.${site}`, () => discoverPortalJobs({
        context,
        site,
        searchUrl: command.searchUrls?.[site],
        ledgerPath,
        limit: Math.min(perSiteLimit, limit - queue.length),
      }), { category: 'setup' });
      discoveryReports.push(report);
      for (const job of report.jobs) {
        if (queue.length >= limit) break;
        queue.push({ site, jobUrl: job.url, expectedTitle: job.expectedTitle });
      }
    }
  }

  const results = [];
  let submittedCount = 0;
  let readyCount = 0;
  let blockedCount = 0;

  for (const item of queue) {
    const resumeSpec = command.resumeBySite?.[item.site] ?? {
      resumePath: item.resumePath ?? command.resumePath,
      resumeSha256: item.resumeSha256 ?? command.resumeSha256,
    };
    const jobBenchmark = new PilotBenchmark();
    const jobCommand = {
      op: 'run',
      site: item.site,
      execute,
      batchId: command.batchId ?? ledger.playwright_batch?.id,
      jobUrl: item.jobUrl,
      expectedTitle: item.expectedTitle,
      resumePath: resumeSpec.resumePath,
      resumeSha256: resumeSpec.resumeSha256,
      allowIncompleteOnboarding: command.allowIncompleteOnboarding,
      allowMixedProfile: command.allowMixedProfile,
    };

    const t0 = performance.now();
    try {
      const adapter = await adapters[item.site]();
      const outcome = await benchmark.measure(
        `job.${item.site}`,
        () => adapter.run({
          context,
          ledgerPath,
          capture,
          benchmark: jobBenchmark,
          command: jobCommand,
          requestHandover,
        }),
        { category: 'execution' },
      );
      const elapsed_ms = performance.now() - t0;
      if (outcome.status === 'submitted') submittedCount += 1;
      else if (outcome.status === 'ready') readyCount += 1;
      results.push({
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
      results.push({
        site: item.site,
        job_url: item.jobUrl,
        expected_title: item.expectedTitle,
        status: 'blocked',
        error_type: error.name,
        error_message: String(error.message ?? '').slice(0, 200),
        elapsed_ms: performance.now() - t0,
        stage_report: jobBenchmark.report(),
      });
    }
  }

  const batchReport = benchmark.report();
  const completedCount = results.filter(r => r.status === 'submitted' || r.status === 'ready').length;
  const meanMsPerJob = completedCount > 0
    ? results.filter(r => r.status === 'submitted' || r.status === 'ready')
      .reduce((sum, r) => sum + r.elapsed_ms, 0) / completedCount
    : null;

  return {
    status: execute ? (submittedCount > 0 ? 'batch_executed' : 'batch_blocked') : 'batch_preflight_complete',
    execute,
    jobs_discovered: discoveryReports.reduce((s, d) => s + d.jobs.length, 0) || queue.length,
    jobs_processed: results.length,
    jobs_submitted: submittedCount,
    jobs_ready: readyCount,
    jobs_blocked: blockedCount,
    discovery: discoveryReports,
    results,
    timing_summary: {
      scope: results.length === 3 ? 'observed_3_job_batch' : 'partial_batch',
      total_elapsed_ms: batchReport.elapsed_ms,
      category_elapsed_ms: batchReport.category_elapsed_ms,
      mean_ms_per_job: meanMsPerJob,
      observed_3_jobs_ms: results.length >= 3 ? batchReport.elapsed_ms : null,
      projected_3_jobs_ms: results.length < 3 && meanMsPerJob !== null ? meanMsPerJob * 3 : null,
    },
  };
}
