import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_QA_SITES,
  ALL_SUPPORTED_SITES,
  advancePilotBatch,
  classifySiteAndUrl,
  clearOpenRouterMappings,
  deleteOpenRouterMapping,
  deleteSavedFormAnswer,
  exportPreferencesSnapshot,
  importPreferencesSnapshot,
  recordReconciliation,
  recordSimplifyMetrics,
  updateAssistedAtsQueueStatus,
  updateCandidatePreferences,
  upsertOpenRouterMapping,
  upsertSavedFormAnswer,
  upsertSavedFormAnswersBatch,
} from './pilot_guard.mjs';
import {
  appendQueueItems,
  readQueue,
  summarizeQueue,
  updateQueueItemStatus,
} from '../.agents/skills/autoapply/scripts/queue.mjs';
import { buildSummary } from '../scripts/benchmark_summary.mjs';
import { promotePlaybookCandidate } from '../evolve/promoter.mjs';
import { openAutoApplyStore } from './store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_PATH = resolve(__dirname, 'dashboard_ui.html');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LOOPBACK_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'DELETE']);
const ALLOWED_QA_CONTROL_TYPES = new Set(['any', 'text', 'radio', 'checkbox', 'chip']);
const SENSITIVE_QUESTION_RE = /\b(gender|sex|race|ethnicity|hispanic|latino|veteran|disability|disabled|handicap|lgbtq|sexual\s+orientation|marital\s+status|religion|caste|nationality|citizenship|passport|ssn|social\s+security|aadhaar|pan\s+card|tax\s+id|bank\s+account|password|otp|pin|credit\s+card|consent|agree\s+to\s+(?:the\s+)?terms|privacy\s+policy|background\s+check|drug\s+test|criminal|felony|conviction|signature|sign\s+here|date\s+of\s+birth|dob)\b/i;
const MAX_RESOLVED_HANDOVERS = 200;
const KNOWN_SITES = ['hirist', 'naukri', 'cutshort', 'instahyre'];
const ALLOWED_CONTROL_ACTIONS = new Set([
  'pause_portal',
  'resume_portal',
  'dry_run',
  'run_batch',
  'run_go',
  'preflight_queue',
  'auto_reconcile',
  'reconcile_all',
  'discover_hiringcafe',
  'discover_naukri',
  'discover_naukri_external',
]);
const ALLOWED_QUEUE_STATUSES = new Set([
  'queued', 'preflight_ready', 'submitted', 'assisted_queue', 'blocked', 'failed', 'dismissed',
]);

async function probeSimplifyStatusSafe(cdpUrl) {
  if (!cdpUrl) {
    return {
      installed: false,
      activeInCdp: false,
      cdpReachable: false,
      checked_at: new Date().toISOString(),
    };
  }
  for (const modPath of ['./simplify_copilot.mjs', './cdp_bridge.mjs']) {
    try {
      const mod = await import(modPath);
      if (typeof mod?.probeSimplifyExtension === 'function') {
        const res = await mod.probeSimplifyExtension({ cdpUrl, timeoutMs: 1200 });
        return { ...res, checked_at: new Date().toISOString() };
      }
    } catch {
      // Fall through if module or probe is unavailable.
    }
  }
  try {
    const parsed = new URL(cdpUrl);
    const httpUrl = `http://${parsed.hostname}:${parsed.port || 9222}/json/version`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1000);
    const res = await fetch(httpUrl, { signal: controller.signal }).catch(() => null);
    clearTimeout(timer);
    if (res && res.ok) {
      const info = await res.json().catch(() => ({}));
      return {
        installed: false,
        activeInCdp: false,
        cdpReachable: true,
        product: info.Browser || 'Chrome',
        checked_at: new Date().toISOString(),
      };
    }
  } catch {}
  return {
    installed: false,
    activeInCdp: false,
    cdpReachable: false,
    checked_at: new Date().toISOString(),
  };
}

function buildSiteCoverage(ledger, queueSummary) {
  const bySiteQueue = queueSummary?.by_site || {};
  const attempts = Array.isArray(ledger?.playwright_attempts) ? ledger.playwright_attempts : [];
  const assisted = Array.isArray(ledger?.assisted_ats_queue) ? ledger.assisted_ats_queue : [];
  const lineage = Array.isArray(ledger?.redirect_lineage) ? ledger.redirect_lineage : [];

  const countsFor = (site) => ({
    site,
    queued: Number(bySiteQueue[site]) || 0,
    attempts: attempts.filter(a => a?.site === site).length,
    assisted: assisted.filter(a => a?.ats === site || a?.source_site === site).length,
    redirect_hops: lineage.filter(l => l?.source_site === site || l?.target_site === site).length,
  });

  return {
    indian_portals: ['naukri', 'cutshort', 'hirist', 'instahyre'].map(s => ({ ...countsFor(s), mode: 'auto_and_external_chain' })),
    aggregators: ['hiringcafe', 'openingsfirst'].map(s => ({ ...countsFor(s), mode: 'discovery_to_ats' })),
    tier1_ats: ['greenhouse', 'lever', 'ashby', 'workday'].map(s => ({ ...countsFor(s), mode: 'simplify_first_draft_or_batch' })),
    tier2_assisted: ['icims', 'taleo', 'successfactors', 'smartrecruiters', 'bamboohr', 'workable', 'company_portal'].map(s => ({ ...countsFor(s), mode: 'simplify_first_draft_only' })),
    supported_sites: ALL_SUPPORTED_SITES,
  };
}

/**
 * Validate that the requested bind host is strictly loopback.
 */
export function assertLoopbackHost(host) {
  const normalized = String(host ?? '').trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(`Dashboard server must bind strictly to loopback (127.0.0.1, localhost, or ::1); got "${host}"`);
  }
  return normalized === '[::1]' ? '::1' : normalized;
}

function isLoopbackHostHeader(hostHeader) {
  return typeof hostHeader === 'string' && LOOPBACK_HOST_HEADER_RE.test(hostHeader.trim());
}

function isLoopbackOriginHeader(originHeader) {
  return typeof originHeader === 'string' && LOOPBACK_ORIGIN_RE.test(originHeader.trim());
}

