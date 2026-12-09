import {
  DEFAULT_NEGATIVE_CACHE_TTL_MS,
  computeFactKeysHash,
  computeGroundedFactHash,
  computeOptionsSignature,
  hasPolarityConflict,
  lookupCachedFactMapping,
} from './openrouter_cache.mjs';
import {
  jaccardSimilarity,
  normalizeControlType,
  normalizeQuestionKey,
  tokenizeForFuzzyMatch,
} from './form_answers.mjs';
import { protectedField } from './generic_autofill.mjs';

export const DEFAULT_CRYSTALLIZATION_PROMOTION_HITS = 2;
export const DEFAULT_MIN_CONFIDENCE = 0.8;
export const DEFAULT_CRYSTALLIZED_FUZZY_THRESHOLD = 0.8;

export const SAFE_CONTEXT_KEYS = Object.freeze([
  'city',
  'country',
  'experience_years',
  'relevant_experience_years',
  'notice_days',
  'notice_period_label',
  'current_ctc_lpa',
  'expected_ctc_lpa',
  'willing_to_relocate',
  'notice_negotiable',
  'ctc_negotiable',
  'relocation_cities',
  'work_mode',
  'work_authorization',
  'requires_sponsorship',
  'highest_degree',
  'application_source',
  'skill_experience_years',
]);

const INDIAN_CITIES = new Set([
  'pune',
  'bengaluru',
  'bangalore',
  'mumbai',
  'delhi',
  'new delhi',
  'hyderabad',
  'chennai',
  'kolkata',
  'noida',
  'gurugram',
  'gurgaon',
  'ahmedabad',
  'kochi',
  'jaipur',
  'indore',
  'chandigarh',
  'thiruvananthapuram',
]);

const INELIGIBLE_FIELD_PATTERN = /\b(eeo|equal employment|gender|race|ethnicity|veteran|disability|lgbtq|pronouns|consent|agree to|terms and conditions|privacy policy|acknowledge|certify|signature|cover[- ]?letter|essay|why do you want|tell us about|describe your|personal statement|summary of qualifications)\b/i;

const normalizeSpaces = text => String(text ?? '').replace(/\s+/g, ' ').trim();

function isNonEmptyValue(val) {
  if (val === null || val === undefined) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return true;
}

/**
 * Builds a sanitized candidate context containing ONLY non-empty keys from
 * `SAFE_CONTEXT_KEYS`, with safe defaults for `country` and `application_source`.
 */
export function buildSafeCandidateContext(atsFacts) {
  const source = atsFacts && typeof atsFacts === 'object' && !Array.isArray(atsFacts) ? atsFacts : {};
  const safe = {};

  for (const key of SAFE_CONTEXT_KEYS) {
    if (Object.hasOwn(source, key) && isNonEmptyValue(source[key])) {
      safe[key] = source[key];
    }
  }

  if (!Object.hasOwn(safe, 'country') && typeof safe.city === 'string') {
    if (INDIAN_CITIES.has(normalizeSpaces(safe.city).toLowerCase())) {
      safe.country = 'India';
    }
  }

  if (!Object.hasOwn(safe, 'application_source')) {
    safe.application_source = 'HiringCafe';
  }

  return safe;
}

/**
 * Returns false for protected, sensitive, EEO, legal-consent, password, OTP,
 * essay/cover-letter, or file upload fields.
 */
