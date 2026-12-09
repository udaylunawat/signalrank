import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';

let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
after(async () => {
  if (sharedBrowser) await sharedBrowser.close();
});
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  autoReconcileUnconfirmedAttempt,
  getCachedIdentity,
  invalidateCachedIdentity,
  resolveControlWithLadder,
} from '../autoapply/pilot_adapters/_shared.mjs';
import { run as runHirist } from '../autoapply/pilot_adapters/hirist.mjs';
import { tryHandleChatbot } from '../autoapply/pilot_adapters/naukri.mjs';
import { claimPilotAttempt, updatePilotAttempt, upsertCrystallizedRule } from '../autoapply/pilot_guard.mjs';
import { assertPrivateFilePermissions } from '../autoapply/file_permissions.mjs';
import {
  checkGate,
  extractAccessibleFormFields,
  fillChoice,
  fillTextOrNumber,
  fillTypeahead,
  uploadFileVerified,
} from '../autoapply/dom_primitives.mjs';
import { recoverDriftedControl, stripPiiFromHtml } from '../autoapply/self_heal.mjs';

function makeFixtureEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'self-healing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic test resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');
  const ledger = {
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: overrides.sites ?? {},
    playwright_batch: overrides.playwright_batch ?? {
      id: 'batch-self-heal-1',
      limits: { cutshort: 5, hirist: 5, naukri: 5, instahyre: 5 },
      deferred: [],
    },
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, resumePath, resumeSha256, batchId: ledger.playwright_batch.id };
}

async function startLoopbackFixture(t, handler) {
  const server = http.createServer((req, res) => {
    const host = req.headers['x-portal-host'] || 'localhost';
    const url = new URL(req.url, `https://${host}`);
    const result = handler(url, req);
    res.writeHead(result.status ?? 200, {
      'content-type': 'text/html; charset=utf-8',
      ...(result.headers ?? {}),
    });
    res.end(result.body ?? '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const port = server.address().port;
  return async (context, hosts) => {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (!hosts.includes(url.hostname)) return route.abort();
      const resp = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
        headers: { 'x-portal-host': url.hostname },
      });
      return route.fulfill({
        status: resp.status,
        contentType: resp.headers.get('content-type') || 'text/html; charset=utf-8',
        body: await resp.text(),
      });
    });
  };
}

const noopCapture = async (page, stage) => ({ stage, url: page.url(), synthetic: true });

