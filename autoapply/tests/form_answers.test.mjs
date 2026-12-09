import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SAFE_HANDOVER_FACT_KEYS,
  computeRemainingNoticeDaysFromLwd,
  findSavedFormAnswer,
  hasPastInterviewDate,
  inferCanonicalFactKey,
  matchOptionValue,
  matchValuesToOptions,
  matchesJobFilters,
  normalizeQuestionKey,
  normalizeSavedAnswerValues,
  parseExactPostedTimestamp,
  parseExperienceRangeFromText,
  parseLwdDate,
  parseSalaryLpaFromText,
  resolveDeterministicFact,
  resolveExtendedDeterministicFact,
  resolveExtendedOptionSelection,
  resolveOptionSelection,
  resolveSkillExperience,
} from '../autoapply/form_answers.mjs';
import {
  deleteSavedFormAnswer,
  recordSavedFormAnswerUse,
  updateCandidatePreferences,
  upsertSavedFormAnswer,
} from '../autoapply/pilot_guard.mjs';
import { resolveFieldsWithProgressiveCrystallization } from '../autoapply/crystallizer.mjs';

function makeLedgerFixture(t, initialLedger = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'form-answers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'ledger.json');
  writeFileSync(ledgerPath, JSON.stringify(initialLedger, null, 2));
  return { dir, ledgerPath };
}

test('normalizeQuestionKey strips filler words, quotes, and punctuation while preserving tech tokens', () => {
  assert.equal(
    normalizeQuestionKey('  Please enter your "Current CTC" (in LPA)?  '),
    'current ctc in lpa',
  );
  assert.equal(
    normalizeQuestionKey('Kindly share your C++ / Node.js experience %'),
    'c++ / node.js experience %',
  );
});

test('normalizeSavedAnswerValues normalizes arrays and scalar answers', () => {
  assert.deepEqual(normalizeSavedAnswerValues('ignored', [' Bengaluru ', '', 'Pune ']), ['Bengaluru', 'Pune']);
  assert.deepEqual(normalizeSavedAnswerValues([' Java ', ' Playwright ']), ['Java', 'Playwright']);
  assert.deepEqual(normalizeSavedAnswerValues('  60 days  '), ['60 days']);
  assert.deepEqual(normalizeSavedAnswerValues('   ', []), []);
  assert.deepEqual(normalizeSavedAnswerValues(null, undefined), []);
});

test('findSavedFormAnswer prioritizes site-specific and most-recent entries and matches control types', () => {
  const savedAnswers = [
    {
      id: 'qa-all-old',
      question: 'Current CTC',
      normalized_question: 'current ctc',
      answer: '18 LPA',
      values: ['18 LPA'],
      site: 'all',
      updated_at: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'qa-naukri',
      question: 'Please enter your current CTC',
      normalized_question: 'current ctc',
      answer: '20 LPA',
      values: ['20 LPA'],
      site: 'naukri',
      updated_at: '2026-01-02T00:00:00.000Z',
    },
    {
      id: 'qa-cutshort-only',
      question: 'Desired work mode',
      normalized_question: 'desired work mode',
      answer: 'Remote',
      values: ['Remote'],
      site: 'cutshort',
      updated_at: '2026-01-03T00:00:00.000Z',
    },
    {
      id: 'qa-locations',
      question: 'Preferred work locations',
      normalized_question: 'preferred work locations',
      answer: 'Bengaluru, Pune',
      values: ['Bengaluru', 'Pune'],
      site: 'all',
      updated_at: '2026-01-04T00:00:00.000Z',
    },
    {
      id: 'qa-short',
      question: 'City',
      normalized_question: 'city',
      answer: 'Pune',
      values: ['Pune'],
      site: 'all',
      updated_at: '2026-01-05T00:00:00.000Z',
    },
  ];

  const naukriHit = findSavedFormAnswer(savedAnswers, 'Current CTC', {
    site: 'naukri',
    controlType: 'text',
  });
  assert.equal(naukriHit.id, 'qa-naukri');
  assert.deepEqual(naukriHit.values, ['20 LPA']);
  assert.equal(naukriHit.source, 'saved_qa');

  const hiristHit = findSavedFormAnswer(savedAnswers, 'Current CTC', {
    site: 'hirist',
    controlType: 'text',
  });
  assert.equal(hiristHit.id, 'qa-all-old');

  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Desired work mode', { site: 'naukri', controlType: 'text' }),
    null,
  );

  // Containment match when >= 8 chars
  const containmentHit = findSavedFormAnswer(savedAnswers, 'What are your preferred work locations in India?', {
    site: 'naukri',
    controlType: 'checkbox',
    optionLabels: ['Mumbai', 'Bengaluru (BLR)', 'Pune', 'Hyderabad'],
  });
  assert.equal(containmentHit.id, 'qa-locations');
  assert.deepEqual(containmentHit.values, ['Bengaluru (BLR)', 'Pune']);

  // Radio returns single matched option
  const radioHit = findSavedFormAnswer(savedAnswers, 'Preferred work locations', {
    site: 'naukri',
    controlType: 'radio',
    optionLabels: ['Bengaluru', 'Pune'],
  });
  assert.deepEqual(radioHit.values, ['Bengaluru']);

  // Short keys (< 8 chars) do not trigger containment false positives
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Current city of residence', { site: 'all', controlType: 'text' }),
    null,
  );
});

