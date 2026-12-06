import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  FUZZY_STOP_WORDS,
  TOKEN_SYNONYMS,
  findSavedFormAnswer,
  jaccardSimilarity,
  tokenizeForFuzzyMatch,
} from '../autoapply/form_answers.mjs';
import {
  DEFAULT_FUZZY_MAPPING_THRESHOLD,
  DEFAULT_MODEL_CATALOG_TTL_MS,
  DEFAULT_NEGATIVE_CACHE_TTL_MS,
  DEFAULT_OPENROUTER_CACHE_LIMIT,
  clearModelCatalogCache,
  computeFactKeysHash,
  computeOptionsSignature,
  getCachedEligibleModel,
  hasPolarityConflict,
  lookupCachedFactMapping,
  setCachedEligibleModel,
} from '../autoapply/openrouter_cache.mjs';
import {
  clearOpenRouterMappings,
  deleteOpenRouterMapping,
  exportPreferencesSnapshot,
  importPreferencesSnapshot,
  recordOpenRouterMappingHit,
  recordSavedFormAnswerUse,
  upsertOpenRouterMapping,
  upsertSavedFormAnswer,
} from '../autoapply/pilot_guard.mjs';

function makeTempLedger(initial = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'openrouter-cache-test-'));
  const ledgerPath = join(dir, 'pilot_ledger.json');
  const base = {
    candidate: 'Test Candidate',
    email: 'test@example.com',
    candidate_facts: {
      current_ctc_lpa: 18,
      expected_ctc_lpa: 24,
      notice_period_days: 30,
      current_city: 'Bengaluru',
    },
    saved_form_answers: [],
    openrouter_fact_map_cache: [],
    ...initial,
  };
  writeFileSync(ledgerPath, `${JSON.stringify(base, null, 2)}\n`);
  return {
    dir,
    ledgerPath,
    readLedger: () => JSON.parse(readFileSync(ledgerPath, 'utf8')),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('form_answers exports fuzzy helpers and returns matchType on findSavedFormAnswer', () => {
  assert.equal(TOKEN_SYNONYMS.ctc, 'salary');
  assert.equal(FUZZY_STOP_WORDS.has('the'), true);
  const tokens = tokenizeForFuzzyMatch('What is your current CTC?');
  assert.equal(tokens.has('current'), true);
  assert.equal(tokens.has('salary'), true);
  const sim = jaccardSimilarity(new Set(['current', 'salary']), new Set(['current', 'salary', 'lpa']));
  assert.equal(sim.shared, 2);
  assert.ok(sim.score > 0.6);

  const saved = [
    {
      id: 'qa-1',
      question: 'Current CTC',
      normalized_question: 'current ctc',
      answer: '18 LPA',
      values: ['18 LPA'],
      site: 'all',
      control_type: 'text',
      updated_at: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'qa-2',
      question: 'Preferred work locations',
      normalized_question: 'preferred work locations',
      answer: 'Bengaluru',
      values: ['Bengaluru'],
      site: 'all',
      control_type: 'text',
      updated_at: '2026-01-02T00:00:00.000Z',
    },
  ];

  const exactHit = findSavedFormAnswer(saved, 'Current CTC');
  assert.equal(exactHit?.matchType, 'exact');
  assert.equal(exactHit?.id, 'qa-1');

  const containmentHit = findSavedFormAnswer(saved, 'What are your preferred work locations in India?');
  assert.equal(containmentHit?.matchType, 'containment');
  assert.equal(containmentHit?.id, 'qa-2');

  const fuzzyHit = findSavedFormAnswer(saved, 'Current salary?');
  assert.equal(fuzzyHit?.matchType, 'fuzzy');
  assert.equal(fuzzyHit?.id, 'qa-1');
});

test('computeFactKeysHash and computeOptionsSignature are deterministic and normalized', () => {
  const h1 = computeFactKeysHash({ b: 2, a: 1 });
  const h2 = computeFactKeysHash({ a: 99, b: 100 });
  const h3 = computeFactKeysHash({ a: 1, b: 2, c: 3 });
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(h1.length, 64);

  assert.equal(computeOptionsSignature([]), '');
  assert.equal(computeOptionsSignature(null), '');
  assert.equal(computeOptionsSignature(['   ']), '');

  const sig1 = computeOptionsSignature(['  Yes ', 'No']);
  const sig2 = computeOptionsSignature(['no', 'yes']);
  const sig3 = computeOptionsSignature(['Yes', 'Maybe']);
  assert.equal(sig1, sig2);
  assert.notEqual(sig1, sig3);
  assert.equal(sig1.length, 64);
});

test('hasPolarityConflict detects all mutually exclusive qualifier pairs', () => {
  assert.equal(hasPolarityConflict('Current CTC', 'Expected CTC'), true);
  assert.equal(hasPolarityConflict('Desired compensation', 'Existing compensation'), true);
  assert.equal(hasPolarityConflict('Fixed salary component', 'Variable bonus component'), true);
  assert.equal(hasPolarityConflict('Base pay', 'Incentive pay'), true);
  assert.equal(hasPolarityConflict('Total experience in years', 'Relevant experience in years'), true);
  assert.equal(hasPolarityConflict('Minimum notice period', 'Maximum notice period'), true);
  assert.equal(hasPolarityConflict('Willing to relocate?', 'Current location?'), true);
  assert.equal(hasPolarityConflict('Preferred city', 'Present city'), true);

  assert.equal(hasPolarityConflict('Current CTC', 'Present salary'), false);
  assert.equal(hasPolarityConflict('Current and expected CTC', 'Expected CTC'), false);
  assert.equal(hasPolarityConflict('Notice period days', 'Last working day'), false);
});

test('lookupCachedFactMapping handles exact, containment, fuzzy, polarity, options, negative TTL/hash, and priority sort', () => {
  const facts = {
    current_ctc_lpa: 18,
    expected_ctc_lpa: 24,
    notice_period_days: 30,
    work_mode: 'Hybrid',
  };
  const currentHash = computeFactKeysHash(facts);
  const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  const futureIso = '2026-06-02T12:00:00.000Z';
  const pastIso = '2026-05-31T12:00:00.000Z';

  const entries = [
    {
      id: 'c-exact-all',
      question_sample: 'Current CTC',
      normalized_question: 'current ctc',
      aliases: ['Present Salary'],
      control_type: 'text',
      options_signature: '',
      fact_id: 'current_ctc_lpa',
      site: 'all',
      purpose: 'facts',
      pinned: false,
      hit_count: 5,
      updated_at: '2026-05-01T00:00:00.000Z',
    },
    {
      id: 'c-exact-naukri',
      question_sample: 'Current CTC',
      normalized_question: 'current ctc',
      aliases: [],
      control_type: 'text',
      options_signature: '',
      fact_id: 'expected_ctc_lpa', // intentionally distinct to verify site precedence
      site: 'naukri',
      purpose: 'facts',
      pinned: false,
      hit_count: 1,
      updated_at: '2026-05-01T00:00:00.000Z',
    },
    {
      id: 'c-pinned',
      question_sample: 'Notice Period',
      normalized_question: 'notice period',
      aliases: [],
      control_type: 'text',
      options_signature: '',
      fact_id: 'notice_period_days',
      site: 'all',
      purpose: 'facts',
      pinned: true,
      hit_count: 1,
      updated_at: '2026-04-01T00:00:00.000Z',
    },
    {
      id: 'c-unpinned-high-hits',
      question_sample: 'Notice Period',
      normalized_question: 'notice period',
      aliases: [],
      control_type: 'text',
      options_signature: '',
      fact_id: 'work_mode',
      site: 'naukri',
      purpose: 'facts',
      pinned: false,
      hit_count: 100,
      updated_at: '2026-05-20T00:00:00.000Z',
    },
    {
      id: 'c-containment',
      question_sample: 'Preferred work mode arrangement',
      normalized_question: 'preferred work mode arrangement',
      aliases: [],
      control_type: 'select',
      options_signature: computeOptionsSignature(['Remote', 'Hybrid', 'Onsite']),
      fact_id: 'work_mode',
      site: 'all',
      purpose: 'facts',
      pinned: false,
      hit_count: 2,
      updated_at: '2026-05-10T00:00:00.000Z',
    },
    {
      id: 'c-neg-valid',
      question_sample: 'Do you have a valid US passport?',
      normalized_question: 'do you have valid us passport',
      aliases: [],
      control_type: 'radio',
      options_signature: computeOptionsSignature(['Yes', 'No']),
      fact_id: null,
      fact_keys_hash: currentHash,
      site: 'all',
      purpose: 'facts',
      pinned: false,
      hit_count: 1,
      updated_at: '2026-05-15T00:00:00.000Z',
      expires_at: futureIso,
    },
    {
      id: 'c-neg-expired',
      question_sample: 'Do you require visa sponsorship?',
      normalized_question: 'require visa sponsorship',
      aliases: [],
      control_type: 'radio',
      options_signature: '',
      fact_id: null,
      fact_keys_hash: currentHash,
      site: 'all',
      purpose: 'facts',
      pinned: false,
      hit_count: 1,
      updated_at: '2026-05-15T00:00:00.000Z',
      expires_at: pastIso,
    },
    {
      id: 'c-missing-fact',
      question_sample: 'Github profile URL',
      normalized_question: 'github profile url',
      aliases: [],
      control_type: 'text',
      options_signature: '',
      fact_id: 'github_url', // not in facts
      site: 'all',
      purpose: 'facts',
      pinned: false,
      hit_count: 10,
      updated_at: '2026-05-15T00:00:00.000Z',
    },
  ];

  // Site-specific beats 'all'
  const naukriExact = lookupCachedFactMapping(entries, { questionText: 'Current CTC', site: 'naukri', facts, nowMs });
  assert.equal(naukriExact?.id, 'c-exact-naukri');
  assert.equal(naukriExact?.matchType, 'exact');

  // Alias match
  const aliasExact = lookupCachedFactMapping(entries, { questionText: 'Present Salary', site: 'hirist', facts, nowMs });
  assert.equal(aliasExact?.id, 'c-exact-all');
  assert.equal(aliasExact?.matchType, 'exact');

  // Pinned beats site-specific and higher hit_count
  const pinnedHit = lookupCachedFactMapping(entries, { questionText: 'Notice Period', site: 'naukri', facts, nowMs });
  assert.equal(pinnedHit?.id, 'c-pinned');

  // Containment + options_signature matching
  const containHit = lookupCachedFactMapping(entries, {
    questionText: 'What is your preferred work mode arrangement for this role?',
    controlType: 'select',
    options: ['Onsite', 'Hybrid', 'Remote'],
    facts,
    nowMs,
  });
  assert.equal(containHit?.id, 'c-containment');
  assert.equal(containHit?.matchType, 'containment');

  // Options mismatch skips select entry
  const optionsMismatch = lookupCachedFactMapping(entries, {
    questionText: 'What is your preferred work mode arrangement for this role?',
    controlType: 'select',
    options: ['Full-time', 'Contract'],
    facts,
    nowMs,
  });
  assert.equal(optionsMismatch, null);

  // Polarity conflict blocks fuzzy/containment match (Expected CTC must NOT match Current CTC)
  const polarityBlocked = lookupCachedFactMapping(entries, {
    questionText: 'Expected CTC in LPA?',
    site: 'all',
    facts,
    nowMs,
  });
  assert.equal(polarityBlocked, null);

  // Fuzzy match (Current annual compensation package -> Current CTC; tokens: {current, annual, salary} vs {current, salary})
  const fuzzyHit = lookupCachedFactMapping(entries, {
    questionText: 'Current salary package?',
    site: 'all',
    facts,
    nowMs,
    fuzzyThreshold: 0.6,
  });
  assert.equal(fuzzyHit?.id, 'c-exact-all');
  assert.equal(fuzzyHit?.matchType, 'fuzzy');

  // Negative cache hit with matching hash and valid TTL
  const negHit = lookupCachedFactMapping(entries, {
    questionText: 'Do you have a valid US passport?',
    controlType: 'radio',
    options: ['No', 'Yes'],
    facts,
    nowMs,
  });
  assert.equal(negHit?.id, 'c-neg-valid');
  assert.equal(negHit?.negative, true);
  assert.equal(negHit?.factId, null);

  // Negative cache invalidated when facts hash changes
  const negInvalidHash = lookupCachedFactMapping(entries, {
    questionText: 'Do you have a valid US passport?',
    controlType: 'radio',
    options: ['No', 'Yes'],
    facts: { ...facts, passport: 'Yes' },
    nowMs,
  });
  assert.equal(negInvalidHash, null);

  // Negative cache invalidated when expired
  const negExpired = lookupCachedFactMapping(entries, {
    questionText: 'Do you require visa sponsorship?',
    controlType: 'radio',
    facts,
    nowMs,
  });
  assert.equal(negExpired, null);

  // Positive entry invalidated when fact_id is missing from facts
  const missingFact = lookupCachedFactMapping(entries, {
    questionText: 'Github profile URL',
    facts,
    nowMs,
  });
  assert.equal(missingFact, null);
});

test('/models catalog TTL cache isolates by fetcher, enforces TTL, and clears cleanly', () => {
  clearModelCatalogCache();
  const fetcherA = async () => ({});
  const fetcherB = async () => ({});
  const t0 = 1_000_000;

  setCachedEligibleModel('openai/gpt-4o-mini', { id: 'openai/gpt-4o-mini', tier: 'fast' }, { fetcher: fetcherA, nowMs: t0 });
  assert.deepEqual(getCachedEligibleModel('openai/gpt-4o-mini', { fetcher: fetcherA, nowMs: t0 + 1000 }), {
    id: 'openai/gpt-4o-mini',
    tier: 'fast',
  });
  assert.equal(getCachedEligibleModel('openai/gpt-4o-mini', { fetcher: fetcherB, nowMs: t0 + 1000 }), null);

  // Expired after ttlMs
  assert.equal(
    getCachedEligibleModel('openai/gpt-4o-mini', {
      fetcher: fetcherA,
      ttlMs: DEFAULT_MODEL_CATALOG_TTL_MS,
      nowMs: t0 + DEFAULT_MODEL_CATALOG_TTL_MS,
    }),
    null,
  );

  setCachedEligibleModel('openai/gpt-4o-mini', { id: 'openai/gpt-4o-mini' }, { fetcher: fetcherA, nowMs: t0 });
  clearModelCatalogCache();
  assert.equal(getCachedEligibleModel('openai/gpt-4o-mini', { fetcher: fetcherA, nowMs: t0 + 10 }), null);
});

test('pilot_guard recordSavedFormAnswerUse promotes up to 12 distinct aliases', () => {
  const ctx = makeTempLedger();
  try {
    const saved = upsertSavedFormAnswer(ctx.ledgerPath, {
      question: 'Current CTC',
      answer: '18 LPA',
      site: 'all',
    });

    // Duplicate or same normalized key is ignored
    const afterSame = recordSavedFormAnswerUse(ctx.ledgerPath, saved.id, { alias: 'Please enter your current CTC' });
    assert.equal(afterSame.aliases, undefined);

    for (let i = 1; i <= 15; i += 1) {
      recordSavedFormAnswerUse(ctx.ledgerPath, saved.id, { alias: `Salary question variant ${i}` });
    }

    const ledger = ctx.readLedger();
    const entry = ledger.saved_form_answers.find(x => x.id === saved.id);
    assert.equal(entry.aliases.length, 12);
    assert.equal(entry.use_count, 16);
  } finally {
    ctx.cleanup();
  }
});

test('pilot_guard OpenRouter mapping CRUD, pinned immutability, LRU eviction, and snapshot round-trip', () => {
  const ctx = makeTempLedger();
  try {
    assert.throws(() => upsertOpenRouterMapping(ctx.ledgerPath, { question: '' }), /Question is required/);
    assert.throws(() => upsertOpenRouterMapping(ctx.ledgerPath, { question: 'Q', site: 'invalid' }), /Unsupported site/);
    assert.throws(() => upsertOpenRouterMapping(ctx.ledgerPath, { question: 'Q', purpose: 'other' }), /Unsupported purpose/);
    assert.throws(() => upsertOpenRouterMapping(ctx.ledgerPath, { question: 'Q', controlType: 'slider' }), /Unsupported controlType/);
    assert.throws(() => upsertOpenRouterMapping(ctx.ledgerPath, { question: 'Q', factId: '1bad' }), /Invalid factId/);

    // Pinned entry cannot be overwritten by automatic model write (pinned: undefined)
    const pinned = upsertOpenRouterMapping(ctx.ledgerPath, {
      question: 'Current CTC',
      factId: 'current_ctc_lpa',
      pinned: true,
      now: '2026-06-01T00:00:00.000Z',
    });
    const autoAttempt = upsertOpenRouterMapping(ctx.ledgerPath, {
      question: 'Current CTC',
      factId: 'expected_ctc_lpa',
      modelId: 'openai/gpt-4o-mini',
      now: '2026-06-01T01:00:00.000Z',
    });
    assert.equal(autoAttempt.id, pinned.id);
    assert.equal(autoAttempt.fact_id, 'current_ctc_lpa');
    assert.equal(autoAttempt.pinned, true);

    // Negative mapping sets expires_at and fact_keys_hash
    const neg = upsertOpenRouterMapping(ctx.ledgerPath, {
      question: 'Do you own a car?',
      factId: null,
      now: '2026-06-01T00:00:00.000Z',
      negativeTtlMs: DEFAULT_NEGATIVE_CACHE_TTL_MS,
    });
    assert.equal(neg.fact_id, null);
    assert.equal(neg.fact_keys_hash, computeFactKeysHash(ctx.readLedger().candidate_facts));
    assert.equal(neg.expires_at, '2026-06-02T00:00:00.000Z');

    // Hit recording increments hit_count and promotes alias
    const hit = recordOpenRouterMappingHit(ctx.ledgerPath, pinned.id, {
      alias: 'Present Annual CTC',
      now: '2026-06-01T02:00:00.000Z',
    });
    assert.equal(hit.hit_count, 1);
    assert.deepEqual(hit.aliases, ['Present Annual CTC']);

    // Export excludes negative caches, includes positive caches
    const snapshot = exportPreferencesSnapshot(ctx.readLedger());
    assert.equal(snapshot.openrouter_fact_map_cache.length, 1);
    assert.equal(snapshot.openrouter_fact_map_cache[0].fact_id, 'current_ctc_lpa');

    // Import into a fresh ledger
    const ctx2 = makeTempLedger();
    try {
      const importRes = importPreferencesSnapshot(ctx2.ledgerPath, snapshot);
      assert.equal(importRes.imported_openrouter_mappings, 1);
      assert.equal(ctx2.readLedger().openrouter_fact_map_cache[0].fact_id, 'current_ctc_lpa');
    } finally {
      ctx2.cleanup();
    }

    // Delete & clear
    deleteOpenRouterMapping(ctx.ledgerPath, neg.id);
    assert.equal(ctx.readLedger().openrouter_fact_map_cache.length, 1);

    upsertOpenRouterMapping(ctx.ledgerPath, { question: 'Notice Period', factId: 'notice_period_days', pinned: false });
    const cleared = clearOpenRouterMappings(ctx.ledgerPath, { preservePinned: true });
    assert.equal(cleared.cleared, 1);
    assert.equal(cleared.remaining, 1);
    assert.equal(ctx.readLedger().openrouter_fact_map_cache[0].id, pinned.id);

    // LRU eviction at >500 entries preserves pinned entries and evicts oldest unpinned
    const baseMs = Date.parse('2026-06-01T00:00:00.000Z');
    for (let i = 0; i < DEFAULT_OPENROUTER_CACHE_LIMIT + 5; i += 1) {
      upsertOpenRouterMapping(ctx.ledgerPath, {
        question: `Synthetic unpinned question ${i}`,
        factId: 'current_ctc_lpa',
        pinned: false,
        now: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    const afterLru = ctx.readLedger().openrouter_fact_map_cache;
    assert.equal(afterLru.length, DEFAULT_OPENROUTER_CACHE_LIMIT);
    assert.equal(afterLru.some(e => e.id === pinned.id), true);
    assert.equal(afterLru.some(e => e.question_sample === 'Synthetic unpinned question 0'), false);
    assert.equal(
      afterLru.some(e => e.question_sample === `Synthetic unpinned question ${DEFAULT_OPENROUTER_CACHE_LIMIT + 4}`),
      true,
    );
  } finally {
    ctx.cleanup();
  }
});

test('upsertOpenRouterMapping partial update-by-id preserves omitted fields and options_signature', () => {
  const ctx = makeTempLedger();
  try {
    const opts = ['Remote', 'Hybrid', 'Onsite'];
    const expectedSig = computeOptionsSignature(opts);
    const created = upsertOpenRouterMapping(ctx.ledgerPath, {
      question: 'Preferred work mode?',
      controlType: 'select',
      options: opts,
      factId: 'work_mode',
      site: 'naukri',
      purpose: 'facts',
      pinned: false,
    });
    assert.equal(created.options_signature, expectedSig);

    const updated = upsertOpenRouterMapping(ctx.ledgerPath, {
      id: created.id,
      factId: 'current_city',
      pinned: true,
    });
    assert.equal(updated.id, created.id);
    assert.equal(updated.question_sample, 'Preferred work mode?');
    assert.equal(updated.control_type, 'select');
    assert.equal(updated.site, 'naukri');
    assert.equal(updated.purpose, 'facts');
    assert.equal(updated.options_signature, expectedSig);
    assert.equal(updated.fact_id, 'current_city');
    assert.equal(updated.pinned, true);
  } finally {
    ctx.cleanup();
  }
});

test('defaults match specification constants', () => {
  assert.equal(DEFAULT_OPENROUTER_CACHE_LIMIT, 500);
  assert.equal(DEFAULT_NEGATIVE_CACHE_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(DEFAULT_MODEL_CATALOG_TTL_MS, 30 * 60 * 1000);
  assert.equal(DEFAULT_FUZZY_MAPPING_THRESHOLD, 0.75);
});

test('P1-25: strengthened polarity, negative exact-only, missing expires_at fail-closed, pinned exempt, text-like controlType, symmetric options_signature', () => {
  // Strengthened polarity: negation, country, currency
  assert.equal(hasPolarityConflict('Are you willing to relocate?', 'Are you not willing to relocate?'), true);
  assert.equal(hasPolarityConflict('Work authorization in US', 'Work authorization in UK'), true);
  assert.equal(hasPolarityConflict('Work authorization in India', 'Work authorization in US'), true);
  assert.equal(hasPolarityConflict('Current salary in USD', 'Current salary in INR'), true);

  const facts = { current_ctc_lpa: 18, work_mode: 'Hybrid' };
  const currentHash = computeFactKeysHash(facts);
  const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  const futureIso = '2026-06-02T12:00:00.000Z';

  const entries = [
    {
      id: 'c-text',
      question_sample: 'Current CTC',
      normalized_question: 'current ctc',
      control_type: 'text',
      options_signature: '',
      fact_id: 'current_ctc_lpa',
      site: 'all',
      purpose: 'facts',
      pinned: false,
      hit_count: 1,
      updated_at: '2026-05-01T00:00:00.000Z',
    },
    {
      id: 'c-neg-no-expiry',
      question_sample: 'Do you own a boat?',
      normalized_question: 'do you own a boat',
      control_type: 'text',
      options_signature: '',
      fact_id: null,
      fact_keys_hash: currentHash,
      site: 'all',
      purpose: 'facts',
      pinned: false,
      hit_count: 1,
      updated_at: '2026-05-01T00:00:00.000Z',
      expires_at: null,
    },
    {
      id: 'c-neg-pinned-no-expiry',
      question_sample: 'Do you own a plane?',
      normalized_question: 'do you own a plane',
      control_type: 'text',
      options_signature: '',
      fact_id: null,
      fact_keys_hash: currentHash,
      site: 'all',
      purpose: 'facts',
      pinned: true,
      hit_count: 1,
      updated_at: '2026-05-01T00:00:00.000Z',
      expires_at: null,
    },
    {
      id: 'c-neg-valid-exact-only',
      question_sample: 'Valid security clearance level',
      normalized_question: 'valid security clearance level',
      control_type: 'text',
      options_signature: '',
      fact_id: null,
      fact_keys_hash: currentHash,
      site: 'all',
      purpose: 'facts',
      pinned: false,
      hit_count: 1,
      updated_at: '2026-05-01T00:00:00.000Z',
      expires_at: futureIso,
    },
    {
      id: 'c-select-empty-sig',
      question_sample: 'Preferred work mode',
      normalized_question: 'preferred work mode',
      control_type: 'select',
      options_signature: '',
      fact_id: 'work_mode',
      site: 'all',
      purpose: 'facts',
      pinned: false,
      hit_count: 1,
      updated_at: '2026-05-01T00:00:00.000Z',
    },
  ];

  // Text-like controlType normalization (textarea, number, email, tel, url -> text)
  for (const ct of ['textarea', 'number', 'email', 'tel', 'url']) {
    assert.equal(
      lookupCachedFactMapping(entries, { questionText: 'Current CTC', controlType: ct, facts, nowMs })?.id,
      'c-text',
    );
  }

  // Negative unpinned entry with null expires_at fails closed
  assert.equal(
    lookupCachedFactMapping(entries, { questionText: 'Do you own a boat?', controlType: 'text', facts, nowMs }),
    null,
  );

  // Pinned negative entry is exempt from expiry
  assert.equal(
    lookupCachedFactMapping(entries, { questionText: 'Do you own a plane?', controlType: 'text', facts, nowMs })?.id,
    'c-neg-pinned-no-expiry',
  );

  // Negative entry matches Pass 1 exact only, NOT Pass 2 containment or Pass 3 fuzzy
  assert.equal(
    lookupCachedFactMapping(entries, { questionText: 'Valid security clearance level', controlType: 'text', facts, nowMs })?.id,
    'c-neg-valid-exact-only',
  );
  assert.equal(
    lookupCachedFactMapping(entries, { questionText: 'What is your valid security clearance level today?', controlType: 'text', facts, nowMs }),
    null,
  );

  // Symmetric options_signature: entry with empty signature must NOT match lookup with non-empty options
  assert.equal(
    lookupCachedFactMapping(entries, {
      questionText: 'Preferred work mode',
      controlType: 'select',
      options: ['Remote', 'Hybrid'],
      facts,
      nowMs,
    }),
    null,
  );
});