test('session identity cache hits on 2nd job and invalidates immediately on relogin gate', async t => {
  // uses sharedBrowser
  const env = makeFixtureEnv(t);

  let profileVisits = 0;
  let requireReloginOnJob3 = true;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/myprofile') {
      profileVisits++;
      return { body: '<p>Asha Test</p><p>asha.test@example.invalid</p>' };
    }
    if (url.pathname === '/j/sdet-one-100001') {
      return { body: '<h1>SDET One</h1><button>Apply</button>' };
    }
    if (url.pathname === '/j/sdet-two-100002') {
      return { body: '<h1>SDET Two</h1><button>Apply</button>' };
    }
    if (url.pathname === '/j/sdet-three-100003') {
      if (requireReloginOnJob3) {
        return { body: '<p>Session expired. Sign in to continue.</p><input type="password" />' };
      }
      return { body: '<h1>SDET Three</h1><button>Apply</button>' };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['www.hirist.com', 'hirist.com']);

  // Job 1: populates identity cache
  const res1 = await runHirist({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist',
      execute: false,
      jobUrl: 'https://www.hirist.com/j/sdet-one-100001',
      expectedTitle: 'SDET One',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res1.status, 'ready');
  assert.equal(profileVisits, 1);
  assert.equal(Boolean(res1.evidence.identity_cached), false);
  assert.ok(getCachedIdentity(ctx, 'hirist'));

  // Job 2: cache hit skips /myprofile navigation
  const res2 = await runHirist({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist',
      execute: false,
      jobUrl: 'https://www.hirist.com/j/sdet-two-100002',
      expectedTitle: 'SDET Two',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res2.status, 'ready');
  assert.equal(profileVisits, 1);
  assert.equal(res2.evidence.identity_cached, true);

  // Job 3: login gate triggers on job page -> invalidates cache & falls back to /myprofile
  let handoverCalled = 0;
  const res3 = await runHirist({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    requestHandover: async req => {
      handoverCalled++;
      assert.equal(req.kind, 'login');
      requireReloginOnJob3 = false;
      return { resume: true };
    },
    command: {
      site: 'hirist',
      execute: false,
      jobUrl: 'https://www.hirist.com/j/sdet-three-100003',
      expectedTitle: 'SDET Three',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res3.status, 'ready');
  assert.equal(handoverCalled, 1);
  assert.equal(profileVisits, 2);

  // Explicit invalidation helper clears cache
  assert.equal(invalidateCachedIdentity(ctx, 'hirist'), true);
  assert.equal(getCachedIdentity(ctx, 'hirist'), null);
});

test('resolveControlWithLadder falls back Tier-1 -> Tier-2, records selector_drift, and fails closed on ambiguous buttons', async t => {
  // uses sharedBrowser
  const env = makeFixtureEnv(t);
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();

  await page.setContent(`
    <h1>Senior SDET</h1>
    <button class="fallback-apply-btn">Apply Now</button>
  `);

  const tiers = [
    { name: 'tier1-primary', locator: p => p.locator('button[data-test="primary-apply"]').filter({ visible: true }) },
    { name: 'tier2-fallback', locator: p => p.locator('button.fallback-apply-btn').filter({ visible: true }) },
  ];

  const resolved = await resolveControlWithLadder(page, {
    site: 'hirist',
    controlName: 'apply_button_test',
    tiers,
    ledgerPath: env.ledgerPath,
    url: 'https://www.hirist.com/j/test-123',
    timeout: 600,
    unique: true,
  });

  assert.equal(resolved.tierIndex, 1);
  assert.equal(resolved.tierName, 'tier2-fallback');

  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(Array.isArray(ledger.selector_drift), true);
  assert.equal(ledger.selector_drift.length, 1);
  assert.equal(ledger.selector_drift[0].site, 'hirist');
  assert.equal(ledger.selector_drift[0].control, 'apply_button_test');
  assert.equal(ledger.selector_drift[0].tier_used ?? ledger.selector_drift[0].tierUsed, 1);

  // Fail closed on ambiguous controls when unique: true
  await page.setContent(`
    <button class="fallback-apply-btn">Apply 1</button>
    <button class="fallback-apply-btn">Apply 2</button>
  `);
  await assert.rejects(() => resolveControlWithLadder(page, {
    site: 'hirist',
    controlName: 'apply_button_ambiguous',
    tiers,
    timeout: 400,
    unique: true,
  }), /Ambiguous/);
});

test('event-driven Naukri chatbot completes 5 rounds in <2000ms without fixed 1s sleeps', async t => {
  // uses sharedBrowser
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();

  await page.setContent(`
    <div class="chatbot_Drawer">
      <div class="botMsg">What is your total work experience in years?</div>
      <input type="text" id="chatInput" />
      <button id="sendBtn" class="sendMsg">Save</button>
    </div>
    <script>
      const questions = [
        'What is your total work experience in years?',
        'What is your current CTC in LPA?',
        'What is your expected CTC in LPA?',
        'What is your notice period in days?',
        'What is your current city?'
      ];
      let step = 0;
      const drawer = document.querySelector('.chatbot_Drawer');
      document.getElementById('sendBtn').addEventListener('click', () => {
        step++;
        if (step < questions.length) {
          const msg = document.createElement('div');
          msg.className = 'botMsg';
          msg.textContent = questions[step];
          drawer.insertBefore(msg, document.getElementById('chatInput'));
          document.getElementById('chatInput').value = '';
        } else {
          drawer.innerHTML = '<div class="botMsg">You have successfully applied to "Senior SDET"</div>';
        }
      });
    </script>
  `);

  const facts = {
    experience_years: 6,
    current_ctc_lpa: 24,
    expected_ctc_lpa: 32,
    notice_days: 30,
    city: 'Pune',
  };
  const trace = [];
  const start = Date.now();
  const outcome = await tryHandleChatbot(page, facts, trace);
  const elapsedMs = Date.now() - start;

  assert.equal(outcome, 'confirmed_text');
  assert.equal(trace.filter(t => t.clicked).length, 5);
  assert.ok(elapsedMs < 2000, `Expected <2000ms for 5 rounds, took ${elapsedMs}ms`);
});

test('autoReconcileUnconfirmedAttempt reconciles submitted, not_applied, and closed read-only without clicking Apply', async t => {
  // uses sharedBrowser
  const env = makeFixtureEnv(t);

  let applyClicked = false;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/j/submitted-role-100101') {
      return { body: '<h1>Job 101</h1><p>You have already applied to this role.</p><button>Applied</button>' };
    }
    if (url.pathname === '/job-listings-not-applied-131026030335') {
      return {
        body: `<h1>Job 102</h1><button id="applyBtn">Apply</button>
          <script>window.__applyClicked = false; document.getElementById('applyBtn').addEventListener('click', () => { window.__applyClicked = true; });</script>`,
      };
    }
    if (url.pathname === '/job/Closed-Role-1zpKRqKQ') {
      return { body: '<h1>Job 103</h1><p>This job is closed and no longer accepting applications.</p>' };
    }
    if (url.pathname === '/j/ambiguous-role-100104') {
      return { body: '<h1>Job 104</h1><p>Loading details...</p>' };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['www.hirist.com', 'www.naukri.com', 'cutshort.io']);

  const a1 = claimPilotAttempt(env.ledgerPath, {
    site: 'hirist', jobUrl: 'https://www.hirist.com/j/submitted-role-100101',
    resumePath: env.resumePath, resumeSha256: env.resumeSha256, batchId: env.batchId,
  });
  const a2 = claimPilotAttempt(env.ledgerPath, {
    site: 'naukri', jobUrl: 'https://www.naukri.com/job-listings-not-applied-131026030335',
    resumePath: env.resumePath, resumeSha256: env.resumeSha256, batchId: env.batchId,
  });
  const a3 = claimPilotAttempt(env.ledgerPath, {
    site: 'cutshort', jobUrl: 'https://cutshort.io/job/Closed-Role-1zpKRqKQ',
    resumePath: env.resumePath, resumeSha256: env.resumeSha256, batchId: env.batchId,
  });
  const a4 = claimPilotAttempt(env.ledgerPath, {
    site: 'hirist', jobUrl: 'https://www.hirist.com/j/ambiguous-role-100104',
    resumePath: env.resumePath, resumeSha256: env.resumeSha256, batchId: env.batchId,
  });
  for (const a of [a1, a2, a3, a4]) {
    updatePilotAttempt(env.ledgerPath, a.id, { status: 'unconfirmed', evidencePath: env.resumePath });
  }

  const r1 = await autoReconcileUnconfirmedAttempt({
    context: ctx, ledgerPath: env.ledgerPath, attemptId: a1.id, site: 'hirist',
    jobUrl: 'https://www.hirist.com/j/submitted-role-100101',
  });
  assert.equal(r1.status_observed, 'submitted_observed');
  assertPrivateFilePermissions(r1.evidence_path);

  const checkPage = await ctx.newPage();
  t.after(() => checkPage.close());
  const r2 = await autoReconcileUnconfirmedAttempt({
    context: ctx, page: checkPage, ledgerPath: env.ledgerPath, attemptId: a2.id, site: 'naukri',
    jobUrl: 'https://www.naukri.com/job-listings-not-applied-131026030335',
  });
  assert.equal(r2.status_observed, 'not_applied_observed');
  applyClicked = await checkPage.evaluate(() => Boolean(window.__applyClicked));
  assert.equal(applyClicked, false);

  const r3 = await autoReconcileUnconfirmedAttempt({
    context: ctx, ledgerPath: env.ledgerPath, attemptId: a3.id, site: 'cutshort',
    jobUrl: 'https://cutshort.io/job/Closed-Role-1zpKRqKQ',
  });
  assert.equal(r3.status_observed, 'closed_observed');

  await assert.rejects(() => autoReconcileUnconfirmedAttempt({
    context: ctx, ledgerPath: env.ledgerPath, attemptId: a4.id, site: 'hirist',
    jobUrl: 'https://www.hirist.com/j/ambiguous-role-100104',
  }), /Reconciliation state ambiguous/);

  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledger.reconciliations.length, 3);
});

test('attachSafeTrackerTrimming aborts tracker hosts while allowing portal hosts and Cloudflare Turnstile', async t => {
  // uses sharedBrowser
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());

  const seenUrls = [];
  await ctx.route('**/*', async route => {
    const url = route.request().url();
    seenUrls.push(url);
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>ok</body></html>' });
  });

  const page = await ctx.newPage();
  t.after(() => page.close());

  const detach1 = await attachSafeTrackerTrimming(page);
  assert.equal(detach1.alreadyAttached, false);
  const detach2 = await attachSafeTrackerTrimming(page);
  assert.equal(detach2.alreadyAttached, true);

  await page.goto('https://www.hirist.com/jobs', { waitUntil: 'domcontentloaded' });

  const results = await page.evaluate(async () => {
    const check = async url => {
      try {
        const res = await fetch(url);
        return res.status;
      } catch {
        return 'aborted';
      }
    };
    return {
      doubleclick: await check('https://stats.g.doubleclick.net/collect'),
      mixpanel: await check('https://api-js.mixpanel.com/track'),
      hirist: await check('https://www.hirist.com/api/ping'),
      cloudflare: await check('https://challenges.cloudflare.com/turnstile/v0/api.js'),
    };
  });

  assert.equal(results.doubleclick, 'aborted');
  assert.equal(results.mixpanel, 'aborted');
  assert.equal(results.hirist, 200);
  assert.equal(results.cloudflare, 200);
  assert.equal(seenUrls.some(u => u.includes('doubleclick.net')), false);
  assert.equal(seenUrls.some(u => u.includes('mixpanel.com')), false);
  assert.equal(seenUrls.some(u => u.includes('challenges.cloudflare.com')), true);

  await detach1();
});

