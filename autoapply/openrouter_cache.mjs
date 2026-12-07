import { createHash } from 'node:crypto';
import {
  hasQuestionPolarityConflict,
  jaccardSimilarity,
  normalizeControlType,
  normalizeQuestionKey,
  tokenizeForFuzzyMatch,
} from './form_answers.mjs';

export const DEFAULT_OPENROUTER_CACHE_LIMIT = 500;
export const DEFAULT_NEGATIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MODEL_CATALOG_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_FUZZY_MAPPING_THRESHOLD = 0.75;

const normalizeSpaces = text => String(text ?? '').replace(/\s+/g, ' ').trim();

/**
 * Computes a deterministic SHA-256 hex digest of the sorted keys of `facts`.
 */
export function computeFactKeysHash(facts) {
  const keys = facts && typeof facts === 'object' && !Array.isArray(facts)
    ? Object.keys(facts).sort()
    : [];
  return createHash('sha256').update(keys.join('|')).digest('hex');
}

/**
 * Computes a deterministic SHA-256 hex digest of normalized, sorted option labels,
 * or `''` when options are empty or not an array.
 */
export function computeOptionsSignature(options) {
  if (!Array.isArray(options) || options.length === 0) return '';
  const normalized = options
    .map(opt => normalizeSpaces(opt).toLowerCase())
    .filter(Boolean)
    .sort();
  if (normalized.length === 0) return '';
  return createHash('sha256').update(normalized.join('|')).digest('hex');
}

/**
 * Returns true if `questionA` and `questionB` have mutually exclusive qualifier
 * tokens across any polarity, negation, country, or currency conflict group.
 */
export function hasPolarityConflict(questionA, questionB) {
  return hasQuestionPolarityConflict(questionA, questionB);
}

function entryCandidateQuestions(entry) {
  const candidates = [];
  const sample = typeof entry.question_sample === 'string' ? entry.question_sample : entry.question;
  const rawSample = typeof sample === 'string' ? normalizeSpaces(sample).toLowerCase() : '';
  const normSample = typeof entry.normalized_question === 'string' && entry.normalized_question.trim()
    ? entry.normalized_question.trim()
    : (rawSample ? normalizeQuestionKey(rawSample) : '');

  if (rawSample || normSample) {
    candidates.push({
      raw: rawSample,
      norm: normSample,
      polarityText: rawSample || normSample,
    });
  }

  if (Array.isArray(entry.aliases)) {
    for (const alias of entry.aliases) {
      if (typeof alias !== 'string' || !alias.trim()) continue;
      const raw = normalizeSpaces(alias).toLowerCase();
      const norm = normalizeQuestionKey(alias);
      candidates.push({
        raw,
        norm,
        polarityText: raw || norm,
      });
    }
  }

  return candidates;
}

/**
 * Looks up a cached OpenRouter semantic mapping entry across exact, containment,
 * and polarity-guarded fuzzy Jaccard passes.
 */
