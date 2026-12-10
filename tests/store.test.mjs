import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  migratePilotDirToSqlite,
  openAutoApplyStore,
} from '../autoapply/store.mjs';

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), 'autoapply-store-test-'));
}

test('schema init creates all 9 tables and enforces 0o600 file permissions', () => {
  const dir = makeTmpDir();
  try {
    const dbPath = join(dir, 'nested', 'store.sqlite');
    const store = openAutoApplyStore(dbPath);
    const mode = statSync(dbPath).mode & 0o777;
    assert.equal(mode, 0o600);

    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);

    assert.deepEqual(tables, [
      'attempts',
      'batches',
      'crystallization_events',
      'metadata',
      'playbooks',
      'queue',
      'reconciliations',
      'saved_answers',
      'semantic_cache',
    ]);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic claimAttempt enforces batch limits, deferred sites, and reconciliation unblocking', () => {
  const dir = makeTmpDir();
  try {
    const store = openAutoApplyStore(join(dir, 'store.sqlite'));
    store.advanceBatch({
      id: 'batch-1',
      limits: { greenhouse: 2, lever: 1 },
      deferred: ['workday'],
      authorization: 'test-auth',
    });

    // Deferred site is rejected
    assert.throws(
      () => store.claimAttempt({ site: 'workday', key: 'wd-1', batchId: 'batch-1' }),
      /deferred/i
    );

    // Claim first attempt
    const a1 = store.claimAttempt({ site: 'greenhouse', key: 'gh-1', batchId: 'batch-1' });
    assert.equal(a1.status, 'submit_intent');
    assert.equal(store.isKeyBlocked('gh-1'), true);

    // Duplicate submit_intent for same key is blocked
    assert.throws(
      () => store.claimAttempt({ site: 'greenhouse', key: 'gh-1', batchId: 'batch-1' }),
      /blocked/i
    );

    // Mark as unconfirmed -> still blocked until reconciled
    store.updateAttempt(a1.id, { status: 'unconfirmed', evidencePath: 'ev/1.png' });
    assert.equal(store.isKeyBlocked('gh-1'), true);

    // Reconcile as not_applied -> unlocks key
    store.recordReconciliation({
      attemptId: a1.id,
      key: 'gh-1',
      statusObserved: 'not_applied',
      evidencePath: 'ev/recon-1.png',
    });
    assert.equal(store.isKeyBlocked('gh-1'), false);

    // Can claim again after not_applied reconciliation
    const a1Retry = store.claimAttempt({ site: 'greenhouse', key: 'gh-1', batchId: 'batch-1' });
    store.updateAttempt(a1Retry.id, { status: 'submitted', evidencePath: 'ev/2.png' });
    assert.equal(store.isKeyBlocked('gh-1'), true);

    // Batch limit enforcement (lever limit = 1)
    store.claimAttempt({ site: 'lever', key: 'lv-1', batchId: 'batch-1' });
    assert.throws(
      () => store.claimAttempt({ site: 'lever', key: 'lv-2', batchId: 'batch-1' }),
      /limit reached/i
    );

    const summary = store.getSummary();
    assert.equal(summary.totalAttempts, 3);
    assert.equal(summary.openSubmitIntents, 1);
    assert.deepEqual(summary.blockedKeys.sort(), ['gh-1', 'lv-1']);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queue enqueue, dedup, and pickNextQueuedJobs respect blocked keys', () => {
  const dir = makeTmpDir();
  try {
    const store = openAutoApplyStore(join(dir, 'store.sqlite'));
    store.advanceBatch({
      id: 'batch-q',
      limits: { greenhouse: 5 },
      authorization: 'test-auth',
    });

    const inserted = store.enqueueJobs([
      { key: 'k1', site: 'greenhouse', url: 'http://127.0.0.1/1', title: 'Role 1', tier: 1 },
      { key: 'k2', site: 'greenhouse', url: 'http://127.0.0.1/2', title: 'Role 2', tier: 2 },
      { key: 'k1', site: 'greenhouse', url: 'http://127.0.0.1/1-updated', title: 'Role 1b', tier: 1 },
    ]);
    assert.equal(inserted, 3);
    assert.equal(store.summarizeQueue().total, 2);

    // Block k1 via claimAttempt
    store.claimAttempt({ site: 'greenhouse', key: 'k1', batchId: 'batch-q' });
    const next = store.pickNextQueuedJobs({ site: 'greenhouse', limit: 10 });
    assert.equal(next.length, 1);
    assert.equal(next[0].key, 'k2');

    store.updateQueueStatus('k2', 'preflight_ready');
    assert.equal(store.pickNextQueuedJobs({ site: 'greenhouse' }).length, 0);
    assert.equal(
      store.pickNextQueuedJobs({ site: 'greenhouse', includePreflightReady: true }).length,
      1
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saved_answers, semantic_cache fact_keys_hash invalidation, and playbooks demotion/streak', () => {
  const dir = makeTmpDir();
  try {
    const store = openAutoApplyStore(join(dir, 'store.sqlite'));

    store.upsertSavedAnswer({
      site: 'greenhouse',
      question: '  Years of   Experience? ',
      controlType: 'text',
      values: ['5'],
      groundedFactHash: 'hash-a',
    });
    const found = store.findSavedAnswer('years of experience?', {
      site: 'greenhouse',
      controlType: 'text',
    });
    assert.ok(found);
    assert.deepEqual(found.values, ['5']);
    assert.equal(found.use_count, 1);

    // Semantic cache
    const sc = store.upsertSemanticCache({
      id: 'sc-1',
      purpose: 'form_field',
      site: 'greenhouse',
      normalizedQuestion: 'work authorization',
      controlType: 'choice',
      optionsSig: 'yes|no',
      factId: 'work_auth',
      factKeysHash: 'fk-1',
      tier: 1,
      pinned: 1,
    });
    assert.equal(sc.tier, 1);

    assert.ok(
      store.lookupSemanticCache({
        purpose: 'form_field',
        site: 'greenhouse',
        normalizedQuestion: 'work authorization',
        controlType: 'choice',
        optionsSig: 'yes|no',
        factKeysHash: 'fk-1',
      })
    );
    // Mismatched fact_keys_hash invalidates lookup
    assert.equal(
      store.lookupSemanticCache({
        purpose: 'form_field',
        site: 'greenhouse',
        normalizedQuestion: 'work authorization',
        controlType: 'choice',
        optionsSig: 'yes|no',
        factKeysHash: 'fk-CHANGED',
      }),
      null
    );

    store.demoteSemanticCache('sc-1', 'readback_mismatch');
    const afterDemote = store.lookupSemanticCache({
      purpose: 'form_field',
      site: 'greenhouse',
      normalizedQuestion: 'work authorization',
      controlType: 'choice',
      optionsSig: 'yes|no',
      factKeysHash: 'fk-1',
    });
    assert.equal(afterDemote.tier, 2);
    assert.equal(afterDemote.override_count, 1);

    // Playbooks
    store.upsertPlaybook({ site: 'lever', version: 1, tier: 1, spec: { steps: [] } });
    store.recordPlaybookOutcome('lever', { ok: true });
    let pb = store.recordPlaybookOutcome('lever', { ok: true });
    assert.equal(pb.success_streak, 2);
    assert.equal(pb.tier, 1);

    pb = store.recordPlaybookOutcome('lever', { ok: false, reason: 'selector_drift' });
    assert.equal(pb.tier, 2);
    assert.equal(pb.success_streak, 0);
    assert.equal(pb.failure_count, 1);
    assert.equal(pb.demotion_reason, 'selector_drift');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('crystallization economics aggregation computes shares, readback %, and median/p95 ms', () => {
  const dir = makeTmpDir();
  try {
    const store = openAutoApplyStore(join(dir, 'store.sqlite'));
    const events = [
      { site: 'greenhouse', step: 'fill', tierUsed: 1, simplifyFilled: 6, autoapplyFilled: 4, llmCalls: 0, llmCostUsd: 0, readbackOk: 1, demoted: 0, elapsedMs: 100 },
      { site: 'greenhouse', step: 'fill', tierUsed: 1, simplifyFilled: 5, autoapplyFilled: 5, llmCalls: 0, llmCostUsd: 0, readbackOk: 1, demoted: 0, elapsedMs: 200 },
      { site: 'greenhouse', step: 'fill', tierUsed: 2, simplifyFilled: 0, autoapplyFilled: 10, llmCalls: 2, llmCostUsd: 0.01, readbackOk: 1, demoted: 0, elapsedMs: 500 },
      { site: 'greenhouse', step: 'fill', tierUsed: 3, simplifyFilled: 0, autoapplyFilled: 10, llmCalls: 4, llmCostUsd: 0.03, readbackOk: 0, demoted: 1, elapsedMs: 1000 },
    ];
    for (const e of events) store.recordCrystallizationEvent(e);

    const econ = store.getCrystallizationEconomics({ site: 'greenhouse' });
    assert.equal(econ.totalEvents, 4);
    assert.equal(econ.tierShares.tier1, 0.5);
    assert.equal(econ.tierShares.tier2, 0.25);
    assert.equal(econ.tierShares.tier3, 0.25);
    assert.equal(econ.simplifyShare, 11 / 40);
    assert.equal(econ.readbackIntegrityPct, 75);
    assert.equal(econ.demotionCount, 1);
    assert.equal(econ.llmCallsTotal, 6);
    assert.equal(econ.medianElapsedMs, 200);
    assert.equal(econ.p95ElapsedMs, 1000);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migratePilotDirToSqlite is lossless, idempotent, preserves originals, and creates 0o400 backup', () => {
  const dir = makeTmpDir();
  try {
    const ledger = {
      active_batch: { id: 'b-2', limits: { greenhouse: 3 }, deferred: [], authorization: 'ok', created_at: '2026-01-02T00:00:00Z' },
      batch_history: [{ id: 'b-1', limits: { lever: 2 }, deferred: [], authorization: 'ok', created_at: '2026-01-01T00:00:00Z' }],
      attempts: [
        { id: 'att-1', key: 'gh-1', site: 'greenhouse', batch_id: 'b-2', status: 'submitted', created_at: '2026-01-02T00:01:00Z' },
      ],
      reconciliations: [
        { id: 'rec-1', attempt_id: 'att-1', key: 'gh-1', status_observed: 'applied', evidence_path: 'ev/1.png', created_at: '2026-01-02T00:02:00Z' },
      ],
      saved_form_answers: [
        { site: 'greenhouse', question: 'City', control_type: 'text', values: ['Bengaluru'] },
      ],
      openrouter_cache: [
        { id: 'oc-1', purpose: 'form_field', site: 'greenhouse', question: 'Relocate?', control_type: 'choice', options_sig: 'y|n', tier: 2 },
      ],
      metadata: {
        candidate_profile_version: 'v1',
      },
    };
    const ledgerPath = join(dir, 'pilot-ledger.json');
    const jobsPath = join(dir, 'jobs.jsonl');
    const ledgerRaw = JSON.stringify(ledger, null, 2);
    const jobsRaw = [
      JSON.stringify({ key: 'gh-1', site: 'greenhouse', url: 'http://127.0.0.1/gh-1', title: 'Eng' }),
      JSON.stringify({ key: 'lv-1', site: 'lever', url: 'http://127.0.0.1/lv-1', title: 'MLE' }),
    ].join('\n');

    writeFileSync(ledgerPath, ledgerRaw);
    writeFileSync(jobsPath, jobsRaw);

    const res1 = migratePilotDirToSqlite(dir);
    assert.equal(res1.status, 'migrated');
    assert.equal(res1.backup_created, true);
    assert.equal(res1.counts.batches, 2);
    assert.equal(res1.counts.attempts, 1);
    assert.equal(res1.counts.reconciliations, 1);
    assert.equal(res1.counts.queue, 2);
    assert.equal(res1.counts.savedAnswers, 1);
    assert.equal(res1.counts.semanticCache, 1);
    assert.equal(res1.counts.metadata, 1);

    // Originals untouched & backup is 0o400
    assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerRaw);
    assert.equal(readFileSync(jobsPath, 'utf8'), jobsRaw);
    assert.equal(statSync(res1.backup_path).mode & 0o777, 0o400);

    // Idempotent second run
    const res2 = migratePilotDirToSqlite(dir);
    assert.equal(res2.backup_created, false);

    // Verify zero PII in summary
    const summaryJson = JSON.stringify(res1);
    assert.equal(summaryJson.includes('Bengaluru'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
