#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  advancePilotBatch,
  canonicalJob,
  markAttemptUnconfirmed,
  recordReconciliation,
  upsertSavedFormAnswer,
} from '../../../../autoapply/pilot_guard.mjs';
import { discoverPortalJobs } from '../../../../autoapply/autonomous_pilot.mjs';
import { openSession } from '../../../../autoapply/session_browser.mjs';
import { openApprovedCdpBridge } from '../../../../autoapply/cdp_bridge.mjs';
import { PilotBenchmark } from '../../../../autoapply/pilot_benchmark.mjs';
import { readLedgerStatus } from '../../../../scripts/pilot_ledger.mjs';
import {
  ATS_ALLOWED_HOSTS,
  ATS_SITES,
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_CDP_URL,
  redactForStdout,
} from '../../../../scripts/playwright_pilot.mjs';
import {
  appendQueueItems,
  inferSiteFromUrl,
  pickNextJobs,
  readQueue,
  updateQueueItemStatus,
} from '../scripts/queue.mjs';
import { captureSanitizedFixtureFromPage } from '../scripts/snapshot_dom.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '../../../..');
export const SKILL_ROOT = resolve(__dirname, '..');

const USAGE = `AutoApply Skill CLI (decoupled, deterministic, Harness²-evolving)

Usage:
  apply.mjs init --pilot-dir <dir> [--resume <pdf>] [--candidate "<name>"] [--email "<email>"]
  apply.mjs doctor --pilot-dir <dir> [--cdp-url <ws-url>]
  apply.mjs queue add --pilot-dir <dir> --url <url> [--title "<title>"] [--site <site>] [--score <n>] [--source <src>]
  apply.mjs queue import --pilot-dir <dir> --file <jobs.jsonl|jobs.json>
  apply.mjs queue list --pilot-dir <dir> [--site <site>] [--status <status>]
  apply.mjs discover --pilot-dir <dir> --site <site> [--query "<q>"] [--location "<loc>"] [--limit <n>] [--attach-existing | --profile-dir <dir>] [--enable-ats]
  apply.mjs run --pilot-dir <dir> [--url <url> --title "<title>" | --limit <n>] [--site <site>] [--execute --batch <id>] [--resume <pdf>] [--attach-existing | --profile-dir <dir>] [--enable-ats] [--capture-on-failure]
  apply.mjs learn answer --pilot-dir <dir> --site <site|all> --question "<q>" --answer "<a1|a2>" [--control <type>]
  apply.mjs learn drift --pilot-dir <dir>
  apply.mjs snapshot --url <http://127.0.0.1:...|url> --site <site> --control <name> --out <fixture-dir> [--attach-existing]
  apply.mjs reconcile status --pilot-dir <dir>
  apply.mjs reconcile advance-batch --pilot-dir <dir> --id <batchId> --limits <site=n,...> [--deferred <csv>] --authorization "<reason>"
  apply.mjs reconcile record --pilot-dir <dir> --attempt-id <uuid> --key <site:id> --status-observed <status> --evidence-path <file> [--note "<text>"]
  apply.mjs reconcile mark-unconfirmed --pilot-dir <dir> --attempt-id <uuid> --evidence-path <file> [--note "<text>"]
  apply.mjs evolve [--fixtures <dir>] [--k <n>] [--apply] [--proposer-cmd "<cmd>"] [--out <runs-dir>]
  apply.mjs pr [--slug <name>] [--report <path>] [--dry-run | --create] [--base <branch>]
`;

export function parseArgv(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { positionals, flags };
}