test('resolveExtendedDeterministicFact and resolveExtendedOptionSelection resolve extended facts', () => {
  const facts = {
    fixed_ctc_lpa: 18,
    variable_ctc_lpa: 2.5,
    notice_end_date: '2026-05-31',
    serving_notice: 'Yes',
    work_mode: 'Hybrid',
    shift_flexible: 'No',
    relevant_experience_years: 7,
    preferred_locations: ['Bengaluru', 'Pune'],
    linkedin_url: 'https://linkedin.com/in/synthetic-candidate',
    college: 'Synthetic Institute of Technology',
  };

  assert.equal(resolveExtendedDeterministicFact('What is your variable CTC component in LPA?', facts), '2.5');
  assert.equal(resolveExtendedDeterministicFact('Fixed CTC in LPA', facts), '18');
  assert.equal(resolveExtendedDeterministicFact('Last working day', facts), '2026-05-31');
  assert.equal(resolveExtendedDeterministicFact('Are you currently serving notice?', facts), 'Yes');
  assert.equal(resolveExtendedDeterministicFact('Preferred work mode', facts), 'Hybrid');
  assert.equal(resolveExtendedDeterministicFact('Are you flexible with rotational shift?', facts), 'No');
  assert.equal(resolveExtendedDeterministicFact('Relevant work experience in years', facts), '7');
  assert.equal(resolveExtendedDeterministicFact('Preferred work locations', facts), 'Bengaluru, Pune');
  assert.equal(resolveExtendedDeterministicFact('LinkedIn profile URL', facts), 'https://linkedin.com/in/synthetic-candidate');
  assert.equal(resolveExtendedDeterministicFact('College / University name', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Unrelated question', facts), null);

  assert.deepEqual(
    resolveExtendedOptionSelection('Are you currently serving notice?', ['Yes', 'No'], facts),
    ['Yes'],
  );
  assert.deepEqual(
    resolveExtendedOptionSelection('Flexible with night shift?', ['Yes', 'No'], facts),
    ['No'],
  );
  assert.deepEqual(
    resolveExtendedOptionSelection('Preferred work arrangement', ['Remote', 'Hybrid (3 days)', 'Onsite'], facts),
    ['Hybrid (3 days)'],
  );
});

test('updateCandidatePreferences updates facts, preserves historical fields, and syncs cutshort safely', t => {
  const { ledgerPath } = makeLedgerFixture(t, {
    candidate: 'Old Name',
    email: 'old@synthetic.test',
    playwright_batch: { id: 'batch-1', limits: { naukri: 1 }, deferred: ['instahyre'] },
    playwright_batch_history: [{ id: 'batch-0', limits: { hirist: 1 }, deferred: [] }],
    playwright_attempts: [{ id: 'att-1', batch_id: 'batch-1', site: 'naukri', key: 'naukri:123', status: 'submitted' }],
    reconciliations: [{ attempt_id: 'att-1', key: 'naukri:123', status_observed: 'submitted_observed' }],
    candidate_facts: {
      stale_field: 'keep-until-cleared',
      city: 'Mumbai',
    },
    sites: {
      cutshort: {
        uploaded_resume_sha256: 'a'.repeat(64),
        uploaded_resume_account_hash: 'b'.repeat(64),
        pending: ['college selection'],
        status: 'submitted_and_history_verified',
      },
    },
  });

  const res = updateCandidatePreferences(ledgerPath, {
    candidate: '  Synthetic Candidate  ',
    email: '  candidate@synthetic.test  ',
    candidateFacts: {
      stale_field: '',
      city: ' Bengaluru ',
      current_ctc_lpa: ' 22.5 ',
      fixed_ctc_lpa: 20,
      variable_ctc_lpa: '2.5',
      expected_ctc_lpa: '30',
      notice_days: '60',
      experience_years: '8',
      relevant_experience_years: 6.5,
      relocation_cities: [' Bengaluru ', '', 'Pune '],
      preferred_locations: 'Bengaluru, Hyderabad, ',
      skill_experience_years: { ' Playwright ': '4', Java: 7, empty: '' },
      linkedin_url: ' https://linkedin.com/in/synthetic ',
    },
    cutshortPreferences: {
      achievements: ' Built synthetic test harness ',
      intro_message: ' Hello from synthetic candidate ',
      employment_status: 'On notice period',
      uploaded_resume_sha256: 'c'.repeat(64),
      status: 'should_not_overwrite',
    },
    now: '2026-12-03T10:00:00.000Z',
  });

  assert.equal(res.candidate, 'Synthetic Candidate');
  assert.equal(res.email, 'candidate@synthetic.test');
  assert.equal(res.candidate_facts.stale_field, undefined);
  assert.equal(res.candidate_facts.city, 'Bengaluru');
  assert.equal(res.candidate_facts.current_ctc_lpa, 22.5);
  assert.equal(res.candidate_facts.notice_days, 60);
  assert.deepEqual(res.candidate_facts.relocation_cities, ['Bengaluru', 'Pune']);
  assert.deepEqual(res.candidate_facts.preferred_locations, ['Bengaluru', 'Hyderabad']);
  assert.deepEqual(res.candidate_facts.skill_experience_years, { Playwright: 4, Java: 7 });

  assert.equal(res.cutshort.current_city, 'Bengaluru');
  assert.equal(res.cutshort.current_salary_lpa, 22.5);
  assert.equal(res.cutshort.desired_salary_lpa, 30);
  assert.equal(res.cutshort.notice_period_days, 60);
  assert.equal(res.cutshort.linkedin_url, 'https://linkedin.com/in/synthetic');
  assert.equal(res.cutshort.achievements, 'Built synthetic test harness');
  assert.equal(res.cutshort.intro_message, 'Hello from synthetic candidate');
  assert.equal(res.cutshort.employment_status, 'On notice period');

  // Protected fields must remain untouched
  assert.equal(res.cutshort.uploaded_resume_sha256, 'a'.repeat(64));
  assert.equal(res.cutshort.uploaded_resume_account_hash, 'b'.repeat(64));
  assert.deepEqual(res.cutshort.pending, ['college selection']);
  assert.equal(res.cutshort.status, 'submitted_and_history_verified');

  const persisted = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(persisted.preferences_updated_at, '2026-12-03T10:00:00.000Z');
  assert.equal(persisted.playwright_attempts.length, 1);
  assert.equal(persisted.reconciliations.length, 1);
  assert.equal(persisted.playwright_batch.id, 'batch-1');
  assert.equal(persisted.playwright_batch_history.length, 1);
});

test('updateCandidatePreferences does not create sites.cutshort when absent and cutshortPreferences omitted', t => {
  const { ledgerPath } = makeLedgerFixture(t, { sites: {} });
  const res = updateCandidatePreferences(ledgerPath, {
    candidateFacts: { city: 'Pune' },
  });
  assert.equal(res.cutshort, null);
  const persisted = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(persisted.sites.cutshort, undefined);
});

test('upsertSavedFormAnswer, recordSavedFormAnswerUse, and deleteSavedFormAnswer manage Q&A lifecycle', t => {
  const { ledgerPath } = makeLedgerFixture(t, {});

  assert.throws(() => upsertSavedFormAnswer(ledgerPath, { question: '  ', answer: 'Yes' }), /Question/);
  assert.throws(() => upsertSavedFormAnswer(ledgerPath, { question: 'Relocate?', answer: ' ' }), /Answer/);
  assert.throws(() => upsertSavedFormAnswer(ledgerPath, { question: 'Relocate?', answer: 'Yes', site: 'invalid' }), /site/);
  assert.throws(() => upsertSavedFormAnswer(ledgerPath, { question: 'Relocate?', answer: 'Yes', controlType: 'dropdown' }), /controlType/);

  const created = upsertSavedFormAnswer(ledgerPath, {
    question: 'Please specify your preferred locations',
    values: ['Bengaluru', 'Pune'],
    site: 'all',
    controlType: 'checkbox',
    source: 'manual',
    now: '2026-12-03T10:00:00.000Z',
  });
  assert.ok(created.id);
  assert.equal(created.normalized_question, 'preferred locations');
  assert.equal(created.answer, 'Bengaluru, Pune');
  assert.deepEqual(created.values, ['Bengaluru', 'Pune']);
  assert.equal(created.use_count, 0);
  assert.equal(created.last_used_at, null);

  // Record use twice
  const used1 = recordSavedFormAnswerUse(ledgerPath, created.id, { now: '2026-12-03T11:00:00.000Z' });
  assert.equal(used1.use_count, 1);
  assert.equal(used1.last_used_at, '2026-12-03T11:00:00.000Z');
  assert.equal(recordSavedFormAnswerUse(ledgerPath, 'missing-id'), null);

  // Deduplicate by (normalized_question, site) and preserve id/use_count/created_at/last_used_at
  const deduped = upsertSavedFormAnswer(ledgerPath, {
    question: 'Select your preferred locations',
    values: ['Bengaluru', 'Hyderabad'],
    site: 'all',
    controlType: 'checkbox',
    now: '2026-12-03T12:00:00.000Z',
  });
  assert.equal(deduped.id, created.id);
  assert.equal(deduped.use_count, 1);
  assert.equal(deduped.created_at, '2026-12-03T10:00:00.000Z');
  assert.equal(deduped.last_used_at, '2026-12-03T11:00:00.000Z');
  assert.deepEqual(deduped.values, ['Bengaluru', 'Hyderabad']);

  // Different site creates distinct entry
  const naukriOnly = upsertSavedFormAnswer(ledgerPath, {
    question: 'Preferred locations',
    answer: 'Remote',
    site: 'naukri',
    controlType: 'radio',
    now: '2026-12-03T12:05:00.000Z',
  });
  assert.notEqual(naukriOnly.id, created.id);

  // Update by id
  const updatedById = upsertSavedFormAnswer(ledgerPath, {
    id: naukriOnly.id,
    question: 'Preferred locations',
    answer: 'Hybrid',
    site: 'naukri',
    controlType: 'radio',
    now: '2026-12-03T12:10:00.000Z',
  });
  assert.equal(updatedById.answer, 'Hybrid');
  assert.throws(() => upsertSavedFormAnswer(ledgerPath, { id: 'nonexistent', question: 'Q', answer: 'A' }), /Unknown saved form answer/);

  // Delete
  assert.deepEqual(deleteSavedFormAnswer(ledgerPath, created.id), { deleted: true, id: created.id });
  assert.throws(() => deleteSavedFormAnswer(ledgerPath, created.id), /Unknown saved form answer/);

  const persisted = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(persisted.saved_form_answers.length, 1);
  assert.equal(persisted.saved_form_answers[0].id, naukriOnly.id);
});

test('preference and saved-answer mutations respect ledger lock without deleting it', t => {
  const { ledgerPath } = makeLedgerFixture(t, {});
  const lockPath = `${ledgerPath}.lock`;
  writeFileSync(lockPath, 'locked');

  assert.throws(() => updateCandidatePreferences(ledgerPath, { candidate: 'Test' }), /locked/);
  assert.throws(() => upsertSavedFormAnswer(ledgerPath, { question: 'Notice?', answer: '30' }), /locked/);
  assert.equal(existsSync(lockPath), true);
});

test('findSavedFormAnswer Pass 3 fuzzy synonym Jaccard matching and aliases', () => {
  const savedAnswers = [
    {
      id: 'qa-ctc',
      question: 'Current CTC in LPA',
      normalized_question: 'current ctc in lpa',
      answer: '24 LPA',
      values: ['24 LPA'],
      site: 'all',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'qa-exp',
      question: 'Total experience years',
      normalized_question: 'total experience years',
      aliases: ['Overall work tenure'],
      answer: '8',
      values: ['8'],
      site: 'all',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'qa-short-city',
      question: 'City',
      normalized_question: 'city',
      answer: 'Pune',
      values: ['Pune'],
      site: 'all',
      updated_at: '2026-12-02T00:00:00.000Z',
    },
  ];

  // Synonym match: compensation -> salary <- ctc
  const ctcHit = findSavedFormAnswer(savedAnswers, 'What is your current compensation in LPA?', {
    site: 'naukri',
    controlType: 'text',
  });
  assert.equal(ctcHit.id, 'qa-ctc');
  assert.deepEqual(ctcHit.values, ['24 LPA']);

  // Synonym match: exp / yrs -> experience / years
  const expHit = findSavedFormAnswer(savedAnswers, 'Total exp yrs', {
    site: 'hirist',
    controlType: 'text',
  });
  assert.equal(expHit.id, 'qa-exp');
  assert.deepEqual(expHit.values, ['8']);

  // Alias match
  const aliasHit = findSavedFormAnswer(savedAnswers, 'Overall work tenure', {
    site: 'cutshort',
    controlType: 'text',
  });
  assert.equal(aliasHit.id, 'qa-exp');

  // Unrelated short string must NOT match
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Preferred location for vacation', { site: 'all', controlType: 'text' }),
    null,
  );
});

test('matchesJobFilters checks excluded_companies, excluded_title_keywords, and min_salary_lpa', () => {
  const filters = {
    excluded_companies: ['Acme', 'LegacySoft'],
    excluded_title_keywords: ['Intern', 'Trainee'],
    min_salary_lpa: 20,
  };

  assert.deepEqual(
    matchesJobFilters({ company: 'TechNova', title: 'Senior SDET', max_salary_lpa: 28 }, filters),
    { allowed: true, reason: null },
  );
  assert.deepEqual(
    matchesJobFilters({ company: 'Acme Corp India', title: 'QA Lead', max_salary_lpa: 30 }, filters),
    { allowed: false, reason: 'excluded_company:Acme' },
  );
  assert.deepEqual(
    matchesJobFilters({ company: 'TechNova', title: 'QA Intern', max_salary_lpa: 25 }, filters),
    { allowed: false, reason: 'excluded_title_keyword:Intern' },
  );
  assert.deepEqual(
    matchesJobFilters({ company: 'TechNova', title: 'QA Engineer', salary_lpa: 15 }, filters),
    { allowed: false, reason: 'below_min_salary_lpa:15<20' },
  );
  // Missing salary does not fail min_salary_lpa filter
  assert.deepEqual(
    matchesJobFilters({ company: 'TechNova', title: 'QA Engineer' }, filters),
    { allowed: true, reason: null },
  );
});

test('relevant years of experience resolves distinctly from total and skill-specific experience', () => {
  const facts = {
    experience_years: '8',
    relevant_experience_years: '6',
    skill_experience_years: { playwright: 4 },
  };
  assert.equal(resolveExtendedDeterministicFact('What is your relevant years of experience?', facts), '6');
  assert.equal(resolveExtendedDeterministicFact('Years of relevant work experience?', facts), '6');
  // Skill-specific relevant experience defers to skill_experience_years matcher
  assert.equal(resolveExtendedDeterministicFact('How many years of relevant experience do you have in Playwright?', facts), null);
});

test('suitability engine parses salary/experience/past-dates and enforces >=30 LPA + role fit', () => {
  assert.deepEqual(parseSalaryLpaFromText('₹20L - ₹25L / yr · 8 - 10 years'), { salary_lpa: 20, max_salary_lpa: 25 });
  assert.deepEqual(parseSalaryLpaFromText('18 - 32 LPA'), { salary_lpa: 18, max_salary_lpa: 32 });
  assert.deepEqual(parseSalaryLpaFromText('8-18 Lacs P.A.'), { salary_lpa: 8, max_salary_lpa: 18 });
  assert.deepEqual(parseSalaryLpaFromText('₹30,00,000 - ₹45,00,000'), { salary_lpa: 30, max_salary_lpa: 45 });
  assert.deepEqual(parseExperienceRangeFromText('5 - 10 years'), { min_exp_years: 5, max_exp_years: 10 });
  assert.equal(hasPastInterviewDate('Virtual interview on 28th Nov 2026', Date.parse('2026-12-06T00:00:00Z')), true);
  assert.equal(hasPastInterviewDate('Virtual interview on 20th Dec 2026', Date.parse('2026-12-06T00:00:00Z')), false);

  const strict = {
    min_salary_lpa: 30,
    allow_undisclosed_salary: true,
    excluded_companies: ['CurrentEmployerCorp'],
    required_title_keywords: ['sdet', 'qa', 'quality', 'test', 'automation'],
    exclude_contract: true,
    min_job_max_exp_years: 7,
    preferred_locations: ['Pune', 'Mumbai', 'Bengaluru', 'Bangalore', 'Remote'],
    enforce_location_filter: true,
    skip_past_interview_dates: true,
  };
  assert.equal(matchesJobFilters({ title: 'Staff QA Engineer', location: 'Remote', bodySnippet: '9 - 15 yrs · Best in industry' }, strict).allowed, true);
  assert.match(matchesJobFilters({ title: 'SDET', location: 'Pune', bodySnippet: '₹20L - ₹25L / yr · 8 - 10 years' }, strict).reason, /below_min_salary_lpa/);
  assert.match(matchesJobFilters({ title: 'SDET (Contract)', location: 'Bengaluru', bodySnippet: '8 - 10 years' }, strict).reason, /excluded_contract/);
  assert.match(matchesJobFilters({ title: 'SDET', location: 'Bengaluru', bodySnippet: '3 - 5 years' }, strict).reason, /underleveled_exp_band/);
  assert.match(matchesJobFilters({ title: 'SDET', location: 'Chennai', bodySnippet: '8 - 10 years' }, strict).reason, /location_not_preferred/);
  assert.match(matchesJobFilters({ title: 'Senior QA Engineer', company: 'CurrentEmployerCorp', location: 'Pune', bodySnippet: '8 - 10 years' }, strict).reason, /excluded_company/);
});

test('P0-11: matchOptionValue / matchValuesToOptions enforce exact, Yes/No prefix, and word-bounded non-negated unique matching', () => {
  // Exact match
  assert.equal(matchOptionValue('Hybrid', ['Remote', 'Hybrid', 'Onsite']), 'Hybrid');

  // Yes/No polarity prefix
  assert.equal(matchOptionValue('Yes', ['Yes, I am authorized', 'No, I need sponsorship']), 'Yes, I am authorized');
  assert.equal(matchOptionValue('No', ['Yes, available now', 'No, serving notice']), 'No, serving notice');
  // Reject "No" matching "now"
  assert.equal(matchOptionValue('No', ['Available now', 'In 30 days']), null);

  // Reject negation inversions and substring collisions
  assert.equal(matchOptionValue('Agree', ['Strongly Disagree', 'Disagree']), null);
  assert.equal(matchOptionValue('Authorized', ['Not authorized to work']), null);
  assert.equal(matchOptionValue('Remote', ['Non-remote only', 'Onsite']), null);
  assert.equal(matchOptionValue('Male', ['Female', 'Non-binary']), null);
  assert.equal(matchOptionValue('India', ['Outside India', 'Europe']), null);
  assert.equal(matchOptionValue('5', ['15 days', '30 days']), null);

  // Ambiguous multiple hits return null
  assert.equal(matchOptionValue('Remote', ['Remote (India)', 'Remote (Global)']), null);

  // Unique word-bounded non-negated match succeeds
  assert.equal(matchOptionValue('Bengaluru', ['Mumbai', 'Bengaluru (BLR)', 'Outside Bengaluru']), 'Bengaluru (BLR)');
  assert.deepEqual(matchValuesToOptions(['Remote'], ['Non-remote', 'Onsite']), null);
});

test('P0-12: findSavedFormAnswer enforces control_type, sensitive exact-only, forward-only containment, polarity, and alias-exact-only', () => {
  const savedAnswers = [
    {
      id: 'qa-radio-only',
      question: 'Willing to relocate',
      normalized_question: 'willing to relocate',
      answer: 'Yes',
      values: ['Yes'],
      site: 'all',
      control_type: 'radio',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'qa-visa',
      question: 'Do you require visa sponsorship in the US?',
      normalized_question: 'do you require visa sponsorship in the us',
      answer: 'No',
      values: ['No'],
      site: 'all',
      control_type: 'radio',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'qa-long-saved',
      question: 'Current annual compensation package in INR LPA',
      normalized_question: 'current annual compensation package in inr lpa',
      aliases: ['Auto learned alias for salary'],
      answer: '24 LPA',
      values: ['24 LPA'],
      site: 'all',
      control_type: 'text',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
  ];

  // Control type mismatch: radio entry cannot fill text control
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Willing to relocate', { controlType: 'text' }),
    null,
  );
  // Text-like control (textarea) matches text entry
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Current annual compensation package in INR LPA', { controlType: 'textarea' })?.id,
    'qa-long-saved',
  );

  // Sensitive visa question: exact matches, containment/fuzzy blocked
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Do you require visa sponsorship in the US?', {
      controlType: 'radio',
      optionLabels: ['Yes', 'No'],
    })?.id,
    'qa-visa',
  );
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Do you require visa sponsorship in the US now or in the future?', {
      controlType: 'radio',
      optionLabels: ['Yes', 'No'],
    }),
    null,
  );

  // Reverse containment dropped: short incoming question must not match longer saved question
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Current annual compensation', { controlType: 'text' }),
    null,
  );

  // Polarity / currency conflict blocks Pass 2/3
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Expected annual compensation package in INR LPA', { controlType: 'text' }),
    null,
  );
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Current annual compensation package in USD', { controlType: 'text' }),
    null,
  );

  // Aliases work in Pass 1 exact only, NOT Pass 2 containment
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Auto learned alias for salary', { controlType: 'text' })?.id,
    'qa-long-saved',
  );
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'What is your auto learned alias for salary today?', { controlType: 'text' }),
    null,
  );
});

