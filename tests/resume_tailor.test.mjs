import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  extractJobDescription,
  extractKeywords,
  loadBaseResumeProfile,
  prepareTailoredResumeForJob,
  renderResumePdfBuffer,
  sanitizeJobKeyForFilename,
  tailorResumeProfile,
} from '../autoapply/resume_tailor.mjs';

const SAMPLE_BASE_PROFILE = {
  header: {
    name: 'Avery Synthetic',
    headline: 'Senior QA & Automation Engineer',
    email: 'avery.synthetic@example.invalid',
    phone: '+91-90000-00000',
    location: 'Bengaluru, India',
    links: ['https://linkedin.example.invalid/in/avery'],
  },
  summary: 'Quality engineer specializing in Playwright, API testing, and CI/CD test automation.',
  skills: [
    { category: 'Automation', items: ['Selenium', 'Playwright', 'TypeScript', 'Java'] },
    { category: 'API & CI', items: ['Postman', 'GitHub Actions', 'Jenkins', 'SQL'] },
  ],
  experience: [
    {
      title: 'Senior QA Engineer',
      company: 'Acme Synthetic Corp',
      location: 'Bengaluru',
      dates: '2022 - Present',
      bullets: [
        'Maintained legacy Selenium regression suites for internal billing portal.',
        'Built Playwright end-to-end test framework in TypeScript reducing flaky runs by 45%.',
        'Automated GitHub Actions CI pipelines for nightly API and UI smoke tests.',
      ],
    },
  ],
  leadership_and_recognition: ['Mentored 4 junior QA engineers on Playwright best practices.'],
  education: [
    { degree: 'B.Tech Computer Science', institution: 'Synthetic Institute of Technology', dates: '2019' },
  ],
  certifications: ['AWS Certified Cloud Practitioner'],
};

test('tailorResumeProfile prioritizes JD-matched skills and bullets without fabricating unverified claims', () => {
  const jd = 'We are hiring a Staff SDET with deep expertise in Playwright, TypeScript, GitHub Actions, Rust, and Kubernetes.';
  const { tailored, metadata } = tailorResumeProfile(SAMPLE_BASE_PROFILE, jd, { jobTitle: 'Staff SDET' });

  // Verified Playwright & TypeScript skills should be ranked before Selenium & Java
  assert.equal(tailored.skills[0].items[0], 'Playwright');
  assert.equal(tailored.skills[0].items[1], 'TypeScript');

  // GitHub Actions should be ranked first in API & CI
  assert.equal(tailored.skills[1].items[0], 'GitHub Actions');

  // Playwright & GitHub Actions bullets should be ranked before Selenium bullet
  assert.match(tailored.experience[0].bullets[0], /Playwright/i);
  assert.match(tailored.experience[0].bullets[1], /GitHub Actions/i);
  assert.match(tailored.experience[0].bullets[2], /Selenium/i);

  // Zero fabrication: Rust & Kubernetes must NEVER appear in tailored output
  const serialized = JSON.stringify(tailored).toLowerCase();
  assert.equal(serialized.includes('rust'), false);
  assert.equal(serialized.includes('kubernetes'), false);

  assert.ok(metadata.jd_keywords_matched.includes('playwright'));
  assert.ok(metadata.jd_keywords_matched.includes('typescript'));
});

test('renderResumePdfBuffer produces valid ATS-parseable PDF 1.4 buffer', () => {
  const { tailored } = tailorResumeProfile(
    SAMPLE_BASE_PROFILE,
    'Looking for Playwright TypeScript engineer',
  );
  const buf = renderResumePdfBuffer(tailored);
  const text = buf.toString('utf8');

  assert.ok(buf.subarray(0, 5).equals(Buffer.from('%PDF-')));
  assert.ok(text.includes('%%EOF'));
  assert.ok(text.includes('/BaseFont /Helvetica'));
  assert.ok(text.includes('/BaseFont /Helvetica-Bold'));
  assert.ok(text.includes('Avery Synthetic'));
  assert.ok(text.includes('Playwright'));
});

