import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Canonical demotion trigger reasons for the Progressive Crystallization
 * runtime circuit breaker (Type 1 -> Type 2 -> Type 3).
 */
export const DEMOTION_REASONS = Object.freeze({
  LOCATOR_MISS: 'locator_miss',
  READBACK_MISMATCH: 'readback_mismatch',
  VALIDATION_ERROR: 'validation_error',
  FACT_HASH_CHANGED: 'fact_hash_changed',
  USER_OVERRIDE: 'user_override',
  CONFIRMATION_TIMEOUT: 'confirmation_timeout',
});

/**
 * Compute the next demoted execution tier leftward (Type 1 -> Type 2 -> Type 3).
 * Never demotes above Tier 3.
 *
 * @param {number} currentTier
 * @returns {number}
 */
export function computeDemotedTier(currentTier) {
  return Math.min(3, Math.max(1, Number(currentTier) || 1) + 1);
}

/**
 * Normalize a demotion reason string, falling back to 'locator_miss' if empty.
 *
 * @param {string|null|undefined} reason
 * @returns {string}
 */
function normalizeReason(reason) {
  if (typeof reason === 'string' && reason.trim().length > 0) {
    return reason.trim();
  }
  return DEMOTION_REASONS.LOCATOR_MISS;
}

/**
 * Safely record playbook and semantic-cache demotions in the SQLite store.
 * Never throws if the playbook row does not yet exist or store is omitted.
 */
function persistDemotion(store, { site, reason, semanticCacheId }) {
  let playbook = null;
  if (store && typeof store.recordPlaybookOutcome === 'function' && site) {
    try {
      playbook = store.recordPlaybookOutcome(site, { ok: false, reason });
    } catch {
      // Site may not have a seeded playbook yet; telemetry still records the event.
    }
  }

  let cacheDemoted = false;
  if (store && semanticCacheId && typeof store.demoteSemanticCache === 'function') {
    try {
      cacheDemoted = Boolean(store.demoteSemanticCache(semanticCacheId, reason));
    } catch {
      cacheDemoted = false;
    }
  }

  return { playbook, cacheDemoted };
}

/**
 * Safely record a PII-free crystallization_events row for the demotion.
 */
function persistCrystallizationEvent(store, { site, key, step, demotedTier, elapsedMs }) {
  if (!store || typeof store.recordCrystallizationEvent !== 'function') {
    return;
  }
  try {
    store.recordCrystallizationEvent({
      site: site || 'unknown',
      key: key ?? null,
      step: step || 'unknown',
      tierUsed: demotedTier,
      readbackOk: 0,
      demoted: 1,
      elapsedMs: Number(elapsedMs) || 0,
    });
  } catch {
    // Telemetry must never block or crash runtime recovery.
  }
}

/**
 * Capture a sanitized loopback DOM fixture for offline Harness^2 evolution.
 * Never throws if capture fails, and never logs PII.
 */
async function captureSanitizedFixture({ site, step, reason, page, captureFixtureFn }) {
  if (typeof captureFixtureFn === 'function') {
    try {
      const result = await captureFixtureFn({ site, step, reason, page });
      if (typeof result === 'string') return result;
      if (result && typeof result.fixturePath === 'string') return result.fixturePath;
      if (result && typeof result.path === 'string') return result.path;
      return null;
    } catch {
      return null;
    }
  }

  if (page) {
    try {
      const snapshotScript = path.resolve(
        process.cwd(),
        '.agents/skills/autoapply/scripts/snapshot_dom.mjs'
      );
      const mod = await import(pathToFileURL(snapshotScript).href);
      const fn = mod?.captureSanitizedFixture || mod?.snapshotDom || mod?.default;
      if (typeof fn === 'function') {
        const result = await fn({ page, site, step, reason });
        if (typeof result === 'string') return result;
        if (result && typeof result.fixturePath === 'string') return result.fixturePath;
      }
    } catch {
      // Safely swallow if snapshot_dom.mjs is unavailable or fails.
      return null;
    }
  }

  return null;
}

/**
 * Evaluate whether a recovered write action (e.g. final submit) is authorized.
 * Enforces the strict Tier-3 write-gate safety brake:
 * - At Tier 3, autonomous submit is NEVER authorized unless:
 *   1. deterministicConfirmationConfigured && !hasUnknownOrProtectedFields && recovery.verifiedReadback === true
 *   OR
 *   2. User explicitly approves via requestHandover (reply?.approved === true).
 */
