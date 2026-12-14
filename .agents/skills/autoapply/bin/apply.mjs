#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { totalmem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ALL_SUPPORTED_SITES,
  TIER2_ATS_SITES,
  advancePilotBatch,
  canonicalExternalKey,
  canonicalJob,
  classifySiteAndUrl,
  markAttemptUnconfirmed,
  readLedgerStatus,
  recordReconciliation,
  upsertSavedFormAnswer,
  upsertSavedFormAnswersBatch,
} from '../../../../autoapply/pilot_guard.mjs';
import { PilotBenchmark } from '../../../../autoapply/pilot_benchmark.mjs';
import {
  getDedicatedChromeStatus,
  launchDedicatedChrome,
  stopDedicatedChrome,
} from '../../../../autoapply/browser_config.mjs';
import {
  appendQueueItems,
  inferSiteFromUrl,
  pickNextJobs,
  readQueue,
  recordQueueRedirectHop,
  requeueNonBlockedFailed,
  summarizeQueue,
  updateQueueItemStatus,
} from '../scripts/queue.mjs';

const DEFAULT_CDP_URL = 'ws://127.0.0.1:9222/devtools/browser';
const ATS_SITES = new Set([
  'hiringcafe', 'openingsfirst', 'ats_boards',
  'greenhouse', 'lever', 'ashby', 'workday',
  'icims', 'taleo', 'successfactors', 'smartrecruiters', 'bamboohr', 'workable',
  'company_portal',
]);

let _pilotModPromise = null;
function loadPilotMod() {
  return _pilotModPromise ??= import('../../../../autoapply/pilot_runtime.mjs');
}
let _autoPilotModPromise = null;
function loadAutonomousPilotMod() {
  return _autoPilotModPromise ??= import('../../../../autoapply/autonomous_pilot.mjs');
}

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '../../../..');
export const SKILL_ROOT = resolve(__dirname, '..');

const USAGE = `AutoApply Skill CLI (decoupled, deterministic, Simplify-first, Harness²-evolving)

Usage:
  apply.mjs init --pilot-dir <dir> [--resume <pdf>] [--candidate "<name>"] [--email "<email>"]
  apply.mjs doctor --pilot-dir <dir> [--cdp-url <ws-url>]
  apply.mjs browser start|stop|status --pilot-dir <dir> [--port <9222>]
  apply.mjs migrate --pilot-dir <dir>
  apply.mjs go --pilot-dir <dir> [--url <url> [--title "<title>"] | --limit <n>] [--site <site>] [--engine <legacy|v2>] [--v2-sites <csv>] [--execute --batch <id>] [--resume <pdf>] [--simplify-first | --no-simplify] [--allow-external-redirect | --native-only] [--allow-account-creation] [--attach-existing | --profile-dir <dir>] [--dashboard-url <http://127.0.0.1:4317>]
  apply.mjs queue add --pilot-dir <dir> --url <url> [--title "<title>"] [--site <site>] [--score <n>] [--source <src>]
  apply.mjs queue import --pilot-dir <dir> --file <jobs.jsonl|jobs.json>
  apply.mjs queue list --pilot-dir <dir> [--site <site>] [--status <status>]
  apply.mjs discover --pilot-dir <dir> --site <site> [--query "<q>"] [--location "<loc>"] [--limit <n>] [--include-external-redirects] [--attach-existing | --profile-dir <dir>] [--enable-ats]
  apply.mjs run --pilot-dir <dir> [--url <url> [--title "<title>"] | --limit <n>] [--site <site>] [--engine <legacy|v2>] [--v2-sites <csv>] [--execute --batch <id>] [--resume <pdf>] [--simplify-first | --no-simplify] [--allow-external-redirect | --native-only] [--allow-account-creation] [--attach-existing | --profile-dir <dir>] [--enable-ats] [--capture-on-failure] [--dashboard-url <url>]
  apply.mjs learn answer --pilot-dir <dir> --site <site|all> --question "<q>" --answer "<a1|a2>" [--control <type>]
  apply.mjs learn batch --pilot-dir <dir> (--file <answers.json> | --answers '<json>')
  apply.mjs learn pending --pilot-dir <dir>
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

function findDefaultResumePath(pilotDir, ledger) {
  if (ledger?.default_resume_path && existsSync(ledger.default_resume_path)) {
    return resolve(String(ledger.default_resume_path));
  }
  const canonicalDefault = join(pilotDir, 'resumes', 'resume.pdf');
  if (existsSync(canonicalDefault) && statSync(canonicalDefault).isFile()) {
    return canonicalDefault;
  }
  const resumesDir = join(pilotDir, 'resumes');
  if (existsSync(resumesDir)) {
    const pdfs = readdirSync(resumesDir).filter(f => /\.pdf$/i.test(f) && !f.startsWith('.')).sort();
    if (pdfs.length === 1) {
      const candidate = join(resumesDir, pdfs[0]);
      if (statSync(candidate).isFile()) return candidate;
    }
  }
  return canonicalDefault;
}

function resolveResumeSpec(pilotDir, flags, ledger) {
  const rawPath = flags.resume || findDefaultResumePath(pilotDir, ledger);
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

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function probeLoopbackTcp(host, port, timeoutMs = 400) {
  if (!LOOPBACK_HOSTS.has(String(host || '').toLowerCase())) return Promise.resolve(false);
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(ok);
    };
    const socket = createConnection({ host, port: Number(port) });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export async function checkCdpReachable(cdpUrl) {
  try {
    const parsed = new URL(cdpUrl);
    const host = parsed.hostname;
    const port = Number(parsed.port || 9222);
    if (!LOOPBACK_HOSTS.has(host.toLowerCase())) {
      return { reachable: false };
    }
    const httpUrl = `http://${host}:${port}/json/version`;
    const wsUrl = parsed.protocol === 'ws:' || parsed.protocol === 'wss:'
      ? cdpUrl
      : `ws://${host}:${port}/devtools/browser`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(httpUrl, { signal: controller.signal }).catch(() => null);
    clearTimeout(timer);
    if (res && res.ok) {
      const info = await res.json().catch(() => ({}));
      return {
        reachable: true,
        mode: 'cdp_http',
        browser: info.Browser || 'Chrome',
        http_url: httpUrl,
        ws_url: info.webSocketDebuggerUrl || wsUrl,
      };
    }
    // Chrome 136+ `chrome://inspect/#remote-debugging` listens on TCP 9222
    // and accepts WebSocket connections on ws://127.0.0.1:9222/devtools/browser
    // while intentionally returning HTTP 404 on /json/version.
    if ((res && res.status === 404) || await probeLoopbackTcp(host, port, 400)) {
      return {
        reachable: true,
        mode: 'chrome_136_ws_only',
        browser: 'Chrome (remote debugging WS)',
        http_url: httpUrl,
        ws_url: wsUrl,
        approval_prompt_expected: true,
      };
    }
    return { reachable: false, http_url: httpUrl, ws_url: wsUrl };
  } catch {
    return { reachable: false };
  }
}

export async function probeSimplifyReadiness({ cdpUrl = DEFAULT_CDP_URL, timeoutMs = 1200 } = {}) {
  for (const modPath of ['../../../../autoapply/simplify_copilot.mjs', '../../../../autoapply/cdp_bridge.mjs']) {
    try {
      const mod = await import(modPath);
      if (typeof mod?.probeSimplifyExtension === 'function') {
        return await mod.probeSimplifyExtension({ cdpUrl, timeoutMs });
      }
    } catch {
      // Module may not exist yet or probe may be unavailable in offline environments.
    }
  }
  const cdp = await checkCdpReachable(cdpUrl);
  return {
    installed: false,
    activeInCdp: false,
    extensionId: null,
    cdpReachable: Boolean(cdp.reachable),
    product: cdp.browser ?? null,
    targetTypes: {},
    localProfileDetected: false,
  };
}

