import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { assertLoopbackHost, createHandoverStore, startDashboardServer } from '../autoapply/dashboard_server.mjs';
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
    openrouter_fact_map_cache: [
      {
        id: 'or-map-1',
        question_sample: 'What is your current fixed annual salary (LPA)?',
        normalized_question: 'what is your current fixed annual salary lpa',
        aliases: ['Total fixed CTC in LPA', 'Current fixed salary'],
        site: 'naukri',
        purpose: 'facts',
        control_type: 'text',
        fact_id: 'fixed_ctc_lpa',
        pinned: false,
        hit_count: 3,
        updated_at: '2026-12-03T10:15:00.000Z',
      },
      {
        id: 'or-map-2',
        question_sample: 'What is your favorite weekend hobby?',
        normalized_question: 'what is your favorite weekend hobby',
        aliases: [],
        site: 'cutshort',
        purpose: 'facts',
        control_type: 'radio',
        options_signature: 'opt:no|yes',
        fact_id: null,
        pinned: false,
        hit_count: 2,
        updated_at: '2026-12-03T10:16:00.000Z',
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
    selector_drift: [
      {
        site: 'naukri',
        control: 'apply_button',
        tier_used: 2,
        fallback_selector: 'button:has-text("Apply")',
        first_seen_at: '2026-12-03T10:09:00.000Z',
        last_seen_at: '2026-12-03T10:09:00.000Z',
      },
    ],
    job_filters: {
      excluded_companies: ['Legacy Corp'],
      excluded_title_keywords: ['Intern', 'Contract'],
      min_salary_lpa: 15,
    },
    rate_profile: 'balanced',
    portal_rate_state: {
      hirist: {
        state: 'closed',
        currentGapMs: 1500,
        consecutive429s: 0,
        counts: { last1m: 1, last1h: 3, last24h: 3 },
      },
      naukri: {
        state: 'backing_off',
        currentGapMs: 3200,
        consecutive429s: 1,
        counts: { last1m: 2, last1h: 12, last24h: 12 },
      },
    },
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

test('dashboard API handles rate-telemetry, control queue, profile export/import, jobFilters, rateProfile, and selector_drift', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  try {
    // 1. Initial state includes selector_drift, job_filters, rate_profile, rate_telemetry
    const initialState = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(initialState.selector_drift.length, 1);
    assert.equal(initialState.selector_drift[0].control, 'apply_button');
    assert.equal(initialState.rate_profile, 'balanced');
    assert.deepEqual(initialState.job_filters.excluded_title_keywords, ['Intern', 'Contract']);
    assert.equal(initialState.rate_telemetry.hirist.counts.last1h, 3);

    // 2. POST /api/rate-telemetry
    const rtRes = await fetch(`${srv.url}/api/rate-telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        portals: {
          cutshort: { current_delay_ms: 1800, hourly_used: 5, hourly_max: 60 },
        },
      }),
    });
    assert.equal(rtRes.status, 200);
    const stateAfterRt = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(stateAfterRt.rate_telemetry.cutshort.current_delay_ms, 1800);

    // 3. POST /api/control + GET /api/control/poll
    const ctrl1 = await fetch(`${srv.url}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause_portal', payload: { site: 'naukri' } }),
    });
    assert.equal(ctrl1.status, 201);
    const ctrl2 = await fetch(`${srv.url}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'auto_reconcile', payload: { attemptId: 'att-synth-2', site: 'naukri' } }),
    });
    assert.equal(ctrl2.status, 201);

    const stateWithCtrl = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(stateWithCtrl.pending_controls.length, 2);

    const poll1 = await (await fetch(`${srv.url}/api/control/poll`)).json();
    assert.equal(poll1.controls.length, 2);
    assert.equal(poll1.controls[0].action, 'pause_portal');
    assert.equal(poll1.controls[1].action, 'auto_reconcile');

    const poll2 = await (await fetch(`${srv.url}/api/control/poll`)).json();
    assert.equal(poll2.controls.length, 0);

    // 4. PUT /api/preferences with jobFilters & rateProfile
    const prefRes = await fetch(`${srv.url}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rateProfile: 'conservative',
        jobFilters: {
          excluded_companies: ['OldCo'],
          excluded_title_keywords: ['Intern', 'PHP'],
          min_salary_lpa: 20,
        },
      }),
    });
    assert.equal(prefRes.status, 200);
    const stateAfterPref = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(stateAfterPref.rate_profile, 'conservative');
    assert.equal(stateAfterPref.job_filters.min_salary_lpa, 20);
    assert.deepEqual(stateAfterPref.job_filters.excluded_companies, ['OldCo']);

    // 5. GET /api/export/profile (sanitized) & POST /api/import/profile
    const exportRes = await fetch(`${srv.url}/api/export/profile`);
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.headers.get('content-disposition') || '', /autoapply-profile-export\.json/);
    const exported = await exportRes.json();
    assert.equal(exported.playwright_attempts, undefined);
    assert.equal(exported.reconciliations, undefined);
    assert.equal(exported.ledger_path, undefined);
    assert.equal(exported.pilot_dir, undefined);
    assert.equal(exported.rate_profile, 'conservative');
    assert.ok(Array.isArray(exported.saved_form_answers));

    // Import into a second fresh ledger
    const { dir: dir2, ledgerPath: ledgerPath2 } = createSyntheticPilotDir();
    const srv2 = await startDashboardServer({ pilotDir: dir2, ledgerPath: ledgerPath2, port: 0 });
    try {
      const importRes = await fetch(`${srv2.url}/api/import/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(exported),
      });
      assert.equal(importRes.status, 200);
      const importedSummary = await importRes.json();
      assert.equal(importedSummary.ok, true);
      const state2 = await (await fetch(`${srv2.url}/api/state`)).json();
      assert.equal(state2.rate_profile, 'conservative');
      assert.equal(state2.job_filters.min_salary_lpa, 20);
    } finally {
      await srv2.close();
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenRouter cache API routes expose stats, update/pin, delete, and clear unpinned', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  try {
    const stateRes = await fetch(`${srv.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.openrouter_fact_map_cache.length, 2);
    assert.deepEqual(state.openrouter_cache_stats, {
      total: 2,
      positive: 1,
      negative: 1,
      pinned: 0,
      total_hits_saved: 5,
    });

    const putRes = await fetch(`${srv.url}/api/openrouter-cache/or-map-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ factId: 'expected_ctc_lpa', pinned: true }),
    });
    assert.equal(putRes.status, 200);
    const putData = await putRes.json();
    assert.equal(putData.ok, true);
    assert.equal(putData.entry.fact_id, 'expected_ctc_lpa');
    assert.equal(putData.entry.pinned, true);

    // Verify PUT omitting `pinned` auto-pins and preserves `options_signature`
    const putRadioRes = await fetch(`${srv.url}/api/openrouter-cache/or-map-2`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ factId: 'willing_to_relocate' }),
    });
    assert.equal(putRadioRes.status, 200);
    const putRadioData = await putRadioRes.json();
    assert.equal(putRadioData.ok, true);
    assert.equal(putRadioData.entry.fact_id, 'willing_to_relocate');
    assert.equal(putRadioData.entry.pinned, true);
    assert.equal(putRadioData.entry.options_signature, 'opt:no|yes');

    // Unpin or-map-2 so Clear Unpinned drops it while keeping pinned or-map-1
    const unpinRes = await fetch(`${srv.url}/api/openrouter-cache/or-map-2`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ factId: null, pinned: false }),
    });
    assert.equal(unpinRes.status, 200);
    const unpinData = await unpinRes.json();
    assert.equal(unpinData.entry.pinned, false);
    assert.equal(unpinData.entry.options_signature, 'opt:no|yes');

    const clearRes = await fetch(`${srv.url}/api/openrouter-cache/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preservePinned: true }),
    });
    assert.equal(clearRes.status, 200);
    const clearData = await clearRes.json();
    assert.equal(clearData.ok, true);

    const afterClear = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(afterClear.openrouter_fact_map_cache.length, 1);
    assert.equal(afterClear.openrouter_fact_map_cache[0].id, 'or-map-1');
    assert.equal(afterClear.openrouter_cache_stats.pinned, 1);

    const delRes = await fetch(`${srv.url}/api/openrouter-cache/or-map-1`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const delData = await delRes.json();
    assert.equal(delData.ok, true);

    const afterDel = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(afterDel.openrouter_fact_map_cache.length, 0);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('headless Playwright browser test renders all 4 tabs, edits prefs & Q&A, resolves CAPTCHA, and captures 1440x900 screenshots', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const screenshotDir = process.env.DASHBOARD_SCREENSHOT_DIR || dir;
  const screenshot1 = join(screenshotDir, 'dashboard-overview-v2.png');
  const screenshot2 = join(screenshotDir, 'dashboard-preferences-v2.png');
  const screenshot3 = join(screenshotDir, 'dashboard-qa-cache.png');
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

    // Verify QOL.2/QOL.3 Portal Health/Budget strip & Selector Drift card & QOL.4 Auto-Reconcile button
    await page.waitForSelector('.portal-card .budget-bar');
    const naukriCardText = await page.textContent('.portal-card[data-site="naukri"]');
    assert.ok(naukriCardText.includes('Backing Off'));
    assert.ok(naukriCardText.includes('3.2s gap'));
    assert.ok(naukriCardText.includes('12 / 60/hr'));
    const driftVisible = await page.isVisible('#selectorDriftCard');
    assert.equal(driftVisible, true);
    const driftText = await page.textContent('#selectorDriftTableBody');
    assert.ok(driftText.includes('apply_button'));
    assert.ok(driftText.includes('button:has-text("Apply")'));
    assert.ok(driftText.includes('2026-12-03 10:09:00'));
    await page.waitForSelector('.btn-auto-reconcile');
    await page.click('.btn-auto-reconcile');
    await page.waitForFunction(() => document.getElementById('toast')?.classList.contains('show'));
    const polled = await (await fetch(`${srv.url}/api/control/poll`)).json();
    assert.equal(polled.controls.some((c) => c.action === 'auto_reconcile'), true);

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

    // Switch to Candidate Preferences, verify Job Filters & Export button, edit Fixed CTC & Rate Profile, save, and capture Screenshot 2
    await page.click('button.nav-btn[data-view="preferences"]');
    await page.waitForSelector('#prefFixedCtc');
    await page.waitForSelector('#jobFiltersCard');
    await page.waitForSelector('#exportProfileBtn');
    await page.fill('#prefFixedCtc', '19');
    await page.selectOption('#prefRateProfile', 'conservative');
    await page.fill('#prefMinSalaryLpa', '18');
    await page.click('#savePrefsTopBtn');
    await page.waitForFunction(() => document.getElementById('toast')?.classList.contains('show'));
    await page.screenshot({ path: screenshot2, fullPage: false });
    assert.ok(existsSync(screenshot2));

    // Switch to Saved Q&A Bank, add a Q&A item, and verify Learned OpenRouter Fact Mappings
    await page.click('button.nav-btn[data-view="qa"]');
    await page.fill('#qaQuestionInput', 'Preferred shift timing?');
    await page.fill('#qaAnswerInput', 'Day shift');
    await page.selectOption('#qaSiteInput', 'naukri');
    await page.click('#addQaForm button[type="submit"]');
    await page.waitForFunction(() =>
      document.getElementById('qaTableBody')?.textContent?.includes('Preferred shift timing?'),
    );

    await page.waitForSelector('#openrouterCacheCard');
    await page.waitForFunction(() =>
      document.getElementById('openrouterCacheTableBody')?.textContent?.includes('Live: 19'),
    );
    const cacheTextBefore = await page.textContent('#openrouterCacheTableBody');
    assert.ok(cacheTextBefore.includes('Live: 19'));
    assert.ok(cacheTextBefore.includes('Unmapped (negative cache)'));
    assert.ok(cacheTextBefore.includes('+2 aliases'));

    // Toggle Pin on or-map-1, verify Pinned pill, and capture Screenshot 3
    await page.click('tr[data-cache-id="or-map-1"] .openrouter-pin-btn');
    await page.waitForFunction(() =>
      document.querySelector('tr[data-cache-id="or-map-1"]')?.textContent?.includes('Pinned'),
    );
    await page.locator('#openrouterCacheCard').scrollIntoViewIfNeeded();
    await page.screenshot({ path: screenshot3, fullPage: false });
    assert.ok(existsSync(screenshot3));

    // Click Clear Unpinned and verify pinned entry remains while unpinned entry is removed
    await page.click('#clearUnpinnedCacheBtn');
    await page.waitForFunction(() =>
      !document.querySelector('tr[data-cache-id="or-map-2"]'),
    );
    assert.ok(await page.isVisible('tr[data-cache-id="or-map-1"]'));

    const updatedLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(updatedLedger.candidate_facts.fixed_ctc_lpa, 19);
    assert.equal(updatedLedger.rate_profile, 'conservative');
    assert.equal(updatedLedger.job_filters.min_salary_lpa, 18);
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

test('P0-8 & P1-30: dashboard enforces Host, Origin, Sec-Fetch-Site, Content-Type, and security headers', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  try {
    // 1. Security headers on / and /api/state
    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    const htmlCsp = htmlRes.headers.get('content-security-policy') || '';
    assert.match(htmlCsp, /frame-ancestors 'none'/);
    assert.match(htmlCsp, /base-uri 'none'/);
    assert.match(htmlCsp, /object-src 'none'/);

    const jsonRes = await fetch(`${srv.url}/api/state`);
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(jsonRes.headers.get('x-content-type-options'), 'nosniff');
    const jsonCsp = jsonRes.headers.get('content-security-policy') || '';
    assert.match(jsonCsp, /frame-ancestors 'none'/);
    assert.match(jsonCsp, /base-uri 'none'/);
    assert.match(jsonCsp, /object-src 'none'/);

    // 2. Non-loopback Host header rejected with 403
    const badHostStatus = await new Promise((resolveStatus, rejectStatus) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: srv.port,
        path: '/api/state',
        method: 'GET',
        headers: { Host: 'evil.example:4317' },
      }, (res) => {
        res.resume();
        resolveStatus(res.statusCode);
      });
      req.on('error', rejectStatus);
      req.end();
    });
    assert.equal(badHostStatus, 403);

    // 3. Cross-origin Origin rejected with 403 on mutating request
    const badOriginRes = await fetch(`${srv.url}/api/control`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ action: 'dry_run' }),
    });
    assert.equal(badOriginRes.status, 403);

    // 4. Cross-site Sec-Fetch-Site rejected with 403
    const badFetchSiteRes = await fetch(`${srv.url}/api/control`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ action: 'dry_run' }),
    });
    assert.equal(badFetchSiteRes.status, 403);

    // 5. text/plain CSRF rejected with 415
    const textPlainRes = await fetch(`${srv.url}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ action: 'dry_run' }),
    });
    assert.equal(textPlainRes.status, 415);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-8: handover /resolve normalizes controlType/site, skips sensitive EEO questions, and never deadlocks on save', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  try {
    // 1. textarea + unknown site -> normalized to text + all
    const h1 = await (await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'form_question',
        site: 'unknown_portal',
        questionText: 'Why do you want to join this team?',
        controlType: 'textarea',
      }),
    })).json();

    const r1 = await fetch(`${srv.url}/api/handover/${encodeURIComponent(h1.token)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'answer', value: 'Strong engineering culture', saveAnswer: true }),
    });
    assert.equal(r1.status, 200);
    const r1Body = await r1.json();
    assert.equal(r1Body.ok, true);
    assert.equal(r1Body.saved_entry.site, 'all');
    assert.equal(r1Body.saved_entry.control_type, 'text');

    // 2. Sensitive EEO question -> resolves without saving
    const h2 = await (await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'form_question',
        site: 'naukri',
        questionText: 'What is your gender identity?',
        controlType: 'radio',
      }),
    })).json();

    const r2 = await fetch(`${srv.url}/api/handover/${encodeURIComponent(h2.token)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'answer', value: 'Decline to state', saveAnswer: true }),
    });
    assert.equal(r2.status, 200);
    const r2Body = await r2.json();
    assert.equal(r2Body.ok, true);
    assert.equal(r2Body.saved_entry, null);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-32: /api/reconcile confines evidencePath inside pilotDir and endpoints allowlist body fields', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  try {
    // 1. /etc/hosts rejected with 400
    const etcRes = await fetch(`${srv.url}/api/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attemptId: 'att-synth-2',
        key: 'naukri:900002',
        statusObserved: 'submitted_observed',
        evidencePath: '/etc/hosts',
      }),
    });
    assert.equal(etcRes.status, 400);

    // 2. Valid evidence inside pilotDir succeeds and ignores forged `now`
    const evidenceFile = join(dir, 'reconcile-evidence.txt');
    writeFileSync(evidenceFile, 'synthetic confirmation');
    const okRes = await fetch(`${srv.url}/api/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attemptId: 'att-synth-2',
        key: 'naukri:900002',
        statusObserved: 'submitted_observed',
        evidencePath: 'reconcile-evidence.txt',
        now: '1999-01-01T00:00:00.000Z',
      }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.notEqual(okBody.reconciliation.recorded_at, '1999-01-01T00:00:00.000Z');

    // 3. /api/saved-answers ignores forged `id` and `now`
    const qaRes = await fetch(`${srv.url}/api/saved-answers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'forged-id-123',
        question: 'Notice period negotiable?',
        answer: 'Yes',
        now: '1999-01-01T00:00:00.000Z',
      }),
    });
    assert.equal(qaRes.status, 201);
    const qaBody = await qaRes.json();
    assert.notEqual(qaBody.entry.id, 'forged-id-123');
    assert.notEqual(qaBody.entry.updated_at, '1999-01-01T00:00:00.000Z');

    // 4. /api/batch/advance ignores forged `now`
    const batchRes = await fetch(`${srv.url}/api/batch/advance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'batch-synthetic-2',
        limits: { hirist: 1, naukri: 1, cutshort: 1, instahyre: 0 },
        authorization: 'Approved test',
        now: '1999-01-01T00:00:00.000Z',
      }),
    });
    assert.equal(batchRes.status, 200);
    const batchBody = await batchRes.json();
    assert.notEqual(batchBody.batch.updated_at, '1999-01-01T00:00:00.000Z');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-34: handover store rejects duplicate tokens with 409, supports DELETE cleanup, and bounds resolved map', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  try {
    const create1 = await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'dup-token-1', kind: 'captcha', site: 'naukri' }),
    });
    assert.equal(create1.status, 201);

    // Duplicate while pending -> 409
    const createDupPending = await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'dup-token-1', kind: 'captcha', site: 'naukri' }),
    });
    assert.equal(createDupPending.status, 409);

    // Resolve and try duplicate again -> 409
    await fetch(`${srv.url}/api/handover/dup-token-1/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });
    const createDupResolved = await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'dup-token-1', kind: 'captcha', site: 'naukri' }),
    });
    assert.equal(createDupResolved.status, 409);

    // DELETE pending handover notifies waiter and removes from pending
    await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'cancel-me-1', kind: 'otp', site: 'hirist' }),
    });
    const waitPromise = fetch(`${srv.url}/api/handover/cancel-me-1/wait?timeoutMs=5000`).then((r) => r.json());
    const delRes = await fetch(`${srv.url}/api/handover/cancel-me-1`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const waitOutcome = await waitPromise;
    assert.equal(waitOutcome.resolved, false);
    assert.equal(waitOutcome.cancelled, true);

    // Bounded resolved map (max 200)
    const store = createHandoverStore();
    for (let i = 0; i < 205; i += 1) {
      store.create({ token: `tok-${i}`, kind: 'captcha', site: 'naukri' });
      store.resolve(`tok-${i}`, { action: 'resume' });
    }
    // tok-0 should have been evicted so wait returns null, while tok-204 is still resolved
    assert.equal(await store.wait('tok-0', 50), null);
    const latest = await store.wait('tok-204', 50);
    assert.equal(latest.resolved, true);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one-command hooks: onControl delivery, setRunStatus state + SSE run_progress, EADDRINUSE ephemeral fallback, and job_filters preferences', async () => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  const srv1 = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  let srv2 = null;
  try {
    // 1. EADDRINUSE fails by default, recovers cleanly with fallbackToEphemeralPort: true
    await assert.rejects(
      () => startDashboardServer({ pilotDir: dir, ledgerPath, port: srv1.port, fallbackToEphemeralPort: false }),
      (err) => err?.code === 'EADDRINUSE',
    );
    srv2 = await startDashboardServer({ pilotDir: dir, ledgerPath, port: srv1.port, fallbackToEphemeralPort: true });
    assert.notEqual(srv2.port, srv1.port);
    assert.ok(srv2.port > 0);
    assert.equal(srv2.url, `http://127.0.0.1:${srv2.port}`);

    // 2. onControl fires immediately on POST /api/control + unsubscribe works + /api/control/poll remains backward compatible
    const received = [];
    const unsubscribe = srv1.onControl((item) => received.push(item));
    const ctrlRes = await fetch(`${srv1.url}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dry_run', payload: { sites: ['naukri'] } }),
    });
    assert.equal(ctrlRes.status, 201);
    assert.equal(received.length, 1);
    assert.equal(received[0].action, 'dry_run');
    assert.deepEqual(received[0].payload, { sites: ['naukri'] });

    const polled = await (await fetch(`${srv1.url}/api/control/poll`)).json();
    assert.equal(polled.controls.length, 1);
    assert.equal(polled.controls[0].action, 'dry_run');

    unsubscribe();
    await fetch(`${srv1.url}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause_portal', payload: { site: 'naukri' } }),
    });
    assert.equal(received.length, 1, 'Unsubscribed onControl listener must not receive further events');

    // 3. setRunStatus updates /api/state and broadcasts SSE run_progress
    const sseChunkPromise = new Promise((resolveSse, rejectSse) => {
      const req = http.get(`${srv1.url}/api/events`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('event: run_progress') && buf.includes('"phase":"discovering"')) {
            req.destroy();
            resolveSse(buf);
          }
        });
      });
      req.on('error', (err) => {
        if (err?.code !== 'ECONNRESET') rejectSse(err);
      });
      setTimeout(() => {
        req.destroy();
        rejectSse(new Error('Timed out waiting for SSE run_progress'));
      }, 4000);
    });
    await new Promise((r) => setTimeout(r, 60));
    const snap = srv1.setRunStatus({
      active: true,
      phase: 'discovering',
      mode: 'dry_run',
      site: 'naukri',
      low_memory_mode: true,
      portals: { naukri: { status: 'discovering' } },
    });
    assert.equal(snap.active, true);
    assert.equal(snap.phase, 'discovering');
    assert.equal(snap.low_memory_mode, true);

    const sseText = await sseChunkPromise;
    assert.match(sseText, /event: run_progress/);
    assert.match(sseText, /"site":"naukri"/);

    const stateAfterStatus = await (await fetch(`${srv1.url}/api/state`)).json();
    assert.equal(stateAfterStatus.run_status.active, true);
    assert.equal(stateAfterStatus.run_status.phase, 'discovering');
    assert.equal(stateAfterStatus.run_status.site, 'naukri');
    assert.equal(stateAfterStatus.run_status.low_memory_mode, true);
    assert.equal(stateAfterStatus.run_status.portals.naukri.status, 'discovering');

    // 4. PUT /api/preferences persists direct_only, max_age_hours, and require_exact_timestamp
    const prefRes = await fetch(`${srv1.url}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobFilters: {
          min_salary_lpa: 22,
          direct_only: true,
          max_age_hours: 24,
          require_exact_timestamp: true,
        },
      }),
    });
    assert.equal(prefRes.status, 200);
    const prefBody = await prefRes.json();
    assert.equal(prefBody.job_filters.direct_only, true);
    assert.equal(prefBody.job_filters.max_age_hours, 24);
    assert.equal(prefBody.job_filters.require_exact_timestamp, true);

    const stateAfterPrefs = await (await fetch(`${srv1.url}/api/state`)).json();
    assert.equal(stateAfterPrefs.job_filters.direct_only, true);
    assert.equal(stateAfterPrefs.job_filters.max_age_hours, 24);
    assert.equal(stateAfterPrefs.job_filters.require_exact_timestamp, true);
  } finally {
    if (srv2) await srv2.close();
    await srv1.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard UI auto-opens Preferences onboarding when identity missing, saves new filters, and renders live run_status banner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoapply-dashboard-onboard-'));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: '',
    email: '',
    candidate_facts: {},
    job_filters: { direct_only: true, max_age_hours: 24, require_exact_timestamp: true },
    sites: {},
    playwright_attempts: [],
    reconciliations: [],
    saved_form_answers: [],
  }, null, 2));

  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  const browser = await chromium.launch(browserOptions({ headless: true }));
  try {
    const page = await browser.newPage();
    await page.goto(srv.url, { waitUntil: 'domcontentloaded' });

    // Auto-opened Preferences view with first-run banner (and guided wizard); switch to All Fields View to test full form
    await page.locator('#view-preferences.active').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await page.locator('#firstRunOnboardingBanner').isVisible(), true);
    if (await page.locator('#onboardingWizard').isVisible().catch(() => false)) {
      await page.click('#wizardSwitchAllFieldsBtn');
      await page.locator('#preferencesForm').waitFor({ state: 'visible', timeout: 5000 });
    }
    assert.equal(await page.locator('#prefDirectOnly').isChecked(), true);
    assert.equal(await page.locator('#prefRequireExactTs').isChecked(), true);
    assert.equal(await page.locator('#prefMaxAgeHours').inputValue(), '24');

    // Fill identity + tweak max_age_hours and save
    await page.fill('#prefCandidate', 'Alex Example');
    await page.fill('#prefEmail', 'alex.example@example.invalid');
    await page.fill('#prefMaxAgeHours', '12');
    await page.click('#savePrefsTopBtn');
    await page.waitForFunction(() => document.getElementById('firstRunOnboardingBanner')?.style.display === 'none', null, { timeout: 5000 });

    const savedLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(savedLedger.candidate, 'Alex Example');
    assert.equal(savedLedger.email, 'alex.example@example.invalid');
    assert.equal(savedLedger.job_filters.max_age_hours, 12);
    assert.equal(savedLedger.job_filters.direct_only, true);
    assert.equal(savedLedger.job_filters.require_exact_timestamp, true);

    // Switch to Overview and verify live SSE run_progress updates #runStatusBanner
    await page.click('button[data-view="overview"]');
    srv.setRunStatus({
      active: true,
      phase: 'applying',
      mode: 'execute',
      site: 'naukri',
      low_memory_mode: true,
      portals: { naukri: { status: 'ready' } },
    });
    await page.locator('#runStatusBanner').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await page.locator('#runStatusModePill').innerText(), 'Live Authorized Run');
    assert.equal(await page.locator('#runStatusSitePill').innerText(), 'Portal: naukri');
    assert.equal(await page.locator('#runStatusLowMemPill').isVisible(), true);
  } finally {
    await browser.close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Onboarding: /api/state readiness, onboarding_completed stamp, suggested_fact_key, and safe structured handover write-back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoapply-dashboard-readiness-'));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Alex Example',
    email: 'alex.example@example.invalid',
    candidate_facts: {},
    sites: {},
    playwright_attempts: [],
    reconciliations: [],
    saved_form_answers: [],
  }, null, 2));

  const srv = await startDashboardServer({ pilotDir: dir, ledgerPath, port: 0 });
  try {
    // 1. GET /api/state exposes readiness with missing critical fields
    const initial = await (await fetch(`${srv.url}/api/state`)).json();
    assert.ok(initial.readiness && typeof initial.readiness === 'object');
    assert.equal(initial.readiness.onboarding_completed, false);
    assert.equal(initial.readiness.is_ready_for_run, false);
    assert.ok(initial.readiness.missing_critical_all.includes('current_ctc_lpa'));

    // 2. PUT /api/preferences with onboarding_completed + Cutshort profile_accuracy_user_confirmed + ISO LWD
    const prefRes = await fetch(`${srv.url}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        onboarding_completed: true,
        candidateFacts: {
          current_ctc_lpa: 24,
          expected_ctc_lpa: 36,
          serving_notice: 'Yes',
          notice_end_date: '2026-12-31',
          city: 'Bengaluru',
          experience_years: 8,
        },
        cutshortPreferences: {
          employment_status: 'On notice period',
          profile_accuracy_user_confirmed: true,
        },
      }),
    });
    assert.equal(prefRes.status, 200);
    const afterPrefs = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(afterPrefs.readiness.onboarding_completed, true);
    assert.equal(afterPrefs.candidate_facts.notice_end_date, '2026-12-31');
    assert.equal(afterPrefs.cutshort_preferences.notice_end_date, '31-12-2026');
    assert.equal(afterPrefs.cutshort_preferences.profile_accuracy_user_confirmed, true);

    // 3. POST /api/handover attaches suggested_fact_key and /resolve writes back structured candidate_facts
    const hCtc = await (await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'form_question',
        site: 'naukri',
        questionText: 'What is your current fixed CTC in LPA?',
        controlType: 'text',
      }),
    })).json();
    assert.equal(hCtc.handover.suggested_fact_key, 'fixed_ctc_lpa');

    const resCtc = await (await fetch(`${srv.url}/api/handover/${encodeURIComponent(hCtc.token)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'answer', value: '20' }),
    })).json();
    assert.equal(resCtc.ok, true);
    assert.deepEqual(resCtc.saved_fact, { key: 'fixed_ctc_lpa', value: '20' });
    assert.ok(resCtc.saved_entry);

    const afterCtc = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(afterCtc.candidate_facts.fixed_ctc_lpa, 20);
    assert.equal(afterCtc.readiness.portals.naukri.ready, true);

    // 4. saveToFact: false skips candidate_facts write-back while still saving Q&A
    const hTitle = await (await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'form_question',
        site: 'naukri',
        questionText: 'What is your current job title?',
        controlType: 'text',
      }),
    })).json();
    assert.equal(hTitle.handover.suggested_fact_key, 'current_title');

    const resTitle = await (await fetch(`${srv.url}/api/handover/${encodeURIComponent(hTitle.token)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'answer', value: 'Staff SDET', saveToFact: false }),
    })).json();
    assert.equal(resTitle.saved_fact, null);
    assert.equal((await (await fetch(`${srv.url}/api/state`)).json()).candidate_facts.current_title, undefined);

    // 5. Legal / Visa / EEO questions NEVER get suggested_fact_key and NEVER write back to candidate_facts
    const hVisa = await (await fetch(`${srv.url}/api/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'form_question',
        site: 'greenhouse',
        questionText: 'Do you require visa sponsorship now or in the future?',
        controlType: 'radio',
        options: ['Yes', 'No'],
      }),
    })).json();
    assert.equal(hVisa.handover.suggested_fact_key, null);

    const resVisa = await (await fetch(`${srv.url}/api/handover/${encodeURIComponent(hVisa.token)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'answer', value: 'No', factKey: 'requires_sponsorship' }),
    })).json();
    assert.equal(resVisa.saved_fact, null);
    assert.equal((await (await fetch(`${srv.url}/api/state`)).json()).candidate_facts.requires_sponsorship, undefined);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('Fix #14 & M1: controlQueue is capped at 50 items and /api/crystallization/metrics exposes PII-free metrics', async (t) => {
  const { dir, ledgerPath } = createSyntheticPilotDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const server = await startDashboardServer({
    pilotDir: dir,
    ledgerPath,
    port: 0,
  });
  t.after(() => server.close());

  for (let i = 0; i < 65; i += 1) {
    const res = await fetch(`${server.url}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause_portal', payload: { index: i } }),
    });
    assert.equal(res.status, 201);
  }

  const stateRes = await fetch(`${server.url}/api/state`);
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.equal(state.pending_controls.length, 50);
  assert.equal(state.pending_controls[0].payload.index, 15);
  assert.equal(state.pending_controls[49].payload.index, 64);
  assert.equal(state.crystallization_metrics.total_fields, 0);
  assert.equal(state.crystallization_metrics.readback_integrity_rate, 1);

  const metricsRes = await fetch(`${server.url}/api/crystallization/metrics`);
  assert.equal(metricsRes.status, 200);
  const metricsBody = await metricsRes.json();
  assert.equal(metricsBody.ok, true);
  assert.equal(metricsBody.metrics.total_fields, 0);
});