test('P0-13: resolveExtendedDeterministicFact rejects unknown skills and non-LPA / expected / yes-no CTC questions', () => {
  const facts = {
    fixed_ctc_lpa: 18,
    variable_ctc_lpa: 2.5,
    relevant_experience_years: 7,
    skill_experience_years: { playwright: 4 },
  };

  // Unknown specific skill/topic returns null
  assert.equal(resolveExtendedDeterministicFact('Relevant experience with Kubernetes?', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Relevant experience in Rust', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Relevant experience using Terraform', facts), null);
  // Generic QA/testing phrase still resolves
  assert.equal(resolveExtendedDeterministicFact('Relevant experience in QA testing', facts), '7');

  // Expected/desired/target, non-LPA units, and Yes/No CTC questions return null
  assert.equal(resolveExtendedDeterministicFact('Expected fixed CTC in LPA', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Desired variable bonus in LPA', facts), null);
  assert.equal(resolveExtendedDeterministicFact('What is your variable bonus %?', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Fixed salary in USD', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Fixed monthly salary', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Do you have a variable component in your CTC?', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Is there a bonus component?', facts), null);
});

test('P1-27: parseSalaryLpaFromText uses matchAll, scales monthly x12, enforces bounds, and rejects non-comp Lakhs nouns', () => {
  // Reject non-compensation Lakhs nouns and continue to real salary via matchAll
  assert.deepEqual(
    parseSalaryLpaFromText('Serving 50 Lakhs users worldwide · Compensation: 25 - 35 LPA'),
    { salary_lpa: 25, max_salary_lpa: 35 },
  );
  assert.deepEqual(parseSalaryLpaFromText('Over 10 Lakhs downloads and 5 Lakhs customers'), { salary_lpa: null, max_salary_lpa: null });
  assert.deepEqual(parseSalaryLpaFromText('Processes 20 Lakhs rows and 15 Lakhs records'), { salary_lpa: null, max_salary_lpa: null });

  // Monthly scaling x12
  assert.deepEqual(parseSalaryLpaFromText('₹2L / month'), { salary_lpa: 24, max_salary_lpa: 24 });
  assert.deepEqual(parseSalaryLpaFromText('₹2,00,000 - ₹3,00,000 per month'), { salary_lpa: 24, max_salary_lpa: 36 });

  // Em-dash and "to" separator
  assert.deepEqual(parseSalaryLpaFromText('18 to 28 LPA'), { salary_lpa: 18, max_salary_lpa: 28 });
  assert.deepEqual(parseSalaryLpaFromText('18 — 28 LPA'), { salary_lpa: 18, max_salary_lpa: 28 });

  // Bounds check: low > high or > 300 rejected
  assert.deepEqual(parseSalaryLpaFromText('40 - 20 LPA'), { salary_lpa: null, max_salary_lpa: null });
  assert.deepEqual(parseSalaryLpaFromText('500 LPA'), { salary_lpa: null, max_salary_lpa: null });
});

test('P1-28: parseExperienceRangeFromText decimals and matchesJobFilters word boundaries, <=0 salary, empty title', () => {
  assert.deepEqual(parseExperienceRangeFromText('1.5+ years'), { min_exp_years: 1.5, max_exp_years: null });
  assert.deepEqual(parseExperienceRangeFromText('2.5 - 4.5 yrs'), { min_exp_years: 2.5, max_exp_years: 4.5 });

  // Excluded title keyword uses word boundaries: Intern must NOT reject Internal
  assert.deepEqual(
    matchesJobFilters(
      { company: 'TechNova', title: 'Senior Internal Tools QA Engineer', max_salary_lpa: 30 },
      { excluded_title_keywords: ['Intern'] },
    ),
    { allowed: true, reason: null },
  );

  // salary <= 0 treated as undisclosed (null)
  assert.deepEqual(
    matchesJobFilters(
      { company: 'TechNova', title: 'SDET', salary_lpa: 0, max_salary_lpa: 0 },
      { min_salary_lpa: 25, allow_undisclosed_salary: true },
    ),
    { allowed: true, reason: null },
  );
  assert.deepEqual(
    matchesJobFilters(
      { company: 'TechNova', title: 'SDET', salary_lpa: 0, max_salary_lpa: -1 },
      { min_salary_lpa: 25, allow_undisclosed_salary: false },
    ),
    { allowed: false, reason: 'undisclosed_salary_rejected' },
  );

  // Empty title fails closed when required_title_keywords is set
  assert.equal(
    matchesJobFilters({ company: 'TechNova', title: '' }, { required_title_keywords: ['sdet'] }).allowed,
    false,
  );
});

test('P1-29: resolveExtendedOptionSelection explicit Yes/No, narrowed shift regex, and word-bounded work_mode', () => {
  // Boolean true must map to Yes, never silently inverted to No
  assert.deepEqual(
    resolveExtendedOptionSelection('Are you serving notice?', ['Yes', 'No'], { serving_notice: true }),
    ['Yes'],
  );
  // Descriptive non-boolean text must return null, never silently inverted to No
  assert.equal(
    resolveExtendedOptionSelection('Flexible with rotational shift?', ['Yes', 'No'], { shift_flexible: 'Day shifts only' }),
    null,
  );
  // Narrowed shift regex: generic "shift" (e.g. "shift left testing") must not match
  assert.equal(
    resolveExtendedOptionSelection('Do you practice shift left testing?', ['Yes', 'No'], { shift_flexible: 'No' }),
    null,
  );
  // Work mode rejects negated option
  assert.equal(
    resolveExtendedOptionSelection('Work mode preference', ['Non-remote', 'Onsite'], { work_mode: 'Remote' }),
    null,
  );
});

test('parseExactPostedTimestamp parses ISO/timezone/epoch timestamps and rejects relative labels', () => {
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');

  // ISO-8601 UTC & timezone offset (+05:30)
  const freshIso = parseExactPostedTimestamp('2026-12-07T12:06:00Z', nowMs);
  assert.ok(freshIso);
  assert.equal(freshIso.exact, true);
  assert.equal(freshIso.iso, '2026-12-07T12:06:00.000Z');
  assert.ok(Math.abs(freshIso.ageHours - 23.9) < 0.01);

  const istIso = parseExactPostedTimestamp('2026-12-08T15:30:00+05:30', nowMs); // 10:00Z -> 2.0h old
  assert.ok(istIso);
  assert.equal(istIso.iso, '2026-12-08T10:00:00.000Z');
  assert.ok(Math.abs(istIso.ageHours - 2.0) < 0.01);

  // Epoch milliseconds (> 1e12) and epoch seconds (1e9..1e12)
  const epochMsVal = nowMs - Math.round(25.2 * 3_600_000);
  const parsedMs = parseExactPostedTimestamp(epochMsVal, nowMs);
  assert.ok(parsedMs);
  assert.ok(Math.abs(parsedMs.ageHours - 25.2) < 0.01);

  const epochSecVal = Math.floor((nowMs - 6 * 3_600_000) / 1000);
  const parsedSec = parseExactPostedTimestamp(epochSecVal, nowMs);
  assert.ok(parsedSec);
  assert.ok(Math.abs(parsedSec.ageHours - 6.0) < 0.01);

  // Relative labels MUST return null (never treated as exact!)
  for (const relative of [
    '1 day ago',
    'Few hours ago',
    'Today',
    'Just now',
    '30+ days ago',
    'Posted 2d ago',
    'Yesterday',
    '24',
    '',
    null,
    undefined,
  ]) {
    assert.equal(parseExactPostedTimestamp(relative, nowMs), null, `Expected null for ${String(relative)}`);
  }
});

test('matchesJobFilters enforces exact 24h boundary (23.9h pass vs 25.2h reject) and fail-closed require_exact_timestamp', () => {
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  const filters = { max_age_hours: 24, require_exact_timestamp: true };

  // 23.9h old with timezone offset -> ALLOWED
  const pass239 = matchesJobFilters(
    { company: 'Stripe', title: 'Staff Engineer', posted_at: '2026-12-07T17:36:00+05:30' },
    filters,
    { nowMs },
  );
  assert.deepEqual(pass239, { allowed: true, reason: null });

  // 25.2h old (exact Defect #3 scenario: jobAge=1 returned 25.2h-old posting) -> REJECTED
  const stale252 = matchesJobFilters(
    { company: 'Stripe', title: 'Staff Engineer', createdDate: nowMs - Math.round(25.2 * 3_600_000) },
    filters,
    { nowMs },
  );
  assert.equal(stale252.allowed, false);
  assert.match(stale252.reason, /^stale_posting:25\.2h>24h$/);

  // Relative labels rejected under require_exact_timestamp: true
  for (const label of ['1 day ago', 'Few hours ago', 'Today']) {
    const res = matchesJobFilters(
      { company: 'Acme', title: 'Senior Engineer', posted_at: label },
      filters,
      { nowMs },
    );
    assert.deepEqual(res, { allowed: false, reason: 'timestamp_unavailable' });
  }

  // Missing timestamp fails closed under require_exact_timestamp: true
  const missingStrict = matchesJobFilters(
    { company: 'Acme', title: 'Senior Engineer' },
    filters,
    { nowMs },
  );
  assert.deepEqual(missingStrict, { allowed: false, reason: 'timestamp_unavailable' });

  // Missing timestamp still allowed when require_exact_timestamp is false (opt-in strictness)
  const missingRelaxed = matchesJobFilters(
    { company: 'Acme', title: 'Senior Engineer' },
    { max_age_hours: 24, require_exact_timestamp: false },
    { nowMs },
  );
  assert.deepEqual(missingRelaxed, { allowed: true, reason: null });
});

test('parseLwdDate & computeRemainingNoticeDaysFromLwd accept both ISO and DD-MM-YYYY', () => {
  const fromIso = parseLwdDate('2026-12-31');
  assert.ok(fromIso);
  assert.equal(fromIso.iso, '2026-12-31');
  assert.equal(fromIso.ddmmyyyy, '31-12-2026');
  assert.equal(fromIso.dateUtc.toISOString(), '2026-12-31T00:00:00.000Z');

  const fromDmy = parseLwdDate('31-12-2026');
  assert.ok(fromDmy);
  assert.equal(fromDmy.iso, '2026-12-31');
  assert.equal(fromDmy.ddmmyyyy, '31-12-2026');

  assert.equal(parseLwdDate('2026-02-30'), null);
  assert.equal(parseLwdDate('invalid'), null);

  const nowMs = Date.UTC(2026, 11, 11, 0, 0, 0); // 2026-12-11
  assert.equal(computeRemainingNoticeDaysFromLwd('2026-12-31', nowMs), 20);
  assert.equal(computeRemainingNoticeDaysFromLwd('31-12-2026', nowMs), 20);
  assert.equal(computeRemainingNoticeDaysFromLwd('2026-12-11', nowMs), 0);
  assert.equal(computeRemainingNoticeDaysFromLwd('2026-12-01', nowMs), null); // in the past
});

test('expanded deterministic fact and option resolvers cover company, title, phone, education, offers, LWD, and explicit BGV', () => {
  const nowMs = Date.UTC(2026, 11, 11, 0, 0, 0);
  const facts = {
    current_company: 'Acme Labs',
    current_title: 'Staff QA Engineer',
    phone: '+91-9876543210',
    highest_degree: 'B.Tech',
    graduation_year: 2018,
    college: 'NIT Surathkal',
    github_url: 'https://github.com/alex-example',
    portfolio_url: 'https://alex.example.invalid',
    holding_offer: 'Yes',
    offer_ctc_lpa: 34,
    min_negotiable_notice_days: 15,
    serving_notice: 'Yes',
    notice_end_date: '31-12-2026',
    notice_negotiable: 'Yes',
    ctc_negotiable: 'No',
    willing_to_relocate: 'Yes',
  };

  assert.equal(resolveDeterministicFact('What is your current company?', facts), 'Acme Labs');
  assert.equal(resolveDeterministicFact('What was your previous company?', facts), null);
  assert.equal(resolveDeterministicFact('Current designation / job title?', facts), 'Staff QA Engineer');
  assert.equal(resolveDeterministicFact('WhatsApp / mobile number', facts), '+91-9876543210');
  assert.equal(resolveDeterministicFact('Highest educational qualification', facts), 'B.Tech');
  assert.equal(resolveDeterministicFact('Year of passing / graduation year', facts), '2018');
  assert.equal(resolveDeterministicFact('Are you holding any offer in hand?', facts), 'Yes');
  assert.equal(resolveDeterministicFact('What is your offered CTC in LPA?', facts), '34');
  assert.equal(resolveDeterministicFact('Minimum negotiable notice period in days', facts), '15');
  assert.equal(resolveDeterministicFact('What is your Last Working Day (LWD)?', facts), '2026-12-31');
  assert.equal(resolveDeterministicFact('Remaining notice days left?', facts, { nowMs }), '20');
  assert.equal(resolveDeterministicFact('GitHub profile URL', facts), 'https://github.com/alex-example');
  assert.equal(resolveDeterministicFact('Portfolio website URL', facts), 'https://alex.example.invalid');

  // BGV consent MUST NOT be guessed when unset, and resolves ONLY when explicitly set
  assert.equal(resolveDeterministicFact('Do you consent to background verification (BGV)?', facts), null);
  assert.equal(resolveOptionSelection('Do you consent to BGV check?', ['Yes', 'No'], facts), null);
  assert.equal(resolveDeterministicFact('Do you consent to background verification (BGV)?', { ...facts, bgv_consent: true }), 'Yes');
  assert.deepEqual(resolveOptionSelection('Do you consent to BGV check?', ['Yes', 'No'], { ...facts, bgv_consent: true }), ['Yes']);

  // Option resolvers for offers, notice/CTC negotiability, relocation, degree
  assert.deepEqual(resolveOptionSelection('Are you holding any offer in hand?', ['Yes', 'No'], facts), ['Yes']);
  assert.deepEqual(resolveOptionSelection('Is your notice period negotiable?', ['Yes', 'No'], facts), ['Yes']);
  assert.deepEqual(resolveOptionSelection('Is your expected CTC negotiable?', ['Yes', 'No'], facts), ['No']);
  assert.deepEqual(resolveOptionSelection('Are you willing to relocate?', ['Yes', 'No'], facts), ['Yes']);
  assert.deepEqual(
    resolveOptionSelection('Are you willing to relocate to Bengaluru?', ['Yes', 'No'], {
      ...facts,
      city: 'Pune',
      relocation_cities: ['Bengaluru', 'Pune'],
    }),
    ['Yes'],
  );
  // P0-10: unlisted destination city MUST fail closed (return null)
  assert.equal(
    resolveOptionSelection('Are you willing to relocate to Chennai?', ['Yes', 'No'], {
      ...facts,
      city: 'Pune',
      relocation_cities: ['Bengaluru', 'Pune'],
    }),
    null,
  );
  assert.deepEqual(resolveOptionSelection('Highest degree', ['B.Tech', 'M.Tech', 'MBA'], facts), ['B.Tech']);
});

test('inferCanonicalFactKey maps safe screening questions and strictly returns null for legal/EEO/visa/skill-specific questions', () => {
  assert.equal(SAFE_HANDOVER_FACT_KEYS.has('notice_end_date'), true);
  assert.equal(SAFE_HANDOVER_FACT_KEYS.has('work_authorization'), false);
  assert.equal(SAFE_HANDOVER_FACT_KEYS.has('requires_sponsorship'), false);
  assert.equal(SAFE_HANDOVER_FACT_KEYS.has('bgv_consent'), false);

  const safeCases = [
    ['What is your Last Working Day (LWD)?', 'notice_end_date'],
    ['Are you currently serving notice period?', 'serving_notice'],
    ['Minimum negotiable notice period in days', 'min_negotiable_notice_days'],
    ['Is your notice period negotiable?', 'notice_negotiable'],
    ['What is your notice period?', 'notice_days'],
    ['Current fixed CTC in LPA', 'fixed_ctc_lpa'],
    ['Current variable bonus component in LPA', 'variable_ctc_lpa'],
    ['Current total CTC in LPA', 'current_ctc_lpa'],
    ['Expected CTC in LPA', 'expected_ctc_lpa'],
    ['Is your expected salary negotiable?', 'ctc_negotiable'],
    ['Are you holding any other offer in hand?', 'holding_offer'],
    ['Offered CTC in hand (LPA)', 'offer_ctc_lpa'],
    ['Current city / location', 'city'],
    ['Are you willing to relocate?', 'willing_to_relocate'],
    ['Preferred work mode (Remote/Hybrid/Onsite)', 'work_mode'],
    ['Total years of experience', 'experience_years'],
    ['Relevant years of experience', 'relevant_experience_years'],
    ['What is your current company?', 'current_company'],
    ['Current job title / designation', 'current_title'],
    ['Mobile / phone number', 'phone'],
    ['Highest educational qualification', 'highest_degree'],
    ['Graduation year', 'graduation_year'],
    ['College / university name', 'college'],
    ['LinkedIn profile URL', 'linkedin_url'],
    ['GitHub URL', 'github_url'],
    ['Personal website / portfolio URL', 'portfolio_url'],
  ];
  for (const [q, expected] of safeCases) {
    const inferred = inferCanonicalFactKey(q);
    assert.equal(inferred, expected, `Expected ${expected} for "${q}", got ${inferred}`);
    assert.ok(SAFE_HANDOVER_FACT_KEYS.has(inferred));
  }

  // Strictly null for legal, EEO, visa, sponsorship, disability, criminal, terms, BGV, and skill-specific YoE
  const blockedCases = [
    'Do you require visa sponsorship now or in the future?',
    'Are you legally authorized to work in the United States?',
    'What is your gender / race / ethnicity (EEO)?',
    'Do you have a disability or veteran status?',
    'Have you ever been convicted of a felony or criminal offense?',
    'Do you agree to the Terms and Conditions and Privacy Policy?',
    'Do you consent to a background verification check (BGV)?',
    'How many years of experience do you have in Kubernetes?',
    'Expected salary in USD',
  ];
  for (const q of blockedCases) {
    assert.equal(inferCanonicalFactKey(q), null, `Expected null for unsafe/specific question: "${q}"`);
  }
});

test('resolveSkillExperience & compound residing-or-relocate handle live Naukri chatbot phrasings without guessing unknown tools', () => {
  const facts = {
    city: 'Pune',
    willing_to_relocate: 'Yes',
    relocation_cities: ['Bengaluru', 'Pune'],
    skill_experience_years: {
      java: 7,
      selenium: 5,
      'rest assured': 6,
      api: 6,
    },
  };

  // Glued CamelCase compound skill ("Java SeleniumTesting") -> min(java=7, selenium=5) = "5"
  assert.equal(
    resolveSkillExperience('How many years of experience do you have in Java SeleniumTesting?', facts.skill_experience_years),
    '5',
  );
  assert.equal(
    resolveDeterministicFact('How many years of experience do you have in Java SeleniumTesting?', facts),
    '5',
  );

  // "Rest Api Testing" -> resolves via "rest assured" / "api" alias = "6"
  assert.equal(
    resolveDeterministicFact('How many years of experience do you have in Rest Api Testing?', facts),
    '6',
  );

  // Unknown component skill MUST still return null (never guess!)
  assert.equal(
    resolveDeterministicFact('How many years of experience do you have in Java GraphQL?', facts),
    null,
  );
  assert.equal(
    resolveDeterministicFact('How many years of experience do you have in Rust Testing?', facts),
    null,
  );

  // Compound "currently residing in X or willing to relocate to X?"
  assert.deepEqual(
    resolveOptionSelection(
      'Are you currently residing in Bengaluru or willing to relocate to Bengaluru?',
      ['Yes', 'No'],
      facts,
    ),
    ['Yes'],
  );
  // Unlisted city in compound prompt still fails closed (null)
  assert.equal(
    resolveOptionSelection(
      'Are you currently residing in Chennai or willing to relocate to Chennai?',
      ['Yes', 'No'],
      facts,
    ),
    null,
  );
  // Standalone "currently residing in X?" (no "or willing to relocate") remains strictly guarded
  assert.equal(
    resolveOptionSelection('Are you currently residing in Bengaluru?', ['Yes', 'No'], facts),
    null,
  );
  assert.deepEqual(
    resolveOptionSelection('Are you currently residing in Pune?', ['Yes', 'No'], facts),
    ['Yes'],
  );
});

test('relocation option excludes "I already live in Bengaluru" when candidate is in Pune and preserves compound guards', () => {
  const res = resolveExtendedOptionSelection(
    'Are you open to relocating to Bengaluru?',
    ['Yes', 'No', 'I already live in Bengaluru'],
    { city: 'Pune', willing_to_relocate: true, relocation_cities: ['Pune', 'Bengaluru'] },
  );
  assert.deepEqual(res, ['Yes']);

  // Must also exclude "Yes, currently residing" for non-current allowed city and prefer "Yes, willing to relocate"
  assert.deepEqual(
    resolveExtendedOptionSelection(
      'Are you willing to relocate to Bengaluru?',
      ['Yes, currently residing', 'Yes, willing to relocate', 'No'],
      { city: 'Pune', willing_to_relocate: 'Yes', relocation_cities: ['Bengaluru', 'Pune'] },
    ),
    ['Yes, willing to relocate'],
  );

  // Compound "currently residing in X or willing to relocate?" must not be hijacked by standalone relocation
  assert.deepEqual(
    resolveExtendedOptionSelection(
      'Are you currently residing in Pune or willing to relocate?',
      ['Yes', 'No'],
      { city: 'Pune', willing_to_relocate: false },
    ),
    ['Yes'],
  );
  assert.equal(
    resolveExtendedOptionSelection(
      'Are you currently residing in Bengaluru or willing to relocate?',
      ['Yes', 'No'],
      { city: 'Pune', willing_to_relocate: true, relocation_cities: ['Mumbai'] },
    ),
    null,
  );
  // Standalone relocation with compound on-site clause must fail closed (null)
  assert.equal(
    resolveExtendedOptionSelection(
      'Are you open to relocating to Bengaluru and working on-site?',
      ['Yes', 'No'],
      { city: 'Pune', willing_to_relocate: true, relocation_cities: ['Bengaluru'] },
    ),
    null,
  );
});

test('Indian Rupee annual salary range matching selects matching LPA bracket without false unit division', () => {
  const res = resolveExtendedOptionSelection(
    'What is your annual salary expectation for a new opportunity?',
    ['₹29,05,000 – ₹45,65,000', '₹46,48,000 – ₹53,95,000'],
    { expected_ctc_lpa: 40 },
  );
  assert.deepEqual(res, ['₹29,05,000 – ₹45,65,000']);

  // Second figure without repeated ₹ symbol
  assert.deepEqual(
    resolveExtendedOptionSelection(
      'What is your annual salary expectation?',
      ['₹29,05,000 – 45,65,000', '₹46,48,000 – 53,95,000'],
      { expected_ctc_lpa: 40 },
    ),
    ['₹29,05,000 – 45,65,000'],
  );

  // "Above ₹50 LPA" must NOT turn 50 into 0.0005 LPA and falsely match 15 LPA
  assert.equal(
    resolveExtendedOptionSelection(
      'What is your expected salary?',
      ['Above ₹50 LPA'],
      { expected_ctc_lpa: 15 },
    ),
    null,
  );
  assert.deepEqual(
    resolveExtendedOptionSelection(
      'What is your expected salary?',
      ['Above ₹50 LPA'],
      { expected_ctc_lpa: 55 },
    ),
    ['Above ₹50 LPA'],
  );
});

test('matchesJobFilters forwards nowMs to hasPastInterviewDate deterministically', () => {
  const job = {
    title: 'Senior SDET',
    bodySnippet: 'Walk-in interview on 15 Dec 2026 in Bengaluru.',
  };
  const beforeDrive = Date.UTC(2026, 11, 1, 0, 0, 0);
  const afterDrive = Date.UTC(2026, 11, 20, 0, 0, 0);
  assert.equal(matchesJobFilters(job, { skip_past_interview_dates: true }, { nowMs: beforeDrive }).allowed, true);
  const rejected = matchesJobFilters(job, { skip_past_interview_dates: true }, { nowMs: afterDrive });
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.reason, 'past_dated_interview_drive');
});

test('M5 crystallization economics benchmark: Type-1 deterministic share reaches 100% and LLM calls drop to 0 across repeated runs', async () => {
  const fields = [
    { id: 'f_reloc', label: 'Are you open to relocating to Bengaluru for this role?', type: 'radio', options: ['Yes', 'No'] },
    { id: 'f_ctc', label: 'What is your expected annual compensation in INR?', type: 'select', options: ['20-30 LPA', '30-40 LPA', '40+ LPA'] },
    { id: 'f_notice', label: 'How many days notice must you serve?', type: 'text', options: [] },
    { id: 'f_mode', label: 'Which working arrangement do you prefer?', type: 'select', options: ['Remote', 'Hybrid', 'Onsite'] },
  ];
  const atsFacts = {
    city: 'Bengaluru',
    willing_to_relocate: 'Yes',
    expected_ctc_lpa: 35,
    notice_days: 30,
    work_mode: 'Hybrid',
  };
  const openRouterMappings = [];
  const crystallizedRules = [];
  const mockedFetcher = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            resolutions: [
              { field_id: 'f_reloc', mode: 'option_select', selected_option: 'Yes', fact_id: 'willing_to_relocate', grounded_fact_keys: ['willing_to_relocate'], confidence: 0.95 },
              { field_id: 'f_ctc', mode: 'option_select', selected_option: '30-40 LPA', fact_id: 'expected_ctc_lpa', grounded_fact_keys: ['expected_ctc_lpa'], confidence: 0.94 },
              { field_id: 'f_notice', mode: 'fact_map', selected_option: null, fact_id: 'notice_days', grounded_fact_keys: ['notice_days'], confidence: 0.96 },
              { field_id: 'f_mode', mode: 'option_select', selected_option: 'Hybrid', fact_id: 'work_mode', grounded_fact_keys: ['work_mode'], confidence: 0.95 },
            ],
          }),
        },
      }],
    }),
  });

  // Run 1: Cold start -> 1 batched Type-2 OpenRouter call, 0% Type-1
  const run1 = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts,
    site: 'greenhouse',
    apiKey: 'test-key-synthetic',
    fetcher: mockedFetcher,
    crystallizedRules,
    openRouterMappings,
    onCacheUpsert: (entry) => openRouterMappings.push({ ...entry, hit_count: 1 }),
  });
  assert.equal(run1.stats.llm_calls, 1);
  assert.equal(run1.stats.crystallized_hits, 0);
  assert.equal(run1.resolved.size, 4);

  // Run 2: Warm Type-2 cache -> 0 LLM calls, promotes to Type-1 at hit_count=2
  const run2 = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts,
    site: 'greenhouse',
    apiKey: 'test-key-synthetic',
    fetcher: mockedFetcher,
    crystallizedRules,
    openRouterMappings,
    promotionHits: 2,
    onCacheHit: (entry) => { entry.hit_count = (entry.hit_count || 1) + 1; },
    onRulePromote: (rule) => crystallizedRules.push(rule),
  });
  assert.equal(run2.stats.llm_calls, 0);
  assert.equal(run2.stats.cache_hits, 4);
  assert.equal(run2.stats.promoted_count, 4);
  assert.equal(crystallizedRules.length, 4);

  // Run 3: Crystallized Type-1 -> 100% Type-1 share, 0 LLM calls
  const run3 = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts,
    site: 'greenhouse',
    apiKey: 'test-key-synthetic',
    fetcher: mockedFetcher,
    crystallizedRules,
    openRouterMappings,
  });
  assert.equal(run3.stats.llm_calls, 0);
  assert.equal(run3.stats.crystallized_hits, 4);
  assert.equal(run3.telemetry.tier1Count, 4);
  assert.equal(run3.telemetry.tier2Count, 0);
});
