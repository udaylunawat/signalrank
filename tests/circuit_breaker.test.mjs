import test from 'node:test';
import assert from 'node:assert/strict';

import { openAutoApplyStore } from '../autoapply/store.mjs';
import {
  DEMOTION_REASONS,
  computeDemotedTier,
  evaluateStepFailure,
} from '../autoapply/runtime/circuit_breaker.mjs';

test('computeDemotedTier demotes Type 1 -> Type 2 -> Type 3 and caps at 3', () => {
  assert.equal(computeDemotedTier(1), 2);
  assert.equal(computeDemotedTier(2), 3);
  assert.equal(computeDemotedTier(3), 3);
  assert.equal(computeDemotedTier(99), 3);
  assert.equal(computeDemotedTier(null), 2);
});

test('evaluateStepFailure demotes playbook across all canonical reasons', async () => {
  const reasons = [
    DEMOTION_REASONS.LOCATOR_MISS,
    DEMOTION_REASONS.READBACK_MISMATCH,
    DEMOTION_REASONS.VALIDATION_ERROR,
    DEMOTION_REASONS.FACT_HASH_CHANGED,
    DEMOTION_REASONS.USER_OVERRIDE,
  ];

  for (const reason of reasons) {
    const store = openAutoApplyStore(':memory:');
    store.upsertPlaybook({ site: 'greenhouse', version: 1, tier: 1, spec: {} });

    const first = await evaluateStepFailure({
      site: 'greenhouse',
      key: 'work_auth',
      step: 'fill_question',
      reason,
      currentTier: 1,
      store,
      exploratoryResolveFn: async () => ({ ok: true, control: 'combobox' }),
    });

    assert.equal(first.demotedToTier, 2);
    assert.equal(first.recovered, true);
    assert.equal(first.writeAuthorized, true);
    assert.equal(store.getPlaybook('greenhouse').tier, 2);
    assert.equal(store.getPlaybook('greenhouse').demotion_reason, reason);

    const second = await evaluateStepFailure({
      site: 'greenhouse',
      key: 'work_auth',
      step: 'fill_question',
      reason,
      currentTier: 2,
      store,
      exploratoryResolveFn: async () => ({ ok: true, control: 'combobox' }),
    });

    assert.equal(second.demotedToTier, 3);
    assert.equal(store.getPlaybook('greenhouse').tier, 3);
    store.close();
  }
});

test('evaluateStepFailure demotes semantic_cache and records crystallization_events telemetry', async () => {
  const store = openAutoApplyStore(':memory:');
  store.upsertPlaybook({ site: 'lever', version: 1, tier: 1, spec: {} });

  const cached = store.upsertSemanticCache({
    site: 'lever',
    purpose: 'work_authorization',
    controlType: 'select',
    labelNormalized: 'authorized to work',
    fieldType: 'select',
    canonicalKey: 'work_authorization',
    answerValue: 'Yes',
    tier: 1,
    groundedFactHash: 'hash-v1',
  });

  const result = await evaluateStepFailure({
    site: 'lever',
    key: 'work_authorization',
    step: 'fill_question',
    reason: DEMOTION_REASONS.FACT_HASH_CHANGED,
    currentTier: 1,
    semanticCacheId: cached.id,
    store,
    elapsedMs: 42,
    exploratoryResolveFn: async () => ({ ok: true }),
  });

  assert.equal(result.cacheDemoted, true);
  const updatedCache = store.db
    .prepare('SELECT tier, override_count, pinned FROM semantic_cache WHERE id = ?')
    .get(cached.id);
  assert.equal(updatedCache.tier, 2);
  assert.equal(updatedCache.override_count, 1);
  assert.equal(updatedCache.pinned, 0);

  const events = store.db
    .prepare('SELECT * FROM crystallization_events WHERE site = ?')
    .all('lever');
  assert.equal(events.length, 1);
  assert.equal(events[0].demoted, 1);
  assert.equal(events[0].readback_ok, 0);
  assert.equal(events[0].tier_used, 2);
  assert.equal(events[0].elapsed_ms, 42);
  store.close();
});