async function evaluateWriteGate({
  step,
  site,
  key,
  reason,
  demotedTier,
  recovery,
  requestHandover,
  deterministicConfirmationConfigured,
  hasUnknownOrProtectedFields,
  fixturePath,
}) {
  const isWriteAction = step === 'submit' || Boolean(recovery?.isWriteAction);

  if (!isWriteAction) {
    return {
      writeAuthorized: true,
      fallbackStatus: null,
      handoverRequested: false,
    };
  }

  if (demotedTier < 3) {
    const canAutoWrite = !hasUnknownOrProtectedFields && recovery?.verifiedReadback !== false;
    if (canAutoWrite) {
      return {
        writeAuthorized: true,
        fallbackStatus: null,
        handoverRequested: false,
      };
    }
  }

  // Tier 3 (or unverified/protected write at lower tier): strict safety brake.
  const deterministicReady =
    Boolean(deterministicConfirmationConfigured) &&
    !hasUnknownOrProtectedFields &&
    recovery?.verifiedReadback === true;

  if (deterministicReady) {
    return {
      writeAuthorized: true,
      fallbackStatus: null,
      handoverRequested: false,
    };
  }

  if (typeof requestHandover === 'function') {
    try {
      const reply = await requestHandover({
        site,
        key,
        step,
        reason,
        demotedToTier: demotedTier,
        fixturePath,
        hasUnknownOrProtectedFields: Boolean(hasUnknownOrProtectedFields),
        verifiedReadback: Boolean(recovery?.verifiedReadback),
      });
      if (reply?.approved === true) {
        return {
          writeAuthorized: true,
          fallbackStatus: null,
          handoverRequested: true,
        };
      }
    } catch {
      // Handover failure must fail closed (never authorize write).
    }
  }

  return {
    writeAuthorized: false,
    fallbackStatus: 'draft_for_review',
    handoverRequested: typeof requestHandover === 'function',
  };
}

/**
 * Evaluate a runtime step failure, immediately demote the affected rule/playbook,
 * capture a sanitized loopback fixture, record PII-free telemetry, and perform
 * bounded write-gated in-flight recovery.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function evaluateStepFailure({
  site,
  key = null,
  step,
  reason,
  currentTier = 1,
  semanticCacheId = null,
  store = null,
  page = null,
  captureFixtureFn = null,
  exploratoryResolveFn = null,
  requestHandover = null,
  deterministicConfirmationConfigured = false,
  hasUnknownOrProtectedFields = false,
  elapsedMs = 0,
}) {
  const normalizedReason = normalizeReason(reason);
  const demotedToTier = computeDemotedTier(currentTier);

  const { playbook, cacheDemoted } = persistDemotion(store, {
    site,
    reason: normalizedReason,
    semanticCacheId,
  });

  const fixturePath = await captureSanitizedFixture({
    site,
    step,
    reason: normalizedReason,
    page,
    captureFixtureFn,
  });

  persistCrystallizationEvent(store, {
    site,
    key,
    step,
    demotedTier: demotedToTier,
    elapsedMs,
  });

  let recovery = null;
  if (typeof exploratoryResolveFn === 'function') {
    try {
      recovery = await exploratoryResolveFn({
        site,
        key,
        step,
        reason: normalizedReason,
        demotedToTier,
        page,
      });
    } catch {
      recovery = null;
    }
  }

  const recovered = Boolean(recovery && recovery.ok !== false);
  if (!recovered) {
    return {
      recovered: false,
      writeAuthorized: false,
      fallbackStatus: 'demoted_blocked',
      demotedToTier,
      fixturePath,
      reason: normalizedReason,
      playbook,
      cacheDemoted,
    };
  }

  const gate = await evaluateWriteGate({
    step,
    site,
    key,
    reason: normalizedReason,
    demotedTier: demotedToTier,
    recovery,
    requestHandover,
    deterministicConfirmationConfigured,
    hasUnknownOrProtectedFields,
    fixturePath,
  });

  return {
    recovered: true,
    writeAuthorized: gate.writeAuthorized,
    fallbackStatus: gate.fallbackStatus,
    demotedToTier,
    fixturePath,
    recovery,
    reason: normalizedReason,
    playbook,
    cacheDemoted,
    handoverRequested: gate.handoverRequested,
  };
}
