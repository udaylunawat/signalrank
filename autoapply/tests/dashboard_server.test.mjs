import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { assertLoopbackHost, startDashboardServer } from '../autoapply/dashboard_server.mjs';
import { createHandoverRequester, parsePilotArgs, validateDashboardUrl } from '../scripts/playwright_pilot.mjs';

function createSyntheticPilotDir() {
  const dir = mkdtempSync(join(tmpdir(), 'autoapply-dashboard-test-'));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const ledger = {
    candidate: 'Alex Rivera',
    email: 'alex.rivera.synthetic@example.test',
    candidate_facts: {
      city: 'Bengaluru',
      preferred_locations: ['Bengaluru', 'Pune'],
      relocation_cities: ['Hyderabad'],
      willing_to_relocate: 'Yes',
      work_mode: 'Hybrid',
      shift_flexible: 'Yes',
      current_ctc_lpa: 18,
      fixed_ctc_lpa: 16,
      variable_ctc_lpa: 2,
      expected_ctc_lpa: 24,
      ctc_negotiable: 'Yes',
      notice_days: 30,
      notice_period_label: '30 days',
      employment_status: 'Employed',
      serving_notice: 'No',
      notice_end_date: '2026-12-31',
      notice_negotiable: 'Yes',
      experience_years: 5,
      relevant_experience_years: 4.5,
      skill_experience_years: {
        Playwright: 4,
        TypeScript: 5,
      },
      college: 'Synthetic Institute of Technology',
      linkedin_url: 'https://example.test/in/alex-rivera',
    },
    cutshort_preferences: {
      intro_message: 'Synthetic QA automation engineer interested in SDET roles.',
      achievements: 'Built deterministic Playwright test suites.',
    },
    saved_form_answers: [
      {
        id: 'qa-seed-1',
        question: 'Are you comfortable with hybrid work?',
        normalized_question: 'are comfortable with hybrid work',
        answer: 'Yes',
        values: ['Yes'],
        site: 'naukri',
        control_type: 'radio',
        source: 'manual',
        use_count: 2,
        updated_at: '2026-12-03T10:00:00.000Z',
      },
    ],
    playwright_batch: {
      id: 'batch-synthetic-1',
      limits: { hirist: 1, naukri: 1, cutshort: 1, instahyre: 0 },
      deferred: ['instahyre'],
      authorization: 'Synthetic test batch',
      updated_at: '2026-12-03T10:00:00.000Z',
    },
    playwright_attempts: [
      {
        id: 'att-synth-1',
        batch_id: 'batch-synthetic-1',
        site: 'hirist',
        key: 'hirist:900001',
        status: 'submitted',
        created_at: '2026-12-03T10:05:00.000Z',
        updated_at: '2026-12-03T10:06:00.000Z',
      },
      {
        id: 'att-synth-2',
        batch_id: 'batch-synthetic-1',
        site: 'naukri',
        key: 'naukri:900002',
        status: 'unconfirmed',
        created_at: '2026-12-03T10:07:00.000Z',
        updated_at: '2026-12-03T10:08:00.000Z',
      },
    ],
    sites: {
      hirist: {
        uploaded_resume_sha256: 'a'.repeat(64),
        uploaded_resume_name: 'synthetic-resume.pdf',
        status: 'submitted',
        submissions: 1,
      },
      naukri: {
        uploaded_resume_sha256: 'b'.repeat(64),
        uploaded_resume_name: 'synthetic-resume.pdf',
        status: 'unconfirmed',
        submissions: 0,
      },
    },
    reconciliations: [],
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath };
}

test('assertLoopbackHost and validateDashboardUrl reject non-loopback hosts', async () => {
  assert.equal(assertLoopbackHost('127.0.0.1'), '127.0.0.1');
  assert.equal(assertLoopbackHost('localhost'), 'localhost');
  assert.equal(assertLoopbackHost('::1'), '::1');
  assert.throws(() => assertLoopbackHost('0.0.0.0'), /loopback/i);

  await assert.rejects(
    () => startDashboardServer({ pilotDir: tmpdir(), host: '0.0.0.0', port: 0 }),
    /loopback/i,
  );

  assert.equal(validateDashboardUrl('http://127.0.0.1:4317/'), 'http://127.0.0.1:4317');
  assert.equal(validateDashboardUrl('http://localhost:4317'), 'http://localhost:4317');
  assert.throws(() => validateDashboardUrl('http://0.0.0.0:4317'), /loopback/i);
  assert.throws(() => validateDashboardUrl('https://127.0.0.1:4317'), /loopback/i);

  const parsed = parsePilotArgs([
    '--pilot-dir',
    'private/synth',
    '--attach-existing',
    '--dashboard-url',
    'http://127.0.0.1:4317',
  ], {});
  assert.equal(parsed.dashboardUrl, 'http://127.0.0.1:4317');
});