function normalizeQaControlType(controlType) {
  const raw = String(controlType ?? 'text').trim().toLowerCase();
  if (raw === 'textarea') return 'text';
  return ALLOWED_QA_CONTROL_TYPES.has(raw) ? raw : 'text';
}

function normalizeQaSite(site) {
  const raw = String(site ?? 'all').trim().toLowerCase();
  return ALLOWED_QA_SITES.has(raw) ? raw : 'all';
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        rejectBody(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        rejectBody(Object.assign(new Error('Content-Type must include application/json'), { statusCode: 415 }));
        return;
      }
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        rejectBody(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', rejectBody);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none';",
  });
  res.end(body);
}

const CUTSHORT_SAFE_PREF_KEYS = [
  'current_city',
  'current_salary_lpa',
  'desired_salary_lpa',
  'notice_period_days',
  'notice_period_label',
  'employment_status',
  'notice_end_date',
  'college',
  'linkedin_url',
  'achievements',
  'intro_message',
];

function buildCutshortPreferences(ledger) {
  const base = ledger?.cutshort_preferences && typeof ledger.cutshort_preferences === 'object'
    ? { ...ledger.cutshort_preferences }
    : {};
  const cutshortSite = ledger?.sites?.cutshort && typeof ledger.sites.cutshort === 'object'
    ? ledger.sites.cutshort
    : {};
  for (const key of CUTSHORT_SAFE_PREF_KEYS) {
    if (cutshortSite[key] !== undefined) {
      base[key] = cutshortSite[key];
    }
  }
  return base;
}

function buildSimplifySyncSummary(ledger) {
  const facts = ledger?.candidate_facts && typeof ledger.candidate_facts === 'object' ? ledger.candidate_facts : {};
  const cutshort = buildCutshortPreferences(ledger);
  const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '') ?? null;

  const candidate = pick(ledger?.candidate, facts.candidate, cutshort.candidate);
  const nameParts = typeof candidate === 'string' && candidate.trim() ? candidate.trim().split(/\s+/) : [];
  const fallbackFirst = nameParts.length > 0 ? nameParts[0] : null;
  const fallbackLast = nameParts.length > 1 ? nameParts.slice(1).join(' ') : null;

  const summary = {
    candidate,
    email: pick(ledger?.email, facts.email, cutshort.email),
    first_name: pick(facts.first_name, fallbackFirst),
    last_name: pick(facts.last_name, fallbackLast),
    city: pick(facts.city, facts.current_city, cutshort.current_city),
    current_company: pick(facts.current_company, facts.current_employer),
    college: pick(facts.college, cutshort.college),
    linkedin_url: pick(facts.linkedin_url, cutshort.linkedin_url),
    github_url: pick(facts.github_url),
    portfolio_url: pick(facts.portfolio_url, facts.website_url),
    work_authorization: pick(facts.work_authorization),
    requires_sponsorship: facts.requires_sponsorship ?? null,
    eeo_default_decline: facts.eeo_default_decline ?? null,
    experience_years: pick(facts.experience_years, facts.total_experience_years, cutshort.experience_years),
    relevant_experience_years: pick(facts.relevant_experience_years),
    current_ctc_lpa: pick(facts.current_ctc_lpa, cutshort.current_salary_lpa),
    expected_ctc_lpa: pick(facts.expected_ctc_lpa, cutshort.desired_salary_lpa),
    notice_days: pick(facts.notice_days, facts.notice_period_days, cutshort.notice_period_days),
    notice_period_label: pick(facts.notice_period_label, cutshort.notice_period_label),
    notice_end_date: pick(facts.notice_end_date, facts.last_working_day, cutshort.notice_end_date),
    work_mode: pick(facts.work_mode),
    preferred_locations: Array.isArray(facts.preferred_locations) ? facts.preferred_locations : [],
    relocation_cities: Array.isArray(facts.relocation_cities) ? facts.relocation_cities : [],
    skill_experience_years: facts.skill_experience_years && typeof facts.skill_experience_years === 'object' && !Array.isArray(facts.skill_experience_years)
      ? facts.skill_experience_years
      : {},
  };

  const lines = [];
  for (const [k, v] of Object.entries(summary)) {
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length > 0) lines.push(`${k}: ${v.join(', ')}`);
    } else if (typeof v === 'object') {
      const entries = Object.entries(v);
      if (entries.length > 0) {
        lines.push(`${k}: ${entries.map(([sk, sv]) => `${sk}=${sv}`).join(', ')}`);
      }
    } else {
      lines.push(`${k}: ${v}`);
    }
  }

  return {
    ...summary,
    formatted_text: lines.join('\n'),
  };
}

function buildPortalResumeCache(ledger) {
  const sites = ledger?.sites && typeof ledger.sites === 'object' ? ledger.sites : {};
  const cache = {};
  const keys = new Set([...KNOWN_SITES, ...Object.keys(sites)]);
  for (const site of keys) {
    const info = sites[site];
    cache[site] = {
      uploaded_resume_sha256: info?.uploaded_resume_sha256 ?? null,
      uploaded_resume_name: info?.uploaded_resume_name ?? null,
      uploaded_resume_at: info?.uploaded_resume_at ?? null,
      status: info?.status ?? null,
      submissions: typeof info?.submissions === 'number' ? info.submissions : 0,
    };
  }
  return cache;
}

function safeBuildSummary(pilotDir) {
  try {
    return buildSummary(pilotDir);
  } catch {
    return {
      pilot_dir: pilotDir,
      confirmed_submissions: 0,
      jobs: [],
      portals: {},
      overall: { count: 0, totals: {}, averages: {} },
    };
  }
}

