import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_CRYSTALLIZATION_PROMOTION_HITS,
  DEFAULT_MIN_CONFIDENCE,
  SAFE_CONTEXT_KEYS,
  buildSafeCandidateContext,
  isFieldEligibleForCrystallization,
  isShadowModeEnabled,
  lookupCrystallizedRule,
  resolveFieldsWithProgressiveCrystallization,
  shouldPromoteToCrystallizedRule,
} from '../autoapply/crystallizer.mjs';
import { computeGroundedFactHash, computeOptionsSignature } from '../autoapply/openrouter_cache.mjs';

const SYNTHETIC_FACTS = {
  name: 'Nikita Sharma',
  first_name: 'Nikita',
  last_name: 'Sharma',
  email: 'nikita.synthetic@example.test',
  phone: '+91-9876543210',
  linkedin_url: 'https://linkedin.com/in/nikita-synthetic',
  github_url: 'https://github.com/nikita-synthetic',
  portfolio_url: 'https://nikita.example.test',
  password: 'SyntheticPassword!123',
  city: 'Pune',
  experience_years: 4,
  notice_days: 30,
  expected_ctc_lpa: 18,
  willing_to_relocate: true,
};

test('buildSafeCandidateContext strips PII and preserves only SAFE_CONTEXT_KEYS with defaults', () => {
  const ctx = buildSafeCandidateContext(SYNTHETIC_FACTS);

  assert.equal(ctx.city, 'Pune');
  assert.equal(ctx.country, 'India');
  assert.equal(ctx.application_source, 'HiringCafe');
  assert.equal(ctx.experience_years, 4);
  assert.equal(ctx.notice_days, 30);
  assert.equal(ctx.expected_ctc_lpa, 18);
  assert.equal(ctx.willing_to_relocate, true);

  for (const piiKey of ['name', 'first_name', 'last_name', 'email', 'phone', 'linkedin_url', 'github_url', 'portfolio_url', 'password']) {
    assert.equal(Object.hasOwn(ctx, piiKey), false, `PII key ${piiKey} must be stripped`);
  }

  for (const key of Object.keys(ctx)) {
    assert.equal(SAFE_CONTEXT_KEYS.includes(key), true, `Unexpected key ${key}`);
  }
});

test('isFieldEligibleForCrystallization rejects password, OTP, EEO, legal consent, bank/PAN/Aadhaar, and essays', () => {
  assert.equal(isFieldEligibleForCrystallization({ id: 'f1', label: 'Password', type: 'password' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f2', label: 'Enter OTP code', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f3', label: 'Gender / Ethnicity (EEO)', type: 'select', options: ['Prefer not to say'] }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f4', label: 'I agree to the Terms and Conditions', type: 'checkbox' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f5', label: 'PAN Card Number', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f6', label: 'Aadhaar Number', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f7', label: 'Bank Account Number', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f8', label: 'Cover Letter', type: 'textarea' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f9', label: 'Resume', type: 'file' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f10', label: 'Secret', type: 'text', inputType: 'password' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'f11', label: 'Upload', type: 'text', inputType: 'file' }), false);

  assert.equal(isFieldEligibleForCrystallization({
    id: 'ok1',
    label: 'Are you currently located in Pune?',
    type: 'select',
    options: ['Yes', 'No'],
  }), true);
});

test('cold LLM call resolves option_select grounded in safeContext, scrubs PII, and caches entry', async () => {
  let capturedBody = null;
  const upserts = [];

  const mockFetcher = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              resolutions: [{
                field_id: 'q_pune',
                mode: 'option_select',
                selected_option: 'yes',
                fact_id: null,
                grounded_fact_keys: ['city'],
                confidence: 0.96,
                reason: 'Candidate city is Pune',
              }],
            }),
          },
        }],
      }),
    };
  };

  const result = await resolveFieldsWithProgressiveCrystallization({
    fields: [{
      id: 'q_pune',
      label: 'Are you currently located in Pune? Contact nikita.synthetic@example.test or +91-9876543210',
      type: 'select',
      options: ['Yes', 'No'],
    }],
    atsFacts: SYNTHETIC_FACTS,
    site: 'greenhouse',
    jobContext: { title: 'Backend Engineer', location: 'Pune' },
    apiKey: 'test-key',
    fetcher: mockFetcher,
    onCacheUpsert: entry => upserts.push(entry),
  });

  assert.equal(result.stats.llm_calls, 1);
  assert.equal(result.stats.llm_resolved, 1);
  assert.equal(result.resolved.get('q_pune')?.value, 'Yes');
  assert.equal(result.resolved.get('q_pune')?.source, 'openrouter_llm');
  assert.deepEqual(result.resolved.get('q_pune')?.groundedFactKeys, ['city']);

  const serializedPrompt = JSON.stringify(capturedBody);
  assert.equal(serializedPrompt.includes('nikita.synthetic@example.test'), false);
  assert.equal(serializedPrompt.includes('9876543210'), false);
  assert.equal(serializedPrompt.includes('Nikita Sharma'), false);

  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].purpose, 'option_select');
  assert.equal(upserts[0].selected_option, 'Yes');
  assert.deepEqual(upserts[0].grounded_fact_keys, ['city']);
});

