import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAutoApplyStore } from '../autoapply/store.mjs';
import {
  MIN_PROMOTION_STREAK,
  evaluatePromotionEligibility,
  promotePlaybookCandidate,
  promoteSemanticCacheCandidates,
} from '../evolve/promoter.mjs';

const PASSING_LOOPBACK = { passed: true, passedCount: 2, failedCount: 0 };

test('evaluatePromotionEligibility rejects when success_streak < MIN_PROMOTION_STREAK', () => {
  const res = evaluatePromotionEligibility({
    kind: 'playbook',
    candidate: { tier: 3, success_streak: MIN_PROMOTION_STREAK - 1 },
    loopbackResult: PASSING_LOOPBACK,
  });
  assert.equal(res.eligible, false);
  assert.ok(res.failedGates.includes('insufficient_streak'));
});

test('evaluatePromotionEligibility rejects on grounding, polarity, or override conflicts', () => {
  for (const field of ['grounding_conflicts', 'polarity_conflicts', 'override_count']) {
    const res = evaluatePromotionEligibility({
      kind: 'playbook',
      candidate: { tier: 2, success_streak: 4, [field]: 1 },
      loopbackResult: PASSING_LOOPBACK,
    });
    assert.equal(res.eligible, false);
    assert.ok(res.failedGates.includes('conflicts_or_overrides'), `Expected conflicts_or_overrides for ${field}`);
  }
});

test('evaluatePromotionEligibility rejects on grounded_fact_hash mismatch or loopback replay failure', () => {
  const hashMismatch = evaluatePromotionEligibility({
    kind: 'semantic_cache',
    candidate: {
      tier: 2,
      success_count: 3,
      grounded_fact_hash: 'hash-actual',
      expected_fact_hash: 'hash-expected',
      options_sig: 'sig-1',
      expected_options_sig: 'sig-1',
    },
    loopbackResult: PASSING_LOOPBACK,
  });
  assert.equal(hashMismatch.eligible, false);
  assert.ok(hashMismatch.failedGates.includes('grounded_fact_hash_mismatch'));

  const loopbackFail = evaluatePromotionEligibility({
    kind: 'playbook',
    candidate: { tier: 2, success_streak: 5 },
    loopbackResult: { passed: false, passedCount: 1, failedCount: 1 },
  });
  assert.equal(loopbackFail.eligible, false);
  assert.ok(loopbackFail.failedGates.includes('loopback_replay_failed'));
});

test('evaluatePromotionEligibility rejects already Tier-1 rules', () => {
  const res = evaluatePromotionEligibility({
    kind: 'playbook',
    candidate: { tier: 1, success_streak: 10 },
    loopbackResult: PASSING_LOOPBACK,
  });
  assert.equal(res.eligible, false);
  assert.deepEqual(res.failedGates, ['already_tier_1']);
});

test('promotePlaybookCandidate supports dry-run vs live promotion 3 -> 2 -> 1 in SQLite + playbooks/<site>.json', async () => {
  const store = openAutoApplyStore(':memory:');
  const tempDir = mkdtempSync(join(tmpdir(), 'evolve-promoter-'));
  try {
    store.upsertPlaybook({
      site: 'greenhouse',
      version: 1,
      tier: 3,
      spec: { selectors: { submit: 'button[type="submit"]' } },
    });
    for (let i = 0; i < 3; i += 1) {
      store.recordPlaybookOutcome('greenhouse', { ok: true });
    }

    const dryRun = await promotePlaybookCandidate({
      site: 'greenhouse',
      store,
      playbooksDir: tempDir,
      loopbackProbeFn: async () => PASSING_LOOPBACK,
      apply: false,
    });
    assert.equal(dryRun.status, 'eligible_dry_run');
    assert.equal(dryRun.fromTier, 3);
    assert.equal(dryRun.toTier, 2);
    assert.equal(store.getPlaybook('greenhouse').tier, 3);
    assert.equal(existsSync(join(tempDir, 'greenhouse.json')), false);

    // Live promotion 3 -> 2
    const promo1 = await promotePlaybookCandidate({
      site: 'greenhouse',
      store,
      playbooksDir: tempDir,
      loopbackProbeFn: async () => PASSING_LOOPBACK,
      apply: true,
    });
    assert.equal(promo1.status, 'promoted');
    assert.equal(promo1.fromTier, 3);
    assert.equal(promo1.toTier, 2);
    const pbAfter1 = store.getPlaybook('greenhouse');
    assert.equal(pbAfter1.tier, 2);
    assert.equal(pbAfter1.version, 2);
    const json1 = JSON.parse(readFileSync(join(tempDir, 'greenhouse.json'), 'utf8'));
    assert.equal(json1.tier, 2);
    assert.equal(json1.version, 2);

    // Live promotion 2 -> 1
    const promo2 = await promotePlaybookCandidate({
      site: 'greenhouse',
      store,
      playbooksDir: tempDir,
      loopbackProbeFn: async () => PASSING_LOOPBACK,
      apply: true,
    });
    assert.equal(promo2.status, 'promoted');
    assert.equal(promo2.fromTier, 2);
    assert.equal(promo2.toTier, 1);
    const pbAfter2 = store.getPlaybook('greenhouse');
    assert.equal(pbAfter2.tier, 1);
    assert.equal(pbAfter2.version, 3);

    // Already Tier 1 -> rejected
    const promo3 = await promotePlaybookCandidate({
      site: 'greenhouse',
      store,
      playbooksDir: tempDir,
      loopbackProbeFn: async () => PASSING_LOOPBACK,
      apply: true,
    });
    assert.equal(promo3.status, 'rejected');
    assert.deepEqual(promo3.failedGates, ['already_tier_1']);
  } finally {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('promoteSemanticCacheCandidates promotes eligible tier > 1 rows and rejects failing ones', async () => {
  const store = openAutoApplyStore(':memory:');
  try {
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO semantic_cache (
          id, purpose, site, normalized_question, control_type, options_sig,
          fact_id, fact_keys_hash, success_count, override_count, tier, pinned, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('sc-pass', 'qa', 'lever', 'work authorization', 'choice', 'yes_no', 'f1', 'hash-ok', 4, 0, 2, 0, now);

    store.db
      .prepare(
        `INSERT INTO semantic_cache (
          id, purpose, site, normalized_question, control_type, options_sig,
          fact_id, fact_keys_hash, success_count, override_count, tier, pinned, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('sc-fail', 'qa', 'lever', 'relocation', 'choice', 'yes_no', 'f2', 'hash-bad', 2, 0, 2, 0, now);

    const summary = await promoteSemanticCacheCandidates({
      store,
      loopbackProbeFn: async () => PASSING_LOOPBACK,
      apply: true,
    });
    assert.equal(summary.evaluated, 2);
    assert.equal(summary.promoted, 1);
    assert.equal(summary.rejected, 1);

    const rowPass = store.db.prepare('SELECT tier FROM semantic_cache WHERE id = ?').get('sc-pass');
    const rowFail = store.db.prepare('SELECT tier FROM semantic_cache WHERE id = ?').get('sc-fail');
    assert.equal(rowPass.tier, 1);
    assert.equal(rowFail.tier, 2);
  } finally {
    store.close();
  }
});