test('dashboard API handles /api/state, /api/preferences, /api/saved-answers CRUD, and handovers', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  try {
    // 1. /api/state
    const stateRes = await fetch(`${srv.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.candidate, 'Alex Rivera');
    assert.equal(state.candidate_facts.fixed_ctc_lpa, 16);
    assert.equal(state.candidate_facts.variable_ctc_lpa, 2);
    assert.equal(state.saved_form_answers.length, 1);

    // 2. /api/preferences
    const prefRes = await fetch(`${srv.url}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        candidate: 'Jordan Taylor',
        candidateFacts: {
          fixed_ctc_lpa: 20,
          variable_ctc_lpa: 3,
          notice_days: 15,
          notice_period_label: '15 days',
          preferred_locations: ['Bengaluru', 'Remote'],
          skill_experience_years: { Playwright: 5, NodeJS: 4 },
        },
        cutshortPreferences: {
          achievements: 'Led synthetic QA platform.',
          intro_message: 'Updated synthetic intro message.',
        },
      }),
    });
    assert.equal(prefRes.status, 200);

    const stateAfterPrefs = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(stateAfterPrefs.cutshort_preferences.achievements, 'Led synthetic QA platform.');
    assert.equal(stateAfterPrefs.cutshort_preferences.intro_message, 'Updated synthetic intro message.');

    const persisted = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(persisted.candidate, 'Jordan Taylor');
    assert.equal(persisted.candidate_facts.fixed_ctc_lpa, 20);
    assert.equal(persisted.candidate_facts.variable_ctc_lpa, 3);
    assert.equal(persisted.candidate_facts.notice_days, 15);
    assert.deepEqual(persisted.candidate_facts.preferred_locations, ['Bengaluru', 'Remote']);
    assert.equal(persisted.candidate_facts.skill_experience_years.NodeJS, 4);

    // 3. /api/saved-answers CRUD
    const createQaRes = await fetch(`${srv.url}/api/saved-answers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'Can you join within 15 days?',
        answer: 'Yes',
        site: 'hirist',
        source: 'dashboard_ui',
      }),
    });
    assert.equal(createQaRes.status, 201);
    const createdQa = await createQaRes.json();
    const qaId = createdQa.entry.id;
    assert.ok(qaId);

    const updateQaRes = await fetch(`${srv.url}/api/saved-answers/${encodeURIComponent(qaId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'Can you join within 15 days?',
        answer: 'Immediately',
        site: 'hirist',
      }),
    });
    assert.equal(updateQaRes.status, 200);
    const updatedQa = await updateQaRes.json();
    assert.equal(updatedQa.entry.answer, 'Immediately');

    const delQaRes = await fetch(`${srv.url}/api/saved-answers/${encodeURIComponent(qaId)}`, {
      method: 'DELETE',
    });
    assert.equal(delQaRes.status, 200);

    // 4. /api/handover -> wait -> resolve (CAPTCHA resume)
    const capCreate = await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'captcha',
        site: 'naukri',
        observedUrl: 'https://www.naukri.com/captcha-gate',
        instructions: 'Complete CAPTCHA in Chrome and click Resume.',
      }),
    });
    assert.equal(capCreate.status, 201);
    const { token: capToken } = await capCreate.json();

    const waitPromise = fetch(`${srv.url}/api/handover/${encodeURIComponent(capToken)}/wait?timeoutMs=5000`)
      .then((r) => r.json());
    const resolveCap = await fetch(`${srv.url}/api/handover/${encodeURIComponent(capToken)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume', source: 'dashboard_ui' }),
    });
    assert.equal(resolveCap.status, 200);
    const waitResult = await waitPromise;
    assert.equal(waitResult.resolved, true);
    assert.equal(waitResult.reply.action, 'resume');
    assert.equal(waitResult.reply.abort, false);

    // 5. /api/handover -> form_question with auto-save to Q&A bank
    const qCreate = await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'form_question',
        site: 'cutshort',
        questionText: 'Years of experience with GraphQL?',
        controlType: 'text',
      }),
    });
    assert.equal(qCreate.status, 201);
    const { token: qToken } = await qCreate.json();

    const qResolve = await fetch(`${srv.url}/api/handover/${encodeURIComponent(qToken)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'answer',
        value: '3 years',
        saveAnswer: true,
        source: 'dashboard_ui',
      }),
    });
    assert.equal(qResolve.status, 200);

    const afterState = await (await fetch(`${srv.url}/api/state`)).json();
    assert.ok(
      afterState.saved_form_answers.some(
        (entry) => entry.question === 'Years of experience with GraphQL?' && entry.answer === '3 years',
      ),
    );
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createHandoverRequester bridges to dashboard server and resolves via dashboard', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  try {
    const announced = [];
    const requester = createHandoverRequester(5000, {
      announce: (msg) => announced.push(msg),
      dashboardUrl: srv.url,
    });
    const pending = requester({
      kind: 'otp',
      site: 'naukri',
      instructions: 'Enter OTP in Chrome.',
    });

    // Wait briefly for POST /api/handover to register
    let pendingList = [];
    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(`${srv.url}/api/handovers`);
      const body = await res.json();
      if (body.pending.length > 0) {
        pendingList = body.pending;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(pendingList.length, 1);
    const token = pendingList[0].token;

    await fetch(`${srv.url}/api/handover/${encodeURIComponent(token)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume', source: 'dashboard_ui' }),
    });

    const reply = await pending;
    assert.equal(reply.action, 'resume');
    assert.equal(reply.abort, false);
    assert.equal(announced.length, 1);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('headless Playwright browser test renders all 4 tabs, edits prefs & Q&A, resolves CAPTCHA, and captures 1440x900 screenshots', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const screenshotDir = process.env.DASHBOARD_SCREENSHOT_DIR || dir;
  const screenshot1 = join(screenshotDir, 'dashboard-overview.png');
  const screenshot2 = join(screenshotDir, 'dashboard-preferences.png');
  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  let browser = null;
  try {
    browser = await chromium.launch(browserOptions({ headless: true }));
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });
    page.on('pageerror', (err) => {
      errors.push(`pageerror: ${err.message}`);
    });

    await page.goto(srv.url, { waitUntil: 'networkidle' });
    await page.waitForSelector('#kpiConfirmed');
    assert.equal(await page.textContent('#kpiBatch'), 'batch-synthetic-1');

    // Create a live CAPTCHA handover so the Overview badge & Inbox both reflect it
    await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'captcha',
        site: 'naukri',
        observedUrl: 'https://www.naukri.com/captcha-verify',
        instructions: 'Complete this manually in Chrome, then click Resume.',
      }),
    });
    await page.waitForFunction(() => document.getElementById('inboxBadge')?.textContent === '1');

    // Screenshot 1: Overview (1440x900)
    await page.screenshot({ path: screenshot1, fullPage: false });
    assert.ok(existsSync(screenshot1));

    // Switch to Assistance Inbox and resolve CAPTCHA via UI
    await page.click('button.nav-btn[data-view="inbox"]');
    await page.waitForSelector('.handover-card');
    await page.click('.handover-card button.btn-primary');
    await page.waitForFunction(() => document.getElementById('inboxBadge')?.textContent === '0');

    // Switch to Candidate Preferences, edit Fixed CTC, save, and capture Screenshot 2
    await page.click('button.nav-btn[data-view="preferences"]');
    await page.waitForSelector('#prefFixedCtc');
    await page.fill('#prefFixedCtc', '19');
    await page.click('#savePrefsTopBtn');
    await page.waitForFunction(() => document.getElementById('toast')?.classList.contains('show'));
    await page.screenshot({ path: screenshot2, fullPage: false });
    assert.ok(existsSync(screenshot2));

    // Switch to Saved Q&A Bank and add a Q&A item via UI
    await page.click('button.nav-btn[data-view="qa"]');
    await page.fill('#qaQuestionInput', 'Preferred shift timing?');
    await page.fill('#qaAnswerInput', 'Day shift');
    await page.selectOption('#qaSiteInput', 'naukri');
    await page.click('#addQaForm button[type="submit"]');
    await page.waitForFunction(() =>
      document.getElementById('qaTableBody')?.textContent?.includes('Preferred shift timing?'),
    );

    const updatedLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(updatedLedger.candidate_facts.fixed_ctc_lpa, 19);
    assert.ok(
      updatedLedger.saved_form_answers.some((q) => q.question === 'Preferred shift timing?'),
    );
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close().catch(() => null);
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