function readLedgerSafe(ledgerPath) {
  if (!existsSync(ledgerPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * In-memory live assistance handover queue supporting create, list, long-poll wait, and resolve.
 */
export function createHandoverStore() {
  const pending = new Map();
  const resolved = new Map();
  const waiters = new Map();

  function create(payload = {}) {
    const token = typeof payload.token === 'string' && payload.token.trim()
      ? payload.token.trim()
      : randomUUID();
    if (pending.has(token) || resolved.has(token)) {
      throw Object.assign(new Error(`Handover token already exists: ${token}`), { statusCode: 409 });
    }
    const handover = {
      token,
      kind: payload.kind || 'form_question',
      site: payload.site || 'unknown',
      stage: payload.stage || '',
      jobUrl: payload.jobUrl || '',
      observedUrl: payload.observedUrl || '',
      reason: payload.reason || '',
      instructions: payload.instructions || '',
      questionText: payload.questionText || payload.question || '',
      controlType: payload.controlType || 'text',
      options: Array.isArray(payload.options) ? payload.options : [],
      ...(payload.expectedTitle ? { expectedTitle: payload.expectedTitle } : {}),
      ...(payload.resumeFileName ? { resumeFileName: payload.resumeFileName } : {}),
      ...(payload.resumeSha256 ? { resumeSha256: payload.resumeSha256 } : {}),
      ...(Array.isArray(payload.filledFields) ? { filledFields: payload.filledFields } : {}),
      ...(Array.isArray(payload.skippedOptional) ? { skippedOptional: payload.skippedOptional } : {}),
      created_at: payload.created_at || new Date().toISOString(),
    };
    pending.set(token, handover);
    return handover;
  }

  function listPending() {
    return [...pending.values()];
  }

  function getPending(token) {
    return pending.get(token) || null;
  }

  function resolveHandover(token, reply) {
    const handover = pending.get(token);
    if (!handover) return null;
    pending.delete(token);
    resolved.set(token, { handover, reply });
    while (resolved.size > MAX_RESOLVED_HANDOVERS) {
      const oldestKey = resolved.keys().next().value;
      if (oldestKey === undefined) break;
      resolved.delete(oldestKey);
    }
    const list = waiters.get(token) || [];
    waiters.delete(token);
    for (const notify of list) {
      notify({ resolved: true, reply });
    }
    return { handover, reply };
  }

  function wait(token, timeoutMs = 120000, signal = null) {
    if (resolved.has(token)) {
      return Promise.resolve({ resolved: true, reply: resolved.get(token).reply });
    }
    if (!pending.has(token)) {
      return Promise.resolve(null);
    }
    const clampedTimeout = Math.min(Math.max(Number(timeoutMs) || 120000, 50), 600000);
    return new Promise((resolveWait) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        const list = waiters.get(token);
        if (list) {
          const idx = list.indexOf(finish);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) waiters.delete(token);
        }
        resolveWait(outcome);
      };
      const onAbort = () => finish({ resolved: false, aborted: true });
      const timer = setTimeout(() => finish({ resolved: false, timeout: true }), clampedTimeout);
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          resolveWait({ resolved: false, aborted: true });
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (!waiters.has(token)) waiters.set(token, []);
      waiters.get(token).push(finish);
    });
  }

  function remove(token) {
    if (!pending.has(token)) return false;
    pending.delete(token);
    const list = waiters.get(token) || [];
    waiters.delete(token);
    for (const notify of list) {
      notify({ resolved: false, cancelled: true });
    }
    return true;
  }

  function closeAll() {
    for (const [token, list] of waiters.entries()) {
      for (const notify of list) {
        notify({ resolved: false, timeout: true, closed: true });
      }
      waiters.delete(token);
    }
  }

  return { create, listPending, getPending, resolve: resolveHandover, remove, wait, closeAll };
}

function buildOpenRouterCacheStats(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let positive = 0;
  let negative = 0;
  let pinned = 0;
  let totalHitsSaved = 0;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.fact_id === 'string' && entry.fact_id.trim().length > 0) {
      positive += 1;
    } else {
      negative += 1;
    }
    if (entry.pinned) pinned += 1;
    totalHitsSaved += Number(entry.hit_count) || 0;
  }
  return {
    total: list.length,
    positive,
    negative,
    pinned,
    total_hits_saved: totalHitsSaved,
  };
}

export function readCrystallizationEconomics(pilotDir) {
  const dbPath = join(pilotDir, 'autoapply.db');
  if (!existsSync(dbPath)) {
    return { available: false, economics: null, playbooks: [] };
  }
  const store = openAutoApplyStore(dbPath, { readonly: true });
  try {
    const economics = store.getCrystallizationEconomics();
    const summary = store.getSummary();
    const playbooks = store.db
      .prepare(
        'SELECT site, tier, success_streak, failure_count, demotion_reason, updated_at FROM playbooks ORDER BY failure_count DESC, updated_at DESC LIMIT 10',
      )
      .all();
    return { available: true, economics, summary, playbooks };
  } finally {
    store.close();
  }
}

const RUNNER_SITE_RE = /^[a-z0-9_-]{1,32}$/;
const MAX_RUNNER_LOGS = 100;

function sanitizeRunnerLogLine(rawLine) {
  let line = String(rawLine ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!line) return '';
  line = line.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]');
  line = line.replace(/(Bearer\s+|sk-or-v1-|sk-[A-Za-z0-9_-]{8,})[A-Za-z0-9._-]+/gi, '$1[redacted]');
  return line.slice(0, 500);
}

function buildRunnerArgs(action, pilotDir) {
  const safePilotDir = resolve(String(pilotDir || ''));
  if (!safePilotDir || !isAbsolute(safePilotDir)) {
    throw new Error('Invalid pilotDir for runner');
  }
  switch (action) {
    case 'dry_run':
      return ['--pilot-dir', safePilotDir, '--dry-run'];
    case 'run_batch':
      return ['--pilot-dir', safePilotDir, '--go'];
    case 'discover_naukri':
      return ['--pilot-dir', safePilotDir, '--discover', '--site', 'naukri'];
    case 'discover_hiringcafe':
      return ['--pilot-dir', safePilotDir, '--discover', '--site', 'hiringcafe'];
    case 'reconcile_all':
      return ['--pilot-dir', safePilotDir, '--reconcile'];
    default:
      return null;
  }
}

