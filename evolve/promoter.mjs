import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const MIN_PROMOTION_STREAK = 3;

/**
 * Evaluate all 4 Section 2.4 evidence gates for a promotion candidate.
 * Fail-closed: returns { eligible: false, failedGates: [...] } if any gate fails.
 */
export function evaluatePromotionEligibility({
  kind = 'playbook',
  candidate,
  loopbackResult = null,
  minStreak = MIN_PROMOTION_STREAK,
} = {}) {
  if (!candidate || typeof candidate !== 'object') {
    return { eligible: false, failedGates: ['missing_candidate'] };
  }

  const tier = Number(candidate.tier ?? 3);
  if (tier <= 1) {
    return { eligible: false, failedGates: ['already_tier_1'] };
  }

  const failedGates = [];

  // Gate 1: Minimum validated success streak
  const streak = Number(candidate.success_streak ?? candidate.success_count ?? 0);
  if (streak < minStreak) {
    failedGates.push('insufficient_streak');
  }

  // Gate 2: Zero grounding conflicts, polarity conflicts, or user overrides
  const groundingConflicts = Number(candidate.grounding_conflicts ?? 0);
  const polarityConflicts = Number(candidate.polarity_conflicts ?? 0);
  const overrideCount = Number(candidate.override_count ?? 0);
  if (groundingConflicts !== 0 || polarityConflicts !== 0 || overrideCount !== 0) {
    failedGates.push('conflicts_or_overrides');
  }

  // Gate 3: Grounded fact hash & options signature integrity for semantic_cache
  if (kind === 'semantic_cache') {
    const factHash = candidate.grounded_fact_hash ?? candidate.fact_keys_hash ?? '';
    if (!String(factHash).trim()) {
      failedGates.push('missing_grounded_fact_hash');
    } else if (
      candidate.expected_fact_hash !== undefined &&
      candidate.expected_fact_hash !== null &&
      factHash !== candidate.expected_fact_hash
    ) {
      failedGates.push('grounded_fact_hash_mismatch');
    }

    if (
      candidate.expected_options_sig !== undefined &&
      candidate.expected_options_sig !== null &&
      candidate.options_sig !== candidate.expected_options_sig
    ) {
      failedGates.push('options_sig_mismatch');
    }
  }

  // Gate 4: 100% pass on 127.0.0.1 loopback replay (existing + drift fixtures)
  const loopbackPassed =
    loopbackResult?.passed === true &&
    Number(loopbackResult?.failedCount ?? 0) === 0 &&
    Number(loopbackResult?.passedCount ?? 0) >= 1;
  if (!loopbackPassed) {
    failedGates.push('loopback_replay_failed');
  }

  return {
    eligible: failedGates.length === 0,
    failedGates,
  };
}

/**
 * Evaluate and optionally promote a site playbook leftward (3 -> 2 or 2 -> 1).
 * Returns a PII-free promotion report.
 */
export async function promotePlaybookCandidate({
  site,
  store,
  playbooksDir = null,
  loopbackProbeFn,
  apply = false,
  minStreak = MIN_PROMOTION_STREAK,
} = {}) {
  if (!site) throw new Error('promotePlaybookCandidate requires site');
  if (!store) throw new Error('promotePlaybookCandidate requires store');

  const candidate = store.getPlaybook(site);
  if (!candidate) {
    return {
      status: 'rejected',
      site,
      fromTier: null,
      toTier: null,
      failedGates: ['playbook_not_found'],
      loopbackResult: null,
    };
  }

  const fromTier = Number(candidate.tier ?? 3);
  const loopbackResult =
    typeof loopbackProbeFn === 'function'
      ? await loopbackProbeFn({ site, spec: candidate.spec })
      : null;

  const eligibility = evaluatePromotionEligibility({
    kind: 'playbook',
    candidate,
    loopbackResult,
    minStreak,
  });

  if (!eligibility.eligible) {
    return {
      status: 'rejected',
      site,
      fromTier,
      toTier: fromTier,
      failedGates: eligibility.failedGates,
      loopbackResult,
    };
  }

  const toTier = Math.max(1, fromTier - 1);
  if (!apply) {
    return {
      status: 'eligible_dry_run',
      site,
      fromTier,
      toTier,
      failedGates: [],
      loopbackResult,
    };
  }

  const nextVersion = Number(candidate.version ?? 1) + 1;
  store.upsertPlaybook({
    site,
    version: nextVersion,
    tier: toTier,
    spec: candidate.spec,
  });

  if (playbooksDir) {
    const absDir = resolve(playbooksDir);
    mkdirSync(absDir, { recursive: true });
    const outPath = join(absDir, `${site}.json`);
    writeFileSync(
      outPath,
      `${JSON.stringify(
        {
          site,
          version: nextVersion,
          tier: toTier,
          spec: candidate.spec,
          updated_at: new Date().toISOString(),
        },
        null,
        2
      )}\n`,
      'utf8'
    );
  }

  return {
    status: 'promoted',
    site,
    fromTier,
    toTier,
    failedGates: [],
    loopbackResult,
  };
}

/**
 * Scan semantic_cache rows with tier > 1, validate all 4 evidence gates + loopback replay,
 * and promote eligible rows leftward (tier = Math.max(1, row.tier - 1)).
 */
export async function promoteSemanticCacheCandidates({
  store,
  loopbackProbeFn,
  apply = false,
  minStreak = MIN_PROMOTION_STREAK,
} = {}) {
  if (!store?.db) throw new Error('promoteSemanticCacheCandidates requires store with db');

  const rows = store.db
    .prepare('SELECT * FROM semantic_cache WHERE tier > 1 ORDER BY updated_at DESC')
    .all();

  let promoted = 0;
  let rejected = 0;
  const details = [];

  for (const row of rows) {
    const loopbackResult =
      typeof loopbackProbeFn === 'function'
        ? await loopbackProbeFn({ kind: 'semantic_cache', candidate: row })
        : null;

    const eligibility = evaluatePromotionEligibility({
      kind: 'semantic_cache',
      candidate: row,
      loopbackResult,
      minStreak,
    });

    const fromTier = Number(row.tier);
    if (!eligibility.eligible) {
      rejected += 1;
      details.push({
        id: row.id,
        site: row.site,
        status: 'rejected',
        fromTier,
        toTier: fromTier,
        failedGates: eligibility.failedGates,
      });
      continue;
    }

    const toTier = Math.max(1, fromTier - 1);
    if (apply) {
      store.db
        .prepare('UPDATE semantic_cache SET tier = ?, updated_at = ? WHERE id = ?')
        .run(toTier, new Date().toISOString(), row.id);
      promoted += 1;
      details.push({
        id: row.id,
        site: row.site,
        status: 'promoted',
        fromTier,
        toTier,
        failedGates: [],
      });
    } else {
      details.push({
        id: row.id,
        site: row.site,
        status: 'eligible_dry_run',
        fromTier,
        toTier,
        failedGates: [],
      });
    }
  }

  return {
    evaluated: rows.length,
    promoted,
    rejected,
    details,
  };
}
