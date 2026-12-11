import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findSavedFormAnswer,
  matchesJobFilters,
  resolveCtcFacts,
  resolveCtcTextAnswer,
  resolveExtendedDeterministicFact,
  resolveExtendedOptionSelection,
} from '../autoapply/form_answers.mjs';
import { resolveOptionSelection as resolveNaukriOptionSelection } from '../autoapply/pilot_adapters/naukri.mjs';

test('resolveCtcFacts normalizes aliases and ignores empty or non-numeric values', () => {
  assert.deepEqual(
    resolveCtcFacts({ current_ctc_lpa: 12, expected_ctc_lpa: 18 }),
    { currentLpa: 12, expectedLpa: 18 },
  );
  assert.deepEqual(
    resolveCtcFacts({ current_salary_lpa: '12 LPA', desired_salary_lpa: '18.5' }),
    { currentLpa: 12, expectedLpa: 18.5 },
  );
  assert.deepEqual(
    resolveCtcFacts({ current_ctc_lpa: '', current_salary_lpa: '14 Lakhs', expected_ctc_lpa: 'N/A', desired_salary_lpa: '20' }),
    { currentLpa: 14, expectedLpa: 20 },
  );
  assert.deepEqual(
    resolveCtcFacts({ current_ctc_lpa: 'garbage', expected_ctc_lpa: '' }),
    { currentLpa: null, expectedLpa: null },
  );
});

test('resolveCtcTextAnswer handles broad Indian CTC phrasings', () => {
  const facts = { current_salary_lpa: '12 LPA', desired_salary_lpa: '18' };
  assert.equal(resolveCtcTextAnswer('What is your CTC?', facts), '12');
  assert.equal(resolveCtcTextAnswer('Annual CTC in INR', facts), '12');
  assert.equal(resolveCtcTextAnswer('Take home / in-hand salary', facts), '12');
  assert.equal(resolveCtcTextAnswer('Current annual fixed package (in lakhs)', facts), '12');
  assert.equal(resolveCtcTextAnswer('Expected annual fixed compensation (in lakhs)', facts), '18');
  assert.equal(resolveCtcTextAnswer('What is your ECTC?', facts), '18');
});

test('resolveExtendedOptionSelection and naukri resolveOptionSelection pick matching CTC buckets', () => {
  const facts = { current_ctc_lpa: '12 LPA', expected_ctc_lpa: 22 };
  assert.deepEqual(
    resolveExtendedOptionSelection('Current CTC', ['< 10 LPA', '10 - 15 LPA', '15 - 20 LPA', 'Above 20 LPA'], facts),
    ['10 - 15 LPA'],
  );
  assert.deepEqual(
    resolveExtendedOptionSelection('Current CTC', ['8-10 Lakhs', '12-14 Lakhs', '15 to 20'], facts),
    ['12-14 Lakhs'],
  );
  assert.deepEqual(
    resolveExtendedOptionSelection('Current CTC', ['10 LPA', '12 LPA', '15 LPA'], facts),
    ['12 LPA'],
  );
  assert.deepEqual(
    resolveNaukriOptionSelection('Expected CTC', ['10 to 15', '15 to 20', 'Above 20 LPA'], facts),
    ['Above 20 LPA'],
  );
  assert.deepEqual(
    resolveExtendedOptionSelection('Current CTC', ['< 10 LPA', '10 - 15 LPA'], { current_ctc_lpa: 8 }),
    ['< 10 LPA'],
  );
});

test('findSavedFormAnswer isolates job_specific entries by jobKey', () => {
  const savedAnswers = [
    {
      id: 'qa_job_1',
      site: 'naukri',
      question: 'Why do you want to join Acme?',
      control_type: 'text',
      values: ['Acme is great'],
      scope: 'job_specific',
      job_key: 'job-123',
    },
    {
      id: 'qa_reusable',
      site: 'all',
      question: 'Are you comfortable with hybrid?',
      control_type: 'text',
      values: ['Yes'],
      scope: 'reusable',
    },
  ];

  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Why do you want to join Acme?', { site: 'naukri', controlType: 'text', jobKey: 'job-999' }),
    null,
  );
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Why do you want to join Acme?', { site: 'naukri', controlType: 'text', jobKey: 'job-123' })?.values[0],
    'Acme is great',
  );
  assert.equal(
    findSavedFormAnswer(savedAnswers, 'Are you comfortable with hybrid?', { site: 'naukri', controlType: 'text', jobKey: 'job-999' })?.values[0],
    'Yes',
  );
});