export function isFieldEligibleForCrystallization(field) {
  if (!field || typeof field !== 'object') return false;
  const type = String(field.type ?? '').toLowerCase();
  const inputType = String(field.inputType ?? '').toLowerCase();
  if (type === 'file' || type === 'password' || type === 'textarea') return false;
  if (inputType === 'file' || inputType === 'password') return false;
  if (protectedField(field)) return false;

  const optionsText = Array.isArray(field.options) ? field.options.map(o => String(o ?? '')).join(' ') : '';
  const combined = [String(field.label ?? ''), optionsText].filter(Boolean).join(' ');
  if (INELIGIBLE_FIELD_PATTERN.test(combined)) return false;

  return true;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubPiiText(text, piiValues = [], maxLen = 240) {
  let out = String(text ?? '');
  for (const val of piiValues) {
    out = out.replace(new RegExp(escapeRegex(val), 'gi'), '[REDACTED]');
  }
  out = out
    .replace(/\b(?:https?:\/\/|www\.)[^\s"'<>]+/gi, '[REDACTED]')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED]')
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, '[REDACTED]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED]')
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, '[REDACTED]')
    .replace(/(?:\+?\d[\d\s().-]*\d)/g, m => (m.replace(/\D/g, '').length >= 7 ? '[REDACTED]' : m));
  return out.length > maxLen ? out.slice(0, maxLen) : out;
}

function collectPiiValues(atsFacts) {
  const explicitPiiKeys = new Set([
    'name',
    'full_name',
    'first_name',
    'last_name',
    'email',
    'phone',
    'linkedin_url',
    'github_url',
    'portfolio_url',
    'password',
  ]);
  const safeSet = new Set(SAFE_CONTEXT_KEYS);
  const values = new Set();
  if (!atsFacts || typeof atsFacts !== 'object') return [];
  for (const [key, val] of Object.entries(atsFacts)) {
    if (safeSet.has(key)) continue;
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    const minLen = explicitPiiKeys.has(key) ? 3 : 4;
    if (trimmed.length >= minLen) {
      values.add(trimmed);
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

function ruleCandidateQuestions(rule) {
  const candidates = [];
  const sample = typeof rule.question_sample === 'string' ? rule.question_sample : rule.question;
  const rawSample = typeof sample === 'string' ? normalizeSpaces(sample).toLowerCase() : '';
  const normSample = typeof rule.normalized_question === 'string' && rule.normalized_question.trim()
    ? rule.normalized_question.trim()
    : (rawSample ? normalizeQuestionKey(rawSample) : '');

  if (rawSample || normSample) {
    candidates.push({ raw: rawSample, norm: normSample, polarityText: rawSample || normSample });
  }

  if (Array.isArray(rule.aliases)) {
    for (const alias of rule.aliases) {
      if (typeof alias !== 'string' || !alias.trim()) continue;
      const raw = normalizeSpaces(alias).toLowerCase();
      const norm = normalizeQuestionKey(alias);
      candidates.push({ raw, norm, polarityText: raw || norm });
    }
  }

  return candidates;
}

/**
 * Looks up promoted deterministic rules in `rules` (`ledger.crystallized_rules`)
 * via exact, alias, or polarity-guarded containment/Jaccard (`>= 0.80`) with
 * matching `options_signature` AND matching `grounded_fact_hash`.
 */
export function lookupCrystallizedRule(rules, {
  questionText,
  controlType = 'text',
  options = [],
  safeContext = {},
  site = 'all',
  nowMs: _nowMs = Date.now(),
} = {}) {
  if (!Array.isArray(rules) || rules.length === 0) return null;

  const rawTarget = normalizeSpaces(questionText).toLowerCase();
  const normalizedTarget = normalizeQuestionKey(questionText);
  if (!rawTarget && !normalizedTarget) return null;

  const siteLower = String(site ?? 'all').toLowerCase();
  const controlLower = normalizeControlType(controlType);
  const targetOptionsSig = computeOptionsSignature(options);
  const ctx = safeContext && typeof safeContext === 'object' && !Array.isArray(safeContext) ? safeContext : {};

  const eligible = rules.filter(rule => {
    if (!rule || typeof rule !== 'object') return false;
    if (Number(rule.conflict_count || 0) > 0) return false;

    const ruleSite = String(rule.site ?? 'all').toLowerCase();
    if (ruleSite !== 'all' && ruleSite !== siteLower) return false;

    const ruleControl = normalizeControlType(rule.control_type ?? 'any');
    if (ruleControl !== 'any' && ruleControl !== controlLower) return false;

    const ruleOptionsSig = typeof rule.options_signature === 'string' ? rule.options_signature : '';
    if (ruleOptionsSig !== targetOptionsSig) return false;

    const keys = Array.isArray(rule.grounded_fact_keys) && rule.grounded_fact_keys.length > 0
      ? rule.grounded_fact_keys
      : (typeof rule.fact_id === 'string' && rule.fact_id ? [rule.fact_id] : []);
    if (keys.length === 0) return false;

    const allPresent = keys.every(k => Object.hasOwn(ctx, k) && isNonEmptyValue(ctx[k]));
    if (!allPresent) return false;

    if (typeof rule.grounded_fact_hash !== 'string' || !rule.grounded_fact_hash) return false;
    if (computeGroundedFactHash(ctx, keys) !== rule.grounded_fact_hash) return false;

    const hasOption = typeof rule.selected_option === 'string' && rule.selected_option.trim().length > 0;
    const hasFact = typeof rule.fact_id === 'string' && Object.hasOwn(ctx, rule.fact_id) && isNonEmptyValue(ctx[rule.fact_id]);
    return hasOption || hasFact;
  });

  if (eligible.length === 0) return null;

  const buildHit = rule => {
    const keys = Array.isArray(rule.grounded_fact_keys) && rule.grounded_fact_keys.length > 0
      ? rule.grounded_fact_keys
      : [rule.fact_id];
    const value = typeof rule.selected_option === 'string' && rule.selected_option.trim().length > 0
      ? rule.selected_option
      : ctx[rule.fact_id];
    return {
      hit: true,
      rule,
      value,
      source: 'crystallized_rule',
      groundedFactKeys: keys,
    };
  };

  // Pass 1: Exact raw or normalized match (including aliases)
  for (const rule of eligible) {
    for (const candidate of ruleCandidateQuestions(rule)) {
      if ((rawTarget && candidate.raw === rawTarget) || (normalizedTarget && candidate.norm === normalizedTarget)) {
        return buildHit(rule);
      }
    }
  }

  const hasCityConflict = (targetText, candidateText) => {
    if (typeof ctx.city !== 'string' || !ctx.city.trim()) return false;
    const cityPattern = new RegExp(`\\b${escapeRegex(ctx.city.trim())}\\b`, 'i');
    return cityPattern.test(candidateText) && !cityPattern.test(targetText);
  };

  // Pass 2: Containment (norm.length >= 10, no polarity conflict)
  if (normalizedTarget.length >= 10) {
    for (const rule of eligible) {
      for (const candidate of ruleCandidateQuestions(rule)) {
        if (!candidate.norm || candidate.norm.length < 10) continue;
        if (normalizedTarget.includes(candidate.norm) || candidate.norm.includes(normalizedTarget)) {
          if (!hasPolarityConflict(questionText, candidate.polarityText) && !hasCityConflict(questionText, candidate.polarityText)) {
            return buildHit(rule);
          }
        }
      }
    }
  }

  // Pass 3: Polarity-guarded Jaccard (>= 0.80)
  const targetTokens = tokenizeForFuzzyMatch(questionText);
  if (targetTokens.size >= 2) {
    let bestRule = null;
    let bestScore = 0;
    for (const rule of eligible) {
      for (const candidate of ruleCandidateQuestions(rule)) {
        const candidateTokens = tokenizeForFuzzyMatch(candidate.polarityText);
        if (candidateTokens.size < 2) continue;
        const { score, shared } = jaccardSimilarity(targetTokens, candidateTokens);
        if (shared >= 2 && score >= DEFAULT_CRYSTALLIZED_FUZZY_THRESHOLD && score > bestScore) {
          if (!hasPolarityConflict(questionText, candidate.polarityText) && !hasCityConflict(questionText, candidate.polarityText)) {
            bestScore = score;
            bestRule = rule;
          }
        }
      }
    }
    if (bestRule) return buildHit(bestRule);
  }

  return null;
}

/**
 * Returns true when a cache entry is positive, conflict-free, and has reached
 * `minHits` (or is `pinned: true`).
 */
export function shouldPromoteToCrystallizedRule(entry, {
  minHits = DEFAULT_CRYSTALLIZATION_PROMOTION_HITS,
} = {}) {
  if (!entry || typeof entry !== 'object') return false;
  const isPositive = (entry.fact_id !== null && entry.fact_id !== undefined)
    || (typeof entry.selected_option === 'string' && entry.selected_option.trim().length > 0);
  if (!isPositive) return false;
  if (Number(entry.conflict_count || 0) > 0) return false;
  return entry.pinned === true || Number(entry.hit_count || 0) >= minHits;
}

function matchCanonicalOption(selectedOption, options) {
  if (typeof selectedOption !== 'string' || !Array.isArray(options)) return null;
  const target = normalizeSpaces(selectedOption).toLowerCase();
  if (!target) return null;
  for (const opt of options) {
    if (normalizeSpaces(opt).toLowerCase() === target) {
      return String(opt);
    }
  }
  return null;
}

function parseJsonPayload(rawContent) {
  if (typeof rawContent !== 'string') return null;
  const trimmed = rawContent.trim();
  const unfenced = trimmed.startsWith('```')
    ? trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
    : trimmed;
  try {
    return JSON.parse(unfenced);
  } catch {
    return null;
  }
}

/**
 * Runs the 3 progressive crystallization stages on eligible unresolved fields:
 * Tier 1: Crystallized Rules (<1ms, $0, offline-capable)
 * Tier 2A: Warm OpenRouter Cache (<1ms, $0, promotes at >= promotionHits)
 * Tier 2B: Grounded OpenRouter Batch Call (fail-closed, zero PII)
 */
export async function resolveFieldsWithProgressiveCrystallization({
  fields = [],
  atsFacts = {},
  site = 'all',
  jobContext = {},
  crystallizedRules = [],
  openRouterMappings = [],
  apiKey = process.env.OPENROUTER_API_KEY || '',
  model = process.env.AUTOAPPLY_OPENROUTER_MODEL || 'google/gemini-2.0-flash-001',
  endpoint = 'https://openrouter.ai/api/v1/chat/completions',
  fetcher = globalThis.fetch,
  minConfidence = DEFAULT_MIN_CONFIDENCE,
  promotionHits = DEFAULT_CRYSTALLIZATION_PROMOTION_HITS,
  onCacheHit = null,
  onCacheUpsert = null,
  onRulePromote = null,
} = {}) {
  const resolved = new Map();
  const stats = {
    crystallized_hits: 0,
    cache_hits: 0,
    llm_calls: 0,
    llm_resolved: 0,
    promoted_count: 0,
    rejected_ungrounded: 0,
    skipped_ineligible: 0,
  };

  const safeContext = buildSafeCandidateContext(atsFacts);
  const piiValues = collectPiiValues(atsFacts);
  const factKeysHash = computeFactKeysHash(safeContext);
  const unresolvedForLlm = [];

  for (const field of fields) {
    if (!isFieldEligibleForCrystallization(field)) {
      stats.skipped_ineligible += 1;
      continue;
    }

    const questionText = String(field.label ?? '');
    const controlType = field.type ?? 'text';
    const options = Array.isArray(field.options) ? field.options : [];

    // Tier 1: Crystallized Rules
    const ruleHit = lookupCrystallizedRule(crystallizedRules, {
      questionText,
      controlType,
      options,
      safeContext,
      site,
    });
    if (ruleHit) {
      resolved.set(field.id, {
        value: ruleHit.value,
        source: 'crystallized_rule',
        groundedFactKeys: ruleHit.groundedFactKeys,
        confidence: 1,
      });
      stats.crystallized_hits += 1;
      continue;
    }

    // Tier 2A: Warm OpenRouter Cache
    let cacheHit = null;
    if (options.length > 0) {
      cacheHit = lookupCachedFactMapping(openRouterMappings, {
        questionText,
        controlType,
        options,
        facts: safeContext,
        site,
        purpose: 'option_select',
      });
    }
    if (!cacheHit) {
      cacheHit = lookupCachedFactMapping(openRouterMappings, {
        questionText,
        controlType,
        options,
        facts: safeContext,
        site,
        purpose: 'facts',
      });
    }

    if (cacheHit) {
      if (cacheHit.negative) {
        continue;
      }

      const value = cacheHit.selectedOption ?? (cacheHit.factId ? safeContext[cacheHit.factId] : undefined);
      if (isNonEmptyValue(value)) {
        const groundedFactKeys = cacheHit.groundedFactKeys.length > 0
          ? cacheHit.groundedFactKeys
          : (cacheHit.factId ? [cacheHit.factId] : []);

        resolved.set(field.id, {
          value,
          source: 'openrouter_cache',
          groundedFactKeys,
          confidence: 1,
        });
        stats.cache_hits += 1;

        if (typeof onCacheHit === 'function') {
          await onCacheHit(cacheHit, field);
        }

        const updatedEntry = {
          ...cacheHit.entry,
          hit_count: Number(cacheHit.entry?.hit_count || 0) + 1,
        };
        if (shouldPromoteToCrystallizedRule(updatedEntry, { minHits: promotionHits })) {
          const promotedRule = {
            ...updatedEntry,
            crystallized: true,
            grounded_fact_keys: groundedFactKeys,
            grounded_fact_hash: updatedEntry.grounded_fact_hash || computeGroundedFactHash(safeContext, groundedFactKeys),
            options_signature: updatedEntry.options_signature ?? computeOptionsSignature(options),
          };
          if (typeof onRulePromote === 'function') {
            await onRulePromote(promotedRule);
          }
          stats.promoted_count += 1;
        }
        continue;
      }
    }

    unresolvedForLlm.push(field);
  }

  // Tier 2B: Grounded OpenRouter Batch Call
  if (unresolvedForLlm.length > 0 && typeof apiKey === 'string' && apiKey.trim().length > 0 && typeof fetcher === 'function') {
    const scrubbedFields = unresolvedForLlm.map(f => ({
      field_id: f.id,
      label: scrubPiiText(f.label, piiValues, 240),
      control_type: normalizeControlType(f.type ?? 'text'),
      options: Array.isArray(f.options) ? f.options.map(opt => scrubPiiText(opt, piiValues, 120)) : [],
    }));

    const scrubbedJobContext = {
      title: scrubPiiText(jobContext?.title ?? '', piiValues, 120),
      location: scrubPiiText(jobContext?.location ?? '', piiValues, 120),
    };

    const requestBody = {
      model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: [
            'You are a strict ATS form-filling resolver.',
            'Return ONLY valid JSON: {"resolutions":[{"field_id":"...","mode":"option_select"|"fact_map"|"unresolvable","selected_option":string|null,"fact_id":string|null,"grounded_fact_keys":string[],"confidence":number,"reason":string}]}.',
            'Never invent facts. Only use keys present in safeContext.',
          ].join(' '),
        },
        {
          role: 'user',
          content: JSON.stringify({
            safeContext,
            jobContext: scrubbedJobContext,
            fields: scrubbedFields,
          }),
        },
      ],
    };

    stats.llm_calls += 1;
    let parsed = null;
    try {
      const response = await fetcher(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(requestBody),
      });
      if (response && response.ok) {
        const data = await response.json();
        const content = data?.choices?.[0]?.message?.content;
        parsed = parseJsonPayload(content);
      }
    } catch {
      parsed = null;
    }

    const resolutionById = new Map();
    if (parsed && Array.isArray(parsed.resolutions)) {
      for (const item of parsed.resolutions) {
        if (item && typeof item.field_id === 'string') {
          resolutionById.set(item.field_id, item);
        }
      }
    }

    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + DEFAULT_NEGATIVE_CACHE_TTL_MS).toISOString();

    for (const field of unresolvedForLlm) {
      const item = resolutionById.get(field.id);
      const options = Array.isArray(field.options) ? field.options : [];
      const optionsSig = computeOptionsSignature(options);
      const confidence = Number(item?.confidence ?? 0);

      let accepted = null;

      if (item && Number.isFinite(confidence) && confidence >= minConfidence) {
        if (item.mode === 'option_select') {
          const keys = Array.isArray(item.grounded_fact_keys)
            ? item.grounded_fact_keys.filter(k => typeof k === 'string' && Object.hasOwn(safeContext, k) && isNonEmptyValue(safeContext[k]))
            : [];
          const allKeysValid = Array.isArray(item.grounded_fact_keys)
            && item.grounded_fact_keys.length > 0
            && keys.length === item.grounded_fact_keys.length;
          const canonicalOption = matchCanonicalOption(item.selected_option, options);

          if (allKeysValid && canonicalOption !== null) {
            accepted = {
              value: canonicalOption,
              source: 'openrouter_llm',
              groundedFactKeys: keys,
              confidence,
              cacheEntry: {
                purpose: 'option_select',
                site,
                control_type: normalizeControlType(field.type ?? 'text'),
                question_sample: String(field.label ?? ''),
                normalized_question: normalizeQuestionKey(field.label ?? ''),
                options_signature: optionsSig,
                selected_option: canonicalOption,
                fact_id: null,
                grounded_fact_keys: keys,
                grounded_fact_hash: computeGroundedFactHash(safeContext, keys),
                hit_count: 1,
                conflict_count: 0,
                updated_at: nowIso,
              },
            };
          }
        } else if (item.mode === 'fact_map') {
          const factId = typeof item.fact_id === 'string' ? item.fact_id : '';
          if (factId && Object.hasOwn(safeContext, factId) && isNonEmptyValue(safeContext[factId])) {
            const keys = [factId];
            accepted = {
              value: safeContext[factId],
              source: 'openrouter_llm',
              groundedFactKeys: keys,
              confidence,
              cacheEntry: {
                purpose: 'facts',
                site,
                control_type: normalizeControlType(field.type ?? 'text'),
                question_sample: String(field.label ?? ''),
                normalized_question: normalizeQuestionKey(field.label ?? ''),
                options_signature: optionsSig,
                selected_option: null,
                fact_id: factId,
                grounded_fact_keys: keys,
                grounded_fact_hash: computeGroundedFactHash(safeContext, keys),
                hit_count: 1,
                conflict_count: 0,
                updated_at: nowIso,
              },
            };
          }
        }
      }

      if (accepted) {
        resolved.set(field.id, {
          value: accepted.value,
          source: accepted.source,
          groundedFactKeys: accepted.groundedFactKeys,
          confidence: accepted.confidence,
        });
        stats.llm_resolved += 1;
        if (typeof onCacheUpsert === 'function') {
          await onCacheUpsert(accepted.cacheEntry);
        }
      } else {
        stats.rejected_ungrounded += 1;
        if (typeof onCacheUpsert === 'function') {
          await onCacheUpsert({
            purpose: options.length > 0 ? 'option_select' : 'facts',
            site,
            control_type: normalizeControlType(field.type ?? 'text'),
            question_sample: String(field.label ?? ''),
            normalized_question: normalizeQuestionKey(field.label ?? ''),
            options_signature: optionsSig,
            fact_id: null,
            selected_option: null,
            fact_keys_hash: factKeysHash,
            expires_at: expiresIso,
            hit_count: 1,
            conflict_count: 0,
            updated_at: nowIso,
          });
        }
      }
    }
  }

  return { resolved, stats };
}
