#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function cmpStr(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * Resolve the pilot directory from CLI arg, AUTOAPPLY_PILOT_DIR, or latest private/<pilot>/pilot-ledger.json.
 */
export function resolvePilotDir(argvDir, { env = process.env, repoRoot = REPO_ROOT } = {}) {
  if (typeof argvDir === 'string' && argvDir.trim().length > 0) {
    return resolve(argvDir);
  }
  if (typeof env?.AUTOAPPLY_PILOT_DIR === 'string' && env.AUTOAPPLY_PILOT_DIR.trim().length > 0) {
    return resolve(env.AUTOAPPLY_PILOT_DIR.trim());
  }
  const privateDir = resolve(repoRoot, 'private');
  if (existsSync(privateDir)) {
    const candidates = readdirSync(privateDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(resolve(privateDir, entry.name, 'pilot-ledger.json')))
      .map((entry) => entry.name)
      .sort(cmpStr);
    if (candidates.length > 0) {
      return resolve(privateDir, candidates[candidates.length - 1]);
    }
  }
  throw new Error('No pilot directory found. Pass --dir <path>, set AUTOAPPLY_PILOT_DIR, or ensure private/<pilot>/pilot-ledger.json exists.');
}

export function parseArgs(argv) {
  let dir = null;
  let format = 'both';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir' && argv[i + 1]) {
      dir = resolve(argv[++i]);
    } else if (arg === '--json-only') {
      format = 'json';
    } else if (arg === '--markdown-only') {
      format = 'markdown';
    }
  }
  return { dir, format };
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function loadMatchingFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(predicate)
    .sort()
    .map((file) => ({ file, path: resolve(dir, file), data: readJson(resolve(dir, file)) }));
}

function isConfirmedReconciliation(rec) {
  if (!rec) return false;
  if (rec.status_observed === 'not_applied_observed') return false;
  if (typeof rec.status_observed === 'string' && /submitted|applied/i.test(rec.status_observed)) {
    return true;
  }
  if (typeof rec.reconciled_state === 'string' && /submitted|applied/i.test(rec.reconciled_state)) {
    return true;
  }
  if (rec.confirmation_observed && (rec.confirmation_observed.url || rec.confirmation_observed.text)) {
    return true;
  }
  if (typeof rec.confirmation_url === 'string' && /saveApply|applied/i.test(rec.confirmation_url)) {
    return true;
  }
  if (typeof rec.observed_confirmation_url === 'string' && /saveApply|applied/i.test(rec.observed_confirmation_url)) {
    return true;
  }
  if (typeof rec.observed_banner === 'string' && /applied/i.test(rec.observed_banner)) {
    return true;
  }
  return false;
}

function findReconciliation(attempt, reconciliations) {
  const byAttemptId = reconciliations.find(({ data }) => data.attempt_id === attempt.id)?.data;
  if (byAttemptId) return byAttemptId;
  const postingId = String(attempt.key || '').split(':').pop();
  return reconciliations.find(({ data }) => !data.attempt_id && (
    (data.key && data.key === attempt.key)
    || (data.site === attempt.site && data.posting_id && String(data.posting_id) === postingId)
  ))?.data || null;
}

function findEvidence(attempt, evidenceFiles, dir) {
  if (attempt.evidence_path) {
    const candidate = existsSync(attempt.evidence_path)
      ? attempt.evidence_path
      : resolve(dir, basename(attempt.evidence_path));
    if (existsSync(candidate)) {
      return readJson(candidate);
    }
  }
  return evidenceFiles.find(({ data }) => data.attempt_id === attempt.id)?.data || null;
}

function extractRoundCounts(evidence) {
  const trace = Array.isArray(evidence?.chatbot_trace) ? evidence.chatbot_trace : [];
  const chatbotRounds = typeof evidence?.chatbot_rounds === 'number'
    ? evidence.chatbot_rounds
    : trace.length;
  const traceHandovers = trace.filter((step) => (
    (typeof step?.source === 'string' && step.source.includes('handover'))
    || (typeof step?.answerSource === 'string' && step.answerSource.includes('handover'))
    || step?.handover === true
    || (typeof step?.note === 'string' && step.note.includes('handover'))
  )).length;
  const handoverRounds = typeof evidence?.handover_rounds === 'number'
    ? evidence.handover_rounds
    : traceHandovers;
  return { chatbot_rounds: chatbotRounds, handover_rounds: handoverRounds };
}