function buildStatePayload({
  pilotDir,
  ledgerPath,
  queuePath,
  handoverStore,
  rateTelemetry,
  controlQueue,
  simplifyStatus,
  activeRunner = null,
}) {
  const ledger = readLedgerSafe(ledgerPath);
  const openrouterCache = Array.isArray(ledger.openrouter_fact_map_cache)
    ? ledger.openrouter_fact_map_cache
    : [];
  let jobsQueue = [];
  let queueSummary = { total: 0, queued: 0, by_site: {}, by_status: {} };
  try {
    jobsQueue = readQueue(queuePath);
    queueSummary = summarizeQueue(queuePath);
  } catch {}
  const simplifyMetrics = ledger.simplify_metrics && typeof ledger.simplify_metrics === 'object'
    ? ledger.simplify_metrics
    : {
      runs: 0,
      simplify_detected_runs: 0,
      simplify_triggered_runs: 0,
      simplify_filled_fields: 0,
      autoapply_filled_fields: 0,
      residual_fields: 0,
      by_site: {},
    };
  return {
    pilot_dir: pilotDir,
    ledger_path: ledgerPath,
    queue_path: queuePath,
    candidate: ledger.candidate ?? '',
    email: ledger.email ?? '',
    candidate_facts: ledger.candidate_facts ?? {},
    cutshort_preferences: buildCutshortPreferences(ledger),
    saved_form_answers: Array.isArray(ledger.saved_form_answers) ? ledger.saved_form_answers : [],
    pending_unknown_questions: Array.isArray(ledger.pending_unknown_questions) ? ledger.pending_unknown_questions : [],
    openrouter_fact_map_cache: openrouterCache,
    openrouter_cache_stats: buildOpenRouterCacheStats(openrouterCache),
    crystallization_economics: readCrystallizationEconomics(pilotDir),
    active_batch: ledger.playwright_batch ?? null,
    batch_history_count: Array.isArray(ledger.playwright_batch_history)
      ? ledger.playwright_batch_history.length
      : 0,
    attempts: Array.isArray(ledger.playwright_attempts) ? ledger.playwright_attempts : [],
    reconciliations: Array.isArray(ledger.reconciliations) ? ledger.reconciliations : [],
    portal_resume_cache: buildPortalResumeCache(ledger),
    rate_telemetry: Object.fromEntries(rateTelemetry.entries()),
    selector_drift: Array.isArray(ledger.selector_drift) ? ledger.selector_drift : [],
    job_filters: ledger.job_filters ?? {},
    rate_profile: ledger.rate_profile ?? 'balanced',
    pending_controls: [...controlQueue],
    assisted_ats_queue: Array.isArray(ledger.assisted_ats_queue) ? ledger.assisted_ats_queue : [],
    redirect_lineage: Array.isArray(ledger.redirect_lineage) ? ledger.redirect_lineage : [],
    simplify_metrics: simplifyMetrics,
    simplify_status: simplifyStatus,
    jobs_queue: jobsQueue,
    queue_summary: queueSummary,
    site_coverage: buildSiteCoverage(ledger, queueSummary),
    summary: safeBuildSummary(pilotDir),
    pending_handovers: handoverStore.listPending(),
    active_runner: activeRunner,
  };
}

/**
 * Start the local loopback-only AutoApply control & live-assistance dashboard server.
 */