test('fail-closed anti-hallucination rejects ungrounded, invented option, and low-confidence responses', async () => {
  const upserts = [];
  const mockFetcher = async () => ({
    ok: true,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            resolutions: [
              {
                field_id: 'f_ungrounded',
                mode: 'option_select',
                selected_option: 'Yes',
                fact_id: null,
                grounded_fact_keys: [],
                confidence: 0.99,
                reason: 'No grounding',
              },
              {
                field_id: 'f_invented',
                mode: 'option_select',
                selected_option: 'Maybe',
                fact_id: null,
                grounded_fact_keys: ['city'],
                confidence: 0.99,
                reason: 'Invented option',
              },
              {
                field_id: 'f_lowconf',
                mode: 'option_select',
                selected_option: 'Yes',
                fact_id: null,
                grounded_fact_keys: ['city'],
                confidence: 0.6,
                reason: 'Low confidence',
              },
            ],
          }),
        },
      }],
    }),
  });

  const result = await resolveFieldsWithProgressiveCrystallization({
    fields: [
      { id: 'f_ungrounded', label: 'Question A?', type: 'select', options: ['Yes', 'No'] },
      { id: 'f_invented', label: 'Question B?', type: 'select', options: ['Yes', 'No'] },
      { id: 'f_lowconf', label: 'Question C?', type: 'select', options: ['Yes', 'No'] },
    ],
    atsFacts: SYNTHETIC_FACTS,
    apiKey: 'test-key',
    fetcher: mockFetcher,
    onCacheUpsert: entry => upserts.push(entry),
  });

  assert.equal(result.resolved.size, 0);
  assert.equal(result.stats.rejected_ungrounded, 3);
  assert.equal(upserts.length, 3);
  assert.equal(upserts.every(u => u.fact_id === null && u.selected_option === null), true);
});