test('loadBaseResumeProfile resolves resumes/base_resume/*.json and ledger.candidate_facts fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tailor-profile-'));
  try {
    const baseDir = join(dir, 'resumes', 'base_resume');
    mkdirSync(baseDir, { recursive: true });
    const profilePath = join(baseDir, 'avery_base_resume.json');
    writeFileSync(profilePath, JSON.stringify(SAMPLE_BASE_PROFILE), 'utf8');

    const loaded = loadBaseResumeProfile({ pilotDir: dir });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.source, 'pilot_base_resume_dir');
    assert.equal(loaded.profile.header.name, 'Avery Synthetic');

    // Fallback to ledger.candidate_facts when no JSON file exists
    const dir2 = mkdtempSync(join(tmpdir(), 'tailor-facts-'));
    try {
      const fromFacts = loadBaseResumeProfile({
        pilotDir: dir2,
        ledger: {
          candidate: 'Avery Synthetic',
          email: 'avery@example.invalid',
          candidate_facts: {
            skills: ['Playwright', 'Node.js'],
            experience: [{ title: 'QA', company: 'Beta', bullets: ['Wrote Playwright tests'] }],
          },
        },
      });
      assert.equal(fromFacts.ok, true);
      assert.equal(fromFacts.source, 'ledger.candidate_facts');
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareTailoredResumeForJob writes private PDF into <pilotDir>/tailored_resumes/<job_key>.pdf with PII-free metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tailor-e2e-'));
  try {
    const baseDir = join(dir, 'resumes', 'base_resume');
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(baseDir, 'avery_base_resume.json'), JSON.stringify(SAMPLE_BASE_PROFILE), 'utf8');

    const basePdf = Buffer.from('%PDF-1.4\n%base\n%%EOF\n');
    const baseResume = {
      path: join(dir, 'resumes', 'base.pdf'),
      buffer: basePdf,
      sha256: createHash('sha256').update(basePdf).digest('hex'),
    };

    const mockPage = {
      async evaluate() {
        return {
          selector: '#job_description',
          text: 'Seeking a Senior QA Automation Engineer with strong Playwright, TypeScript, and GitHub Actions experience to scale end-to-end testing.',
        };
      },
    };

    const result = await prepareTailoredResumeForJob({
      page: mockPage,
      site: 'greenhouse',
      jobKey: 'greenhouse:123456',
      jobTitle: 'Senior QA Automation Engineer',
      ledgerPath: join(dir, 'pilot-ledger.json'),
      ledger: { candidate: 'Avery Synthetic', email: 'avery.synthetic@example.invalid' },
      command: { pilotDir: dir },
      baseResume,
    });

    assert.equal(result.tailored_resume.status, 'generated');
    assert.equal(result.tailored_resume.used_tailored, true);
    assert.equal(result.tailored_resume.file_name, 'greenhouse_123456.pdf');
    assert.ok(existsSync(result.resume.path));
    assert.ok(result.resume.path.endsWith(join('tailored_resumes', 'greenhouse_123456.pdf')));
    assert.equal(result.resume.sha256, result.tailored_resume.sha256);
    assert.notEqual(result.resume.sha256, baseResume.sha256);

    // Permissions check (0o700 dir, 0o600 file)
    const dirMode = statSync(join(dir, 'tailored_resumes')).mode & 0o777;
    const fileMode = statSync(result.resume.path).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    // Zero PII in tailored_resume metadata
    const metaJson = JSON.stringify(result.tailored_resume);
    assert.equal(metaJson.includes('avery.synthetic@example.invalid'), false);
    assert.equal(metaJson.includes('+91-90000-00000'), false);
    assert.equal(metaJson.includes('Avery Synthetic'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareTailoredResumeForJob falls back cleanly to baseResume when profile or JD is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tailor-fallback-'));
  try {
    const basePdf = Buffer.from('%PDF-1.4\n%base\n%%EOF\n');
    const baseResume = {
      path: join(dir, 'base.pdf'),
      buffer: basePdf,
      sha256: createHash('sha256').update(basePdf).digest('hex'),
    };

    // 1. Missing profile
    const missingProfile = await prepareTailoredResumeForJob({
      page: null,
      site: 'lever',
      jobKey: 'lever:abc',
      command: { pilotDir: dir },
      baseResume,
    });
    assert.equal(missingProfile.tailored_resume.status, 'fallback');
    assert.equal(missingProfile.tailored_resume.used_tailored, false);
    assert.equal(missingProfile.tailored_resume.fallback_reason, 'missing_base_resume_profile');
    assert.equal(missingProfile.resume.sha256, baseResume.sha256);

    // 2. Disabled via flag
    const disabled = await prepareTailoredResumeForJob({
      page: null,
      site: 'lever',
      jobKey: 'lever:abc',
      command: { pilotDir: dir, tailorResume: false },
      baseResume,
    });
    assert.equal(disabled.tailored_resume.status, 'disabled');
    assert.equal(disabled.resume.sha256, baseResume.sha256);

    // 3. JD too short
    const jdMissing = await prepareTailoredResumeForJob({
      page: { async evaluate() { return { selector: 'body', text: 'Apply now' }; } },
      site: 'naukri',
      jobKey: 'naukri:999',
      command: { pilotDir: dir, resumeProfile: SAMPLE_BASE_PROFILE },
      baseResume,
    });
    assert.equal(jdMissing.tailored_resume.status, 'fallback');
    assert.equal(jdMissing.tailored_resume.fallback_reason, 'jd_text_too_short');
    assert.equal(jdMissing.resume.sha256, baseResume.sha256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractKeywords and sanitizeJobKeyForFilename handle edge cases cleanly', () => {
  const kw = extractKeywords('Node.js TypeScript C++ SQL 2026 and the');
  assert.ok(kw.has('node.js'));
  assert.ok(kw.has('typescript'));
  assert.ok(kw.has('c++'));
  assert.equal(kw.has('and'), false);
  assert.equal(kw.has('2026'), false);

  assert.equal(sanitizeJobKeyForFilename('greenhouse:boards/123?foo=bar'), 'greenhouse_boards_123_foo_bar');
});

test('extractJobDescription prioritizes command.jobDescription over DOM evaluation', async () => {
  const res = await extractJobDescription(null, {
    site: 'ashby',
    command: {
      jobDescription: 'Senior SDET role requiring Playwright, TypeScript, API automation, and CI/CD pipelines across distributed microservices.',
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.source, 'command_or_queue');
  assert.match(res.text, /Playwright/);
});

test('tailorResumeProfile preserves header.linkedin, role.domain, education.location and filters excluded_claims/excludedSkills', () => {
  const richProfile = {
    header: {
      name: 'Jordan Synthetic',
      headline: 'Staff QA Engineer',
      email: 'jordan@example.invalid',
      phone: '+91-90000-00001',
      location: 'Pune, India',
      linkedin: 'https://linkedin.example.invalid/in/jordan-qa',
    },
    summary: 'Quality architect specializing in Playwright, API automation, and CI/CD.',
    skills: [
      { category: 'Automation', items: ['Playwright', 'Appium', 'Selenium', 'TypeScript'] },
      { category: 'Testing', items: ['API Testing', 'Mobile Testing', 'SQL'] },
    ],
    experience: [
      {
        title: 'Lead QA Engineer',
        company: 'FinTech Synthetic',
        domain: 'Payments & Core Banking',
        location: 'Pune',
        dates: '2021 - Present',
        bullets: [
          'Built Playwright and TypeScript E2E suite covering 180 payment workflows.',
          'Led API contract testing across 24 microservices.',
        ],
      },
    ],
    education: [
      {
        degree: 'B.E. Computer Engineering',
        institution: 'Synthetic University',
        location: 'Pune, India',
        dates: '2018',
      },
    ],
    excluded_claims: ['Appium', 'Mobile Testing'],
  };

  const { tailored } = tailorResumeProfile(richProfile, 'Playwright TypeScript SQL API', {
    excludedSkills: ['Selenium'],
  });

  assert.deepEqual(tailored.links, ['https://linkedin.example.invalid/in/jordan-qa']);
  assert.equal(tailored.experience[0].domain, 'Payments & Core Banking');
  assert.equal(tailored.education[0].location, 'Pune, India');

  const allSkills = tailored.skills.flatMap(g => g.items);
  assert.equal(allSkills.includes('Appium'), false);
  assert.equal(allSkills.includes('Mobile Testing'), false);
  assert.equal(allSkills.includes('Selenium'), false);
  assert.ok(allSkills.includes('Playwright'));

  const pdfText = renderResumePdfBuffer(tailored).toString('utf8');
  assert.ok(pdfText.includes('linkedin.example.invalid/in/jordan-qa'));
  assert.ok(pdfText.includes('Payments & Core Banking'));
  assert.ok(pdfText.includes('Pune, India'));
});

test('renderResumePdfBuffer fits a full-length 6-section synthetic profile onto 1 page', () => {
  const fullProfile = {
    header: {
      name: 'Taylor Fullpage',
      headline: 'Senior Software Development Engineer in Test',
      email: 'taylor@example.invalid',
      phone: '+91-90000-00002',
      location: 'Bengaluru, India',
      linkedin: 'https://linkedin.example.invalid/in/taylor-fullpage',
    },
    summary: '6+ years of experience building scalable UI and API test automation frameworks in Playwright, Java, TypeScript, and CI/CD pipelines for enterprise SaaS and fintech platforms.',
    skills: [
      { category: 'Test Automation', items: ['Playwright', 'Selenium', 'TypeScript', 'Java', 'TestNG', 'Cucumber'] },
      { category: 'API & Performance', items: ['Postman', 'REST APIs', 'JMeter', 'GraphQL', 'JSON Schema'] },
      { category: 'CI/CD & Tooling', items: ['GitHub Actions', 'Jenkins', 'Docker', 'Git', 'Jira', 'SQL'] },
    ],
    experience: [
      {
        title: 'Senior QA Engineer',
        company: 'Enterprise Synthetic Systems',
        domain: 'Cloud FinTech',
        location: 'Bengaluru',
        dates: '2022 - Present',
        bullets: [
          'Architected Playwright TypeScript E2E framework across 45+ critical checkout and billing journeys, cutting regression time by 60%.',
          'Integrated automated API and UI smoke gates into GitHub Actions CI/CD, catching 95% of regressions pre-merge.',
          'Designed data-driven SQL validation scripts and JMeter load profiles for peak-traffic settlement pipelines.',
          'Mentored 5 QA engineers through code reviews, flakiness triage, and deterministic selector standards.',
        ],
      },
      {
        title: 'QA Engineer',
        company: 'Digital Commerce Synthetic',
        domain: 'E-Commerce',
        location: 'Bengaluru',
        dates: '2019 - 2022',
        bullets: [
          'Built Selenium Java + TestNG regression suites covering order management, refunds, and inventory sync.',
          'Automated 120+ REST API endpoints in Postman/Newman with environment-isolated test data.',
          'Partnered with product and backend teams to reduce production escaped defects by 40% year-over-year.',
        ],
      },
    ],
    leadership_and_recognition: [
      'Spot Award (2024) for zero-downtime migration of 300+ legacy tests to Playwright.',
      'Led weekly QA Guild sessions on deterministic testing and CI observability.',
    ],
    certifications: [
      'Playwright & Modern Web Testing Specialization',
      'SQL for Data Engineering & QA Validation',
    ],
    education: [
      { degree: 'B.Tech in Computer Science', institution: 'Synthetic Institute of Technology', location: 'Pune, India', dates: '2015 - 2019' },
    ],
  };

  const { tailored } = tailorResumeProfile(fullProfile, 'Playwright TypeScript GitHub Actions SQL API');
  const pdfText = renderResumePdfBuffer(tailored).toString('utf8');
  assert.match(pdfText, /\/Type \/Pages \/Kids \[5 0 R\] \/Count 1/);
});