export function lookupCachedFactMapping(cacheEntries, {
  questionText,
  controlType = 'text',
  options = [],
  facts = {},
  site = 'all',
  purpose = 'facts',
  nowMs = Date.now(),
  fuzzyThreshold = DEFAULT_FUZZY_MAPPING_THRESHOLD,
} = {}) {
  if (!Array.isArray(cacheEntries) || cacheEntries.length === 0) return null;

  const rawTarget = normalizeSpaces(questionText).toLowerCase();
  const normalizedTarget = normalizeQuestionKey(questionText);
  if (!rawTarget && !normalizedTarget) return null;

  const siteLower = String(site ?? 'all').toLowerCase();
  const purposeLower = String(purpose ?? 'facts').toLowerCase();
  const controlLower = normalizeControlType(controlType);
  const targetOptionsSig = computeOptionsSignature(options);
  const safeFacts = facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {};
  const factKeysHash = computeFactKeysHash(safeFacts);

  const eligible = cacheEntries.filter(entry => {
    if (!entry || typeof entry !== 'object') return false;
    if (String(entry.purpose ?? 'facts').toLowerCase() !== purposeLower) return false;

    const entrySite = String(entry.site ?? 'all').toLowerCase();
    if (entrySite !== 'all' && entrySite !== siteLower) return false;

    const entryControl = normalizeControlType(entry.control_type ?? 'any');
    if (entryControl !== 'any' && entryControl !== controlLower) return false;

    const entryOptionsSig = typeof entry.options_signature === 'string' ? entry.options_signature : '';
    if (entryOptionsSig !== targetOptionsSig) return false;

    if (entry.fact_id !== null && entry.fact_id !== undefined) {
      return typeof entry.fact_id === 'string' && Object.hasOwn(safeFacts, entry.fact_id);
    }

    if (entry.fact_id === null) {
      if (entry.fact_keys_hash !== factKeysHash) return false;
      if (entry.pinned !== true) {
        if (!entry.expires_at) return false;
        const expMs = Date.parse(entry.expires_at);
        if (!Number.isFinite(expMs) || expMs <= nowMs) return false;
      }
      return true;
    }

    return false;
  });

  if (eligible.length === 0) return null;

  // Priority sort: pinned -> exact portal site over 'all' -> positive over negative -> hit_count -> updated_at
  eligible.sort((a, b) => {
    const aPinned = a.pinned === true ? 1 : 0;
    const bPinned = b.pinned === true ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;

    const aSpec = String(a.site ?? 'all').toLowerCase() === siteLower && siteLower !== 'all' ? 1 : 0;
    const bSpec = String(b.site ?? 'all').toLowerCase() === siteLower && siteLower !== 'all' ? 1 : 0;
    if (aSpec !== bSpec) return bSpec - aSpec;

    const aPos = a.fact_id !== null ? 1 : 0;
    const bPos = b.fact_id !== null ? 1 : 0;
    if (aPos !== bPos) return bPos - aPos;

    const aHits = Number.isFinite(a.hit_count) ? a.hit_count : 0;
    const bHits = Number.isFinite(b.hit_count) ? b.hit_count : 0;
    if (aHits !== bHits) return bHits - aHits;

    return String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? ''));
  });

  const makeHit = (entry, matchType, score) => ({
    hit: true,
    id: entry.id,
    factId: entry.fact_id,
    matchType,
    negative: entry.fact_id === null,
    score,
    entry,
  });

  // Pass 1: Exact raw or normalized match (including aliases)
  for (const entry of eligible) {
    for (const candidate of entryCandidateQuestions(entry)) {
      if ((rawTarget && candidate.raw === rawTarget) || (normalizedTarget && candidate.norm === normalizedTarget)) {
        return makeHit(entry, 'exact', 1);
      }
    }
  }

  // Pass 2: Containment (positive entries only, norm.length >= 10, substring containment, no polarity conflict)
  if (normalizedTarget.length >= 10) {
    for (const entry of eligible) {
      if (entry.fact_id === null) continue;
      for (const candidate of entryCandidateQuestions(entry)) {
        if (!candidate.norm || candidate.norm.length < 10) continue;
        if (normalizedTarget.includes(candidate.norm) || candidate.norm.includes(normalizedTarget)) {
          if (!hasPolarityConflict(questionText, candidate.polarityText)) {
            return makeHit(entry, 'containment', 1);
          }
        }
      }
    }
  }

  // Pass 3: Fuzzy Jaccard (positive entries only, shared >= 2, score >= fuzzyThreshold, no polarity conflict)
  const targetTokens = tokenizeForFuzzyMatch(questionText);
  if (targetTokens.size >= 2) {
    let bestHit = null;
    let bestScore = 0;
    for (const entry of eligible) {
      if (entry.fact_id === null) continue;
      for (const candidate of entryCandidateQuestions(entry)) {
        const candidateTokens = tokenizeForFuzzyMatch(candidate.polarityText);
        if (candidateTokens.size < 2) continue;
        const { score, shared } = jaccardSimilarity(targetTokens, candidateTokens);
        if (shared >= 2 && score >= fuzzyThreshold && score > bestScore) {
          if (!hasPolarityConflict(questionText, candidate.polarityText)) {
            bestScore = score;
            bestHit = makeHit(entry, 'fuzzy', score);
          }
        }
      }
    }
    if (bestHit) return bestHit;
  }

  return null;
}

let modelCatalogCache = new WeakMap();

/**
 * Returns cached eligible OpenRouter model metadata for `(fetcher, modelId)` if
 * present and within `ttlMs`, or `null` otherwise.
 */
export function getCachedEligibleModel(modelId, {
  fetcher = globalThis.fetch,
  ttlMs = DEFAULT_MODEL_CATALOG_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  if (typeof modelId !== 'string' || !modelId || typeof fetcher !== 'function') return null;
  const fetcherMap = modelCatalogCache.get(fetcher);
  if (!fetcherMap) return null;
  const record = fetcherMap.get(modelId);
  if (!record) return null;
  if (nowMs - record.cachedAt >= ttlMs) {
    fetcherMap.delete(modelId);
    return null;
  }
  return record.model;
}

/**
 * Stores eligible OpenRouter model metadata for `(fetcher, modelId)` with timestamp `nowMs`.
 */
export function setCachedEligibleModel(modelId, modelMeta, {
  fetcher = globalThis.fetch,
  nowMs = Date.now(),
} = {}) {
  if (typeof modelId !== 'string' || !modelId || typeof fetcher !== 'function') return null;
  let fetcherMap = modelCatalogCache.get(fetcher);
  if (!fetcherMap) {
    fetcherMap = new Map();
    modelCatalogCache.set(fetcher, fetcherMap);
  }
  fetcherMap.set(modelId, { model: modelMeta, cachedAt: nowMs });
  return modelMeta;
}

/**
 * Clears the internal `/models` catalog TTL cache cleanly.
 */
export function clearModelCatalogCache() {
  modelCatalogCache = new WeakMap();
}