test('matchesJobFilters and resolveExtendedDeterministicFact enforce excluded_required_skills', () => {
  const filters = { excluded_required_skills: ['appium'] };
  assert.deepEqual(
    matchesJobFilters({ title: 'Senior Appium QA Engineer', bodySnippet: 'Mobile testing' }, filters),
    { allowed: false, reason: 'missing_required_skill:appium' },
  );
  assert.deepEqual(
    matchesJobFilters({ title: 'Senior QA Engineer', bodySnippet: 'Must have Appium and Selenium' }, filters),
    { allowed: false, reason: 'missing_required_skill:appium' },
  );
  assert.equal(
    matchesJobFilters({ title: 'Senior QA Engineer', bodySnippet: 'Playwright required. Appium is good to have.' }, filters).allowed,
    true,
  );

  assert.equal(
    resolveExtendedDeterministicFact('How many years of experience do you have in Appium?', { excluded_skills: ['appium'] }),
    '0',
  );
  assert.equal(
    resolveExtendedDeterministicFact('Years of Appium experience?', { skill_experience_years: { appium: 0 } }),
    '0',
  );
});

test('matchesJobFilters enforces F2F interview exclusion and optional unknown interview mode flagging', () => {
  const f2fFilters = { exclude_f2f_interviews: true };
  assert.deepEqual(
    matchesJobFilters({ title: 'SDET', bodySnippet: 'Face to face interview in Bangalore' }, f2fFilters),
    { allowed: false, reason: 'f2f_interview_excluded' },
  );
  assert.deepEqual(
    matchesJobFilters({ title: 'QA Walk-in Drive', bodySnippet: 'Bring your resume' }, f2fFilters),
    { allowed: false, reason: 'f2f_interview_excluded' },
  );
  assert.equal(
    matchesJobFilters({ title: 'SDET', bodySnippet: 'Virtual interview via Zoom' }, f2fFilters).allowed,
    true,
  );
  // allowed_f2f_cities permits F2F in explicitly allowed cities (e.g. Pune, Nagpur) while rejecting others
  const cityF2fFilters = { exclude_f2f_interviews: true, allowed_f2f_cities: ['Pune', 'Nagpur'] };
  assert.equal(
    matchesJobFilters({ title: 'SDET', location: 'Pune', bodySnippet: 'Face to face interview on Saturday' }, cityF2fFilters).allowed,
    true,
  );
  assert.equal(
    matchesJobFilters({ title: 'SDET', location: 'Nagpur', bodySnippet: 'Walk-in interview drive' }, cityF2fFilters).allowed,
    true,
  );
  assert.deepEqual(
    matchesJobFilters({ title: 'SDET', location: 'Bengaluru', bodySnippet: 'Face to face interview in Bengaluru' }, cityF2fFilters),
    { allowed: false, reason: 'f2f_interview_excluded' },
  );

  assert.deepEqual(
    matchesJobFilters({ title: 'SDET', bodySnippet: 'Playwright automation role' }, { flag_unknown_interview_mode: true }),
    {
      allowed: true,
      reason: null,
      interview_mode: 'unknown',
      needs_review_reason: 'interview_mode_unknown',
    },
  );
  assert.deepEqual(
    matchesJobFilters(
      { title: 'SDET', bodySnippet: 'Playwright automation role' },
      { flag_unknown_interview_mode: true, strict_interview_mode: true },
    ),
    {
      allowed: false,
      reason: 'interview_mode_unknown',
      interview_mode: 'unknown',
      needs_review_reason: 'interview_mode_unknown',
    },
  );
});

test('resolveExtendedOptionSelection derives city-aware relocation and application source deterministically', () => {
  const facts = {
    city: 'Pune',
    country: 'India',
    willing_to_relocate: 'Yes',
    relocation_cities: ['Pune', 'Mumbai', 'Bengaluru', 'Hyderabad', 'Nagpur'],
    highest_degree: "Bachelor's Degree",
    experience_years: 9,
  };
  assert.deepEqual(
    resolveExtendedOptionSelection(
      'This role is based in Bangalore. Which of the following describes you?',
      ['I currently live in Bangalore', 'I am willing to relocate to Bangalore', 'I am not willing to relocate'],
      facts,
    ),
    ['I am willing to relocate to Bangalore'],
  );
  assert.deepEqual(
    resolveExtendedOptionSelection(
      'This role is based in Pune. Which of the following describes you?',
      ['I currently live in Pune', 'I am willing to relocate to Pune', 'I am not willing to relocate'],
      facts,
    ),
    ['I currently live in Pune'],
  );
  assert.deepEqual(
    resolveExtendedOptionSelection(
      'This role is based in Chennai. Which of the following describes you?',
      ['I currently live in Chennai', 'I am willing to relocate to Chennai', 'I am not willing to relocate'],
      facts,
    ),
    ['I am not willing to relocate'],
  );
  assert.deepEqual(
    resolveExtendedOptionSelection(
      'How did you learn about this job?',
      ['Employee Referral', 'Company Career Site', 'LinkedIn', 'Other'],
      facts,
    ),
    ['Company Career Site'],
  );
  assert.equal(
    resolveExtendedDeterministicFact('How did you learn about this job?', facts),
    'Company Career Site',
  );
  assert.equal(
    resolveExtendedDeterministicFact('Employee referral name', facts),
    null,
  );
  assert.deepEqual(
    resolveExtendedOptionSelection('Fresher/Experience :', ['Fresher', 'Experienced'], facts),
    ['Experienced'],
  );
});