export async function startDashboardServer({
  pilotDir,
  ledgerPath,
  queuePath,
  cdpUrl = null,
  host = '127.0.0.1',
  port = 4317,
  uiPath = DEFAULT_UI_PATH,
  probeSimplify = null,
  spawnRunnerFn = null,
  promoteFn = null,
  onControl = null,
  enableManagedRunner = true,
} = {}) {
  const safeHost = assertLoopbackHost(host);
  if (!pilotDir && !ledgerPath) {
    throw new Error('Either pilotDir or ledgerPath is required');
  }
  const resolvedLedgerPath = ledgerPath
    ? resolve(ledgerPath)
    : resolve(pilotDir, 'pilot-ledger.json');
  const resolvedPilotDir = pilotDir
    ? resolve(pilotDir)
    : dirname(resolvedLedgerPath);
  const resolvedQueuePath = queuePath
    ? resolve(queuePath)
    : resolve(resolvedPilotDir, 'jobs.jsonl');

  const handoverStore = createHandoverStore();
  const sseClients = new Set();
  const controlSubscribers = new Set();
  if (typeof onControl === 'function') controlSubscribers.add(onControl);
  const rateTelemetry = new Map();
  let latestSimplifyStatus = {
    installed: false,
    activeInCdp: false,
    cdpReachable: false,
    simplifyFirstDefault: true,
    checked_at: null,
  };
  const simplifyProbeFn = typeof probeSimplify === 'function' ? probeSimplify : probeSimplifyStatusSafe;
  const initialLedger = readLedgerSafe(resolvedLedgerPath);
  if (initialLedger.portal_rate_state && typeof initialLedger.portal_rate_state === 'object') {
    for (const [site, snap] of Object.entries(initialLedger.portal_rate_state)) {
      if (snap && typeof snap === 'object') {
        rateTelemetry.set(site, { ...snap });
      }
    }
  }
  const controlQueue = [];
  let lastControlPollAt = 0;
  let activeChild = null;
  const activeRunner = {
    running: false,
    action: null,
    pid: null,
    started_at: null,
    last_exit_code: null,
    recent_logs: [],
  };
  const runnerSpawnFn = typeof spawnRunnerFn === 'function' ? spawnRunnerFn : spawn;
  const runnerPromoteFn = typeof promoteFn === 'function' ? promoteFn : promotePlaybookCandidate;
  const applyBinPath = resolve(__dirname, 'apply.mjs');

  function getActiveRunnerSnapshot() {
    return {
      running: activeRunner.running,
      action: activeRunner.action,
      pid: activeRunner.pid,
      started_at: activeRunner.started_at,
      last_exit_code: activeRunner.last_exit_code,
      recent_logs: [...activeRunner.recent_logs],
    };
  }

  function appendRunnerLog(stream, rawLine) {
    const line = sanitizeRunnerLogLine(rawLine);
    if (!line) return;
    const entry = {
      ts: new Date().toISOString(),
      stream,
      line,
    };
    activeRunner.recent_logs.push(entry);
    if (activeRunner.recent_logs.length > MAX_RUNNER_LOGS) {
      activeRunner.recent_logs.splice(0, activeRunner.recent_logs.length - MAX_RUNNER_LOGS);
    }
    broadcast('runner_log', entry);
  }

  function attachStreamLines(readable, streamName) {
    if (!readable || typeof readable.on !== 'function') return;
    let buf = '';
    readable.on('data', (chunk) => {
      buf += String(chunk);
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? '';
      for (const part of parts) {
        appendRunnerLog(streamName, part);
      }
    });
    readable.on('end', () => {
      if (buf) {
        appendRunnerLog(streamName, buf);
        buf = '';
      }
    });
  }

  function startManagedRunner(action, args) {
    const child = runnerSpawnFn(process.execPath, [applyBinPath, ...args], {
      cwd: resolvedPilotDir,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChild = child;
    activeRunner.running = true;
    activeRunner.action = action;
    activeRunner.pid = child?.pid ?? null;
    activeRunner.started_at = new Date().toISOString();
    activeRunner.last_exit_code = null;
    broadcast('runner_state', { active_runner: getActiveRunnerSnapshot() });

    attachStreamLines(child?.stdout, 'stdout');
    attachStreamLines(child?.stderr, 'stderr');

    let settled = false;
    const finalize = (code) => {
      if (settled) return;
      settled = true;
      if (activeChild === child) {
        activeChild = null;
      }
      activeRunner.running = false;
      activeRunner.pid = null;
      activeRunner.last_exit_code = typeof code === 'number' ? code : 1;
      broadcast('runner_state', { active_runner: getActiveRunnerSnapshot() });
      broadcast('state_changed', { reason: 'runner_exited', action, exit_code: activeRunner.last_exit_code });
    };

    if (child && typeof child.on === 'function') {
      child.on('exit', (code) => finalize(code));
      child.on('close', (code) => finalize(code));
      child.on('error', (err) => {
        appendRunnerLog('stderr', `Runner error: ${err?.message || String(err)}`);
        finalize(1);
      });
    }
    return getActiveRunnerSnapshot();
  }

  function broadcast(event, data = {}) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${safeHost}`);
      const pathname = reqUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (!isLoopbackHostHeader(req.headers.host)) {
        sendJson(res, 403, { error: 'Forbidden: Host header must be loopback' });
        return;
      }

      if (MUTATING_METHODS.has(method)) {
        const origin = req.headers.origin;
        if (origin !== undefined && !isLoopbackOriginHeader(origin)) {
          sendJson(res, 403, { error: 'Forbidden: cross-origin request rejected' });
          return;
        }
        const secFetchSite = req.headers['sec-fetch-site'];
        if (secFetchSite !== undefined) {
          const normalizedFetchSite = String(secFetchSite).trim().toLowerCase();
          if (normalizedFetchSite !== 'same-origin' && normalizedFetchSite !== 'none') {
            sendJson(res, 403, { error: 'Forbidden: cross-site fetch rejected' });
            return;
          }
        }
      }

      if (method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/') {
        const html = readFileSync(uiPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none';",
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && (pathname === '/api/state' || pathname === '/api/status')) {
        sendJson(res, 200, buildStatePayload({
          pilotDir: resolvedPilotDir,
          ledgerPath: resolvedLedgerPath,
          queuePath: resolvedQueuePath,
          handoverStore,
          rateTelemetry,
          controlQueue,
          simplifyStatus: latestSimplifyStatus,
          activeRunner: getActiveRunnerSnapshot(),
        }));
        return;
      }

      if (method === 'GET' && pathname === '/api/economics') {
        sendJson(res, 200, readCrystallizationEconomics(resolvedPilotDir));
        return;
      }

      if (method === 'GET' && pathname === '/api/classify-url') {
        const rawUrl = reqUrl.searchParams.get('url') || '';
        const classification = classifySiteAndUrl(rawUrl, { allowLoopback: false });
        sendJson(res, 200, { ok: true, classification });
        return;
      }

      if (method === 'GET' && pathname === '/api/queue') {
        const items = readQueue(resolvedQueuePath);
        const summary = summarizeQueue(resolvedQueuePath);
        sendJson(res, 200, { ok: true, items, summary });
        return;
      }

      if (method === 'POST' && pathname === '/api/queue/add') {
        const body = await readJsonBody(req);
        const rawUrl = String(body?.url ?? '').trim();
        if (!rawUrl) {
          sendJson(res, 400, { error: 'Job url is required' });
          return;
        }
        const classification = classifySiteAndUrl(rawUrl, { allowLoopback: false });
        const ledger = readLedgerSafe(resolvedLedgerPath);
        const resQueue = appendQueueItems(resolvedQueuePath, [{
          url: rawUrl,
          site: typeof body?.site === 'string' && body.site.trim() ? body.site.trim().toLowerCase() : classification.site,
          title: typeof body?.title === 'string' ? body.title.trim() : '',
          company: typeof body?.company === 'string' ? body.company.trim() : '',
          score: body?.score !== undefined ? Number(body.score) : 0,
          source: typeof body?.source === 'string' && body.source.trim() ? body.source.trim() : 'dashboard_ui',
        }], { ledger });
        broadcast('state_changed', { reason: 'queue_added', added: resQueue.added.length });
        sendJson(res, 201, { ok: true, classification, ...resQueue });
        return;
      }

      const queueStatusMatch = /^\/api\/queue\/([^/]+)\/status$/.exec(pathname);
      if (method === 'POST' && queueStatusMatch) {
        const key = decodeURIComponent(queueStatusMatch[1]);
        const body = await readJsonBody(req);
        const status = String(body?.status || '').trim();
        if (!ALLOWED_QUEUE_STATUSES.has(status)) {
          sendJson(res, 400, { error: `Unsupported queue status "${status}"` });
          return;
        }
        const updated = updateQueueItemStatus(resolvedQueuePath, key, status, {
          note: typeof body?.note === 'string' ? body.note : null,
        });
        broadcast('state_changed', { reason: 'queue_status_updated', key, status });
        sendJson(res, 200, { ok: true, item: updated });
        return;
      }

      if (method === 'GET' && pathname === '/api/simplify-status') {
        const shouldProbe = reqUrl.searchParams.get('probe') !== '0' && Boolean(cdpUrl || probeSimplify);
        if (shouldProbe) {
          const probed = await simplifyProbeFn(cdpUrl || 'ws://127.0.0.1:9222/devtools/browser').catch(() => null);
          if (probed && typeof probed === 'object') {
            latestSimplifyStatus = { ...latestSimplifyStatus, ...probed, simplifyFirstDefault: true };
          }
        }
        const ledger = readLedgerSafe(resolvedLedgerPath);
        sendJson(res, 200, {
          ok: true,
          simplify_copilot: latestSimplifyStatus,
          simplify_metrics: ledger.simplify_metrics || {
            runs: 0,
            simplify_detected_runs: 0,
            simplify_triggered_runs: 0,
            simplify_filled_fields: 0,
            autoapply_filled_fields: 0,
            residual_fields: 0,
            by_site: {},
          },
          redirect_lineage_count: Array.isArray(ledger.redirect_lineage) ? ledger.redirect_lineage.length : 0,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/simplify-telemetry') {
        const body = await readJsonBody(req);
        if (body?.simplify && typeof body.simplify === 'object') {
          latestSimplifyStatus = {
            ...latestSimplifyStatus,
            installed: Boolean(body.simplify.detected || latestSimplifyStatus.installed),
            activeInCdp: Boolean(body.simplify.detected || latestSimplifyStatus.activeInCdp),
            last_status: String(body.simplify.status || 'observed'),
            checked_at: new Date().toISOString(),
          };
          if (body.persist === true && existsSync(resolvedLedgerPath)) {
            try {
              recordSimplifyMetrics(resolvedLedgerPath, {
                site: body.target_site || body.site || 'company_portal',
                simplify: body.simplify,
                autoapply: body.autoapply || null,
              });
            } catch {}
          }
        }
        broadcast('simplify_updated', {
          simplify_status: latestSimplifyStatus,
          site: body?.target_site || body?.site || null,
        });
        broadcast('state_changed', { reason: 'simplify_telemetry_updated' });
        sendJson(res, 200, { ok: true, simplify_status: latestSimplifyStatus });
        return;
      }

      if (method === 'POST' && pathname === '/api/saved-answers/batch') {
        const body = await readJsonBody(req);
        const rawList = Array.isArray(body?.answers) ? body.answers : (Array.isArray(body) ? body : []);
        const safeEntries = rawList
          .filter(item => item && typeof item.question === 'string' && item.question.trim() && !SENSITIVE_QUESTION_RE.test(item.question))
          .map(item => ({
            question: item.question.trim(),
            answer: item.answer,
            values: item.values,
            site: normalizeQaSite(item.site),
            controlType: normalizeQaControlType(item.controlType ?? item.control_type),
            source: item.source || 'dashboard_ui_batch',
          }));
        if (safeEntries.length === 0) {
          sendJson(res, 400, { error: 'At least one non-sensitive question/answer entry is required' });
          return;
        }
        const batchRes = upsertSavedFormAnswersBatch(resolvedLedgerPath, safeEntries);
        broadcast('state_changed', { reason: 'saved_answers_batch_upserted', count: batchRes.count });
        sendJson(res, 200, { ok: true, ...batchRes });
        return;
      }

      if (method === 'POST' && pathname === '/api/rate-telemetry') {
        const body = await readJsonBody(req);
        const portals = body?.portals && typeof body.portals === 'object' && !Array.isArray(body.portals)
          ? body.portals
          : (body && typeof body === 'object' && !Array.isArray(body) && !body.portals ? body : {});
        for (const [site, snap] of Object.entries(portals)) {
          if (snap && typeof snap === 'object') {
            const prev = rateTelemetry.get(site) || {};
            rateTelemetry.set(site, {
              ...prev,
              ...snap,
              updated_at: snap.updated_at || new Date().toISOString(),
            });
          }
        }
        const snapshot = Object.fromEntries(rateTelemetry.entries());
        broadcast('rate_updated', { portals: snapshot });
        sendJson(res, 200, { ok: true, portals: snapshot });
        return;
      }

      if (method === 'GET' && pathname === '/api/control/poll') {
        lastControlPollAt = Date.now();
        const peek = reqUrl.searchParams.get('peek') === '1';
        const controls = peek ? [...controlQueue] : controlQueue.splice(0, controlQueue.length);
        if (!peek && controls.length > 0) {
          broadcast('state_changed', { reason: 'controls_polled', count: controls.length });
        }
        sendJson(res, 200, { ok: true, controls });
        return;
      }

      if (method === 'POST' && pathname === '/api/control') {
        const body = await readJsonBody(req);
        const action = String(body?.action || '').trim();
        if (!ALLOWED_CONTROL_ACTIONS.has(action)) {
          sendJson(res, 400, { error: `Unsupported control action "${action}"` });
          return;
        }
        const payload = body?.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
          ? body.payload
          : {};
        if (controlSubscribers.size > 0) {
          const item = {
            id: randomUUID(),
            action,
            payload,
            created_at: new Date().toISOString(),
          };
          broadcast('control_queued', { control: item });
          broadcast('state_changed', { reason: 'control_queued', action: item.action, id: item.id });
          sendJson(res, 201, { ok: true, control: item });
          for (const sub of [...controlSubscribers]) {
            Promise.resolve(sub(item)).catch(() => {});
          }
          return;
        }
        const runnerArgs = buildRunnerArgs(action, resolvedPilotDir);
        const externalPollerActive = (Date.now() - lastControlPollAt) <= 15000 && body?.mode !== 'spawn';
        if (runnerArgs && enableManagedRunner !== false && body?.mode !== 'queue' && !externalPollerActive) {
          if (activeRunner.running) {
            sendJson(res, 409, {
              error: 'executor_already_running',
              active_runner: getActiveRunnerSnapshot(),
            });
            return;
          }
          const snapshot = startManagedRunner(action, runnerArgs);
          const controlItem = {
            id: randomUUID(),
            action,
            payload: body?.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
              ? body.payload
              : {},
            created_at: snapshot.started_at || new Date().toISOString(),
          };
          sendJson(res, 201, { ok: true, mode: 'spawned', control: controlItem, active_runner: snapshot });
          return;
        }
        const item = {
          id: randomUUID(),
          action,
          payload: body?.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
            ? body.payload
            : {},
          created_at: new Date().toISOString(),
        };
        controlQueue.push(item);
        broadcast('control_queued', { control: item });
        broadcast('state_changed', { reason: 'control_queued', action: item.action, id: item.id });
        sendJson(res, 201, { ok: true, control: item });
        return;
      }

      if (method === 'POST' && pathname === '/api/runner/stop') {
        let stopped = false;
        if (activeChild && activeRunner.running) {
          stopped = true;
          try {
            if (typeof activeChild.kill === 'function') {
              activeChild.kill('SIGTERM');
            }
          } catch {}
          activeRunner.running = false;
          activeRunner.pid = null;
          activeChild = null;
          broadcast('runner_state', { active_runner: getActiveRunnerSnapshot() });
          broadcast('state_changed', { reason: 'runner_stopped' });
        }
        sendJson(res, 200, { ok: true, stopped, active_runner: getActiveRunnerSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/evolve/promote') {
        const body = await readJsonBody(req);
        const site = String(body?.site || '').trim();
        if (!RUNNER_SITE_RE.test(site)) {
          sendJson(res, 400, { error: 'Invalid site identifier' });
          return;
        }
        const apply = body?.apply === undefined ? true : Boolean(body.apply);
        const dbPath = join(resolvedPilotDir, 'autoapply.db');
        let store = null;
        try {
          store = openAutoApplyStore(dbPath);
          const report = await runnerPromoteFn({ site, store, apply });
          broadcast('state_changed', { reason: 'playbook_promoted', site, status: report?.status ?? null });
          sendJson(res, 200, {
            ok: report?.status === 'promoted' || report?.status === 'eligible_dry_run',
            report,
          });
        } finally {
          try {
            store?.close?.();
          } catch {}
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/export/profile') {
        const ledger = readLedgerSafe(resolvedLedgerPath);
        const snapshot = exportPreferencesSnapshot(ledger);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="autoapply-profile-export.json"',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(snapshot, null, 2));
        return;
      }

      if (method === 'POST' && pathname === '/api/import/profile') {
        const body = await readJsonBody(req);
        const summary = importPreferencesSnapshot(resolvedLedgerPath, body);
        broadcast('state_changed', { reason: 'profile_imported' });
        sendJson(res, 200, { ok: true, ...summary });
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/preferences') {
        const body = await readJsonBody(req);
        const updated = updateCandidatePreferences(resolvedLedgerPath, {
          ...body,
          ...(body.jobFilters !== undefined || body.job_filters !== undefined
            ? { jobFilters: body.jobFilters ?? body.job_filters }
            : {}),
          ...(body.rateProfile !== undefined || body.rate_profile !== undefined
            ? { rateProfile: body.rateProfile ?? body.rate_profile }
            : {}),
        });
        broadcast('state_changed', { reason: 'preferences_updated' });
        sendJson(res, 200, { ok: true, ...updated });
        return;
      }

      if (method === 'POST' && pathname === '/api/saved-answers') {
        const body = await readJsonBody(req);
        const entry = upsertSavedFormAnswer(resolvedLedgerPath, {
          question: body.question,
          answer: body.answer,
          values: body.values,
          ...(body.site !== undefined ? { site: body.site } : {}),
          ...(body.controlType !== undefined ? { controlType: body.controlType } : {}),
          ...(body.source !== undefined ? { source: body.source } : {}),
        });
        broadcast('state_changed', { reason: 'saved_answer_upserted', id: entry?.id });
        sendJson(res, 201, { ok: true, entry });
        return;
      }

      const savedAnswerMatch = /^\/api\/saved-answers\/([^/]+)$/.exec(pathname);
      if (savedAnswerMatch) {
        const id = decodeURIComponent(savedAnswerMatch[1]);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const entry = upsertSavedFormAnswer(resolvedLedgerPath, {
            id,
            question: body.question,
            answer: body.answer,
            values: body.values,
            ...(body.site !== undefined ? { site: body.site } : {}),
            ...(body.controlType !== undefined ? { controlType: body.controlType } : {}),
            ...(body.source !== undefined ? { source: body.source } : {}),
          });
          broadcast('state_changed', { reason: 'saved_answer_updated', id });
          sendJson(res, 200, { ok: true, entry });
          return;
        }
        if (method === 'DELETE') {
          const result = deleteSavedFormAnswer(resolvedLedgerPath, id);
          broadcast('state_changed', { reason: 'saved_answer_deleted', id });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
      }

      if (method === 'POST' && pathname === '/api/openrouter-cache/clear') {
        const body = await readJsonBody(req);
        const result = clearOpenRouterMappings(resolvedLedgerPath, {
          preservePinned: body?.preservePinned !== false,
        });
        broadcast('state_changed', { reason: 'openrouter_cache_cleared', ...result });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const openrouterCacheMatch = /^\/api\/openrouter-cache\/([^/]+)$/.exec(pathname);
      if (openrouterCacheMatch) {
        const id = decodeURIComponent(openrouterCacheMatch[1]);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const entry = upsertOpenRouterMapping(resolvedLedgerPath, {
            ...body,
            ...(body.question !== undefined || body.question_sample !== undefined
              ? { question: body.question ?? body.question_sample }
              : {}),
            ...(body.factId !== undefined || body.fact_id !== undefined
              ? { factId: body.factId !== undefined ? body.factId : body.fact_id }
              : {}),
            id,
            pinned: body.pinned ?? true,
          });
          broadcast('state_changed', { reason: 'openrouter_cache_updated', id });
          sendJson(res, 200, { ok: true, entry });
          return;
        }
        if (method === 'DELETE') {
          const result = deleteOpenRouterMapping(resolvedLedgerPath, id);
          broadcast('state_changed', { reason: 'openrouter_cache_deleted', id });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
      }

      if (method === 'POST' && pathname === '/api/batch/advance') {
        const body = await readJsonBody(req);
        const batch = advancePilotBatch(resolvedLedgerPath, {
          id: body.id,
          limits: body.limits,
          ...(body.deferred !== undefined ? { deferred: body.deferred } : {}),
          authorization: body.authorization,
        });
        broadcast('state_changed', { reason: 'batch_advanced', batch_id: batch.id });
        sendJson(res, 200, { ok: true, batch });
        return;
      }

      const assistedAtsMatch = /^\/api\/assisted-ats\/([^/]+)\/status$/.exec(pathname);
      if (method === 'POST' && assistedAtsMatch) {
        const key = decodeURIComponent(assistedAtsMatch[1]);
        const body = await readJsonBody(req);
        const item = updateAssistedAtsQueueStatus(resolvedLedgerPath, key, body?.status);
        if (!item) {
          sendJson(res, 404, { error: `Unknown assisted ATS queue item: ${key}` });
          return;
        }
        broadcast('state_changed', { reason: 'assisted_ats_updated', key, status: item.status });
        sendJson(res, 200, { ok: true, item });
        return;
      }

      if (method === 'POST' && pathname === '/api/reconcile') {
        const body = await readJsonBody(req);
        if (typeof body?.evidencePath !== 'string' || !body.evidencePath.trim()) {
          sendJson(res, 400, { error: 'Local evidence file required' });
          return;
        }
        let pilotRootReal;
        let evidenceReal;
        try {
          pilotRootReal = realpathSync(resolvedPilotDir);
          const candidatePath = resolve(resolvedPilotDir, body.evidencePath.trim());
          evidenceReal = realpathSync(candidatePath);
        } catch {
          sendJson(res, 400, { error: 'Local evidence file required' });
          return;
        }
        const rel = relative(pilotRootReal, evidenceReal);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
          sendJson(res, 400, { error: 'evidencePath must be confined inside pilot directory' });
          return;
        }
        const reconciliation = recordReconciliation(resolvedLedgerPath, {
          attemptId: body.attemptId,
          key: body.key,
          statusObserved: body.statusObserved,
          evidencePath: evidenceReal,
          ...(body.note !== undefined ? { note: body.note } : {}),
        });
        broadcast('state_changed', { reason: 'attempt_reconciled', attempt_id: reconciliation.attempt_id });
        sendJson(res, 200, { ok: true, reconciliation });
        return;
      }

      if (method === 'POST' && pathname === '/api/handover') {
        const body = await readJsonBody(req);
        const handover = handoverStore.create(body);
        broadcast('handover_created', { token: handover.token, handover });
        sendJson(res, 201, { token: handover.token, handover });
        return;
      }

      if (method === 'GET' && pathname === '/api/simplify-sync-summary') {
        const ledger = readLedgerSafe(resolvedLedgerPath);
        sendJson(res, 200, buildSimplifySyncSummary(ledger));
        return;
      }

      if (method === 'GET' && pathname === '/api/handovers') {
        sendJson(res, 200, { pending: handoverStore.listPending() });
        return;
      }

      const waitMatch = /^\/api\/handover\/([^/]+)\/wait$/.exec(pathname);
      if (method === 'GET' && waitMatch) {
        const token = decodeURIComponent(waitMatch[1]);
        const timeoutMs = Number(reqUrl.searchParams.get('timeoutMs') ?? 120000);
        const controller = new AbortController();
        req.on('close', () => controller.abort());
        const outcome = await handoverStore.wait(token, timeoutMs, controller.signal);
        if (!outcome) {
          sendJson(res, 404, { error: 'Unknown handover token' });
          return;
        }
        if (!res.writableEnded) {
          sendJson(res, 200, outcome);
        }
        return;
      }

      const handoverDeleteMatch = /^\/api\/handover\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && handoverDeleteMatch) {
        const token = decodeURIComponent(handoverDeleteMatch[1]);
        const removed = handoverStore.remove(token);
        if (!removed) {
          sendJson(res, 404, { error: 'Unknown pending handover token' });
          return;
        }
        broadcast('handover_removed', { token });
        broadcast('state_changed', { reason: 'handover_removed', token });
        sendJson(res, 200, { ok: true, token });
        return;
      }

      const resolveMatch = /^\/api\/handover\/([^/]+)\/resolve$/.exec(pathname);
      if (method === 'POST' && resolveMatch) {
        const token = decodeURIComponent(resolveMatch[1]);
        const body = await readJsonBody(req);
        const action = body.action || (body.abort ? 'abort' : 'resume');
        const abort = action === 'abort' || body.abort === true;
        const source = body.source || 'dashboard_ui';
        const reply = {
          op: 'answer',
          action,
          abort,
          ...(body.values !== undefined ? { values: body.values } : {}),
          ...(body.value !== undefined ? { value: body.value } : {}),
          ...(body.saveAnswer !== undefined ? { saveAnswer: body.saveAnswer } : {}),
          ...(body.reason ? { reason: body.reason } : {}),
          source,
          resolved_at: new Date().toISOString(),
        };

        const result = handoverStore.resolve(token, reply);
        if (!result) {
          sendJson(res, 404, { error: 'Unknown or already resolved handover token' });
          return;
        }
        const { handover } = result;

        let savedEntry = null;
        let saveError = null;
        if (
          handover.kind === 'form_question' &&
          !abort &&
          body.saveAnswer !== false &&
          handover.questionText &&
          !SENSITIVE_QUESTION_RE.test(handover.questionText)
        ) {
          const vals = Array.isArray(body.values)
            ? body.values.map((v) => String(v ?? '').trim()).filter(Boolean)
            : (body.value != null && String(body.value).trim() ? [String(body.value).trim()] : []);
          if (vals.length > 0) {
            try {
              savedEntry = upsertSavedFormAnswer(resolvedLedgerPath, {
                question: handover.questionText,
                answer: vals.length === 1 ? vals[0] : undefined,
                values: vals,
                site: normalizeQaSite(handover.site),
                controlType: normalizeQaControlType(handover.controlType),
                source,
              });
            } catch (err) {
              saveError = String(err?.message || 'Failed to save form answer');
            }
          }
        }

        broadcast('handover_resolved', { token, handover, reply });
        broadcast('state_changed', { reason: 'handover_resolved', token });
        sendJson(res, 200, {
          ok: true,
          token,
          reply,
          saved_entry: savedEntry,
          ...(saveError ? { save_error: saveError } : {}),
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      const status = error?.statusCode || 400;
      sendJson(res, status, { error: String(error?.message || 'Request failed') });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, safeHost, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const hostForUrl = safeHost === '::1' ? '[::1]' : safeHost;
  const url = `http://${hostForUrl}:${actualPort}`;

  const close = () => new Promise((resolveClose) => {
    handoverStore.closeAll();
    for (const client of sseClients) {
      try {
        client.end();
      } catch {}
    }
    sseClients.clear();
    server.closeAllConnections?.();
    server.close(() => resolveClose());
  });

  const registerControlSubscriber = (fn) => {
    if (typeof fn !== 'function') return () => {};
    controlSubscribers.add(fn);
    return () => { controlSubscribers.delete(fn); };
  };

  return { server, url, port: actualPort, close, handoverStore, broadcast, onControl: registerControlSubscriber };
}

export const createDashboardServer = startDashboardServer;
