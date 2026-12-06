import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startDashboardServer } from '../autoapply/dashboard_server.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';

function makeTempFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'hybrid-simplify-dash-'));
  const ledgerPath = join(dir, 'ledger.json');
  const pilotDir = join(dir, 'pilot');
  const ledger = {
    schema_version: 2,
    candidate: 'Alex Synthetic',
    email: 'alex.synthetic@example.test',
    phone: '+91-9000000000',
    password: 'super-secret-password',
    cookies: 'session=secret-cookie',
    tokens: 'tok_secret_123',
    candidate_facts: {
      first_name: 'Alex',
      last_name: 'Synthetic',
      city: 'Bengaluru',
      current_company: 'Synthetic Labs',
      college: 'Synthetic Institute of Tech',
      linkedin_url: 'https://linkedin.example.test/in/alex-synthetic',
      github_url: 'https://github.example.test/alex-synthetic',
      portfolio_url: 'https://alex.example.test',
      work_authorization: 'Authorized',
      requires_sponsorship: false,
      eeo_default_decline: true,
      experience_years: 6,
      relevant_experience_years: 5,
      current_ctc_lpa: 24,
      expected_ctc_lpa: 32,
      notice_days: 30,
      notice_period_label: '30 days',
      notice_end_date: '2027-01-15',
      work_mode: 'hybrid',
      preferred_locations: ['Bengaluru', 'Hyderabad'],
      relocation_cities: ['Pune'],
      skill_experience_years: { python: 5, nodejs: 4 },
      phone: '+91-9000000000',
      mobile: '+91-9000000001',
      password: 'super-secret-password',
      cookies: 'session=secret-cookie',
      tokens: 'tok_secret_123',
    },
    assisted_ats_queue: [
      {
        key: 'workday::acme::1',
        title: 'Senior Backend Engineer',
        company: 'Acme Synthetic',
        location: 'Bengaluru',
        ats: 'workday',
        status: 'manual_apply_recommended',
        apply_url: 'http://127.0.0.1:9999/workday-apply',
      },
      {
        key: 'icims::beta::2',
        title: 'Platform Engineer',
        company: 'Beta Synthetic',
        location: 'Hyderabad',
        ats: 'icims',
        status: 'manual_apply_recommended',
        apply_url: 'http://127.0.0.1:9999/icims-apply',
      },
      {
        key: 'custom::gamma::3',
        title: 'ML Systems Engineer',
        company: 'Gamma Synthetic',
        location: 'Remote',
        ats: 'custom',
        status: 'manual_apply_recommended',
        apply_url: 'http://127.0.0.1:9999/custom-apply',
      },
    ],
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, pilotDir };
}