function resolvePilotPaths(flags, env = process.env) {
  const rawDir = String(flags['pilot-dir'] ?? env.AUTOAPPLY_PILOT_DIR ?? '').trim();
  const rawLedger = String(flags.ledger ?? env.AUTOAPPLY_LEDGER_PATH ?? '').trim();
  if (!rawDir && !rawLedger) {
    throw new Error('Specify --pilot-dir <dir> (or AUTOAPPLY_PILOT_DIR) or --ledger <path>');
  }
  const pilotDir = rawDir ? resolve(rawDir) : dirname(resolve(rawLedger));
  const ledgerPath = rawLedger ? resolve(rawLedger) : join(pilotDir, 'pilot-ledger.json');
  const queuePath = resolve(String(flags.queue ?? join(pilotDir, 'jobs.jsonl')));
  return { pilotDir, ledgerPath, queuePath };
}

function computeFileSha256(filePath) {
  const bytes = readFileSync(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

function resolveResumeSpec(pilotDir, flags, ledger) {
  const rawPath = flags.resume || ledger?.default_resume_path || join(pilotDir, 'resumes', 'resume.pdf');
  const resumePath = resolve(String(rawPath));
  if (!existsSync(resumePath) || !statSync(resumePath).isFile()) {
    throw new Error(`Reviewed resume PDF not found at ${resumePath}. Pass --resume <pdf>.`);
  }
  const resumeSha256 = flags['resume-sha256']
    ? String(flags['resume-sha256']).trim()
    : computeFileSha256(resumePath);
  return { resumePath, resumeSha256 };
}

export function initPilotWorkspace({ pilotDir, resumeSource = null, candidate = 'Alex Example', email = 'alex.example@example.invalid' }) {
  const absDir = resolve(pilotDir);
  mkdirSync(join(absDir, 'resumes'), { recursive: true, mode: 0o700 });
  mkdirSync(join(absDir, 'captured-fixtures'), { recursive: true, mode: 0o700 });

  let defaultResumePath = null;
  let resumeSha256 = null;
  if (resumeSource) {
    const src = resolve(resumeSource);
    if (!existsSync(src) || !statSync(src).isFile() || !/\.pdf$/i.test(src)) {
      throw new Error(`Reviewed PDF required for --resume: ${src}`);
    }
    const dest = join(absDir, 'resumes', basename(src));
    if (src !== dest) copyFileSync(src, dest);
    defaultResumePath = dest;
    resumeSha256 = computeFileSha256(dest);
  }

  const ledgerPath = join(absDir, 'pilot-ledger.json');
  const createdLedger = !existsSync(ledgerPath);
  if (createdLedger) {
    const starter = {
      candidate,
      email,
      default_resume_path: defaultResumePath,
      default_resume_sha256: resumeSha256,
      candidate_facts: {
        name: candidate,
        email,
        city: '',
        experience_years: '',
        notice_days: null,
        notice_period_label: '',
        current_ctc_lpa: null,
        expected_ctc_lpa: null,
        serving_notice: '',
        work_mode: '',
        willing_to_relocate: '',
        skill_experience_years: {},
      },
      sites: {},
      playwright_batch_history: [],
      reconciliations: [],
      playwright_batch: {
        id: 'pilot-batch-001',
        limits: { cutshort: 1, hirist: 1, naukri: 1 },
        deferred: ['instahyre'],
        authorization: 'Starter batch 001: dry-run until user explicitly authorizes live submissions.',
      },
      playwright_attempts: [],
      saved_form_answers: [],
      selector_drift: [],
    };
    writeFileSync(ledgerPath, `${JSON.stringify(starter, null, 2)}\n`, { mode: 0o600 });
  }

  const queuePath = join(absDir, 'jobs.jsonl');
  if (!existsSync(queuePath)) {
    writeFileSync(queuePath, '', { mode: 0o600 });
  }

  return {
    status: 'initialized',
    pilot_dir: absDir,
    ledger_path: ledgerPath,
    created_ledger: createdLedger,
    queue_path: queuePath,
    resume_path: defaultResumePath,
    resume_sha256: resumeSha256,
  };
}

async function checkCdpReachable(cdpUrl) {
  try {
    const parsed = new URL(cdpUrl);
    const httpUrl = `http://${parsed.hostname}:${parsed.port || 9222}/json/version`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(httpUrl, { signal: controller.signal }).catch(() => null);
    clearTimeout(timer);
    if (!res || !res.ok) return { reachable: false, http_url: httpUrl };
    const info = await res.json().catch(() => ({}));
    return { reachable: true, browser: info.Browser || 'Chrome', http_url: httpUrl };
  } catch {
    return { reachable: false };
  }
}

export async function runDoctor({ pilotDir, ledgerPath, queuePath, cdpUrl = DEFAULT_CDP_URL }) {
  const lockPath = `${ledgerPath}.lock`;
  const ledgerExists = existsSync(ledgerPath);
  let ledgerSummary = null;
  let selectorDrift = [];
  let savedAnswerCount = 0;
  if (ledgerExists) {
    ledgerSummary = readLedgerStatus(ledgerPath);
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    selectorDrift = Array.isArray(ledger.selector_drift) ? ledger.selector_drift : [];
    savedAnswerCount = Array.isArray(ledger.saved_form_answers) ? ledger.saved_form_answers.length : 0;
  }
  const queueItems = readQueue(queuePath);
  const queuedCount = queueItems.filter(i => i.status === 'queued').length;
  const capturedDir = join(pilotDir, 'captured-fixtures');
  const pendingFixtures = existsSync(capturedDir)
    ? readdirSync(capturedDir).filter(name => !name.startsWith('.'))
    : [];
  const cdp = await checkCdpReachable(cdpUrl);

  return {
    status: 'ok',
    node_version: process.version,
    pilot_dir: pilotDir,
    ledger_exists: ledgerExists,
    ledger_locked: existsSync(lockPath),
    ledger_summary: ledgerSummary,
    saved_form_answers_count: savedAnswerCount,
    selector_drift_count: selectorDrift.length,
    selector_drift_top: selectorDrift.slice(-5),
    queue_total: queueItems.length,
    queue_queued: queuedCount,
    pending_captured_fixtures: pendingFixtures,
    cdp,
  };
}

async function openBrowserContext(flags, { enableAts = false } = {}) {
  const attachExisting = Boolean(flags['attach-existing']);
  const cdpUrl = String(flags['cdp-url'] ?? process.env.AUTOAPPLY_CDP_URL ?? DEFAULT_CDP_URL).trim();
  const baseHosts = enableAts
    ? [...DEFAULT_ALLOWED_HOSTS, ...ATS_ALLOWED_HOSTS]
    : [...DEFAULT_ALLOWED_HOSTS];
  const allowedHosts = flags['allowed-hosts']
    ? String(flags['allowed-hosts']).split(',').map(s => s.trim()).filter(Boolean)
    : baseHosts;

  if (attachExisting) {
    const bridge = await openApprovedCdpBridge({ cdpUrl, allowedHosts });
    return {
      context: bridge.context,
      close: () => bridge.close(),
      mode: 'cdp_attach',
    };
  }
  const profileDir = String(flags['profile-dir'] ?? process.env.AUTOAPPLY_PROFILE_DIR ?? '').trim();
  if (!profileDir) {
    throw new Error('Pass --attach-existing or --profile-dir <path> to run browser automation.');
  }
  const context = await openSession({ profileDir: resolve(profileDir), headless: false });
  return {
    context,
    close: () => context.close(),
    mode: 'isolated_profile',
  };
}

async function loadAdapter(site) {
  const map = {
    hirist: '../../../../autoapply/pilot_adapters/hirist.mjs',
    naukri: '../../../../autoapply/pilot_adapters/naukri.mjs',
    cutshort: '../../../../autoapply/pilot_adapters/cutshort.mjs',
    instahyre: '../../../../autoapply/pilot_adapters/instahyre.mjs',
    greenhouse: '../../../../autoapply/pilot_adapters/greenhouse.mjs',
    lever: '../../../../autoapply/pilot_adapters/lever.mjs',
    ashby: '../../../../autoapply/pilot_adapters/ashby.mjs',
    workday: '../../../../autoapply/pilot_adapters/workday.mjs',
  };
  if (!map[site]) throw new Error(`Unsupported adapter site: ${site}`);
  return import(map[site]);
}

function parseLimitsArg(raw) {
  const limits = {};
  for (const part of String(raw ?? '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [site, count] = trimmed.split('=').map(s => s.trim());
    if (!site || !/^\d+$/.test(count ?? '')) {
      throw new Error(`Invalid --limits entry "${trimmed}"; expected site=n`);
    }
    limits[site] = Number.parseInt(count, 10);
  }
  if (Object.keys(limits).length === 0) throw new Error('At least one site=n limit is required');
  return limits;
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const { positionals, flags } = parseArgv(argv);
  const [cmd, sub] = positionals;

  if (!cmd || flags.help) {
    process.stdout.write(`${USAGE}\n`);
    return flags.help ? 0 : 1;
  }

  if (cmd === 'init') {
    const pilotDir = String(flags['pilot-dir'] ?? env.AUTOAPPLY_PILOT_DIR ?? '').trim();
    if (!pilotDir) throw new Error('init requires --pilot-dir <dir>');
    const result = initPilotWorkspace({
      pilotDir,
      resumeSource: typeof flags.resume === 'string' ? flags.resume : null,
      candidate: typeof flags.candidate === 'string' ? flags.candidate : 'Alex Example',
      email: typeof flags.email === 'string' ? flags.email : 'alex.example@example.invalid',
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  if (cmd === 'doctor') {
    const paths = resolvePilotPaths(flags, env);
    const result = await runDoctor({
      ...paths,
      cdpUrl: String(flags['cdp-url'] ?? env.AUTOAPPLY_CDP_URL ?? DEFAULT_CDP_URL),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  if (cmd === 'queue') {
    const { ledgerPath, queuePath } = resolvePilotPaths(flags, env);
    const ledger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
    if (sub === 'add') {
      const url = String(flags.url ?? '').trim();
      if (!url) throw new Error('queue add requires --url <url>');
      const res = appendQueueItems(queuePath, [{
        url,
        site: typeof flags.site === 'string' ? flags.site : undefined,
        title: typeof flags.title === 'string' ? flags.title : '',
        company: typeof flags.company === 'string' ? flags.company : '',
        score: flags.score !== undefined ? Number(flags.score) : 0,
        source: typeof flags.source === 'string' ? flags.source : 'manual',
      }], { ledger });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (sub === 'import') {
      const file = String(flags.file ?? '').trim();
      if (!file) throw new Error('queue import requires --file <path>');
      const raw = readFileSync(resolve(file), 'utf8').trim();
      const parsed = raw.startsWith('[')
        ? JSON.parse(raw)
        : raw.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
      const res = appendQueueItems(queuePath, parsed, { ledger });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (sub === 'list') {
      let items = readQueue(queuePath);
      if (typeof flags.site === 'string') items = items.filter(i => i.site === flags.site);
      if (typeof flags.status === 'string') items = items.filter(i => i.status === flags.status);
      process.stdout.write(`${JSON.stringify({ count: items.length, items }, null, 2)}\n`);
      return 0;
    }
    throw new Error(`Unknown queue subcommand: ${sub ?? '(missing)'}. Expected add, import, or list.`);
  }

  if (cmd === 'discover') {
    const { ledgerPath, queuePath } = resolvePilotPaths(flags, env);
    const site = String(flags.site ?? '').trim().toLowerCase();
    if (!site) throw new Error('discover requires --site <hirist|naukri|cutshort|instahyre|hiringcafe>');
    const enableAts = Boolean(flags['enable-ats']);
    if (ATS_SITES.has(site) && !enableAts) {
      throw new Error(`Site "${site}" requires --enable-ats`);
    }
    const limit = Number.parseInt(String(flags.limit ?? '5'), 10);
    const session = await openBrowserContext(flags, { enableAts });
    try {
      const jobs = await discoverPortalJobs({
        context: session.context,
        site,
        query: typeof flags.query === 'string' ? flags.query : undefined,
        location: typeof flags.location === 'string' ? flags.location : undefined,
        searchUrl: typeof flags['search-url'] === 'string' ? flags['search-url'] : undefined,
        ledgerPath,
        limit,
      });
      const ledger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
      const queued = appendQueueItems(queuePath, jobs.map(j => ({
        url: j.jobUrl || j.url,
        site: j.site || site,
        title: j.title || j.expectedTitle || '',
        company: j.company || '',
        score: j.score ?? 0,
        source: `discover:${site}`,
      })), { ledger });
      process.stdout.write(`${JSON.stringify({ discovered: jobs.length, queued }, null, 2)}\n`);
      return 0;
    } finally {
      await session.close().catch(() => {});
    }
  }

  if (cmd === 'run') {
    const { pilotDir, ledgerPath, queuePath } = resolvePilotPaths(flags, env);
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    const execute = Boolean(flags.execute);
    const batchId = typeof flags.batch === 'string' ? flags.batch.trim() : ledger?.playwright_batch?.id;
    const enableAts = Boolean(flags['enable-ats']);
    const captureOnFailure = Boolean(flags['capture-on-failure']);
    if (execute && !flags.batch) {
      throw new Error('Live execution (--execute) requires explicit --batch <batchId> matching pilot-ledger.json');
    }
    const { resumePath, resumeSha256 } = resolveResumeSpec(pilotDir, flags, ledger);

    let targets;
    if (typeof flags.url === 'string') {
      const site = typeof flags.site === 'string' ? flags.site.toLowerCase() : inferSiteFromUrl(flags.url);
      const canonical = canonicalJob(site, flags.url);
      targets = [{
        key: canonical.key,
        site,
        url: canonical.url,
        title: String(flags.title ?? '').trim(),
        fromQueue: false,
      }];
    } else {
      const limit = Number.parseInt(String(flags.limit ?? '3'), 10);
      targets = pickNextJobs(queuePath, {
        site: typeof flags.site === 'string' ? flags.site : null,
        limit,
        ledger,
      }).map(item => ({ ...item, fromQueue: true }));
    }

    if (targets.length === 0) {
      process.stdout.write(`${JSON.stringify({ status: 'idle', reason: 'no_eligible_jobs', results: [] }, null, 2)}\n`);
      return 0;
    }

    for (const target of targets) {
      if (ATS_SITES.has(target.site) && !enableAts) {
        throw new Error(`Target site "${target.site}" requires --enable-ats`);
      }
      if (!target.title) {
        throw new Error(`Target ${target.url} requires an exact title (--title or queue title) before running.`);
      }
    }

    const session = await openBrowserContext(flags, { enableAts });
    const results = [];
    const noopCapture = async (page, stage) => ({ stage, url: page.url() });
    try {
      for (const target of targets) {
        const adapter = await loadAdapter(target.site);
        const benchmark = new PilotBenchmark();
        try {
          const out = await adapter.run({
            context: session.context,
            ledgerPath,
            capture: noopCapture,
            benchmark,
            command: {
              site: target.site,
              execute,
              batchId,
              jobUrl: target.url,
              expectedTitle: target.title,
              resumePath,
              resumeSha256,
            },
          });
          results.push(redactForStdout({ key: target.key, site: target.site, ok: true, result: out }));
          if (target.fromQueue) {
            const nextStatus = execute
              ? (out?.status === 'submitted' ? 'submitted' : (out?.status || 'completed'))
              : 'preflight_ready';
            updateQueueItemStatus(queuePath, target.key, nextStatus, { note: out?.status ?? 'ok' });
          }
        } catch (err) {
          let capturedFixtureDir = null;
          if (captureOnFailure) {
            const pages = session.context.pages();
            const activePage = pages[pages.length - 1];
            if (activePage) {
              const slug = `${target.site}-${Date.now()}`;
              capturedFixtureDir = join(pilotDir, 'captured-fixtures', slug);
              await captureSanitizedFixtureFromPage(activePage, {
                outDir: capturedFixtureDir,
                site: target.site,
                controlName: 'apply_button',
                failureNote: String(err?.message ?? err),
                sensitiveStrings: [ledger.candidate, ledger.email].filter(Boolean),
              }).catch(() => { capturedFixtureDir = null; });
            }
          }
          results.push(redactForStdout({
            key: target.key,
            site: target.site,
            ok: false,
            error: String(err?.message ?? err),
            captured_fixture: capturedFixtureDir,
          }));
          if (target.fromQueue) {
            updateQueueItemStatus(queuePath, target.key, 'failed', { note: String(err?.message ?? err).slice(0, 180) });
          }
        }
      }
    } finally {
      await session.close().catch(() => {});
    }

    process.stdout.write(`${JSON.stringify({ execute, batchId: execute ? batchId : null, results }, null, 2)}\n`);
    return results.every(r => r.ok) ? 0 : 1;
  }

  if (cmd === 'learn') {
    const { ledgerPath } = resolvePilotPaths(flags, env);
    if (sub === 'answer') {
      const site = String(flags.site ?? 'all').trim().toLowerCase();
      const question = String(flags.question ?? '').trim();
      const rawAnswer = String(flags.answer ?? '').trim();
      const controlType = String(flags.control ?? 'text').trim().toLowerCase();
      if (!question || !rawAnswer) {
        throw new Error('learn answer requires --question "<text>" and --answer "<value>"');
      }
      const values = rawAnswer.includes('|')
        ? rawAnswer.split('|').map(s => s.trim()).filter(Boolean)
        : [rawAnswer];
      const saved = upsertSavedFormAnswer(ledgerPath, {
        site,
        question,
        values,
        controlType,
        source: 'skill_cli_learn',
      });
      process.stdout.write(`${JSON.stringify({ status: 'learned', entry: saved }, null, 2)}\n`);
      return 0;
    }
    if (sub === 'drift') {
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      const drift = Array.isArray(ledger.selector_drift) ? ledger.selector_drift : [];
      process.stdout.write(`${JSON.stringify({
        drift_count: drift.length,
        items: drift,
        recommendation: drift.length > 0
          ? 'Capture sanitized loopback fixtures and run `apply.mjs evolve --apply` to promote primary selectors.'
          : 'No selector drift recorded.',
      }, null, 2)}\n`);
      return 0;
    }
    throw new Error(`Unknown learn subcommand: ${sub ?? '(missing)'}. Expected answer or drift.`);
  }

  if (cmd === 'snapshot') {
    const url = String(flags.url ?? '').trim();
    const site = String(flags.site ?? '').trim().toLowerCase();
    const controlName = String(flags.control ?? 'apply_button').trim();
    const outDir = String(flags.out ?? '').trim();
    if (!url || !site || !outDir) {
      throw new Error('snapshot requires --url <url> --site <site> --out <dir> [--control <name>]');
    }
    const { captureUrlToSanitizedFixture } = await import('../scripts/snapshot_dom.mjs');
    const summary = await captureUrlToSanitizedFixture({
      url,
      site,
      controlName,
      outDir: resolve(outDir),
      attachExisting: Boolean(flags['attach-existing']),
      cdpUrl: String(flags['cdp-url'] ?? DEFAULT_CDP_URL),
    });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  if (cmd === 'reconcile') {
    const { ledgerPath } = resolvePilotPaths(flags, env);
    if (sub === 'status') {
      process.stdout.write(`${JSON.stringify(readLedgerStatus(ledgerPath), null, 2)}\n`);
      return 0;
    }
    if (sub === 'advance-batch') {
      const id = String(flags.id ?? '').trim();
      const authorization = String(flags.authorization ?? '').trim();
      if (!id || !authorization) throw new Error('reconcile advance-batch requires --id, --limits, and --authorization');
      const limits = parseLimitsArg(flags.limits);
      const deferred = typeof flags.deferred === 'string'
        ? flags.deferred.split(',').map(s => s.trim()).filter(Boolean)
        : undefined;
      const batch = advancePilotBatch(ledgerPath, { id, limits, deferred, authorization });
      process.stdout.write(`${JSON.stringify({ status: 'batch_advanced', playwright_batch: batch }, null, 2)}\n`);
      return 0;
    }
    if (sub === 'record') {
      const attemptId = String(flags['attempt-id'] ?? '').trim();
      const key = String(flags.key ?? '').trim();
      const statusObserved = String(flags['status-observed'] ?? '').trim();
      const evidencePath = String(flags['evidence-path'] ?? '').trim();
      if (!attemptId || !key || !statusObserved || !evidencePath) {
        throw new Error('reconcile record requires --attempt-id, --key, --status-observed, and --evidence-path');
      }
      const rec = recordReconciliation(ledgerPath, {
        attemptId,
        key,
        statusObserved,
        evidencePath: resolve(evidencePath),
        note: typeof flags.note === 'string' ? flags.note : undefined,
      });
      process.stdout.write(`${JSON.stringify({ status: 'reconciled', reconciliation: rec }, null, 2)}\n`);
      return 0;
    }
    if (sub === 'mark-unconfirmed') {
      const attemptId = String(flags['attempt-id'] ?? '').trim();
      const evidencePath = String(flags['evidence-path'] ?? '').trim();
      if (!attemptId || !evidencePath) {
        throw new Error('reconcile mark-unconfirmed requires --attempt-id and --evidence-path');
      }
      const attempt = markAttemptUnconfirmed(ledgerPath, {
        attemptId,
        evidencePath: resolve(evidencePath),
        note: typeof flags.note === 'string' ? flags.note : undefined,
      });
      process.stdout.write(`${JSON.stringify({ status: 'marked_unconfirmed', attempt }, null, 2)}\n`);
      return 0;
    }
    throw new Error(`Unknown reconcile subcommand: ${sub ?? '(missing)'}. Expected status, advance-batch, record, or mark-unconfirmed.`);
  }

  if (cmd === 'evolve') {
    const { runEvolution } = await import('../../../../evolve/harness2_runner.mjs');
    const report = await runEvolution({
      fixturesDir: resolve(String(flags.fixtures ?? join(REPO_ROOT, 'evolve/fixtures'))),
      overridesPath: resolve(String(flags.overrides ?? join(SKILL_ROOT, 'playbooks/selector_overrides.json'))),
      experiencePath: resolve(String(flags.experience ?? join(SKILL_ROOT, 'EXPERIENCE.md'))),
      runsDir: resolve(String(flags.out ?? join(REPO_ROOT, 'evolve/runs'))),
      k: Number.parseInt(String(flags.k ?? '3'), 10),
      apply: Boolean(flags.apply),
      proposerCmd: typeof flags['proposer-cmd'] === 'string' ? flags['proposer-cmd'] : (env.HARNESS2_PROPOSER_CMD || null),
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.winner ? 0 : 1;
  }

  if (cmd === 'pr') {
    const { createEvolutionPr } = await import('../../../../evolve/create_pr.mjs');
    const dryRun = flags.create ? false : true;
    const result = await createEvolutionPr({
      repoRoot: REPO_ROOT,
      slug: typeof flags.slug === 'string' ? flags.slug : 'harness2-evolution',
      reportPath: typeof flags.report === 'string' ? resolve(flags.report) : null,
      baseBranch: typeof flags.base === 'string' ? flags.base : 'main',
      dryRun,
      skipTests: Boolean(flags['skip-tests']),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.gates_passed ? 0 : 1;
  }

  throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().then(code => process.exit(code)).catch(err => {
    process.stderr.write(`Error: ${err?.message ?? err}\n`);
    process.exit(1);
  });
}