function correlateBenchmark(attempt, benchmarks, usedFiles) {
  const createdMs = Date.parse(attempt.created_at);
  const updatedMs = Date.parse(attempt.updated_at);
  const candidates = benchmarks
    .filter(({ file, data }) => {
      if (usedFiles.has(file)) return false;
      if (!file.startsWith(`benchmark-${attempt.site}-`)) return false;
      const startMs = Date.parse(data.wall_start);
      const endMs = Date.parse(data.wall_end);
      if (Number.isNaN(startMs) || Number.isNaN(endMs)) return false;
      const containsCreated = createdMs >= startMs - 2000 && createdMs <= endMs + 2000;
      const nearUpdated = Math.abs(updatedMs - endMs) <= 10000;
      return containsCreated || nearUpdated;
    })
    .map((entry) => {
      const stages = Array.isArray(entry.data.stages) ? entry.data.stages : [];
      const hasSubmitStage = stages.some((s) => s.stage?.endsWith('.submit_to_confirmation'));
      const endDiff = Math.abs(updatedMs - Date.parse(entry.data.wall_end));
      return { ...entry, hasSubmitStage, endDiff };
    })
    .sort((a, b) => {
      if (a.hasSubmitStage !== b.hasSubmitStage) return a.hasSubmitStage ? -1 : 1;
      return a.endDiff - b.endDiff;
    });

  if (candidates.length === 0) return null;
  usedFiles.add(candidates[0].file);
  return candidates[0];
}

function stageElapsed(benchmarkData, site, stageSuffix) {
  const stages = Array.isArray(benchmarkData?.stages) ? benchmarkData.stages : [];
  const found = stages.find((s) => s.stage === `${site}.${stageSuffix}`);
  return typeof found?.elapsed_ms === 'number' ? round2(found.elapsed_ms) : null;
}

function round2(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : null;
}

const METRIC_KEYS = [
  'elapsed_ms',
  'setup_ms',
  'execution_ms',
  'resume_upload_ms',
  'submit_to_confirmation_ms',
  'history_reconciliation_ms',
  'chatbot_rounds',
  'handover_rounds',
];

function summarizeRows(rows) {
  const totals = {};
  const averages = {};
  for (const key of METRIC_KEYS) {
    const vals = rows.map((r) => r[key]).filter((v) => typeof v === 'number' && Number.isFinite(v));
    if (vals.length === 0) {
      totals[key] = null;
      averages[key] = null;
    } else {
      const sum = vals.reduce((acc, v) => acc + v, 0);
      totals[key] = round2(sum);
      averages[key] = round2(sum / vals.length);
    }
  }
  return { count: rows.length, totals, averages };
}

export function buildSummary(dir) {
  const ledgerPath = resolve(dir, 'pilot-ledger.json');
  if (!existsSync(ledgerPath)) {
    throw new Error(`Missing pilot-ledger.json at ${ledgerPath}`);
  }
  const ledger = readJson(ledgerPath);
  const attempts = Array.isArray(ledger.playwright_attempts) ? [...ledger.playwright_attempts] : [];
  attempts.sort((a, b) => (
    cmpStr(a?.created_at, b?.created_at)
    || cmpStr(a?.key, b?.key)
    || cmpStr(a?.id, b?.id)
  ));
  const reconciliations = loadMatchingFiles(dir, (f) => f.endsWith('-reconciliation.json'));
  const evidenceFiles = loadMatchingFiles(dir, (f) => f.endsWith('-evidence.json'));
  const benchmarks = loadMatchingFiles(dir, (f) => f.startsWith('benchmark-') && f.endsWith('.json'));
  const usedBenchmarks = new Set();

  const jobs = [];
  for (const attempt of attempts) {
    const reconciliation = findReconciliation(attempt, reconciliations);
    const isSubmitted = attempt.status === 'submitted';
    const isReconciled = isConfirmedReconciliation(reconciliation);
    if (!isSubmitted && !isReconciled) continue;

    const evidence = findEvidence(attempt, evidenceFiles, dir);
    const benchmark = correlateBenchmark(attempt, benchmarks, usedBenchmarks);
    const bData = benchmark?.data || null;
    const rounds = extractRoundCounts(evidence);

    jobs.push({
      key: attempt.key,
      site: attempt.site,
      attempt_id: attempt.id,
      confirmation_status: isSubmitted ? 'submitted' : 'reconciled_submitted',
      benchmark_file: benchmark?.file || null,
      elapsed_ms: round2(bData?.elapsed_ms),
      setup_ms: round2(bData?.category_elapsed_ms?.setup),
      execution_ms: round2(bData?.category_elapsed_ms?.execution),
      resume_upload_ms: stageElapsed(bData, attempt.site, 'resume_upload'),
      submit_to_confirmation_ms: stageElapsed(bData, attempt.site, 'submit_to_confirmation'),
      history_reconciliation_ms: stageElapsed(bData, attempt.site, 'history_reconciliation'),
      chatbot_rounds: rounds.chatbot_rounds,
      handover_rounds: rounds.handover_rounds,
    });
  }

  const byPortal = {};
  for (const row of jobs) {
    if (!byPortal[row.site]) byPortal[row.site] = [];
    byPortal[row.site].push(row);
  }
  const portalSummary = {};
  for (const site of Object.keys(byPortal).sort(cmpStr)) {
    portalSummary[site] = summarizeRows(byPortal[site]);
  }

  return {
    pilot_dir: dir,
    confirmed_submissions: jobs.length,
    jobs,
    portals: portalSummary,
    overall: summarizeRows(jobs),
  };
}