test('progressive crystallization lifecycle: Cold -> Warm Cache (promotes at 2 hits) -> Crystallized Rule offline', async () => {
  const mappings = [];
  const rules = [];
  let llmFetchCount = 0;

  const mockFetcher = async () => {
    llmFetchCount += 1;
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              resolutions: [{
                field_id: 'q_pune',
                mode: 'option_select',
                selected_option: 'Yes',
                fact_id: null,
                grounded_fact_keys: ['city'],
                confidence: 0.95,
                reason: 'City is Pune',
              }],
            }),
          },
        }],
      }),
    };
  };

  const fields = [{
    id: 'q_pune',
    label: 'Are you currently located in Pune?',
    type: 'select',
    options: ['Yes', 'No'],
  }];

  // Run 1: Cold
  const run1 = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts: SYNTHETIC_FACTS,
    crystallizedRules: rules,
    openRouterMappings: mappings,
    apiKey: 'test-key',
    fetcher: mockFetcher,
    onCacheUpsert: entry => mappings.push({ id: `m_${mappings.length + 1}`, ...entry }),
  });
  assert.equal(run1.stats.llm_calls, 1);
  assert.equal(run1.stats.cache_hits, 0);
  assert.equal(run1.stats.crystallized_hits, 0);
  assert.equal(run1.resolved.get('q_pune')?.value, 'Yes');

  // Run 2: Warm Cache -> promotes at hit_count === 2
  const run2 = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts: SYNTHETIC_FACTS,
    crystallizedRules: rules,
    openRouterMappings: mappings,
    apiKey: 'test-key',
    fetcher: mockFetcher,
    onCacheHit: hit => {
      hit.entry.hit_count = Number(hit.entry.hit_count || 0) + 1;
    },
    onRulePromote: rule => rules.push(rule),
  });
  assert.equal(run2.stats.llm_calls, 0);
  assert.equal(run2.stats.cache_hits, 1);
  assert.equal(run2.stats.promoted_count, 1);
  assert.equal(rules.length, 1);
  assert.equal(shouldPromoteToCrystallizedRule(mappings[0], { minHits: DEFAULT_CRYSTALLIZATION_PROMOTION_HITS }), true);

  // Run 3: Crystallized Deterministic Rule (offline: apiKey='')
  const run3 = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts: SYNTHETIC_FACTS,
    crystallizedRules: rules,
    openRouterMappings: mappings,
    apiKey: '',
    fetcher: mockFetcher,
  });
  assert.equal(run3.stats.llm_calls, 0);
  assert.equal(run3.stats.crystallized_hits, 1);
  assert.equal(run3.resolved.get('q_pune')?.value, 'Yes');
  assert.equal(run3.resolved.get('q_pune')?.source, 'crystallized_rule');
  assert.equal(llmFetchCount, 1);
});

test('automatic fact-hash invalidation when grounded fact changes', () => {
  const safePune = buildSafeCandidateContext({ ...SYNTHETIC_FACTS, city: 'Pune' });
  const safeMumbai = buildSafeCandidateContext({ ...SYNTHETIC_FACTS, city: 'Mumbai' });
  const options = ['Yes', 'No'];

  const rule = {
    question_sample: 'Are you currently located in Pune?',
    normalized_question: 'are you currently located in pune',
    control_type: 'select',
    options_signature: computeOptionsSignature(options),
    selected_option: 'Yes',
    grounded_fact_keys: ['city'],
    grounded_fact_hash: computeGroundedFactHash(safePune, ['city']),
    conflict_count: 0,
  };

  const hitPune = lookupCrystallizedRule([rule], {
    questionText: 'Are you currently located in Pune?',
    controlType: 'select',
    options,
    safeContext: safePune,
  });
  assert.equal(hitPune?.value, 'Yes');

  const hitMumbai = lookupCrystallizedRule([rule], {
    questionText: 'Are you currently located in Pune?',
    controlType: 'select',
    options,
    safeContext: safeMumbai,
  });
  assert.equal(hitMumbai, null);
});

test('polarity guard prevents matching negated or different-city questions', () => {
  const safePune = buildSafeCandidateContext({ ...SYNTHETIC_FACTS, city: 'Pune' });
  const options = ['Yes', 'No'];

  const rule = {
    question_sample: 'Are you currently located in Pune?',
    normalized_question: 'are you currently located in pune',
    control_type: 'select',
    options_signature: computeOptionsSignature(options),
    selected_option: 'Yes',
    grounded_fact_keys: ['city'],
    grounded_fact_hash: computeGroundedFactHash(safePune, ['city']),
    conflict_count: 0,
  };

  assert.equal(lookupCrystallizedRule([rule], {
    questionText: 'Are you NOT located in Pune?',
    controlType: 'select',
    options,
    safeContext: safePune,
  }), null);

  assert.equal(lookupCrystallizedRule([rule], {
    questionText: 'Are you located in Bengaluru?',
    controlType: 'select',
    options,
    safeContext: safePune,
  }), null);

  assert.equal(DEFAULT_MIN_CONFIDENCE, 0.8);
});

