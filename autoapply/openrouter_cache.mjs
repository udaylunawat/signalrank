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

const HASH_MEMO = new Map();
const MAX_HASH_MEMO = 512;

function sha256Memo(input) {
  let out = HASH_MEMO.get(input);
  if (out !== undefined) return out;
  out = createHash('sha256').update(input).digest('hex');
  if (HASH_MEMO.size >= MAX_HASH_MEMO) {
    HASH_MEMO.delete(HASH_MEMO.keys().next().value);
  }
  HASH_MEMO.set(input, out);
  return out;
}

/**
 * Computes a deterministic SHA-256 hex digest of the sorted keys of `facts`.
 */
export function computeFactKeysHash(facts) {
  const keys = facts && typeof facts === 'object' && !Array.isArray(facts)
    ? Object.keys(facts).sort()
    : [];
  return sha256Memo(keys.join('|'));
}

function serializeFactValueForHash(raw) {
  if (Array.isArray(raw)) {
    return raw.map(v => normalizeSpaces(v).toLowerCase()).join(',');
  }
  if (raw && typeof raw === 'object') {
    const entries = Object.keys(raw)
      .sort()
      .map(subKey => `${subKey}:${serializeFactValueForHash(raw[subKey])}`);
    return `{${entries.join(',')}}`;
  }
  return normalizeSpaces(raw).toLowerCase();
}

/**
 * Computes a deterministic SHA-256 hex digest of sorted `keys` with their
 * normalized values in `facts` (`k=normalizedVal`).
 */