function fmtMs(val) {
  return typeof val === 'number' && Number.isFinite(val) ? String(Math.round(val)) : 'n/a';
}

function fmtNum(val) {
  return typeof val === 'number' && Number.isFinite(val) ? String(val) : 'n/a';
}

export function renderMarkdown(summary) {
  const lines = [];
  lines.push('### Confirmed Submission Benchmarks');
  lines.push('');
  lines.push('| Job Key | Site | Status | Elapsed (ms) | Setup (ms) | Execution (ms) | Resume Upload (ms) | Submit->Confirm (ms) | History Recon (ms) | Chatbot Rounds | Handover Rounds | Benchmark File |');
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const j of summary.jobs) {
    lines.push(
      `| ${j.key} | ${j.site} | ${j.confirmation_status} | ${fmtMs(j.elapsed_ms)} | ${fmtMs(j.setup_ms)} | ${fmtMs(j.execution_ms)} | ${fmtMs(j.resume_upload_ms)} | ${fmtMs(j.submit_to_confirmation_ms)} | ${fmtMs(j.history_reconciliation_ms)} | ${fmtNum(j.chatbot_rounds)} | ${fmtNum(j.handover_rounds)} | ${j.benchmark_file || 'n/a'} |`,
    );
  }
  lines.push('');
  lines.push('### Per-Portal Totals & Averages');
  lines.push('');
  lines.push('| Portal | Metric | Count | Elapsed (ms) | Setup (ms) | Execution (ms) | Resume Upload (ms) | Submit->Confirm (ms) | History Recon (ms) | Chatbot Rounds | Handover Rounds |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [site, stats] of Object.entries(summary.portals)) {
    for (const kind of ['totals', 'averages']) {
      const m = stats[kind];
      lines.push(
        `| ${site} | ${kind} | ${stats.count} | ${fmtMs(m.elapsed_ms)} | ${fmtMs(m.setup_ms)} | ${fmtMs(m.execution_ms)} | ${fmtMs(m.resume_upload_ms)} | ${fmtMs(m.submit_to_confirmation_ms)} | ${fmtMs(m.history_reconciliation_ms)} | ${fmtNum(m.chatbot_rounds)} | ${fmtNum(m.handover_rounds)} |`,
      );
    }
  }
  for (const kind of ['totals', 'averages']) {
    const m = summary.overall[kind];
    lines.push(
      `| overall | ${kind} | ${summary.overall.count} | ${fmtMs(m.elapsed_ms)} | ${fmtMs(m.setup_ms)} | ${fmtMs(m.execution_ms)} | ${fmtMs(m.resume_upload_ms)} | ${fmtMs(m.submit_to_confirmation_ms)} | ${fmtMs(m.history_reconciliation_ms)} | ${fmtNum(m.chatbot_rounds)} | ${fmtNum(m.handover_rounds)} |`,
    );
  }
  return lines.join('\n');
}

function main() {
  const { dir, format } = parseArgs(process.argv.slice(2));
  const pilotDir = resolvePilotDir(dir);
  const summary = buildSummary(pilotDir);
  if (format === 'json') {
    console.log(JSON.stringify(summary, null, 2));
  } else if (format === 'markdown') {
    console.log(renderMarkdown(summary));
  } else {
    console.log(JSON.stringify(summary, null, 2));
    console.log('');
    console.log(renderMarkdown(summary));
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  main();
}