test('evaluateStepFailure invokes captureFixtureFn and isolates capture failures', async () => {
  let capturedArgs = null;
  const okRes = await evaluateStepFailure({
    site: 'ashby',
    step: 'fill_question',
    reason: DEMOTION_REASONS.LOCATOR_MISS,
    currentTier: 1,
    captureFixtureFn: async (args) => {
      capturedArgs = args;
      return '/tmp/sanitized-ashby-fixture.html';
    },
    exploratoryResolveFn: async () => ({ ok: true }),
  });

  assert.equal(capturedArgs.site, 'ashby');
  assert.equal(okRes.fixturePath, '/tmp/sanitized-ashby-fixture.html');

  const errRes = await evaluateStepFailure({
    site: 'ashby',
    step: 'fill_question',
    reason: DEMOTION_REASONS.LOCATOR_MISS,
    currentTier: 1,
    captureFixtureFn: async () => {
      throw new Error('disk full');
    },
    exploratoryResolveFn: async () => ({ ok: true }),
  });

  assert.equal(errRes.fixturePath, null);
  assert.equal(errRes.recovered, true);
});

test('strict write-gate safety brake blocks Tier-3 submit unless deterministic+verified or handover approved', async () => {
  // 1. Blocked when unknown/protected fields exist
  const blockedProtected = await evaluateStepFailure({
    site: 'greenhouse',
    step: 'submit',
    reason: DEMOTION_REASONS.VALIDATION_ERROR,
    currentTier: 2,
    deterministicConfirmationConfigured: true,
    hasUnknownOrProtectedFields: true,
    exploratoryResolveFn: async () => ({ ok: true, verifiedReadback: true }),
  });
  assert.equal(blockedProtected.demotedToTier, 3);
  assert.equal(blockedProtected.recovered, true);
  assert.equal(blockedProtected.writeAuthorized, false);
  assert.equal(blockedProtected.fallbackStatus, 'draft_for_review');

  // 2. Blocked when readback is unverified
  const blockedUnverified = await evaluateStepFailure({
    site: 'greenhouse',
    step: 'submit',
    reason: DEMOTION_REASONS.READBACK_MISMATCH,
    currentTier: 2,
    deterministicConfirmationConfigured: true,
    hasUnknownOrProtectedFields: false,
    exploratoryResolveFn: async () => ({ ok: true, verifiedReadback: false }),
  });
  assert.equal(blockedUnverified.writeAuthorized, false);
  assert.equal(blockedUnverified.fallbackStatus, 'draft_for_review');

  // 3. Approved when deterministic confirmation configured + no unknown/protected + verified readback
  const approvedDeterministic = await evaluateStepFailure({
    site: 'greenhouse',
    step: 'submit',
    reason: DEMOTION_REASONS.LOCATOR_MISS,
    currentTier: 2,
    deterministicConfirmationConfigured: true,
    hasUnknownOrProtectedFields: false,
    exploratoryResolveFn: async () => ({ ok: true, verifiedReadback: true }),
  });
  assert.equal(approvedDeterministic.writeAuthorized, true);
  assert.equal(approvedDeterministic.fallbackStatus, null);

  // 4. Approved via explicit requestHandover approval
  const approvedHandover = await evaluateStepFailure({
    site: 'greenhouse',
    step: 'submit',
    reason: DEMOTION_REASONS.USER_OVERRIDE,
    currentTier: 2,
    deterministicConfirmationConfigured: false,
    hasUnknownOrProtectedFields: true,
    exploratoryResolveFn: async () => ({ ok: true, verifiedReadback: false }),
    requestHandover: async () => ({ approved: true }),
  });
  assert.equal(approvedHandover.writeAuthorized, true);
  assert.equal(approvedHandover.fallbackStatus, null);
  assert.equal(approvedHandover.handoverRequested, true);

  // 5. Blocked when recovery fails
  const recoveryFailed = await evaluateStepFailure({
    site: 'greenhouse',
    step: 'submit',
    reason: DEMOTION_REASONS.CONFIRMATION_TIMEOUT,
    currentTier: 2,
    exploratoryResolveFn: async () => ({ ok: false }),
  });
  assert.equal(recoveryFailed.recovered, false);
  assert.equal(recoveryFailed.writeAuthorized, false);
  assert.equal(recoveryFailed.fallbackStatus, 'demoted_blocked');
});