export function computeGroundedFactHash(facts, keys) {
  const safeFacts = facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {};
  const uniqueKeys = Array.isArray(keys)
    ? [...new Set(keys.filter(k => typeof k === 'string' && k.trim().length > 0).map(k => k.trim()))].sort()
    : [];
  const pairs = uniqueKeys.map(k => {
    const raw = Object.hasOwn(safeFacts, k) ? safeFacts[k] : '';
    return `${k}=${serializeFactValueForHash(raw)}`;
  });
  return sha256Memo(pairs.join('|'));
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
  return sha256Memo(normalized.join('|'));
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

const CACHE_INDEX_WEAKMAP = new WeakMap();

function buildCacheIndex(cacheEntries) {
  const prepared = [];
  for (let i = 0; i < cacheEntries.length; i += 1) {
    const entry = cacheEntries[i];
    if (!entry || typeof entry !== 'object') continue;
    const isOptionSelectPos = typeof entry.selected_option === 'string' && entry.selected_option.trim().length > 0;
    const isFactPos = entry.fact_id !== null && entry.fact_id !== undefined;
    if (isFactPos && typeof entry.fact_id !== 'string') continue;
    const isPos = isFactPos || isOptionSelectPos;
    if (!isPos && entry.fact_id !== null) continue;

    const purposeLower = String(entry.purpose ?? 'facts').toLowerCase();
    const siteLower = String(entry.site ?? 'all').toLowerCase();
    const controlLower = normalizeControlType(entry.control_type ?? 'any');
    const optionsSig = typeof entry.options_signature === 'string' ? entry.options_signature : '';
    const pinned = entry.pinned === true ? 1 : 0;
    const hitCount = Number.isFinite(entry.hit_count) ? entry.hit_count : 0;
    const updatedAt = String(entry.updated_at ?? '');
    const expiresAtMs = (!isPos && !pinned && entry.expires_at) ? Date.parse(entry.expires_at) : NaN;
    const candidates = entryCandidateQuestions(entry);
    const tokenizedCandidates = isPos
      ? candidates.map(c => ({
          ...c,
          tokens: tokenizeForFuzzyMatch(c.polarityText),
        }))
      : null;

    prepared.push({
      entry,
      isPos,
      isOptionSelectPos,
      factId: entry.fact_id,
      factKeysHash: entry.fact_keys_hash,
      purposeLower,
      siteLower,
      controlLower,
      optionsSig,
      pinned,
      hitCount,
      updatedAt,
      expiresAtMs,
      candidates,
      tokenizedCandidates,
    });
  }

  // Base sort independent of siteLower: pinned -> positive -> hit_count -> updated_at
  prepared.sort((a, b) => {
    if (a.pinned !== b.pinned) return b.pinned - a.pinned;
    const aPos = a.isPos ? 1 : 0;
    const bPos = b.isPos ? 1 : 0;
    if (aPos !== bPos) return bPos - aPos;
    if (a.hitCount !== b.hitCount) return b.hitCount - a.hitCount;
    return b.updatedAt > a.updatedAt ? 1 : (b.updatedAt < a.updatedAt ? -1 : 0);
  });

  const byExactRaw = new Map();
  const byExactNorm = new Map();
  const positiveContainment = [];
  const tokenPostings = new Map();

  const pushMap = (map, key, item) => {
    if (!key) return;
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    if (list[list.length - 1] !== item) list.push(item);
  };

  for (let idx = 0; idx < prepared.length; idx += 1) {
    const item = prepared[idx];
    item.order = idx;
    for (const c of item.candidates) {
      if (c.raw) pushMap(byExactRaw, c.raw, item);
      if (c.norm) pushMap(byExactNorm, c.norm, item);
    }
    if (item.isPos) {
      if (item.candidates.some(c => c.norm && c.norm.length >= 10)) {
        positiveContainment.push(item);
      }
      const seenTok = new Set();
      for (const tc of item.tokenizedCandidates) {
        if (tc.tokens.size < 2) continue;
        for (const tok of tc.tokens) {
          if (seenTok.has(tok)) continue;
          seenTok.add(tok);
          let list = tokenPostings.get(tok);
          if (!list) {
            list = [];
            tokenPostings.set(tok, list);
          }
          list.push(item);
        }
      }
    }
  }

  return {
    len: cacheEntries.length,
    head: cacheEntries[0],
    tail: cacheEntries[cacheEntries.length - 1],
    prepared,
    byExactRaw,
    byExactNorm,
    positiveContainment,
    tokenPostings,
  };
}

function getCacheIndex(cacheEntries) {
  const cached = CACHE_INDEX_WEAKMAP.get(cacheEntries);
  if (
    cached &&
    cached.len === cacheEntries.length &&
    cached.head === cacheEntries[0] &&
    cached.tail === cacheEntries[cacheEntries.length - 1]
  ) {
    return cached;
  }
  const built = buildCacheIndex(cacheEntries);
  CACHE_INDEX_WEAKMAP.set(cacheEntries, built);
  return built;
}

function compareByPriority(a, b, siteLower) {
  if (a.pinned !== b.pinned) return b.pinned - a.pinned;
  const aSpec = a.siteLower === siteLower && siteLower !== 'all' ? 1 : 0;
  const bSpec = b.siteLower === siteLower && siteLower !== 'all' ? 1 : 0;
  if (aSpec !== bSpec) return bSpec - aSpec;
  const aPos = a.isPos ? 1 : 0;
  const bPos = b.isPos ? 1 : 0;
  if (aPos !== bPos) return bPos - aPos;
  if (a.hitCount !== b.hitCount) return b.hitCount - a.hitCount;
  return b.updatedAt > a.updatedAt ? 1 : (b.updatedAt < a.updatedAt ? -1 : 0);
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
  let factKeysHash = null;

  const idx = getCacheIndex(cacheEntries);

  const isEligible = item => {
    if (item.purposeLower !== purposeLower) return false;
    if (item.siteLower !== 'all' && item.siteLower !== siteLower) return false;
    if (item.controlLower !== 'any' && item.controlLower !== controlLower) return false;
    if (item.optionsSig !== targetOptionsSig) return false;
    if (item.isPos) {
      if (item.isOptionSelectPos) {
        if (item.entry.grounded_fact_hash && Array.isArray(item.entry.grounded_fact_keys)) {
          return computeGroundedFactHash(safeFacts, item.entry.grounded_fact_keys) === item.entry.grounded_fact_hash;
        }
        return true;
      }
      return Object.hasOwn(safeFacts, item.factId);
    }
    if (factKeysHash === null) factKeysHash = computeFactKeysHash(safeFacts);
    if (item.factKeysHash !== factKeysHash) return false;
    if (!item.pinned) {
      if (!Number.isFinite(item.expiresAtMs) || item.expiresAtMs <= nowMs) return false;
    }
    return true;
  };

  const makeHit = (item, matchType, score) => ({
    hit: true,
    id: item.entry.id,
    factId: item.entry.fact_id,
    selectedOption: item.entry.selected_option ?? null,
    groundedFactKeys: Array.isArray(item.entry.grounded_fact_keys) ? item.entry.grounded_fact_keys : [],
    matchType,
    negative: !item.isPos,
    score,
    entry: item.entry,
  });

  // Pass 1: Exact raw or normalized match (including aliases) via O(1) index
  const rawBucket = rawTarget ? idx.byExactRaw.get(rawTarget) : null;
  const normBucket = normalizedTarget ? idx.byExactNorm.get(normalizedTarget) : null;
  if (rawBucket || normBucket) {
    let bestExact = null;
    const consider = bucket => {
      if (!bucket) return;
      for (let i = 0; i < bucket.length; i += 1) {
        const item = bucket[i];
        if (!isEligible(item)) continue;
        if (!bestExact || compareByPriority(item, bestExact, siteLower) < 0) {
          bestExact = item;
        }
      }
    };
    consider(rawBucket);
    if (normBucket !== rawBucket) consider(normBucket);
    if (bestExact) return makeHit(bestExact, 'exact', 1);
  }

  // Pass 2: Containment (positive entries only, norm.length >= 10, substring containment, no polarity conflict)
  if (normalizedTarget.length >= 10 && idx.positiveContainment.length > 0) {
    let bestCont = null;
    for (let i = 0; i < idx.positiveContainment.length; i += 1) {
      const item = idx.positiveContainment[i];
      if (!isEligible(item)) continue;
      if (bestCont && compareByPriority(item, bestCont, siteLower) >= 0) continue;
      let matched = false;
      for (const candidate of item.candidates) {
        if (!candidate.norm || candidate.norm.length < 10) continue;
        if (normalizedTarget.includes(candidate.norm) || candidate.norm.includes(normalizedTarget)) {
          if (!hasPolarityConflict(questionText, candidate.polarityText)) {
            matched = true;
            break;
          }
        }
      }
      if (matched) bestCont = item;
    }
    if (bestCont) return makeHit(bestCont, 'containment', 1);
  }

  // Pass 3: Fuzzy Jaccard via inverted token index (positive entries only, shared >= 2, score >= fuzzyThreshold)
  const targetTokens = tokenizeForFuzzyMatch(questionText);
  if (targetTokens.size >= 2 && idx.tokenPostings.size > 0) {
    const candidateItems = new Map();
    for (const tok of targetTokens) {
      const postings = idx.tokenPostings.get(tok);
      if (!postings) continue;
      for (let i = 0; i < postings.length; i += 1) {
        const item = postings[i];
        candidateItems.set(item, (candidateItems.get(item) || 0) + 1);
      }
    }
    if (candidateItems.size > 0) {
      const shortlist = [];
      for (const [item, maxShared] of candidateItems.entries()) {
        if (maxShared >= 2 && isEligible(item)) shortlist.push(item);
      }
      if (shortlist.length > 0) {
        shortlist.sort((a, b) => compareByPriority(a, b, siteLower));
        let bestHit = null;
        let bestScore = 0;
        for (const item of shortlist) {
          for (const candidate of item.tokenizedCandidates) {
            if (candidate.tokens.size < 2) continue;
            const { score, shared } = jaccardSimilarity(targetTokens, candidate.tokens);
            if (shared >= 2 && score >= fuzzyThreshold && score > bestScore) {
              if (!hasPolarityConflict(questionText, candidate.polarityText)) {
                bestScore = score;
                bestHit = makeHit(item, 'fuzzy', score);
              }
            }
          }
        }
        if (bestHit) return bestHit;
      }
    }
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