test('GET /api/simplify-sync-summary returns expected fields and strictly omits PII/secrets', async () => {
  const { dir, ledgerPath, pilotDir } = makeTempFixture();
  const srv = await startDashboardServer({ host: '127.0.0.1', port: 0, ledgerPath, pilotDir });
  try {
    const res = await fetch(`${srv.url}/api/simplify-sync-summary`);
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.equal(data.candidate, 'Alex Synthetic');
    assert.equal(data.email, 'alex.synthetic@example.test');
    assert.equal(data.first_name, 'Alex');
    assert.equal(data.last_name, 'Synthetic');
    assert.equal(data.city, 'Bengaluru');
    assert.equal(data.current_company, 'Synthetic Labs');
    assert.equal(data.college, 'Synthetic Institute of Tech');
    assert.equal(data.linkedin_url, 'https://linkedin.example.test/in/alex-synthetic');
    assert.equal(data.github_url, 'https://github.example.test/alex-synthetic');
    assert.equal(data.portfolio_url, 'https://alex.example.test');
    assert.equal(data.work_authorization, 'Authorized');
    assert.equal(data.requires_sponsorship, false);
    assert.equal(data.eeo_default_decline, true);
    assert.equal(data.experience_years, 6);
    assert.equal(data.relevant_experience_years, 5);
    assert.equal(data.current_ctc_lpa, 24);
    assert.equal(data.expected_ctc_lpa, 32);
    assert.equal(data.notice_days, 30);
    assert.equal(data.notice_period_label, '30 days');
    assert.equal(data.notice_end_date, '2027-01-15');
    assert.equal(data.work_mode, 'hybrid');
    assert.deepEqual(data.preferred_locations, ['Bengaluru', 'Hyderabad']);
    assert.deepEqual(data.relocation_cities, ['Pune']);
    assert.deepEqual(data.skill_experience_years, { python: 5, nodejs: 4 });
    assert.ok(typeof data.formatted_text === 'string' && data.formatted_text.includes('candidate: Alex Synthetic'));

    for (const forbidden of ['phone', 'mobile', 'password', 'passwords', 'cookies', 'token', 'tokens']) {
      assert.equal(forbidden in data, false, `Must omit ${forbidden}`);
      assert.equal(data.formatted_text.includes('9000000000'), false);
      assert.equal(data.formatted_text.includes('super-secret-password'), false);
      assert.equal(data.formatted_text.includes('secret-cookie'), false);
      assert.equal(data.formatted_text.includes('tok_secret_123'), false);
    }
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/control accepts discover_hiringcafe', async () => {
  const { dir, ledgerPath, pilotDir } = makeTempFixture();
  const srv = await startDashboardServer({ host: '127.0.0.1', port: 0, ledgerPath, pilotDir });
  try {
    const res = await fetch(`${srv.url}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'discover_hiringcafe' }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.control.action, 'discover_hiringcafe');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Playwright UI: Assisted ATS Queue renders Tier-2 items, filters, marks applied, copies Simplify Sync, and saves 1440x900 screenshot', async () => {
  const { dir, ledgerPath, pilotDir } = makeTempFixture();
  const srv = await startDashboardServer({ host: '127.0.0.1', port: 0, ledgerPath, pilotDir });
  const browser = await chromium.launch(browserOptions({ headless: true }));
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(srv.url, { waitUntil: 'domcontentloaded' });

    await page.waitForSelector('#assistedAtsCard', { state: 'visible' });
    const summaryText = await page.textContent('#assistedAtsSummary');
    assert.ok(summaryText.includes('workday: 1'));
    assert.ok(summaryText.includes('icims: 1'));
    assert.ok(summaryText.includes('custom: 1'));

    // Capture 1440x900 screenshot of the Assisted ATS Queue
    const screenshotDir = process.env.DASHBOARD_SCREENSHOT_DIR || dir;
    const screenshotPath = join(screenshotDir, 'hybrid-assisted-ats-ui.png');
    await page.locator('#assistedAtsCard').scrollIntoViewIfNeeded();
    await page.screenshot({ path: screenshotPath, fullPage: false });
    assert.equal(existsSync(screenshotPath), true);
    assert.ok(statSync(screenshotPath).size > 1000);

    // Click Copy Simplify Sync
    await page.click('#btnCopySimplifySync');
    await page.waitForFunction(() => {
      const t = document.getElementById('toast');
      return t && t.textContent.includes('Copied Simplify sync summary');
    });

    // Mark first item applied
    const firstMarkBtn = page.locator('#assistedAtsTableBody button:has-text("Mark Applied")').first();
    await firstMarkBtn.click();
    await page.waitForFunction(() => {
      const pill = document.getElementById('assistedAtsCountPill');
      return pill && pill.textContent === '2 queued';
    });

    // Filter to applied_manual
    await page.selectOption('#assistedAtsStatusFilter', 'applied_manual');
    await page.waitForFunction(() => {
      const rows = document.querySelectorAll('#assistedAtsTableBody tr');
      return rows.length === 1;
    });

    // P1-33: Verify rotateBatchForm has optional ATS limit inputs defaulting to 0 and submits non-zero ones
    assert.equal(await page.inputValue('#limitGreenhouse'), '0');
    assert.equal(await page.inputValue('#limitLever'), '0');
    assert.equal(await page.inputValue('#limitAshby'), '0');
    assert.equal(await page.inputValue('#limitWorkday'), '0');
    await page.fill('#batchIdInput', 'batch-ats-ui-test');
    await page.fill('#limitGreenhouse', '2');
    await page.fill('#batchAuthInput', 'Synthetic ATS batch test');
    await page.click('#rotateBatchForm button[type="submit"]');
    await page.waitForFunction(() => document.getElementById('kpiBatch')?.textContent === 'batch-ats-ui-test');
    const stateAfterBatch = await (await fetch(`${srv.url}/api/state`)).json();
    assert.equal(stateAfterBatch.active_batch.limits.greenhouse, 2);
    assert.equal(stateAfterBatch.active_batch.limits.lever, undefined);
    assert.equal(stateAfterBatch.active_batch.limits.ashby, undefined);
    assert.equal(stateAfterBatch.active_batch.limits.workday, undefined);
  } finally {
    await browser.close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