export function resolveEffectiveCdpUrl(flags = {}, env = process.env, pilotDir = '') {
  if (typeof flags['cdp-url'] === 'string' && flags['cdp-url'].trim()) {
    return flags['cdp-url'].trim();
  }
  if (typeof env.AUTOAPPLY_CDP_URL === 'string' && env.AUTOAPPLY_CDP_URL.trim()) {
    return env.AUTOAPPLY_CDP_URL.trim();
  }
  if (pilotDir) {
    const metaPath = join(pilotDir, 'chrome-profile', '.autoapply-browser.json');
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
        if (
          typeof meta?.port === 'number' && Number.isFinite(meta.port) && meta.port > 0
          && typeof meta?.pid === 'number' && Number.isFinite(meta.pid) && meta.pid > 0
        ) {
          process.kill(meta.pid, 0);
          return `http://127.0.0.1:${meta.port}`;
        }
      } catch {
        // Stale metadata or dead PID; fall back to default CDP URL.
      }
    }
  }
  return DEFAULT_CDP_URL;
}

export function formatHumanOutput(cmd, payload) {
  if (!payload || typeof payload !== 'object') return `${String(payload ?? '')}\n`;
  const lines = [];
  if (cmd === 'doctor') {
    const mark = payload.ready_for_go ? '✓' : '✗';
    lines.push(`${mark} AutoApply Doctor (ready_for_go=${Boolean(payload.ready_for_go)})`);
    lines.push(`  profile_complete: ${payload.profile_complete ? '✓' : '✗'} | resume_ready: ${payload.resume_ready ? '✓' : '✗'} | cdp: ${payload.cdp?.reachable ? '✓' : '✗'}`);
    lines.push(`  queue: ${payload.queue_queued ?? 0} queued / ${payload.queue_total ?? 0} total | pending_questions: ${payload.pending_unknown_questions_count ?? 0}`);
    if (Array.isArray(payload.next_actions) && payload.next_actions.length > 0) {
      lines.push('  Next actions:');
      payload.next_actions.forEach((a, i) => {
        lines.push(`    ${i + 1}. [${a.priority}] ${a.command} — ${a.reason}`);
      });
    }
    return `${lines.join('\n')}\n`;
  }
  if (cmd === 'profile') {
    lines.push(`${payload.profile_complete ? '✓' : '✗'} Profile (complete=${Boolean(payload.profile_complete)})`);
    lines.push(`  facts: ${(payload.fact_keys_populated ?? []).join(', ') || 'none'}`);
    if (Array.isArray(payload.missing_profile_fields) && payload.missing_profile_fields.length > 0) {
      lines.push(`  missing: ${payload.missing_profile_fields.join(', ')}`);
    }
    return `${lines.join('\n')}\n`;
  }
  if (cmd === 'go' || cmd === 'run') {
    const results = Array.isArray(payload.results) ? payload.results : [];
    const okCount = results.filter(r => r.ok && !r.filtered_out).length;
    const filteredCount = results.filter(r => r.filtered_out).length;
    const errCount = results.filter(r => !r.ok).length;
    const pausedQaCount = Number(payload.paused_qa_count ?? 0) || 0;
    const postSessionCount = Array.isArray(payload.post_session_questions) ? payload.post_session_questions.length : 0;
    lines.push(`✓ ${cmd} finished: ${okCount} ok, ${filteredCount} filtered_out, ${pausedQaCount} paused_qa, ${errCount} error`);
    if (postSessionCount > 0 || pausedQaCount > 0) {
      lines.push(`  post_session_questions: ${postSessionCount} | next: ${payload.next_step_hint || 'apply.mjs learn pending --interactive --pilot-dir <dir> && apply.mjs go --resume-paused-qa'}`);
    }
    return `${lines.join('\n')}\n`;
  }
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function writeCliOutput(cmd, payload, flags = {}) {
  if (flags.compact) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  if (Boolean(process.stdout.isTTY) && !flags.json && !flags.ndjson) {
    process.stdout.write(formatHumanOutput(cmd, payload));
    return;
  }
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

export async function runDoctor({ pilotDir, ledgerPath, queuePath, cdpUrl = DEFAULT_CDP_URL, probeSimplify = probeSimplifyReadiness, compact = false, verbose = false }) {
  const lockPath = `${ledgerPath}.lock`;
  const ledgerExists = existsSync(ledgerPath);
  let ledgerSummary = null;
  let selectorDrift = [];
  let savedAnswerCount = 0;
  let redirectLineageCount = 0;
  let pendingUnknownQuestions = [];
  let simplifyMetrics = null;
  let resumeReady = false;
  let activeBatchRemaining = {};
  let isPlaceholderCandidate = true;
  let missingProfileFields = ['candidate', 'email', 'city', 'experience_years', 'notice_days'];
  let profileComplete = false;
  if (ledgerExists) {
    const rawSummary = readLedgerStatus(ledgerPath);
    const blockedKeysCount = Array.isArray(rawSummary?.blocked_keys) ? rawSummary.blocked_keys.length : 0;
    if (verbose && !compact) {
      ledgerSummary = { ...rawSummary, blocked_keys_count: blockedKeysCount };
    } else {
      const { blocked_keys: _bk, ...restSummary } = rawSummary || {};
      ledgerSummary = { ...restSummary, blocked_keys_count: blockedKeysCount };
    }
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    selectorDrift = Array.isArray(ledger.selector_drift) ? ledger.selector_drift : [];
    savedAnswerCount = Array.isArray(ledger.saved_form_answers) ? ledger.saved_form_answers.length : 0;
    redirectLineageCount = Array.isArray(ledger.redirect_lineage) ? ledger.redirect_lineage.length : 0;
    pendingUnknownQuestions = Array.isArray(ledger.pending_unknown_questions) ? ledger.pending_unknown_questions : [];
    simplifyMetrics = ledger.simplify_metrics && typeof ledger.simplify_metrics === 'object' ? ledger.simplify_metrics : null;
    const defaultResume = findDefaultResumePath(pilotDir, ledger);
    resumeReady = Boolean(defaultResume && existsSync(defaultResume) && statSync(defaultResume).isFile());
    if (ledger.playwright_batch?.limits && typeof ledger.playwright_batch.limits === 'object') {
      const usedMap = ledger.playwright_batch.used && typeof ledger.playwright_batch.used === 'object' ? ledger.playwright_batch.used : {};
      for (const [site, limit] of Object.entries(ledger.playwright_batch.limits)) {
        const usedInBatch = Number(usedMap[site] ?? 0);
        activeBatchRemaining[site] = Math.max(0, Number(limit) - (Number.isFinite(usedInBatch) ? usedInBatch : 0));
      }
    }
    isPlaceholderCandidate = !ledger.candidate || ledger.candidate === 'Alex Example' || /example\.invalid$/i.test(ledger.email || '');
    const facts = ledger.candidate_facts && typeof ledger.candidate_facts === 'object' ? ledger.candidate_facts : {};
    const missingFacts = ['city', 'experience_years', 'notice_days'].filter(k => !facts[k]);
    missingProfileFields = [
      ...(isPlaceholderCandidate ? ['candidate_identity'] : []),
      ...missingFacts,
    ];
    profileComplete = Boolean(!isPlaceholderCandidate && missingFacts.length === 0);
  }
  const queueSummary = summarizeQueue(queuePath);
  const capturedDir = join(pilotDir, 'captured-fixtures');
  const pendingFixtures = existsSync(capturedDir)
    ? readdirSync(capturedDir).filter(name => !name.startsWith('.'))
    : [];
  const cdp = await checkCdpReachable(cdpUrl);
  const relayPort = Number(process.env.AUTOAPPLY_CDP_RELAY_PORT ?? 9228) || 9228;
  let relayProbe = null;
  if (cdp.mode === 'chrome_136_ws_only') {
    const { probePersistentCdpRelay } = await import('../../../../autoapply/cdp_relay.mjs');
    relayProbe = await probePersistentCdpRelay(relayPort).catch(() => null);
  }
  const relayActive = Boolean(relayProbe?.wsEndpoint);
  // Avoid triggering Chrome 136+'s interactive "Allow remote debugging?" dialog on read-only doctor checks.
  const simplifyProbeUrl = relayActive
    ? `http://127.0.0.1:${relayPort}`
    : (cdp.mode === 'chrome_136_ws_only' ? null : cdpUrl);
  const rawSimplify = await probeSimplify({ cdpUrl: simplifyProbeUrl, timeoutMs: 1200 }).catch(() => ({
    installed: false,
    activeInCdp: false,
    cdpReachable: Boolean(cdp.reachable),
  }));
  const simplifyCopilot = (cdp.mode === 'chrome_136_ws_only' && !relayActive)
    ? { ...rawSimplify, cdpReachable: true }
    : rawSimplify;

  const recommendations = [];
  const nextActions = [];
  if (!ledgerExists) {
    recommendations.push('Run `apply.mjs init --pilot-dir <dir> --resume <pdf>` to initialize your workspace.');
    nextActions.push({ command: `apply.mjs init --pilot-dir ${pilotDir} --resume <pdf>`, reason: 'Initialize workspace', priority: 'high' });
  }
  if (ledgerExists && !resumeReady) {
    recommendations.push('Provide a reviewed PDF via `--resume <pdf>` or `apply.mjs init --resume <pdf>`.');
    nextActions.push({ command: `apply.mjs init --pilot-dir ${pilotDir} --resume <pdf>`, reason: 'Provide reviewed resume PDF', priority: 'high' });
  }
  if (ledgerExists && !profileComplete) {
    recommendations.push(`Complete candidate profile fields (${missingProfileFields.join(', ')}) before live applications.`);
    nextActions.push({ command: `apply.mjs profile show --pilot-dir ${pilotDir}`, reason: `Missing profile fields: ${missingProfileFields.join(', ')}`, priority: 'medium' });
  }
  if (existsSync(lockPath)) {
    recommendations.push('Ledger lock is active; wait for the running executor or inspect before retrying.');
    nextActions.push({ command: `apply.mjs doctor --pilot-dir ${pilotDir}`, reason: 'Wait for active ledger lock to clear', priority: 'high' });
  }
  if (!cdp.reachable) {
    recommendations.push('Start Chrome with `--remote-debugging-port=9222` so `apply.mjs go` auto-attaches with your Simplify Copilot extension.');
    nextActions.push({ command: `apply.mjs browser start --pilot-dir ${pilotDir}`, reason: 'Start dedicated Chrome with CDP', priority: 'high' });
  } else if (cdp.mode === 'chrome_136_ws_only' && !relayActive) {
    recommendations.push(`Chrome is running in \`chrome_136_ws_only\` mode (click "Allow" once on the first run; the persistent CDP relay on 127.0.0.1:${relayPort} will reuse it across future runs). Or run \`apply.mjs browser start --pilot-dir ${pilotDir}\` for a dedicated profile.`);
    nextActions.push({ command: `apply.mjs browser start --pilot-dir ${pilotDir}`, reason: 'Avoid Chrome 136+ interactive CDP prompt', priority: 'medium' });
  } else if (!simplifyCopilot?.installed && !simplifyCopilot?.activeInCdp) {
    recommendations.push('Install or enable the Simplify Copilot Chrome extension for fastest Simplify-first autofill (AutoApply will still fill 100% cleanly as fallback).');
  }
  if (pendingUnknownQuestions.length > 0) {
    recommendations.push(`Answer ${pendingUnknownQuestions.length} pending unknown question(s) via \`apply.mjs learn pending\` / \`apply.mjs learn batch\` or the Dashboard.`);
    nextActions.push({ command: `apply.mjs learn pending --interactive --pilot-dir ${pilotDir}`, reason: `Answer ${pendingUnknownQuestions.length} pending question(s)`, priority: 'medium' });
  }
  if (queueSummary.queued > 0 && ledgerExists && !existsSync(lockPath) && resumeReady) {
    nextActions.push({ command: `apply.mjs go --pilot-dir ${pilotDir} --execute --batch auto`, reason: `Process ${queueSummary.queued} queued job(s)`, priority: 'normal' });
  }

  const dbPath = join(pilotDir, 'autoapply.db');
  let sqliteReady = false;
  let crystallizationEconomics = null;
  if (existsSync(dbPath)) {
    const { openAutoApplyStore } = await import('../../../../autoapply/store.mjs');
    const store = openAutoApplyStore(dbPath, { readonly: true });
    try {
      sqliteReady = true;
      crystallizationEconomics = store.getCrystallizationEconomics();
    } finally {
      store.close();
    }
  }

  return {
    status: 'ok',
    node_version: process.version,
    pilot_dir: pilotDir,
    ledger_exists: ledgerExists,
    ledger_locked: existsSync(lockPath),
    sqlite_ready: sqliteReady,
    crystallization_economics: crystallizationEconomics,
    resume_ready: resumeReady,
    profile_complete: profileComplete,
    missing_profile_fields: missingProfileFields,
    active_batch_remaining: activeBatchRemaining,
    ledger_summary: ledgerSummary,
    saved_form_answers_count: savedAnswerCount,
    pending_unknown_questions_count: pendingUnknownQuestions.length,
    pending_unknown_questions: pendingUnknownQuestions.slice(0, 10),
    redirect_lineage_count: redirectLineageCount,
    simplify_metrics: simplifyMetrics,
    selector_drift_count: selectorDrift.length,
    selector_drift_top: selectorDrift.slice(-5),
    queue_total: queueSummary.total,
    queue_queued: queueSummary.queued,
    queue_summary: queueSummary,
    pending_captured_fixtures: pendingFixtures,
    ...(compact ? {} : { supported_sites: ALL_SUPPORTED_SITES }),
    cdp: {
      ...cdp,
      persistent_relay: relayActive ? { running: true, port: relayPort, ws_url: relayProbe.wsEndpoint } : { running: false, port: relayPort },
      ...(cdp.mode === 'chrome_136_ws_only' ? { approval_prompt_expected: !relayActive } : {}),
    },
    simplify_copilot: simplifyCopilot,
    ready_for_go: Boolean(ledgerExists && !existsSync(lockPath) && resumeReady),
    next_actions: nextActions,
    recommendations,
  };
}

async function openBrowserContext(flags, { enableAts = false, autoAttach = false, allowOpenerPopups = false, extraHosts = [], pilotDir = '', env = process.env } = {}) {
  const { DEFAULT_ALLOWED_HOSTS, ATS_ALLOWED_HOSTS } = await loadPilotMod();
  const cdpUrl = resolveEffectiveCdpUrl(flags, env, pilotDir);
  const profileDir = String(flags['profile-dir'] ?? process.env.AUTOAPPLY_PROFILE_DIR ?? '').trim();
  let attachExisting = Boolean(flags['attach-existing']);
  let detectedCdp = null;

  if (!attachExisting && autoAttach && !profileDir) {
    detectedCdp = await checkCdpReachable(cdpUrl);
    if (detectedCdp.reachable) {
      attachExisting = true;
    }
  }

  const baseHosts = enableAts
    ? [...DEFAULT_ALLOWED_HOSTS, ...ATS_ALLOWED_HOSTS]
    : [...DEFAULT_ALLOWED_HOSTS];
  const allowedHosts = flags['allowed-hosts']
    ? String(flags['allowed-hosts']).split(',').map(s => s.trim()).filter(Boolean)
    : [...new Set([...baseHosts, ...extraHosts.filter(Boolean)])];

  if (attachExisting) {
    let connectWsUrl = detectedCdp?.ws_url || cdpUrl;
    const persistentCdpEnabled = flags['no-persistent-cdp'] !== true && env.AUTOAPPLY_NO_PERSISTENT_CDP !== '1';
    const relayPort = Number(flags['cdp-relay-port'] ?? env.AUTOAPPLY_CDP_RELAY_PORT ?? 9228) || 9228;
    const targetPort = (() => {
      try { return new URL(connectWsUrl).port; } catch { return ''; }
    })();

    if (persistentCdpEnabled && targetPort !== String(relayPort)) {
      const {
        probePersistentCdpRelay,
        ensurePersistentCdpRelay,
      } = await import('../../../../autoapply/cdp_relay.mjs');
      const runningRelay = await probePersistentCdpRelay(relayPort).catch(() => null);
      if (runningRelay?.wsEndpoint) {
        connectWsUrl = runningRelay.wsEndpoint;
        process.stderr.write(`[autoapply] Reusing persistent Chrome CDP relay on 127.0.0.1:${relayPort} (no Allow prompt needed).\n`);
      } else {
        if (detectedCdp?.mode === 'chrome_136_ws_only') {
          process.stderr.write(`[autoapply] Starting allow-once Chrome CDP relay on 127.0.0.1:${relayPort} — click "Allow" in Chrome once (future runs reuse this session).\n`);
        }
        try {
          const relay = await ensurePersistentCdpRelay({
            upstreamUrl: connectWsUrl,
            relayPort,
            pilotDir: pilotDir || undefined,
          });
          if (relay?.wsEndpoint) {
            connectWsUrl = relay.wsEndpoint;
          }
        } catch (relayErr) {
          process.stderr.write(`[autoapply] Persistent CDP relay unavailable (${relayErr?.message || relayErr}); falling back to direct CDP.\n`);
        }
      }
    } else if (detectedCdp?.mode === 'chrome_136_ws_only') {
      process.stderr.write(`[autoapply] Connecting to Chrome remote debugging (${connectWsUrl}) — click "Allow" in Chrome if prompted.\n`);
    }
    const [{ openApprovedCdpBridge }, { chromium }] = await Promise.all([
      import('../../../../autoapply/cdp_bridge.mjs'),
      import('../../../../autoapply/browser_runtime.mjs'),
    ]);
    const bridge = await openApprovedCdpBridge(connectWsUrl, {
      timeoutMs: 180000,
      allowedHosts,
      allowOpenerPopups: Boolean(allowOpenerPopups),
    });
    try {
      const browser = await chromium.connectOverCDP(bridge.wsEndpoint, {
        timeout: 60000,
        noDefaults: true,
      });
      bridge.markHandshakeComplete();
      const context = browser.contexts()[0];
      if (!context) throw new Error('Existing Chrome context unavailable');
      return {
        context,
        bridge,
        simplifyExtension: bridge.simplifyExtension ?? null,
        close: async () => {
          await browser.close().catch(() => null);
          await bridge.close();
        },
        mode: 'cdp_attach',
      };
    } catch (error) {
      await bridge.close().catch(() => null);
      throw error;
    }
  }

  if (!profileDir) {
    throw new Error(
      'No Chrome CDP session detected at 127.0.0.1:9222 and no --profile-dir provided. '
      + 'Either launch Chrome with --remote-debugging-port=9222 (recommended for Simplify Copilot) or pass --profile-dir <path>.',
    );
  }
  const { openSession } = await import('../../../../autoapply/session_browser.mjs');
  const session = await openSession({ profileDir: resolve(profileDir), headless: false });
  return {
    context: session.context,
    bridge: null,
    simplifyExtension: null,
    close: () => session.close(),
    mode: 'isolated_profile',
  };
}

function parseLimitsArg(raw) {
  const limits = {};
  for (const part of String(raw ?? '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const sep = trimmed.includes('=') ? '=' : ':';
    const [site, count] = trimmed.split(sep).map(s => s.trim());
    if (!site || !/^\d+$/.test(count ?? '')) {
      throw new Error(`Invalid --limits entry "${trimmed}"; expected site=n or site:n`);
    }
    limits[site] = Number.parseInt(count, 10);
  }
  if (Object.keys(limits).length === 0) throw new Error('At least one site=n limit is required');
  return limits;
}

export async function runCli(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const { positionals, flags } = parseArgv(argv);
  const [cmd, sub] = positionals;
  const openContextFn = deps.openBrowserContext ?? openBrowserContext;
  const executeTargetFn = deps.executeUnifiedTarget ?? (async (opts) => (await loadAutonomousPilotMod()).executeUnifiedTarget(opts));
  const discoverFn = deps.discoverPortalJobs ?? (async (opts) => (await loadAutonomousPilotMod()).discoverPortalJobs(opts));
  const probeSimplifyFn = deps.probeSimplify ?? probeSimplifyReadiness;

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
      cdpUrl: resolveEffectiveCdpUrl(flags, env, paths.pilotDir),
      probeSimplify: probeSimplifyFn,
      compact: Boolean(flags.compact),
      verbose: Boolean(flags.verbose),
    });
    writeCliOutput('doctor', result, flags);
    return 0;
  }

  if (cmd === 'profile') {
    if (sub === 'show') {
      const { pilotDir, ledgerPath } = resolvePilotPaths(flags, env);
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      const isPlaceholderCandidate = !ledger.candidate || ledger.candidate === 'Alex Example' || /example\.invalid$/i.test(ledger.email || '');
      const facts = ledger.candidate_facts && typeof ledger.candidate_facts === 'object' ? ledger.candidate_facts : {};
      const factKeysPopulated = Object.keys(facts).filter(k => facts[k] !== undefined && facts[k] !== null && String(facts[k]).trim() !== '');
      const missingFacts = ['city', 'experience_years', 'notice_days'].filter(k => !facts[k]);
      const missingProfileFields = [
        ...(isPlaceholderCandidate ? ['candidate_identity'] : []),
        ...missingFacts,
      ];
      const activeBatchRemaining = {};
      if (ledger.playwright_batch?.limits && typeof ledger.playwright_batch.limits === 'object') {
        const usedMap = ledger.playwright_batch.used && typeof ledger.playwright_batch.used === 'object' ? ledger.playwright_batch.used : {};
        for (const [site, limit] of Object.entries(ledger.playwright_batch.limits)) {
          const usedInBatch = Number(usedMap[site] ?? 0);
          activeBatchRemaining[site] = Math.max(0, Number(limit) - (Number.isFinite(usedInBatch) ? usedInBatch : 0));
        }
      }
      const dbPath = join(pilotDir, 'autoapply.db');
      const result = {
        status: 'ok',
        profile_complete: Boolean(!isPlaceholderCandidate && missingFacts.length === 0),
        has_candidate_name: Boolean(ledger.candidate && ledger.candidate !== 'Alex Example'),
        has_email: Boolean(ledger.email && !/example\.invalid$/i.test(ledger.email)),
        fact_keys_populated: factKeysPopulated,
        missing_profile_fields: missingProfileFields,
        job_filters: ledger.job_filters ?? null,
        active_batch_id: ledger.playwright_batch?.id ?? null,
        active_batch_remaining: activeBatchRemaining,
        sqlite_ready: existsSync(dbPath),
      };
      writeCliOutput('profile', result, flags);
      return 0;
    }
    throw new Error(`Unknown profile subcommand: ${sub ?? '(missing)'}. Expected show.`);
  }

  if (cmd === 'browser') {
    const { pilotDir } = resolvePilotPaths(flags, env);
    const port = flags.port !== undefined ? Number(flags.port) : 9222;
    const checkCdpFn = deps.checkCdpReachable ?? checkCdpReachable;
    if (sub === 'start') {
      const launchFn = deps.launchDedicatedChrome ?? launchDedicatedChrome;
      const result = await launchFn({
        pilotDir,
        port,
        checkCdpFn,
        probeSimplifyFn,
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    if (sub === 'stop') {
      const stopFn = deps.stopDedicatedChrome ?? stopDedicatedChrome;
      const result = stopFn({ pilotDir });
      const stopRelayFn = deps.stopPersistentCdpRelay ?? (
        deps.stopDedicatedChrome
          ? null
          : (await import('../../../../autoapply/cdp_relay.mjs')).stopPersistentCdpRelay
      );
      if (stopRelayFn) {
        const relayStop = await stopRelayFn({
          pilotDir,
          relayPort: Number(flags['cdp-relay-port'] ?? env.AUTOAPPLY_CDP_RELAY_PORT ?? 9228) || 9228,
        }).catch(() => ({ stopped: false, pid: null }));
        process.stdout.write(`${JSON.stringify({ ...result, persistent_relay: relayStop }, null, 2)}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      }
      return 0;
    }
    if (sub === 'status') {
      const statusFn = deps.getDedicatedChromeStatus ?? getDedicatedChromeStatus;
      const result = await statusFn({
        pilotDir,
        port,
        checkCdpFn,
        probeSimplifyFn,
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    throw new Error(`Unknown browser subcommand: ${sub ?? '(missing)'}. Expected start, stop, or status.`);
  }

  if (cmd === 'migrate') {
    const { pilotDir } = resolvePilotPaths(flags, env);
    const { migratePilotDirToSqlite } = await import('../../../../autoapply/store.mjs');
    const result = await migratePilotDirToSqlite(pilotDir);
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
    const { pilotDir, ledgerPath, queuePath } = resolvePilotPaths(flags, env);
    const site = String(flags.site ?? '').trim().toLowerCase();
    if (!site) throw new Error('discover requires --site <hirist|naukri|cutshort|instahyre|hiringcafe>');
    const enableAts = Boolean(flags['enable-ats'] || site === 'hiringcafe' || site === 'ats_boards');
    if (ATS_SITES.has(site) && !enableAts) {
      throw new Error(`Site "${site}" requires --enable-ats`);
    }
    const limit = Number.parseInt(String(flags.limit ?? '5'), 10);
    const includeExternalRedirects = Boolean(flags['include-external-redirects'] || flags['allow-external-redirect']);
    const session = site === 'ats_boards' ? null : await openContextFn(flags, { enableAts, autoAttach: true, pilotDir, env });
    try {
      const report = await discoverFn({
        context: session?.context ?? null,
        site,
        query: typeof flags.query === 'string' ? flags.query : undefined,
        location: typeof flags.location === 'string' ? flags.location : undefined,
        searchUrl: typeof flags['search-url'] === 'string' ? flags['search-url'] : undefined,
        boardsFile: typeof flags['boards-file'] === 'string' ? flags['boards-file'] : undefined,
        ledgerPath,
        limit,
        nativeOnly: !includeExternalRedirects,
      });
      const jobs = Array.isArray(report?.jobs) ? report.jobs : (Array.isArray(report) ? report : []);
      const ledger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
      const queued = appendQueueItems(queuePath, jobs.map(j => ({
        url: j.jobUrl || j.url,
        site: j.site || site,
        title: j.title || j.expectedTitle || '',
        company: j.company || '',
        score: j.score ?? 0,
        source: `discover:${site}`,
        external_redirect: Boolean(j.external_redirect),
      })), { ledger });
      process.stdout.write(`${JSON.stringify({
        site,
        discovered: jobs.length,
        include_external_redirects: includeExternalRedirects,
        queued,
      }, null, 2)}\n`);
      return 0;
    } finally {
      await session?.close().catch(() => {});
    }
  }

  if (cmd === 'run' || cmd === 'go') {
    const isGo = cmd === 'go';
    const { pilotDir, ledgerPath, queuePath } = resolvePilotPaths(flags, env);
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    const execute = Boolean(flags.execute);
    const rawBatchFlag = typeof flags.batch === 'string' ? flags.batch.trim() : '';
    const batchId = rawBatchFlag === 'auto'
      ? (ledger?.playwright_batch?.id ?? null)
      : (rawBatchFlag || null);
    const simplifyFirst = flags['no-simplify'] ? false : true;
    const allowExternalRedirect = flags['native-only'] ? false : true;
    const allowAccountCreation = Boolean(flags['allow-account-creation']);
    const captureOnFailure = Boolean(flags['capture-on-failure']);
    const rawEngine = typeof flags.engine === 'string' ? flags.engine.trim().toLowerCase() : 'legacy';
    const engine = rawEngine === 'v2' ? 'v2' : 'legacy';
    const v2Sites = typeof flags['v2-sites'] === 'string'
      ? flags['v2-sites'].split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      : [];
    const { createHandoverRequester, redactForStdout, validateDashboardUrl } = await loadPilotMod();
    const dashboardUrl = flags['dashboard-url']
      ? validateDashboardUrl(flags['dashboard-url'])
      : (env.AUTOAPPLY_DASHBOARD_URL ? validateDashboardUrl(env.AUTOAPPLY_DASHBOARD_URL) : null);

    if (execute && !batchId) {
      throw new Error('Live execution (--execute) requires explicit --batch <batchId> matching pilot-ledger.json');
    }
    const discoverSites = isGo && typeof flags.discover === 'string'
      ? flags.discover.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      : [];
    const { resumePath, resumeSha256 } = resolveResumeSpec(pilotDir, flags, ledger);

    const requeueFailed = Boolean(flags['requeue-failed']);
    if (requeueFailed && typeof flags.url !== 'string') {
      const reqRes = requeueNonBlockedFailed(queuePath, {
        ledger,
        site: typeof flags.site === 'string' ? flags.site : null,
      });
      if (reqRes.requeued > 0 || reqRes.skipped_blocked > 0) {
        process.stderr.write(`[${cmd}] requeue-failed: requeued=${reqRes.requeued}, skipped_blocked=${reqRes.skipped_blocked}\n`);
      }
    }

    let targets = [];
    const extraHosts = [];
    if (typeof flags.url === 'string') {
      const rawUrl = flags.url.trim();
      const classified = classifySiteAndUrl(rawUrl, { allowLoopback: Boolean(flags['allow-loopback']) });
      const site = typeof flags.site === 'string' ? flags.site.toLowerCase() : classified.site;
      let canonical;
      if (site === 'company_portal' || site === 'custom' || TIER2_ATS_SITES.has(site)) {
        canonical = canonicalExternalKey(site, rawUrl, { allowLoopback: Boolean(flags['allow-loopback']) });
      } else {
        try {
          canonical = canonicalJob(site, rawUrl);
        } catch (err) {
          if (typeof flags.site === 'string' && !isGo) throw err;
          canonical = canonicalExternalKey(site, rawUrl, { allowLoopback: Boolean(flags['allow-loopback']) });
        }
      }
      if (classified.host) extraHosts.push(classified.host);
      targets = [{
        key: canonical.key,
        site,
        portal_type: classified.portalType,
        url: canonical.url,
        title: String(flags.title ?? '').trim(),
        fromQueue: false,
      }];
    } else if (discoverSites.length === 0) {
      const limit = Number.parseInt(String(flags.limit ?? '3'), 10);
      targets = pickNextJobs(queuePath, {
        site: typeof flags.site === 'string' ? flags.site : null,
        limit,
        ledger,
        includePreflightReady: execute,
        includePausedQa: Boolean(flags['resume-paused-qa']),
      }).map(item => {
        try { extraHosts.push(new URL(item.url).hostname.toLowerCase()); } catch {}
        return { ...item, fromQueue: true };
      });
    }

    if (discoverSites.length === 0 && targets.length === 0) {
      process.stdout.write(`${JSON.stringify({
        status: 'idle',
        reason: 'no_eligible_jobs',
        hint: 'Add jobs via `apply.mjs queue add --url <url>` or `apply.mjs discover --site naukri --include-external-redirects`.',
        results: [],
      }, null, 2)}\n`);
      return 0;
    }

    const enableAtsForDirectTargets = Boolean(flags['enable-ats'] || isGo);
    const enableAtsForContext = Boolean(enableAtsForDirectTargets || allowExternalRedirect);

    const validateTargets = (list) => {
      for (const target of list) {
        if (ATS_SITES.has(target.site) && !enableAtsForDirectTargets) {
          throw new Error(`Target site "${target.site}" requires --enable-ats`);
        }
        if (!target.title && (execute || !isGo)) {
          throw new Error(`Target ${target.url} requires an exact title (--title or queue title) before running.`);
        }
      }
    };
    validateTargets(targets);

    const session = await openContextFn(flags, {
      enableAts: enableAtsForContext,
      autoAttach: isGo || !flags['profile-dir'],
      allowOpenerPopups: allowExternalRedirect,
      extraHosts,
      pilotDir,
      env,
    });
    const ndjson = Boolean(flags.ndjson);
    const lowMemory = Boolean(flags['low-memory']) || (totalmem() <= 8.5 * 1024 ** 3);
    const qaMode = flags['qa-mode'] === 'interactive'
      ? 'interactive'
      : ((flags['qa-mode'] === 'post_session' || targets.length > 1 || discoverSites.length > 0) ? 'post_session' : 'interactive');
    const freshnessWindows = typeof flags['freshness-windows'] === 'string'
      ? flags['freshness-windows'].split(',').map(s => Number.parseInt(s.trim(), 10)).filter(n => Number.isFinite(n) && n > 0)
      : undefined;
    const results = [];
    const unknownQuestionsCollected = [];
    const pausedQaKeys = new Set();
    let externalPortalHops = 0;
    let naukriNativeDailyCapped = false;
    const humanGatesNeeded = [];
    let totalSimplifyFilled = 0;
    let totalAutoapplyFilled = 0;
    const noopCapture = async (page, stage) => ({ stage, url: page.url() });
    const baseRequestHandover = dashboardUrl
      ? createHandoverRequester(Number(flags['handover-timeout-ms'] ?? 120000), { dashboardUrl })
      : undefined;
    const DEFERRED_QA_KINDS = new Set([
      'unknown_question',
      'form_question',
      'chatbot_question',
      'screening_question',
      'ats_field',
      'questionnaire',
    ]);
    const makeTargetRequestHandover = (target) => {
      if (qaMode !== 'post_session') return baseRequestHandover;
      return async (req) => {
        if (DEFERRED_QA_KINDS.has(req?.kind)) {
          const qText = String(req.question || req.questionText || req.label || req.message || 'Unknown question').trim();
          const controlType = req.control_type || req.controlType || 'text';
          const options = Array.isArray(req.options) && req.options.length ? req.options : undefined;
          const qItem = {
            site: req.site || target.site,
            question: qText,
            control_type: controlType,
            ...(options ? { options } : {}),
            job_key: target.key,
          };
          unknownQuestionsCollected.push(qItem);
          pausedQaKeys.add(target.key);
          try {
            const ledgerData = JSON.parse(readFileSync(ledgerPath, 'utf8'));
            if (!Array.isArray(ledgerData.pending_unknown_questions)) {
              ledgerData.pending_unknown_questions = [];
            }
            const normQ = qText.toLowerCase().replace(/\s+/g, ' ').trim();
            const already = ledgerData.pending_unknown_questions.some(
              p => String(p.question || '').toLowerCase().replace(/\s+/g, ' ').trim() === normQ && p.site === qItem.site,
            );
            if (!already) {
              ledgerData.pending_unknown_questions.push({
                site: qItem.site,
                question: qText,
                control_type: controlType,
                ...(options ? { options } : {}),
                job_key: target.key,
                recorded_at: new Date().toISOString(),
              });
              writeFileSync(ledgerPath, `${JSON.stringify(ledgerData, null, 2)}\n`, 'utf8');
            }
          } catch {
            // Non-fatal if ledger write fails; post_session_questions[] still captures it
          }
          if (target.fromQueue) {
            updateQueueItemStatus(queuePath, target.key, 'paused_qa', { note: 'deferred_to_post_session' });
          }
          return { abort: true, reason: 'deferred_to_post_session' };
        }
        return baseRequestHandover ? baseRequestHandover(req) : undefined;
      };
    };

    try {
      if (discoverSites.length > 0) {
        const discoverLimit = Number.parseInt(String(flags['discover-limit'] ?? flags.limit ?? '5'), 10);
        const includeExternalRedirects = flags['native-only']
          ? false
          : (flags['include-external-redirects'] === undefined && flags['allow-external-redirect'] === undefined
            ? true
            : Boolean(flags['include-external-redirects'] || flags['allow-external-redirect']));
        const queries = typeof flags.queries === 'string'
          ? flags.queries.split(',').map(s => s.trim()).filter(Boolean)
          : (typeof flags.query === 'string' ? [flags.query.trim()].filter(Boolean) : undefined);
        const locations = typeof flags.locations === 'string'
          ? flags.locations.split(',').map(s => s.trim()).filter(Boolean)
          : (typeof flags.location === 'string' ? [flags.location.trim()].filter(Boolean) : undefined);
        await Promise.all(discoverSites.map(async (dSite) => {
          try {
            const report = await discoverFn({
              context: session.context,
              site: dSite,
              query: typeof flags.query === 'string' ? flags.query : undefined,
              queries,
              location: typeof flags.location === 'string' ? flags.location : undefined,
              locations,
              searchUrl: typeof flags['search-url'] === 'string' ? flags['search-url'] : undefined,
              boardsFile: typeof flags['boards-file'] === 'string' ? flags['boards-file'] : undefined,
              ledgerPath,
              limit: discoverLimit,
              nativeOnly: !includeExternalRedirects,
              ...(freshnessWindows?.length ? { freshnessWindows } : {}),
            });
            const jobs = Array.isArray(report?.jobs) ? report.jobs : (Array.isArray(report) ? report : []);
            appendQueueItems(queuePath, jobs.map(j => ({
              url: j.jobUrl || j.url,
              site: j.site || dSite,
              title: j.title || j.expectedTitle || '',
              company: j.company || '',
              score: j.score ?? 0,
              source: `discover:${dSite}`,
              external_redirect: Boolean(j.external_redirect),
            })), { ledger, requeueFailed });
            let diag = '';
            if (report && typeof report === 'object') {
              diag = ` (links=${report.links_found ?? report.total_observed ?? report.total_links ?? '?'}, seen=${report.skipped_seen ?? '?'}, filtered=${report.skipped_filtered ?? '?'})`;
              if (jobs.length === 0) {
                diag += ` url=${report.final_url || report.feed_url || '?'}`;
                if (report.diagnostic) diag += ` diag=${report.diagnostic}`;
                if (dSite === 'hiringcafe') {
                  diag += ` source=${report.discovery_source || '?'}`;
                  if (report.observed_json) {
                    diag += ` json=${JSON.stringify(report.observed_json || []).slice(0, 120)}`;
                  }
                }
                const diagStr = String(report.diagnostic || '');
                const finalUrl = String(report.final_url || report.feed_url || '');
                const isHumanGate = /conflicting_accounts|no_api_or_dom_jobs|cf-mitigated|cloudflare|captcha|login_required/i.test(diagStr)
                  || /login|signin|conflicting_accounts/i.test(finalUrl);
                if (isHumanGate) {
                  const reason = diagStr || 'login_required';
                  const action = /conflicting_accounts/i.test(reason + finalUrl)
                    ? 'Resolve conflicting accounts in browser and re-run'
                    : (/cf-mitigated|cloudflare|no_api_or_dom_jobs|captcha/i.test(reason)
                      ? 'Complete Cloudflare/CAPTCHA verification in browser and re-run'
                      : 'Sign in to portal in browser and re-run');
                  humanGatesNeeded.push({
                    site: dSite,
                    reason,
                    url: finalUrl || null,
                    action,
                  });
                  process.stderr.write(`[go] awaiting_human_gate on ${dSite}: reason=${reason} url=${finalUrl || '?'}\n`);
                }
              }
            }
            process.stderr.write(`[go] discovered ${jobs.length} eligible job(s) on ${dSite}${diag}\n`);
          } catch (err) {
            process.stderr.write(`[go] discover ${dSite} skipped: ${String(err?.message ?? err).slice(0, 140)}\n`);
          }
        }));
        if (typeof flags.url !== 'string') {
          const limit = Number.parseInt(String(flags.limit ?? '3'), 10);
          targets = pickNextJobs(queuePath, {
            site: typeof flags.site === 'string' ? flags.site : null,
            limit,
            ledger,
            includePreflightReady: execute,
            includePausedQa: Boolean(flags['resume-paused-qa']),
          }).map(item => ({ ...item, fromQueue: true }));
        }
        if (targets.length === 0) {
          process.stdout.write(`${JSON.stringify({
            status: 'idle',
            reason: 'no_eligible_jobs',
            discovered_sites: discoverSites,
            ...(humanGatesNeeded.length > 0 ? { human_gates_needed: humanGatesNeeded } : {}),
            results: [],
          }, null, 2)}\n`);
          return 0;
        }
        validateTargets(targets);
      }
      const totalTargets = targets.length;
      let completedTargets = 0;
      const nonBlockingAssisted = flags['blocking-assisted'] ? false : (targets.length > 1);
      const runOneTarget = async (target) => {
        if (naukriNativeDailyCapped && target.site === 'naukri' && !target.external_redirect) {
          if (target.fromQueue) {
            updateQueueItemStatus(queuePath, target.key, 'paused_daily_limit', { note: 'naukri_403009_native_daily_cap' });
          }
          const pausedEntry = redactForStdout({
            key: target.key,
            site: target.site,
            ok: true,
            status: 'paused_daily_limit',
            reason: 'naukri_403009_native_daily_cap',
          });
          results.push(pausedEntry);
          if (ndjson) process.stdout.write(`${JSON.stringify(pausedEntry)}\n`);
          completedTargets += 1;
          process.stderr.write(`[go] (${completedTargets}/${totalTargets}) ${target.site} ${target.key} -> paused_daily_limit (native)\n`);
          return 'continue';
        }
        const benchmark = new PilotBenchmark();
        let expectedTitle = target.title;
        if (!expectedTitle && isGo && !execute) {
          // Effortless safe dry-run: inspect H1 title when omitted on `apply.mjs go --url ...`
          const probePage = await session.context.newPage();
          try {
            await probePage.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
            const h1 = await probePage.locator('h1').first().innerText({ timeout: 5000 }).catch(() => '');
            expectedTitle = String(h1 || '').replace(/\s+/g, ' ').trim() || target.key;
          } finally {
            await probePage.close().catch(() => null);
          }
        }
        try {
          const out = await executeTargetFn({
            context: session.context,
            ledgerPath,
            capture: noopCapture,
            benchmark,
            cdpBridge: session.bridge ?? null,
            requestHandover: makeTargetRequestHandover(target),
            onQueueHop: target.fromQueue
              ? (hop) => {
                try {
                  recordQueueRedirectHop(queuePath, target.key, {
                    targetUrl: hop.targetUrl,
                    targetSite: hop.targetSite,
                    targetKey: hop.targetKey,
                    portalType: hop.portalType,
                    status: execute
                      ? (hop.status === 'submitted' ? 'submitted' : (hop.status || 'assisted_queue'))
                      : (hop.status === 'assisted_queue' ? 'assisted_queue' : 'preflight_ready'),
                    simplifyFilled: hop.simplifyFilled,
                    autoapplyFilled: hop.autoapplyFilled,
                  });
                } catch {}
              }
              : null,
            command: {
              site: target.site,
              execute,
              batchId,
              jobUrl: target.url,
              expectedTitle,
              sourceKey: target.source_key ?? target.key,
              resumePath,
              resumeSha256,
              pilotDir,
              tailorResume: !flags['no-tailor'],
              ...(typeof flags['resume-profile'] === 'string' && flags['resume-profile'].trim()
                ? { resumeProfilePath: flags['resume-profile'].trim() }
                : {}),
              ...(target.description || target.bodySnippet || target.jdText
                ? { jobDescription: target.description ?? target.bodySnippet ?? target.jdText }
                : {}),
              simplifyFirst,
              allowExternalRedirect,
              allowAccountCreation,
              allowScreeningAutoFill: true,
              nonBlockingAssisted,
              atsMode: typeof flags['ats-mode'] === 'string' ? flags['ats-mode'] : 'draft',
              allowMixedProfile: Boolean(flags['allow-mixed-profile']),
              allowIncompleteOnboarding: Boolean(flags['allow-incomplete-onboarding']),
              profile_accuracy_user_confirmed: Boolean(flags['allow-incomplete-onboarding']),
              skipDashboardResumeUpload: flags['force-resume-upload'] ? false : Boolean(flags['skip-dashboard-resume-upload'] ?? (target.site === 'cutshort')),
              allowLoopback: Boolean(flags['allow-loopback']),
              allowLoopbackTargets: Boolean(flags['allow-loopback']),
              engine,
              v2Sites,
            },
          });

          if (out?.chained_external_portal) externalPortalHops += 1;
          if (out?.simplify?.filledCount) totalSimplifyFilled += Number(out.simplify.filledCount) || 0;
          if (out?.autoapply?.filledCount) totalAutoapplyFilled += Number(out.autoapply.filledCount) || 0;
          if (Array.isArray(out?.autoapply?.unknownQuestions) && out.autoapply.unknownQuestions.length > 0) {
            unknownQuestionsCollected.push(...out.autoapply.unknownQuestions.map(q => ({
              site: out.target_site || target.site,
              ...(typeof q === 'string' ? { question: q } : q),
            })));
          }

          const okEntry = redactForStdout({ key: target.key, site: target.site, ok: true, result: out });
          results.push(okEntry);
          if (ndjson) process.stdout.write(`${JSON.stringify(okEntry)}\n`);
          if (target.fromQueue && !out?.chained_external_portal && !pausedQaKeys.has(target.key)) {
            const nextStatus = out?.reason === 'deferred_to_post_session'
              ? 'paused_qa'
              : (execute
                ? (out?.status === 'submitted' ? 'submitted' : (out?.status || 'completed'))
                : (out?.status === 'assisted_queue' ? 'assisted_queue' : 'preflight_ready'));
            if (nextStatus === 'paused_qa') pausedQaKeys.add(target.key);
            updateQueueItemStatus(queuePath, target.key, nextStatus, {
              note: out?.status ?? 'ok',
              extra: {
                ...(out?.simplify?.filledCount != null ? { simplify_filled: Number(out.simplify.filledCount) || 0 } : {}),
                ...(out?.autoapply?.filledCount != null ? { autoapply_filled: Number(out.autoapply.filledCount) || 0 } : {}),
              },
            });
          }
          completedTargets += 1;
          const sf = Number(out?.simplify?.filledCount ?? 0) || 0;
          const af = Number(out?.autoapply?.filledCount ?? 0) || 0;
          process.stderr.write(`[go] (${completedTargets}/${totalTargets}) ${target.site} ${target.key} -> ${out?.status ?? 'ok'} (simplify=${sf}, autoapply=${af})\n`);
        } catch (err) {
          let capturedFixtureDir = null;
          if (captureOnFailure) {
            const pages = session.context.pages();
            const activePage = pages[pages.length - 1];
            if (activePage) {
              const slug = `${target.site}-${Date.now()}`;
              capturedFixtureDir = join(pilotDir, 'captured-fixtures', slug);
              const { captureSanitizedFixtureFromPage } = await import('../scripts/snapshot_dom.mjs');
              await captureSanitizedFixtureFromPage(activePage, {
                outDir: capturedFixtureDir,
                site: target.site,
                controlName: 'apply_button',
                failureNote: String(err?.message ?? err),
                sensitiveStrings: [ledger.candidate, ledger.email].filter(Boolean),
              }).catch(() => { capturedFixtureDir = null; });
            }
          }
          const errMsg = String(err?.message ?? err);
          const isPausedQa = pausedQaKeys.has(target.key) || /deferred_to_post_session/i.test(errMsg);
          const isFilteredOut = !isPausedQa && /Job skipped by suitability filter/i.test(errMsg);
          const isNaukriDailyCap = !isPausedQa && target.site === 'naukri' && /403009|daily application limit reached/i.test(errMsg);
          const isBatchLimit = !isPausedQa && !isFilteredOut && /batch limit was consumed|rate cap.*exceeded|daily application limit reached|403009/i.test(errMsg);
          if (isNaukriDailyCap) {
            naukriNativeDailyCapped = true;
          }
          if (isPausedQa) pausedQaKeys.add(target.key);
          const errEntry = redactForStdout(isPausedQa
            ? {
                key: target.key,
                site: target.site,
                ok: true,
                status: 'paused_qa',
                reason: 'deferred_to_post_session',
                error: errMsg,
              }
            : (isFilteredOut
              ? {
                  key: target.key,
                  site: target.site,
                  ok: true,
                  filtered_out: true,
                  status: 'filtered_out',
                  filter_reason: errMsg,
                }
              : {
                  key: target.key,
                  site: target.site,
                  ok: false,
                  error: errMsg,
                  captured_fixture: capturedFixtureDir,
                }));
          results.push(errEntry);
          if (ndjson) process.stdout.write(`${JSON.stringify(errEntry)}\n`);
          if (target.fromQueue && isPausedQa) {
            updateQueueItemStatus(queuePath, target.key, 'paused_qa', { note: 'deferred_to_post_session' });
          } else if (target.fromQueue && isNaukriDailyCap) {
            updateQueueItemStatus(queuePath, target.key, 'paused_daily_limit', { note: errMsg.slice(0, 180) });
          } else if (target.fromQueue && !isBatchLimit) {
            updateQueueItemStatus(queuePath, target.key, isFilteredOut ? 'filtered_out' : 'failed', { note: errMsg.slice(0, 180) });
          }
          completedTargets += 1;
          const label = isPausedQa ? 'paused_qa' : (isFilteredOut ? 'filtered_out' : (isNaukriDailyCap ? 'paused_daily_limit' : (isBatchLimit ? 'batch_limit_reached' : 'error')));
          process.stderr.write(`[go] (${completedTargets}/${totalTargets}) ${target.site} ${target.key} -> ${label} (simplify=0, autoapply=0)\n`);
          if (isBatchLimit && !isNaukriDailyCap) return 'stop_lane';
        }
        return 'continue';
      };

      const siteGroups = new Map();
      for (const target of targets) {
        const laneKey = target.site || 'unknown';
        if (!siteGroups.has(laneKey)) siteGroups.set(laneKey, []);
        siteGroups.get(laneKey).push(target);
      }

      if (siteGroups.size > 1 && !flags.sequential && !lowMemory) {
        await Promise.all(
          Array.from(siteGroups.values()).map(async (laneTargets) => {
            for (const target of laneTargets) {
              if (await runOneTarget(target) === 'stop_lane') break;
            }
          })
        );
      } else {
        for (const target of targets) {
          if (await runOneTarget(target) === 'stop_lane') break;
        }
      }
    } finally {
      await session?.close().catch(() => {});
    }

    const seenQuestions = new Set();
    const postSessionQuestions = [];
    for (const q of unknownQuestionsCollected) {
      const norm = `${String(q?.site || 'all').toLowerCase()}::${String(q?.question || '').trim().toLowerCase()}`;
      if (!seenQuestions.has(norm)) {
        seenQuestions.add(norm);
        postSessionQuestions.push(q);
      }
    }
    const pausedQaCount = pausedQaKeys.size;
    const summaryPayload = {
      command: cmd,
      mode: session.mode,
      execute,
      low_memory: lowMemory,
      qa_mode: qaMode,
      batchId: execute ? batchId : null,
      simplify_first: simplifyFirst,
      allow_external_redirect: allowExternalRedirect,
      external_portal_hops: externalPortalHops,
      simplify_summary: {
        simplify_filled_fields: totalSimplifyFilled,
        autoapply_filled_fields: totalAutoapplyFilled,
      },
      unknown_questions: unknownQuestionsCollected,
      post_session_questions: postSessionQuestions,
      paused_qa_count: pausedQaCount,
      ...((postSessionQuestions.length > 0 || pausedQaCount > 0) ? {
        next_step_hint: `apply.mjs learn pending --interactive --pilot-dir ${pilotDir} (then re-run with --resume-paused-qa)`,
      } : {}),
      ...(humanGatesNeeded.length > 0 ? { human_gates_needed: humanGatesNeeded } : {}),
      results,
    };
    if (!ndjson) {
      writeCliOutput(cmd, summaryPayload, flags);
    }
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
    if (sub === 'batch') {
      const file = typeof flags.file === 'string' ? flags.file.trim() : '';
      const rawJson = typeof flags.answers === 'string' ? flags.answers.trim() : '';
      if (!file && !rawJson) {
        throw new Error('learn batch requires --file <answers.json> or --answers \'<json-array>\'');
      }
      const parsed = JSON.parse(file ? readFileSync(resolve(file), 'utf8') : rawJson);
      const entries = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.answers) ? parsed.answers : null);
      if (!Array.isArray(entries) || entries.length === 0) {
        throw new Error('learn batch expects a non-empty JSON array of { question, answer|values, site?, controlType? }');
      }
      const result = upsertSavedFormAnswersBatch(ledgerPath, entries.map(e => ({
        ...e,
        source: e?.source || 'skill_cli_learn_batch',
      })));
      process.stdout.write(`${JSON.stringify({ status: 'batch_learned', ...result }, null, 2)}\n`);
      return 0;
    }
    if (sub === 'pending') {
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      const pending = Array.isArray(ledger.pending_unknown_questions) ? ledger.pending_unknown_questions : [];
      if (flags.interactive) {
        let rl = null;
        const promptFn = deps.promptAnswer ?? (async (q) => {
          if (!rl) {
            const { createInterface } = await import('node:readline/promises');
            rl = createInterface({ input: process.stdin, output: process.stdout });
          }
          const optsHint = Array.isArray(q.options) && q.options.length ? ` [${q.options.join(', ')}]` : '';
          return rl.question(`[${q.site || 'all'}] ${q.question}${optsHint}: `);
        });
        const answersToSave = [];
        try {
          for (const q of pending) {
            const rawResp = await promptFn(q);
            const ans = rawResp && typeof rawResp === 'object'
              ? String(rawResp.answer ?? '').trim()
              : String(rawResp ?? '').trim();
            const scope = rawResp && typeof rawResp === 'object' && rawResp.scope === 'job_specific'
              ? 'job_specific'
              : 'reusable';
            if (ans) {
              answersToSave.push({
                site: q.site || 'all',
                question: q.question,
                controlType: q.control_type || 'text',
                answer: ans,
                scope,
                job_key: q.job_key ?? null,
                source: 'skill_cli_learn_interactive',
              });
            }
          }
        } finally {
          if (rl) rl.close();
        }
        const savedResult = answersToSave.length > 0
          ? upsertSavedFormAnswersBatch(ledgerPath, answersToSave)
          : { added: 0, updated: 0, total: 0 };
        process.stdout.write(`${JSON.stringify({ status: 'interactive_learned', answered: answersToSave.length, ...savedResult }, null, 2)}\n`);
        return 0;
      }
      process.stdout.write(`${JSON.stringify({
        pending_count: pending.length,
        items: pending,
        template: pending.map(q => ({
          site: q.site || 'all',
          question: q.question,
          controlType: q.control_type || 'text',
          answer: '',
          ...(Array.isArray(q.options) && q.options.length ? { options: q.options } : {}),
        })),
      }, null, 2)}\n`);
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
    throw new Error(`Unknown learn subcommand: ${sub ?? '(missing)'}. Expected answer, batch, pending, or drift.`);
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
    const { pilotDir, ledgerPath } = resolvePilotPaths(flags, env);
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
      if (!attemptId) {
        throw new Error('reconcile mark-unconfirmed requires --attempt-id');
      }
      let evidencePath = String(flags['evidence-path'] ?? '').trim();
      if (!evidencePath) {
        const capturesDir = join(pilotDir, 'captures');
        mkdirSync(capturesDir, { recursive: true });
        const prefix = attemptId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'attempt';
        evidencePath = join(capturesDir, `recover-${prefix}.json`);
        writeFileSync(evidencePath, `${JSON.stringify({
          attempt_id: attemptId,
          recorded_at: new Date().toISOString(),
          source: 'cli_mark_unconfirmed',
          note: typeof flags.note === 'string' ? flags.note : null,
        }, null, 2)}\n`, { mode: 0o600 });
        try { chmodSync(evidencePath, 0o600); } catch {}
      }
      const attempt = markAttemptUnconfirmed(ledgerPath, attemptId, {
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
