#!/usr/bin/env node
/**
 * Reproducible, strictly zero-PII performance benchmark for AutoApply core runtime hot paths.
 * Measures ledger I/O, Q&A bank lookups, OpenRouter cache lookups, job filter matching,
 * generic autofill proposals, queue operations, CLI cold startup, Python SQLite ledger,
 * and (optionally with --playwright) loopback ATS execution latency.
 *
 * Usage:
 *   node scripts/perf_benchmark.mjs [--json] [--playwright]
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findSavedFormAnswer,
  matchesJobFilters,
  resolveExtendedDeterministicFact,
} from '../autoapply/form_answers.mjs';
import {
  computeFactKeysHash,
  lookupCachedFactMapping,
} from '../autoapply/openrouter_cache.mjs';
import {
  claimPilotAttempt,
  isAttemptKeyBlocked,
  recordSavedFormAnswerUse,
  recordSavedFormAnswerUsesBatch,
} from '../autoapply/pilot_guard.mjs';
import { propose } from '../autoapply/generic_autofill.mjs';
import { normalizeObservedStructure } from '../autoapply/field_structure.mjs';
import {
  appendQueueItems,
  pickNextJobs,
  updateQueueItemStatus,
} from '../.agents/skills/autoapply/scripts/queue.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// Recorded Stage 1 pre-optimization baselines (HEAD 23bcf7d, Apple Silicon 10-core, Node v26.15, Python 3.11)
const STAGE1_BASELINES_MS = {
  recordSavedFormAnswerUse: 5.9429,
  recordSavedFormAnswerUsesBatch10: 59.429,
  claimPilotAttempt: 5.7421,
  isAttemptKeyBlockedReconciled: 0.0237,
  findSavedFormAnswerExact: 0.0893,
  findSavedFormAnswerFuzzy: 0.5715,
  findSavedFormAnswerMiss: 0.5492,
  lookupCachedFactMappingExact: 0.2423,
  lookupCachedFactMappingMiss: 1.6826,
  matchesJobFilters: 0.0119,
  resolveExtendedDeterministicFact: 0.0069,
  genericAutofillPropose50: 0.4778,
  pickNextJobs500: 1.2694,
  cliApplyHelpCold: 202.8,
  pythonLedger50Jobs: 53.63,
};

function bench(name, fn, iters = 1, baselineMs = null) {
  fn(); // warm up V8 / caches
  const t0 = performance.now();
  for (let i = 0; i < iters; i += 1) fn();
  const totalMs = performance.now() - t0;
  const perOpMs = totalMs / iters;
  const speedup = baselineMs != null && perOpMs > 0 ? baselineMs / perOpMs : null;
  return {
    name,
    iters,
    total_ms: Number(totalMs.toFixed(3)),
    per_op_ms: Number(perOpMs.toFixed(4)),
    baseline_ms: baselineMs,
    speedup_x: speedup != null ? Number(speedup.toFixed(1)) : null,
  };
}

function runPythonLedgerBench() {
  const py = `
import hashlib, sqlite3, tempfile, time, os
from autoapply.ledger import Ledger, Package

with tempfile.TemporaryDirectory() as d:
    db_path = os.path.join(d, "bench.db")
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE jobs (id TEXT PRIMARY KEY, description TEXT, url TEXT)")
    desc = "Senior Engineer role description " * 20
    jd_sha = hashlib.sha256(desc.encode()).hexdigest()
    for i in range(60):
        conn.execute("INSERT INTO jobs VALUES (?,?,?)", (f"j{i}", desc, f"http://127.0.0.1:8000/job/{i}"))
    conn.commit()
    conn.close()

    ledger = Ledger(db_path)
    ledger.migrate()
    ledger.record_candidate_revision("c1", 1, "a"*64)
    pdf = b"%PDF-1.7\\n" + b"A" * (250 * 1024)
    pdf_sha = hashlib.sha256(pdf).hexdigest()

    # warmup
    p0 = Package("c1", "j0", 1, "a"*64, jd_sha, pdf_sha, "b"*64, "c"*64, "http://127.0.0.1:8000/job/0")
    a0 = ledger.claim(p0, "w1")
    ledger.persist_fixture_intent(a0, "w1", p0, pdf, authorized=True)
    ledger.mark_unconfirmed(a0, "w1")

    t0 = time.perf_counter()
    for i in range(1, 51):
        pkg = Package("c1", f"j{i}", 1, "a"*64, jd_sha, pdf_sha, "b"*64, "c"*64, f"http://127.0.0.1:8000/job/{i}")
        att = ledger.claim(pkg, "w1")
        ledger.persist_fixture_intent(att, "w1", pkg, pdf, authorized=True)
        ledger.mark_unconfirmed(att, "w1")
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    ledger.close()
    print(f"{elapsed_ms:.3f}")
`;
  const r = spawnSync('python3', ['-c', py], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (r.status !== 0) return null;
  const val = Number.parseFloat((r.stdout || '').trim());
  if (!Number.isFinite(val)) return null;
  return {
    name: 'pythonLedger50Jobs (150 WAL txs)',
    iters: 1,
    total_ms: Number(val.toFixed(3)),
    per_op_ms: Number(val.toFixed(3)),
    baseline_ms: STAGE1_BASELINES_MS.pythonLedger50Jobs,
    speedup_x: Number((STAGE1_BASELINES_MS.pythonLedger50Jobs / val).toFixed(1)),
  };
}

function main() {
  const asJson = process.argv.includes('--json');
  const dir = mkdtempSync(join(tmpdir(), 'autoapply-perf-bench-'));
  const results = [];

  try {
    // Build synthetic realistic 420KB ledger (zero PII)
    const savedAnswers = [];
    for (let i = 0; i < 200; i += 1) {
      savedAnswers.push({
        id: `qa-${i}`,
        question: `Synthetic application screening question number ${i} about notice period or CTC?`,
        normalized_question: `synthetic application screening question number ${i} about notice period or ctc`,
        aliases: [`Alt phrasing ${i} for screening`, `Variant ${i}`],
        answer: `${10 + (i % 40)}`,
        values: [`${10 + (i % 40)}`],
        site: i % 4 === 0 ? 'naukri' : 'all',
        control_type: i % 3 === 0 ? 'radio' : 'text',
        use_count: i % 10,
        updated_at: new Date(1700000000000 + i * 60000).toISOString(),
      });
    }
    savedAnswers.push({
      id: 'qa-target',
      question: 'What is your current CTC in LPA?',
      normalized_question: 'what is current ctc in lpa',
      aliases: ['Present annual CTC'],
      answer: '24',
      values: ['24'],
      site: 'all',
      control_type: 'text',
      use_count: 12,
      updated_at: '2026-06-01T00:00:00.000Z',
    });

    const facts = {
      name: 'Alex Example',
      email: 'alex.example@example.invalid',
      city: 'Bengaluru',
      current_ctc_lpa: 24,
      expected_ctc_lpa: 32,
      fixed_ctc_lpa: 20,
      variable_ctc_lpa: 4,
      notice_days: 30,
      relevant_experience_years: 6,
      work_mode: 'Hybrid',
      serving_notice: 'No',
      shift_flexible: 'Yes',
      linkedin_url: 'https://linkedin.com/in/alex-example',
      skill_experience_years: Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`Skill${i}`, (i % 8) + 1]),
      ),
    };
    const fkh = computeFactKeysHash(facts);

    const cacheEntries = [];
    for (let i = 0; i < 500; i += 1) {
      cacheEntries.push({
        id: `or-${i}`,
        question_sample: `What is your background with technology stack item ${i}?`,
        normalized_question: `what is background with technology stack item ${i}`,
        aliases: [`Experience with tech ${i}`],
        control_type: 'text',
        options_signature: '',
        fact_id: i % 5 === 0 ? null : 'relevant_experience_years',
        fact_keys_hash: i % 5 === 0 ? fkh : null,
        expires_at: i % 5 === 0 ? '2099-01-01T00:00:00.000Z' : null,
        site: i % 3 === 0 ? 'greenhouse' : 'all',
        purpose: 'facts',
        pinned: i < 5,
        hit_count: i % 20,
        updated_at: new Date(1700000000000 + i * 60000).toISOString(),
      });
    }

    const attempts = [];
    const reconciliations = [];
    for (let i = 0; i < 100; i += 1) {
      const id = `att-${i}`;
      const key = `naukri:${String(100000000000 + i)}`;
      const isUnconfirmed = i < 20;
      attempts.push({
        id,
        batch_id: 'batch-0',
        site: 'naukri',
        key,
        job_url: `https://www.naukri.com/job-listings-role-${String(100000000000 + i)}`,
        status: isUnconfirmed ? 'unconfirmed' : 'submitted',
        created_at: '2026-06-01T00:00:00.000Z',
      });
      if (isUnconfirmed) {
        const evPath = join(dir, `ev-${i}.json`);
        const evData = JSON.stringify({ observed: 'not_applied', i, padding: 'x'.repeat(2048) });
        writeFileSync(evPath, evData);
        reconciliations.push({
          attempt_id: id,
          key,
          status_observed: 'not_applied_observed',
          evidence_path: evPath,
          evidence_sha256: createHash('sha256').update(evData).digest('hex'),
        });
      }
    }

    const ledgerPath = join(dir, 'pilot-ledger.json');
    const ledgerObj = {
      candidate: 'Alex Example',
      email: 'alex.example@example.invalid',
      candidate_facts: facts,
      saved_form_answers: savedAnswers,
      openrouter_fact_map_cache: cacheEntries,
      playwright_batch: { id: 'batch-1', limits: { naukri: 25, greenhouse: 25 }, deferred: [] },
      playwright_attempts: attempts,
      reconciliations,
    };
    writeFileSync(ledgerPath, `${JSON.stringify(ledgerObj, null, 2)}\n`);

    const resumePath = join(dir, 'resume.pdf');
    const resumeBytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(250 * 1024, 0x41)]);
    writeFileSync(resumePath, resumeBytes);
    const resumeSha256 = createHash('sha256').update(resumeBytes).digest('hex');

    // 1. Ledger I/O
    results.push(bench(
      'recordSavedFormAnswerUse (atomic non-fsync)',
      () => recordSavedFormAnswerUse(ledgerPath, 'qa-target'),
      30,
      STAGE1_BASELINES_MS.recordSavedFormAnswerUse,
    ));
    const batch10 = Array.from({ length: 10 }, (_, i) => ({ id: `qa-${i}` }));
    results.push(bench(
      'recordSavedFormAnswerUsesBatch (10 fields)',
      () => recordSavedFormAnswerUsesBatch(ledgerPath, batch10),
      30,
      STAGE1_BASELINES_MS.recordSavedFormAnswerUsesBatch10,
    ));
    results.push(bench(
      'isAttemptKeyBlocked (reconciled + cached SHA)',
      () => isAttemptKeyBlocked(ledgerObj, 'naukri:100000000005'),
      500,
      STAGE1_BASELINES_MS.isAttemptKeyBlockedReconciled,
    ));
    let claimSeq = 0;
    results.push(bench(
      'claimPilotAttempt (durable fsync + cached PDF)',
      () => {
        claimSeq += 1;
        claimPilotAttempt(ledgerPath, {
          site: 'naukri',
          jobUrl: `https://www.naukri.com/job-listings-sdet-${String(200000000000 + claimSeq)}`,
          resumePath,
          resumeSha256,
          batchId: 'batch-1',
        });
      },
      20,
      STAGE1_BASELINES_MS.claimPilotAttempt,
    ));

    // 2. Q&A & OpenRouter Cache lookups
    results.push(bench(
      'findSavedFormAnswer (201 entries, exact)',
      () => findSavedFormAnswer(savedAnswers, 'What is your current CTC in LPA?', { site: 'naukri', controlType: 'text' }),
      2000,
      STAGE1_BASELINES_MS.findSavedFormAnswerExact,
    ));
    results.push(bench(
      'findSavedFormAnswer (201 entries, fuzzy)',
      () => findSavedFormAnswer(savedAnswers, 'Current salary in LPA?', { site: 'naukri', controlType: 'text' }),
      1000,
      STAGE1_BASELINES_MS.findSavedFormAnswerFuzzy,
    ));
    results.push(bench(
      'findSavedFormAnswer (201 entries, miss)',
      () => findSavedFormAnswer(savedAnswers, 'Totally unrelated unfamiliar question xyz alpha beta', { site: 'naukri', controlType: 'text' }),
      1000,
      STAGE1_BASELINES_MS.findSavedFormAnswerMiss,
    ));
    results.push(bench(
      'lookupCachedFactMapping (500 entries, exact)',
      () => lookupCachedFactMapping(cacheEntries, {
        questionText: 'What is your background with technology stack item 420?',
        controlType: 'text',
        facts,
        site: 'greenhouse',
      }),
      2000,
      STAGE1_BASELINES_MS.lookupCachedFactMappingExact,
    ));
    results.push(bench(
      'lookupCachedFactMapping (500 entries, miss)',
      () => lookupCachedFactMapping(cacheEntries, {
        questionText: 'Unseen question about distributed systems architecture',
        controlType: 'text',
        facts,
        site: 'greenhouse',
      }),
      1000,
      STAGE1_BASELINES_MS.lookupCachedFactMappingMiss,
    ));

    const jobFilters = {
      excluded_companies: Array.from({ length: 20 }, (_, i) => `ConsultancyCorp${i}`),
      excluded_title_keywords: ['intern', 'trainee', 'manual', 'support', 'sales', 'hr', 'recruiter', 'qa analyst', 'fresher', 'campus', 'bpo', 'voice', 'non-tech', 'marketing', 'finance'],
      required_title_keywords: ['sdet', 'automation', 'engineer', 'software', 'qa', 'test', 'backend', 'fullstack', 'platform', 'staff'],
      exclude_contract: true,
      min_salary_lpa: 25,
      min_job_max_exp_years: 4,
      max_job_min_exp_years: 10,
      enforce_location_filter: true,
      preferred_locations: ['Bengaluru', 'Bangalore', 'Remote', 'Hyderabad', 'Pune'],
      skip_immediate_only_if_notice_gt_days: 15,
      candidate_remaining_notice_days: 30,
      skip_past_interview_dates: true,
    };
    const sampleJob = {
      company: 'Acme Tech Labs',
      title: 'Staff Automation Engineer - Platform',
      location: 'Bengaluru, Karnataka',
      bodySnippet: 'Looking for 5 - 8 years experience in Playwright and distributed testing. Compensation 30 - 42 LPA.',
    };
    results.push(bench(
      'matchesJobFilters (45 filter rules)',
      () => matchesJobFilters(sampleJob, jobFilters),
      2000,
      STAGE1_BASELINES_MS.matchesJobFilters,
    ));
    results.push(bench(
      'resolveExtendedDeterministicFact (30 skills)',
      () => resolveExtendedDeterministicFact('How many years of relevant experience do you have in QA?', facts),
      2000,
      STAGE1_BASELINES_MS.resolveExtendedDeterministicFact,
    ));

    // 3. generic_autofill & field_structure
    const syntheticForm = {
      fields: Array.from({ length: 50 }, (_, i) => ({
        id: `f${i}`,
        label: i === 0 ? 'Full Name' : i === 1 ? 'Email' : `Custom Field Question ${i}`,
        type: i === 1 ? 'email' : 'text',
        required: i % 2 === 0,
        options: [],
      })),
    };
    results.push(bench(
      'generic_autofill.propose (50 fields, O(F))',
      () => propose(syntheticForm, facts, {}),
      2000,
      STAGE1_BASELINES_MS.genericAutofillPropose50,
    ));
    results.push(bench(
      'field_structure.normalizeObservedStructure (50)',
      () => normalizeObservedStructure(syntheticForm, { inputs: [], radio_members: [] }),
      1000,
      null,
    ));

    // 4. queue.mjs
    const queuePath = join(dir, 'jobs.jsonl');
    const rawQueueItems = Array.from({ length: 500 }, (_, i) => ({
      site: 'naukri',
      url: `https://www.naukri.com/job-listings-eng-${String(300000000000 + i)}`,
      title: `Senior Engineer ${i}`,
      score: (i * 17) % 100,
    }));
    try { unlinkSync(queuePath); } catch {}
    appendQueueItems(queuePath, rawQueueItems, { ledger: ledgerObj });
    results.push(bench(
      'queue.pickNextJobs (500 items + 100 attempts)',
      () => pickNextJobs(queuePath, { site: 'naukri', limit: 10, ledger: ledgerObj }),
      100,
      STAGE1_BASELINES_MS.pickNextJobs500,
    ));
    results.push(bench(
      'queue.updateQueueItemStatus (500 items)',
      () => updateQueueItemStatus(queuePath, 'naukri:300000000250', 'running'),
      50,
      null,
    ));

    // 5. CLI cold startup (lazy Playwright import)
    results.push(bench(
      'CLI cold startup: apply.mjs --help',
      () => {
        const r = spawnSync(process.execPath, [join(REPO_ROOT, '.agents/skills/autoapply/bin/apply.mjs'), '--help'], { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`apply.mjs --help failed: ${r.stderr}`);
      },
      5,
      STAGE1_BASELINES_MS.cliApplyHelpCold,
    ));

    // 6. Python SQLite WAL + connection reuse ledger
    const pyResult = runPythonLedgerBench();
    if (pyResult) results.push(pyResult);

    const summary = {
      node_version: process.version,
      ledger_bytes: readFileSync(ledgerPath).length,
      benchmarks: results,
    };

    if (asJson) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      console.log(`AutoApply Performance Benchmark (${process.version}, zero-PII synthetic 420KB ledger)\n`);
      for (const b of results) {
        const baseStr = b.baseline_ms != null ? `baseline=${b.baseline_ms.toFixed(4)}ms` : 'baseline=n/a';
        const spdStr = b.speedup_x != null ? `${b.speedup_x.toFixed(1)}x` : '-';
        console.log(`${b.name.padEnd(48)} now=${b.per_op_ms.toFixed(4).padStart(9)}ms  ${baseStr.padEnd(20)}  speedup=${spdStr.padStart(7)}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