test('P0-6: autoReconcileUnconfirmedAttempt fail-closed guards (invalid URL, stateless ATS, auth gate, feed redirect, similar jobs)', async t => {
  const env = makeFixtureEnv(t, {
    playwright_batch: {
      id: 'batch-p06-1',
      limits: { hirist: 5, naukri: 5, greenhouse: 5 },
      deferred: [],
    },
  });

  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/acme/jobs/12345') {
      return { body: '<h1>Backend Engineer</h1><button>Apply</button>' };
    }
    if (url.pathname === '/j/auth-gated-100201') {
      return { body: '<h1>Sign in to continue</h1><input type="password" name="pwd" />' };
    }
    if (url.pathname === '/j/redirect-feed-100202') {
      return { body: '<script>window.location.replace("/jobs");</script>' };
    }
    if (url.pathname === '/jobs') {
      return { body: '<h1>All Jobs</h1><button>Apply</button>' };
    }
    if (url.pathname === '/j/similar-only-100203') {
      return {
        body: `<h1>Target Job</h1><p>Details loading...</p>
          <section class="similar-jobs"><h2>Similar Jobs</h2><button>Apply</button></section>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['www.hirist.com', 'boards.greenhouse.io']);

  // 1. Invalid URL rejected before navigation
  let navigated = false;
  const fakePage = {
    goto: async () => { navigated = true; },
  };
  await assert.rejects(() => autoReconcileUnconfirmedAttempt({
    context: ctx,
    page: fakePage,
    ledgerPath: env.ledgerPath,
    attemptId: 'att-invalid',
    site: 'hirist',
    jobUrl: 'https://evil.example.invalid/not-a-job',
  }));
  assert.equal(navigated, false);

  // 2. Stateless ATS refused for not_applied_observed
  const aGh = claimPilotAttempt(env.ledgerPath, {
    site: 'greenhouse', jobUrl: 'https://boards.greenhouse.io/acme/jobs/12345',
    resumePath: env.resumePath, resumeSha256: env.resumeSha256, batchId: env.batchId,
  });
  updatePilotAttempt(env.ledgerPath, aGh.id, { status: 'unconfirmed', evidencePath: env.resumePath });
  await assert.rejects(() => autoReconcileUnconfirmedAttempt({
    context: ctx, ledgerPath: env.ledgerPath, attemptId: aGh.id, site: 'greenhouse',
    jobUrl: 'https://boards.greenhouse.io/acme/jobs/12345',
  }), /Stateless ATS attempts cannot be auto-reconciled as not_applied_observed/);

  // 3. Active auth gate blocks reconciliation
  const aAuth = claimPilotAttempt(env.ledgerPath, {
    site: 'hirist', jobUrl: 'https://www.hirist.com/j/auth-gated-100201',
    resumePath: env.resumePath, resumeSha256: env.resumeSha256, batchId: env.batchId,
  });
  updatePilotAttempt(env.ledgerPath, aAuth.id, { status: 'unconfirmed', evidencePath: env.resumePath });
  await assert.rejects(() => autoReconcileUnconfirmedAttempt({
    context: ctx, ledgerPath: env.ledgerPath, attemptId: aAuth.id, site: 'hirist',
    jobUrl: 'https://www.hirist.com/j/auth-gated-100201',
  }), /Reconciliation blocked by active auth or security gate/);

  // 4. Feed redirect rejected before not_applied_observed
  const aRedir = claimPilotAttempt(env.ledgerPath, {
    site: 'hirist', jobUrl: 'https://www.hirist.com/j/redirect-feed-100202',
    resumePath: env.resumePath, resumeSha256: env.resumeSha256, batchId: env.batchId,
  });
  updatePilotAttempt(env.ledgerPath, aRedir.id, { status: 'unconfirmed', evidencePath: env.resumePath });
  await assert.rejects(() => autoReconcileUnconfirmedAttempt({
    context: ctx, ledgerPath: env.ledgerPath, attemptId: aRedir.id, site: 'hirist',
    jobUrl: 'https://www.hirist.com/j/redirect-feed-100202',
  }), /redirected away from target job/i);

  // 5. Apply button inside Similar Jobs section ignored
  const aSim = claimPilotAttempt(env.ledgerPath, {
    site: 'hirist', jobUrl: 'https://www.hirist.com/j/similar-only-100203',
    resumePath: env.resumePath, resumeSha256: env.resumeSha256, batchId: env.batchId,
  });
  updatePilotAttempt(env.ledgerPath, aSim.id, { status: 'unconfirmed', evidencePath: env.resumePath });
  await assert.rejects(() => autoReconcileUnconfirmedAttempt({
    context: ctx, ledgerPath: env.ledgerPath, attemptId: aSim.id, site: 'hirist',
    jobUrl: 'https://www.hirist.com/j/similar-only-100203',
  }), /Reconciliation state ambiguous/);
});

test('P1-19: assertPageJobSuitability fails closed on evaluate error, guards null/empty notice_days, reads #candidate-opportunity-modal and full salary window', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();

  // 1. page.evaluate failure fails closed when job_filters are active
  const brokenPage = {
    evaluate: async () => { throw Error('Execution context was destroyed'); },
  };
  await assert.rejects(() => assertPageJobSuitability(brokenPage, {
    site: 'naukri',
    expectedTitle: 'Senior SDET',
    ledger: { job_filters: { min_salary_lpa: 20 } },
  }), /Job suitability inspection failed; failing closed/);

  // 2. null/empty notice_days is NOT coerced to 0
  await page.setContent(`<h1>Senior SDET</h1><p>Immediate joiner only. Compensation: 30 - 40 LPA.</p>`);
  const resNullNotice = await assertPageJobSuitability(page, {
    site: 'naukri',
    expectedTitle: 'Senior SDET',
    ledger: {
      candidate_facts: { notice_days: null },
      job_filters: { reject_immediate_joiner: true },
    },
  });
  assert.equal(resNullNotice.allowed, true);

  // 3. #candidate-opportunity-modal is used as root and salary past 1100 chars is still parsed
  const longFiller = 'Responsibilities include building reliable test automation frameworks. '.repeat(25);
  await page.setContent(`
    <div id="background-noise"><h1>Wrong Title</h1><p>Salary: 50 LPA</p></div>
    <div id="candidate-opportunity-modal" style="height:300px">
      <h1>Staff QA Engineer</h1>
      <p>${longFiller}</p>
      <p>Compensation: 10 - 12 LPA</p>
      <section><h2>Similar Jobs</h2><p>Salary: 45 LPA</p></section>
    </div>
  `);
  await assert.rejects(() => assertPageJobSuitability(page, {
    site: 'instahyre',
    expectedTitle: 'Staff QA Engineer',
    ledger: { job_filters: { min_salary_lpa: 25 } },
  }), /Job skipped by suitability filter/);
});

test('M2 dom_primitives: 5 universal primitives (AX extract, number sanitize, hidden radio, async typeahead, unmount upload, gate)', async t => {
  const env = makeFixtureEnv(t);
  const resumePath = join(env.dir, 'Alex_Synthetic_CV.pdf');
  writeFileSync(resumePath, '%PDF-1.4\nsynthetic-cv\n');

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html><body>
      <div class="h-captcha"></div>
      <form id="f">
        <label for="yrs">Years of Experience *</label>
        <input id="yrs" type="number" required />
        <fieldset class="ashby-application-form-field-entry">
          <span class="ashby-application-form-question-title">Work on-site? *</span>
          <div class="ashby-application-form-input-radio-group-option">
            <input type="radio" name="onsite" id="o_yes" value="Yes" style="width:0;height:0;opacity:0" />
            <label for="o_yes">Yes</label>
          </div>
          <div class="ashby-application-form-input-radio-group-option">
            <input type="radio" name="onsite" id="o_no" value="No" style="width:0;height:0;opacity:0" />
            <label for="o_no">No</label>
          </div>
        </fieldset>
        <label for="city_cb">City</label>
        <input id="city_cb" role="combobox" aria-autocomplete="list" />
        <div id="city_list" role="listbox" style="display:none"></div>
        <div id="upload_wrap">
          <input id="cv" type="file" />
        </div>
        <button type="submit">Submit</button>
      </form>
      <script>
        const cb = document.getElementById('city_cb');
        const list = document.getElementById('city_list');
        cb.addEventListener('input', () => {
          setTimeout(() => {
            list.innerHTML = '<div role="option">Bengaluru, India</div>';
            list.style.display = 'block';
            list.querySelector('[role="option"]').addEventListener('click', () => {
              cb.value = 'Bengaluru, India';
              list.style.display = 'none';
            });
          }, 30);
        });
        document.getElementById('cv').addEventListener('change', () => {
          document.getElementById('upload_wrap').innerHTML = '';
          setTimeout(() => {
            document.getElementById('upload_wrap').innerHTML = '<span class="uploaded-file">Alex_Synthetic_CV.pdf</span>';
          }, 40);
        });
      </script>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });

  const fields = await extractAccessibleFormFields(page);
  const yrs = fields.find(f => /years/i.test(f.label));
  const onsite = fields.find(f => /on-site/i.test(f.label));
  const city = fields.find(f => /city/i.test(f.label));
  assert.ok(yrs && onsite && city);

  assert.equal(await fillTextOrNumber(page, page.locator(`[data-autoapply-field="${yrs.fieldId}"]`), '5 years', { inputType: 'number', label: yrs.label }), '5');
  assert.equal(await fillChoice(page, page.locator(`[data-autoapply-field="${onsite.fieldId}"]`), 'Yes', { type: 'radio', label: onsite.label, options: onsite.options }), 'Yes');
  assert.equal(await fillTypeahead(page, page.locator(`[data-autoapply-field="${city.fieldId}"]`), 'Bengaluru', { label: city.label }), 'Bengaluru, India');

  const up = await uploadFileVerified(page, page.locator('#cv'), resumePath, { expectedSize: Buffer.byteLength('%PDF-1.4\nsynthetic-cv\n') });
  assert.equal(up.readback_mode, 'dom_filename_after_unmount');

  const gate = await checkGate(page);
  assert.equal(gate.inlineCaptcha, true);
  assert.equal(gate.interstitial, false);
  assert.equal(gate.submitReady, true);
});

test('M4 self_heal: drifted selector demotes, recovers via AX-subtree, logs drift, and captures zero-PII fixture', async t => {
  const env = makeFixtureEnv(t);
  const fixtureDir = join(env.dir, 'drift-fixtures');
  const rule = upsertCrystallizedRule(env.ledgerPath, {
    id: 'rule-drift-1',
    question: 'Current City',
    control_type: 'text',
    grounded_fact_keys: ['city'],
    grounded_fact_hash: 'hash-city',
    execution_tier: 'type1',
    answer: 'Bengaluru',
  });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html><body>
      <form>
        <div class="field">
          <label>Current City</label>
          <input id="drifted_city" type="text" aria-label="Current City" />
        </div>
        <input type="hidden" name="secret_token" value="sk-secret-token-123456789" />
        <p>Contact: real.person@privatecorp.example or +91 98765 43210 (Alex Synthetic)</p>
        <button type="submit">Submit</button>
      </form>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });

  const heal = await recoverDriftedControl(
    page,
    { fieldId: 'stale_id', type: 'text', label: 'Current City' },
    'Bengaluru',
    {
      ledgerPath: env.ledgerPath,
      site: 'greenhouse',
      host: '127.0.0.1',
      fixtureDir,
      piiValues: ['Alex Synthetic'],
    },
  );
  assert.equal(heal.recovered, true);
  assert.equal(await page.locator('#drifted_city').inputValue(), 'Bengaluru');

  const fail1 = await recoverDriftedControl(
    page,
    { fieldId: 'missing', type: 'text', label: 'Nonexistent Drifted Widget Alex Synthetic' },
    'Val',
    { ledgerPath: env.ledgerPath, site: 'greenhouse', host: '127.0.0.1', fixtureDir, piiValues: ['Alex Synthetic'] },
  );
  assert.equal(fail1.recovered, false);
  const fail2 = await recoverDriftedControl(
    page,
    { fieldId: 'missing', type: 'text', label: 'Nonexistent Drifted Widget Alex Synthetic' },
    'Val',
    { ledgerPath: env.ledgerPath, site: 'greenhouse', host: '127.0.0.1', fixtureDir, piiValues: ['Alex Synthetic'] },
  );
  assert.equal(fail2.recovered, false);
  assert.ok(fail2.fixturePath, 'captures sanitized loopback fixture on repeated drift');
  assert.ok(!fail2.fixturePath.includes('Alex'), 'fixture filename scrubs PII');

  const capturedHtml = readFileSync(fail2.fixturePath, 'utf8');
  assert.ok(!capturedHtml.includes('real.person@privatecorp.example'), 'email stripped');
  assert.ok(!capturedHtml.includes('98765 43210'), 'phone stripped');
  assert.ok(!capturedHtml.includes('sk-secret-token-123456789'), 'token stripped');
  assert.ok(!capturedHtml.includes('Alex Synthetic'), 'name stripped');
  assert.ok(stripPiiFromHtml('<input type="password" value="mySecret123">', []).includes('value=""'));
  assert.ok(stripPiiFromHtml('<input value="mySecret123" type="password">', []).includes('value=""'));

  const updatedLedger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  const driftLogs = updatedLedger.selector_drift_log || [];
  assert.ok(driftLogs.length >= 3, 'drift log entries persisted');
  const lastLog = driftLogs[driftLogs.length - 1];
  assert.equal(lastLog.site, 'greenhouse');
  assert.equal(lastLog.reason, 'repeated_type2_drift_failure');
  assert.ok(!JSON.stringify(driftLogs).includes('Alex Synthetic'), 'drift log scrubs PII');
  assert.ok(rule.id);
});