test('long-question city guard prevents >= 0.80 Jaccard match across different cities and object hashing is deterministic', () => {
  const safePune = buildSafeCandidateContext({
    ...SYNTHETIC_FACTS,
    city: 'Pune',
    skill_experience_years: { python: 4, nodejs: 3 },
  });
  const safePuneReordered = buildSafeCandidateContext({
    ...SYNTHETIC_FACTS,
    city: 'Pune',
    skill_experience_years: { nodejs: 3, python: 4 },
  });
  assert.equal(
    computeGroundedFactHash(safePune, ['skill_experience_years']),
    computeGroundedFactHash(safePuneReordered, ['skill_experience_years'])
  );

  const options = ['Yes', 'No'];
  const longRule = {
    question_sample: 'Are you currently residing and available to work onsite in Pune?',
    normalized_question: 'are you currently residing and available to work onsite in pune',
    control_type: 'select',
    options_signature: computeOptionsSignature(options),
    selected_option: 'Yes',
    grounded_fact_keys: ['city'],
    grounded_fact_hash: computeGroundedFactHash(safePune, ['city']),
    conflict_count: 0,
  };

  assert.equal(lookupCrystallizedRule([longRule], {
    questionText: 'Are you currently residing and available to work onsite in Bengaluru?',
    controlType: 'select',
    options,
    safeContext: safePune,
  }), null);
});


test('Fix #6: transient OpenRouter failure (!ok or throw) never writes 24h negative cache entries', async () => {
  const upserted = [];
  const fields = [{ id: 'f1', label: 'Preferred work mode?', type: 'select', options: ['Hybrid', 'Remote'] }];

  // HTTP 503 failure
  const r503 = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts: SYNTHETIC_FACTS,
    apiKey: 'SYNTHETIC_KEY',
    fetcher: async () => ({ ok: false, status: 503 }),
    onCacheUpsert: entry => upserted.push(entry),
  });
  assert.equal(r503.resolved.size, 0);
  assert.equal(upserted.length, 0);

  // Network throw
  const rThrow = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts: SYNTHETIC_FACTS,
    apiKey: 'SYNTHETIC_KEY',
    fetcher: async () => { throw new Error('network timeout'); },
    onCacheUpsert: entry => upserted.push(entry),
  });
  assert.equal(rThrow.resolved.size, 0);
  assert.equal(upserted.length, 0);

  // Valid JSON that intentionally omits the field DOES write negative cache
  await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts: SYNTHETIC_FACTS,
    apiKey: 'SYNTHETIC_KEY',
    fetcher: async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ resolutions: [] }) } }] }),
    }),
    onCacheUpsert: entry => upserted.push(entry),
  });
  assert.equal(upserted.length, 1);
  assert.equal(upserted[0].fact_id, null);
});

test('Fix #8: SAFE_CONTEXT_KEYS salary/work-auth fields reach Type 2 while EEO/OTP/gov-ID stay blocked', async () => {
  const ctcField = { id: 'f_ctc', label: 'Expected CTC in LPA', type: 'select', options: ['15-20 LPA', '20-25 LPA'] };
  const authField = { id: 'f_auth', label: 'Are you legally authorized to work in India?', type: 'select', options: ['Yes', 'No'] };
  assert.equal(isFieldEligibleForCrystallization(ctcField), true);
  assert.equal(isFieldEligibleForCrystallization(authField), true);

  assert.equal(isFieldEligibleForCrystallization({ id: 'e1', label: 'Gender / Race (EEO)', type: 'select', options: ['Prefer not to say'] }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'e2', label: 'Aadhaar Number', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'e3', label: 'PAN Card Number', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'e4', label: 'One-Time Password (OTP)', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'e5', label: 'I agree to the terms and conditions', type: 'checkbox' }), false);
});

test('M1: promotion gate rejects user_override_count > 0, shadow_divergences > 0, or missing fact_hash', () => {
  const safePune = buildSafeCandidateContext(SYNTHETIC_FACTS);
  const hash = computeGroundedFactHash(safePune, ['city']);
  assert.equal(shouldPromoteToCrystallizedRule({
    selected_option: 'Yes',
    hit_count: 3,
    conflict_count: 0,
    user_override_count: 0,
    shadow_divergences: 0,
    grounded_fact_hash: hash,
  }), true);

  assert.equal(shouldPromoteToCrystallizedRule({
    selected_option: 'Yes',
    hit_count: 3,
    conflict_count: 0,
    user_override_count: 1,
    grounded_fact_hash: hash,
  }), false);

  assert.equal(shouldPromoteToCrystallizedRule({
    selected_option: 'Yes',
    hit_count: 3,
    conflict_count: 0,
    user_override_count: 0,
    shadow_divergences: 1,
    grounded_fact_hash: hash,
  }), false);

  assert.equal(shouldPromoteToCrystallizedRule({
    selected_option: 'Yes',
    hit_count: 3,
    conflict_count: 0,
    user_override_count: 0,
    grounded_fact_hash: '',
  }), false);
});

test('M1: shadow mode compares Type 1 vs Type 2, tracks agreements/divergences, and exposes telemetry', async () => {
  const safePune = buildSafeCandidateContext(SYNTHETIC_FACTS);
  const options = ['Yes', 'No'];
  const rule = {
    id: 'rule-shadow-1',
    question_sample: 'Are you open to relocating to Pune?',
    normalized_question: 'are you open to relocating to pune',
    control_type: 'select',
    options_signature: computeOptionsSignature(options),
    selected_option: 'Yes',
    grounded_fact_keys: ['city'],
    grounded_fact_hash: computeGroundedFactHash(safePune, ['city']),
    execution_tier: 'type1',
    conflict_count: 0,
    user_override_count: 0,
  };
  const fields = [{ id: 'f1', label: 'Are you open to relocating to Pune?', type: 'select', options }];

  assert.equal(isShadowModeEnabled({ shadowMode: true }), true);
  assert.equal(isShadowModeEnabled({ shadowMode: false }), false);

  // Agreement
  const shadowEvents = [];
  const agreeRes = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts: SYNTHETIC_FACTS,
    crystallizedRules: [rule],
    apiKey: 'SYNTHETIC_KEY',
    shadowMode: true,
    fetcher: async () => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              resolutions: [{
                field_id: 'f1',
                mode: 'option_select',
                selected_option: 'Yes',
                grounded_fact_keys: ['city'],
                confidence: 0.95,
              }],
            }),
          },
        }],
      }),
    }),
    onShadowResult: ev => shadowEvents.push(ev),
  });
  assert.equal(agreeRes.resolved.get('f1').value, 'Yes');
  assert.equal(agreeRes.resolved.get('f1').ruleId, 'rule-shadow-1');
  assert.equal(agreeRes.resolved.get('f1').executionTier, 'type1');
  assert.equal(agreeRes.telemetry.shadowAgreements, 1);
  assert.equal(agreeRes.telemetry.shadowDivergences, 0);
  assert.equal(shadowEvents[0].agreed, true);

  // Divergence -> uses Type 2 value and records divergence
  const divRes = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts: SYNTHETIC_FACTS,
    crystallizedRules: [rule],
    apiKey: 'SYNTHETIC_KEY',
    shadowMode: true,
    fetcher: async () => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              resolutions: [{
                field_id: 'f1',
                mode: 'option_select',
                selected_option: 'No',
                grounded_fact_keys: ['city'],
                confidence: 0.95,
              }],
            }),
          },
        }],
      }),
    }),
  });
  assert.equal(divRes.resolved.get('f1').value, 'No');
  assert.equal(divRes.resolved.get('f1').executionTier, 'type2');
  assert.equal(divRes.telemetry.shadowAgreements, 0);
  assert.equal(divRes.telemetry.shadowDivergences, 1);
});
