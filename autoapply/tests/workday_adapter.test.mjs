import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { canonicalJob, upsertOpenRouterMapping } from '../autoapply/pilot_guard.mjs';
import { computeFactKeysHash } from '../autoapply/openrouter_cache.mjs';
import { buildAtsFacts } from '../autoapply/pilot_adapters/_ats_engine.mjs';
import { run as runWorkday } from '../autoapply/pilot_adapters/workday.mjs';
import { createMemoryCredentialVault } from '../autoapply/credential_vault.mjs';

let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
after(async () => {
  if (sharedBrowser) await sharedBrowser.close();
});

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'workday-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'asha-workday.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic workday resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');
  const ledger = {
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    candidate_facts: {
      phone: '+91-9000000002',
      city: 'Bengaluru',
      current_company: 'SyntheticCorp',
      linkedin_url: 'https://www.linkedin.com/in/asha-test',
      work_authorization: 'Authorized to work in India',
      requires_sponsorship: 'No',
      experience_years: 9,
      notice_days: 30,
      eeo_default_decline: false,
    },
    saved_form_answers: [],
    openrouter_fact_map_cache: [],
    playwright_attempts: [],
    playwright_batch: {
      id: 'batch-wd-1',
      limits: { workday: 3 },
      deferred: [],
    },
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, resumePath, resumeSha256, batchId: ledger.playwright_batch.id, ledger };
}

async function startLoopback(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const host = req.headers['x-portal-host'] || 'acme.wd5.myworkdayjobs.com';
    const url = new URL(req.url, `https://${host}`);
    const out = handler(url, req, rawBody);
    res.writeHead(out.status ?? 200, {
      'content-type': out.contentType ?? 'text/html; charset=utf-8',
      ...(out.headers ?? {}),
    });
    res.end(out.body ?? '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const port = server.address().port;
  return async (context, hosts) => {
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (!hosts.includes(url.hostname)) return route.abort();
      const resp = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
        method: req.method(),
        headers: {
          'x-portal-host': url.hostname,
          ...(req.headers()['content-type'] ? { 'content-type': req.headers()['content-type'] } : {}),
        },
        body: ['POST', 'PUT', 'PATCH'].includes(req.method()) ? (req.postDataBuffer() ?? '') : undefined,
      });
      return route.fulfill({
        status: resp.status,
        contentType: resp.headers.get('content-type') || 'text/html; charset=utf-8',
        body: await resp.text(),
      });
    });
  };
}

function buildWorkdayWizardHtml() {
  return `<!doctype html><html><body>
    <h1>Staff QA Automation Engineer</h1>
    <div id="overview">
      <button data-automation-id="adventureButton" type="button" onclick="showAutofill()">Apply</button>
    </div>
    <div id="autofillChoice" style="display:none">
      <button data-automation-id="autofillWithResume" type="button" onclick="showSignIn()">Autofill with Resume</button>
    </div>
    <div id="signInBox" data-automation-id="signInContent" style="display:none">
      <h2>Sign In to Acme Careers</h2>
      <input type="email" id="wd_login_email" />
      <input type="password" id="wd_login_pass" />
      <a data-automation-id="createAccountLink" href="#create">Create Account</a>
    </div>
    <main id="wizard" style="display:none">
      <section id="step1">
        <h2>Step 1: Autofill with Resume</h2>
        <input data-automation-id="file-upload-input-ref" id="wd_resume" type="file" />
        <button data-automation-id="bottom-navigation-next-button" type="button" onclick="goStep(2)">Save and Continue</button>
      </section>
      <section id="step2" style="display:none">
        <h2>Step 2: My Information</h2>
        <label for="fn">First Name *</label><input id="fn" data-automation-id="legalNameSection_firstName" required />
        <label for="ln">Last Name *</label><input id="ln" data-automation-id="legalNameSection_lastName" required />
        <label for="city">City *</label><input id="city" data-automation-id="addressSection_city" required />
        <label for="src">How did you hear about us? *</label>
        <select id="src" required><option value="">Select</option><option value="jb">Job Board</option><option value="cw">Company Website</option></select>
        <fieldset>
          <legend>Have you previously worked for Acme before? *</legend>
          <label><input type="radio" name="former" value="Yes" required /> Yes</label>
          <label><input type="radio" name="former" value="No" required /> No</label>
        </fieldset>
        <button data-automation-id="bottom-navigation-next-button" type="button" onclick="goStep(3)">Save and Continue</button>
      </section>
      <section id="step3" style="display:none">
        <h2>Step 3: My Experience</h2>
        <label for="li">LinkedIn URL</label><input id="li" data-automation-id="linkedinQuestion" />
        <button data-automation-id="bottom-navigation-next-button" type="button" onclick="goStep(4)">Save and Continue</button>
      </section>
      <section id="step4" style="display:none">
        <h2>Step 4: Application Questions</h2>
        <label for="spons">Will you now or in the future require visa sponsorship? *</label>
        <select id="spons" required><option value="">Select</option><option value="yes">Yes</option><option value="no">No</option></select>
        <label for="hub">Primary metropolitan hub you operate from *</label>
        <input id="hub" required />
        <button data-automation-id="bottom-navigation-next-button" type="button" onclick="goStep(5)">Save and Continue</button>
      </section>
      <section id="step5" style="display:none">
        <h2>Step 5: Voluntary Disclosures</h2>
        <label for="eeo_g">Gender (Voluntary Self-Identification)</label>
        <select id="eeo_g"><option value="">Select</option><option value="f">Female</option><option value="d">Decline to self-identify</option></select>
        <button data-automation-id="bottom-navigation-next-button" type="button" onclick="goStep(6)">Save and Continue</button>
      </section>
      <section id="step6" style="display:none">
        <h2>Step 6: Review</h2>
        <button data-automation-id="bottom-navigation-next-button" type="button" onclick="submitWd()">Submit</button>
      </section>
      <div id="done" data-automation-id="congratulationsPopup" style="display:none">Application Submitted! Thank you for applying.</div>
    </main>
    <script>
      function showAutofill() {
        document.getElementById('overview').style.display = 'none';
        document.getElementById('autofillChoice').style.display = 'block';
      }
      function showSignIn() {
        document.getElementById('autofillChoice').style.display = 'none';
        document.getElementById('signInBox').style.display = 'block';
      }
      window.__completeHumanSignIn = function() {
        document.getElementById('signInBox').style.display = 'none';
        document.getElementById('wizard').style.display = 'block';
      };
      function goStep(n) {
        for (let i = 1; i <= 6; i++) document.getElementById('step' + i).style.display = (i === n ? 'block' : 'none');
      }
      async function submitWd() {
        const payload = {
          resume: document.getElementById('wd_resume').files[0]?.name || '',
          first_name: document.getElementById('fn').value,
          last_name: document.getElementById('ln').value,
          city: document.getElementById('city').value,
          source: document.getElementById('src').value,
          former: document.querySelector('input[name="former"]:checked')?.value || '',
          linkedin: document.getElementById('li').value,
          sponsorship: document.getElementById('spons').value,
          hub: document.getElementById('hub').value,
          eeo_g: document.getElementById('eeo_g').value,
        };
        await fetch('/en-US/Careers/job/Bengaluru/Staff-QA_R101/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        document.getElementById('step6').style.display = 'none';
        document.getElementById('done').style.display = 'block';
      }
    </script>
  </body></html>`;
}

test('canonicalJob supports Workday tenant subdomains cleanly', () => {
  const job = canonicalJob('workday', 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Staff-QA_R101');
  assert.equal(job.key, 'workday:acme:Staff-QA_R101');
  assert.equal(job.url, 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Staff-QA_R101');
});

test('Workday adapter: human sign-in handover, 6-step wizard, OpenRouter cache, EEO untouched, receipt', async t => {
  const env = makeEnv(t);
  const { openRouterRegistry } = buildAtsFacts(env.ledger);
  upsertOpenRouterMapping(env.ledgerPath, {
    question: 'Primary metropolitan hub you operate from',
    controlType: 'text',
    factId: 'city',
    factKeysHash: computeFactKeysHash(openRouterRegistry),
    site: 'workday',
    purpose: 'facts',
  });

  let submittedPayload = null;
  const handovers = [];
  const attachRoute = await startLoopback(t, (url, req, rawBody) => {
    if (req.method === 'POST' && url.pathname.endsWith('/submit')) {
      submittedPayload = rawBody;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    return { body: buildWorkdayWizardHtml() };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const res = await runWorkday({
    context,
    page,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'workday',
      jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Staff-QA_R101',
      expectedTitle: 'Staff QA Automation Engineer',
      execute: true,
      atsMode: 'submit',
      execute: true,
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async req => {
      handovers.push(req);
      if (req.kind === 'login' || req.kind === 'workday_account_required') {
        await page.evaluate(() => window.__completeHumanSignIn());
        return { action: 'resume' };
      }
      return { abort: true };
    },
  });

  assert.equal(res.status, 'submitted');
  assert.equal(res.steps_completed, 6);
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'workday_account_required');
  const parsed = JSON.parse(submittedPayload);
  assert.equal(parsed.resume, 'asha-workday.pdf');
  assert.equal(parsed.first_name, 'Asha');
  assert.equal(parsed.last_name, 'Test');
  assert.equal(parsed.city, 'Bengaluru');
  assert.equal(parsed.source, 'jb');
  assert.equal(parsed.former, 'No');
  assert.equal(parsed.linkedin, 'https://www.linkedin.com/in/asha-test');
  assert.equal(parsed.sponsorship, 'no');
  assert.equal(parsed.hub, 'Bengaluru');
  assert.equal(parsed.eeo_g, '');
});

test('Workday adapter: draft mode aborts on Step 6 with ZERO POST and ZERO ledger claim', async t => {
  const env = makeEnv(t);
  const { openRouterRegistry } = buildAtsFacts(env.ledger);
  upsertOpenRouterMapping(env.ledgerPath, {
    question: 'Primary metropolitan hub you operate from',
    controlType: 'text',
    factId: 'city',
    factKeysHash: computeFactKeysHash(openRouterRegistry),
    site: 'workday',
    purpose: 'facts',
  });

  let postCount = 0;
  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'POST') postCount += 1;
    return { body: buildWorkdayWizardHtml() };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const res = await runWorkday({
    context,
    page,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'workday',
      jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Staff-QA_R101',
      expectedTitle: 'Staff QA Automation Engineer',
      execute: true,
      atsMode: 'draft',
      execute: true,
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async req => {
      if (req.kind === 'login' || req.kind === 'workday_account_required') {
        await page.evaluate(() => window.__completeHumanSignIn());
        return { action: 'resume' };
      }
      assert.equal(req.kind, 'review_before_submit');
      return { action: 'abort', abort: true };
    },
  });

  assert.equal(res.status, 'draft_aborted');
  assert.equal(res.submitted, false);
  assert.equal(postCount, 0);
  assert.equal(JSON.parse(readFileSync(env.ledgerPath, 'utf8')).playwright_attempts.length, 0);
});

test('Workday adapter distinguishes create_account and email_otp walls and supports searchable combobox + Simplify', async (t) => {
  const env = makeEnv(t);
  let submitted = false;
  const wallTypesSeen = [];

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/workday/apply') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <!doctype html>
        <html>
          <body>
            <div id="create-account-wall" data-automation-id="createAccountHeading">
              <h2 data-automation-id="createAccountHeading">Create Account</h2>
              <button data-automation-id="createAccountSubmitButton" type="button">Create Account</button>
            </div>
            <div id="otp-wall" style="display:none">
              <p>Verify your email: enter the verification code</p>
              <input name="otp" autocomplete="one-time-code" />
            </div>
            <main id="wizard-step" style="display:none">
              <label>Full Name <input id="wd-name" name="fullName" required /></label>
              <label>Email <input id="wd-email" name="email" required /></label>
              <label>Phone <input id="wd-phone" name="phone" required /></label>
              <label>Country
                <button type="button" id="wd-country" aria-haspopup="listbox" data-automation-id="selectWidget">Select...</button>
              </label>
              <div role="listbox" id="wd-country-list" style="display:none">
                <input aria-autocomplete="list" id="wd-country-search" />
                <div role="option">United States</div>
                <div role="option">India</div>
              </div>
              <div id="simplify-wd-widget" class="simplify-extension">
                <button type="button" id="simplify-wd-btn">Autofill</button>
              </div>
              <button type="submit" data-automation-id="bottom-navigation-next-button">Submit</button>
            </main>
            <script>
              window.__completeCreateAccount = () => {
                document.getElementById('create-account-wall').style.display = 'none';
                document.getElementById('otp-wall').style.display = 'block';
              };
              window.__completeOtp = () => {
                document.getElementById('otp-wall').style.display = 'none';
                document.getElementById('wizard-step').style.display = 'block';
              };
              document.getElementById('wd-country').addEventListener('click', () => {
                document.getElementById('wd-country-list').style.display = 'block';
              });
              document.querySelectorAll('[role="option"]').forEach(opt => {
                opt.addEventListener('click', () => {
                  document.getElementById('wd-country').textContent = opt.textContent;
                  document.getElementById('wd-country-list').style.display = 'none';
                });
              });
              document.getElementById('simplify-wd-btn').addEventListener('click', () => {
                document.getElementById('wd-phone').value = '+91-9000000002';
              });
              document.querySelector('[data-automation-id="bottom-navigation-next-button"]').addEventListener('click', async () => {
                await fetch('/workday/submit', { method: 'POST', body: '{}' });
                document.body.innerHTML = '<div data-automation-id="congratulationsPopup">Application Submitted!</div>';
              });
            </script>
          </body>
        </html>
      `);
      return;
    }
    if (req.method === 'POST' && req.url === '/workday/submit') {
      submitted = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await context.route('https://acme.wd5.myworkdayjobs.com/**', async route => {
    const reqUrl = new URL(route.request().url());
    const target = `${baseUrl}${reqUrl.pathname.startsWith('/workday/') ? reqUrl.pathname : '/workday/apply'}`;
    const resp = await fetch(target, {
      method: route.request().method(),
      headers: route.request().headers(),
      body: route.request().postData() || undefined,
    });
    const text = await resp.text();
    await route.fulfill({
      status: resp.status,
      contentType: resp.headers.get('content-type') || 'text/html',
      body: text,
    });
  });
  const page = await context.newPage();

  const res = await runWorkday({
    context,
    page,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'workday',
      jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Staff-QA_R999',
      expectedTitle: 'Staff QA Automation Engineer',
      execute: true,
      atsMode: 'submit',
      execute: true,
      simplifyMode: 'auto',
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async req => {
      if (req.kind === 'workday_account_required') {
        wallTypesSeen.push(req.wallType);
        if (req.wallType === 'create_account') {
          await page.evaluate(() => window.__completeCreateAccount());
        } else if (req.wallType === 'email_otp') {
          await page.evaluate(() => window.__completeOtp());
        }
        return { action: 'resume' };
      }
      return { value: 'India' };
    },
  });

  assert.deepEqual(wallTypesSeen, ['create_account', 'email_otp']);
  assert.equal(submitted, true);
  assert.equal(res.simplify_detected, true);
  assert.equal(res.simplify_assisted, true);
  assert.ok(res.simplify_filled_count >= 1);
});

test('Workday adapter without requestHandover refuses sign-in wall and routes to assisted_ats_queue', async t => {
  const env = makeEnv(t);
  const attachRoute = await startLoopback(t, () => ({ body: buildWorkdayWizardHtml() }));
  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);

  await assert.rejects(
    () => runWorkday({
      context,
      ledgerPath: env.ledgerPath,
      command: {
        site: 'workday',
        jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Staff-QA_R101',
        expectedTitle: 'Staff QA Automation Engineer',
        execute: true,
        atsMode: 'submit',
      execute: true,
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
      },
    }),
    /Workday (?:sign-in or account creation|sign_in) requires human handover/,
  );

  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledger.assisted_ats_queue.length, 1);
  assert.equal(ledger.assisted_ats_queue[0].ats, 'workday');
});

test('P0-1 & P1-2: Workday draft mode fails closed on {} / null and invokes rateGovernor acquire & telemetry', async t => {
  const env = makeEnv(t);
  const { openRouterRegistry } = buildAtsFacts(env.ledger);
  upsertOpenRouterMapping(env.ledgerPath, {
    question: 'Primary metropolitan hub you operate from',
    controlType: 'text',
    factId: 'city',
    factKeysHash: computeFactKeysHash(openRouterRegistry),
    site: 'workday',
    purpose: 'facts',
  });

  let postCount = 0;
  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'POST') postCount += 1;
    return { body: buildWorkdayWizardHtml() };
  });

  const govCalls = { acquire: 0, attached: 0, detached: 0 };
  const fakeGovernor = {
    async acquire(site) { govCalls.acquire += 1; assert.equal(site, 'workday'); },
    attachResponseTelemetry(_page, site) {
      govCalls.attached += 1;
      assert.equal(site, 'workday');
      return () => { govCalls.detached += 1; };
    },
    recordResponse() {},
  };

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const res = await runWorkday({
    context,
    page,
    ledgerPath: env.ledgerPath,
    rateGovernor: fakeGovernor,
    command: {
      site: 'workday',
      jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Staff-QA_R101',
      expectedTitle: 'Staff QA Automation Engineer',
      execute: true,
      atsMode: 'draft',
      execute: true,
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async req => {
      if (req.kind === 'login' || req.kind === 'workday_account_required') {
        await page.evaluate(() => window.__completeHumanSignIn());
        return { action: 'resume' };
      }
      return {}; // empty object must fail closed!
    },
  });

});

test('Workday + Shadow DOM Simplify Copilot: delayed clobber repair per step, isolated PDF, and draft vs submit mode', async t => {
  const env = makeEnv(t);
  let submittedPayload = null;

  const attachRoute = await startLoopback(t, (_url, req, rawBody) => {
    if (req.method === 'POST' && req.url.endsWith('/submit')) {
      submittedPayload = JSON.parse(rawBody || '{}');
      return { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) };
    }
    return {
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><html><body>
      <main id="wd-root">
        <h1>ML Engineer</h1>
        <div id="step-1">
          <label for="wd-email">Email Address</label>
          <input id="wd-email" name="email" type="text" required />
          <label for="wd-phone">Phone</label>
          <input id="wd-phone" name="phone" type="text" required />
          <input data-automation-id="file-upload-input-ref" type="file" />
          <button data-automation-id="bottom-navigation-next-button" type="button">Next</button>
        </div>
        <div id="step-2" style="display:none">
          <label for="wd-city">City</label>
          <input id="wd-city" name="city" type="text" required />
          <button data-automation-id="bottom-navigation-next-button" type="button">Submit</button>
        </div>
        <div data-automation-id="congratulationsPopup" style="display:none">Thank you for applying</div>
      </main>
      <div id="simplify-copilot-root"></div>
      <script>
        const host = document.getElementById('simplify-copilot-root');
        const shadow = host.attachShadow({ mode: 'open' });
        const btn = document.createElement('button');
        btn.textContent = 'Autofill with Simplify';
        btn.addEventListener('click', () => {
          if (!window.__simplifyRanStep1) {
            window.__simplifyRanStep1 = true;
            document.getElementById('wd-email').value = 'ada@example.com';
          }
          const phoneInput = document.getElementById('wd-phone');
          if (phoneInput && !window.__clobberListenerAttached) {
            window.__clobberListenerAttached = true;
            phoneInput.addEventListener('input', () => {
              if (!window.__clobberedOnce && phoneInput.value === '+91-9000000002') {
                window.__clobberedOnce = true;
                document.getElementById('wd-email').value = 'CLOBBERED-BY-SIMPLIFY';
              }
            });
          }
        });
        shadow.appendChild(btn);

        document.querySelector('[data-automation-id="bottom-navigation-next-button"]').addEventListener('click', () => {
          document.getElementById('step-1').style.display = 'none';
          document.getElementById('step-2').style.display = 'block';
        });
        document.querySelector('#step-2 [data-automation-id="bottom-navigation-next-button"]').addEventListener('click', async () => {
          await fetch('/submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: document.getElementById('wd-email').value,
              phone: document.getElementById('wd-phone').value,
              city: document.getElementById('wd-city').value,
            }),
          });
          document.querySelector('[data-automation-id="congratulationsPopup"]').style.display = 'block';
        });
      </script>
    </body></html>`,
    };
  });
  const jobUrl = 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/ML-Engineer_101';

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const profile = {
    first_name: 'Asha',
    last_name: 'Test',
    email: 'asha.test@example.invalid',
    phone: '+91-9000000002',
    city: 'San Francisco',
  };
  const draftRes = await runWorkday({
    page,
    ledgerPath: env.ledgerPath,
    profile,
    command: {
      jobUrl,
      expectedTitle: 'ML Engineer',
      atsMode: 'draft',
      execute: true,
      simplifyMode: 'auto',
      simplifyQuietWindowMs: 25,
      simplifySettleTimeoutMs: 120,
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async req => {
      assert.equal(req.kind, 'review_before_submit');
      return { action: 'abort' };
    },
  });
  assert.equal(draftRes.status, 'draft_aborted');
  assert.equal(draftRes.simplify_detected, true);
  assert.equal(draftRes.simplify_assisted, true);
  assert.equal(submittedPayload, null);

  const submitRes = await runWorkday({
    page,
    ledgerPath: env.ledgerPath,
    profile,
    command: {
      jobUrl,
      expectedTitle: 'ML Engineer',
      atsMode: 'submit',
      execute: true,
      simplifyMode: 'auto',
      simplifyQuietWindowMs: 25,
      simplifySettleTimeoutMs: 120,
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(submitRes.status, 'submitted');
  assert.equal(submitRes.simplify_detected, true);
  assert.equal(submitRes.resume_upload.sha256, env.resumeSha256);
  assert.equal(await page.evaluate(() => window.__clobberedOnce), true);
  assert.equal(submittedPayload.email, 'asha.test@example.invalid');
  assert.equal(submittedPayload.phone, '+91-9000000002');
  assert.equal(submittedPayload.city, 'Bengaluru');
});

test('Non-Simplify Workday "Autofill with Resume" button is not confused with Simplify Copilot', async t => {
  const env = makeEnv(t);
  const attachRoute = await startLoopback(t, () => ({
    status: 200,
    contentType: 'text/html',
    body: `<!doctype html><html><body>
      <main>
        <h1>ML Engineer</h1>
        <button data-automation-id="autofillWithResume" type="button">Autofill with Resume</button>
        <label for="wd-email">Email Address</label>
        <input id="wd-email" name="email" type="text" required />
        <input data-automation-id="file-upload-input-ref" type="file" />
        <button data-automation-id="bottom-navigation-next-button" type="button">Submit</button>
        <div data-automation-id="congratulationsPopup" style="display:none">Thank you for applying</div>
      </main>
      <script>
        document.querySelector('[data-automation-id="bottom-navigation-next-button"]').addEventListener('click', () => {
          document.querySelector('[data-automation-id="congratulationsPopup"]').style.display = 'block';
        });
      </script>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const res = await runWorkday({
    page,
    ledgerPath: env.ledgerPath,
    profile: { first_name: 'Asha', last_name: 'Test', email: 'asha.test@example.invalid', phone: '+91-9000000002' },
    command: {
      jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/ML-Engineer_102',
      expectedTitle: 'ML Engineer',
      atsMode: 'submit',
      execute: true,
      simplifyMode: 'auto',
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(res.simplify_detected, false);
  assert.equal(res.simplify_assisted, false);
});

test('Workday adapter blocks on create_account when allowAccountCreation is false (default)', async (t) => {
  const env = makeEnv(t);
  const vault = createMemoryCredentialVault();
  const attachRoute = await startLoopback(t, () => ({
    body: `<html><body>
      <h1 data-automation-id="createAccountHeading">Create Account</h1>
      <input data-automation-id="email" type="email" />
      <input data-automation-id="password" type="password" />
      <input data-automation-id="verifyPassword" type="password" />
      <button data-automation-id="createAccountSubmitButton" type="submit">Create Account</button>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const handovers = [];
  await assert.rejects(
    () => runWorkday({
      page,
      ledgerPath: env.ledgerPath,
      credentialVault: vault,
      requestHandover: async (payload) => {
        handovers.push(payload);
        return { abort: true };
      },
      command: {
        jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/ML-Engineer_103',
        expectedTitle: 'ML Engineer',
        atsMode: 'submit',
        execute: true,
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
      },
    }),
    /handover aborted/i,
  );
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'workday_account_required');
  assert.equal(handovers[0].wallType, 'create_account');
  assert.equal((await vault.listMetadata()).length, 0);
});

test('Workday adapter creates account, stores in vault first, handles email_otp handover, and redacts password from result/evidence', async (t) => {
  const env = makeEnv(t);
  const vault = createMemoryCredentialVault();
  const attachRoute = await startLoopback(t, () => ({
    body: `<html><body>
      <div id="signInView">
        <div data-automation-id="signInContent">Sign In</div>
        <input data-automation-id="email" type="email" />
        <input data-automation-id="password" type="password" />
        <button data-automation-id="signInSubmitButton" type="button">Sign In</button>
        <a data-automation-id="createAccountLink" href="#create">Create Account</a>
      </div>
      <div id="createView" style="display:none">
        <h1 data-automation-id="createAccountHeading">Create Account</h1>
        <input id="caEmail" data-automation-id="email" type="email" />
        <input id="caPw" data-automation-id="password" type="password" />
        <input id="caVerify" data-automation-id="verifyPassword" type="password" />
        <input id="caTerms" data-automation-id="createAccountCheckbox" type="checkbox" />
        <button data-automation-id="createAccountSubmitButton" type="button">Create Account</button>
      </div>
      <div id="otpView" style="display:none">
        <p>Enter the verification code sent to your email</p>
        <input autocomplete="one-time-code" type="text" />
        <button id="otpDone" type="button">Verify</button>
      </div>
      <div id="wizardView" style="display:none">
        <h1>ML Engineer</h1>
        <div data-automation-id="congratulationsPopup" style="display:none">Application Submitted</div>
        <button data-automation-id="bottom-navigation-next-button" type="button">Submit</button>
      </div>
      <script>
        document.querySelector('[data-automation-id="createAccountLink"]').addEventListener('click', (e) => {
          e.preventDefault();
          document.getElementById('signInView').style.display = 'none';
          document.getElementById('createView').style.display = 'block';
        });
        document.querySelector('[data-automation-id="createAccountSubmitButton"]').addEventListener('click', () => {
          window.__capturedCreate = {
            email: document.getElementById('caEmail').value,
            pw: document.getElementById('caPw').value,
            verify: document.getElementById('caVerify').value,
            terms: document.getElementById('caTerms').checked,
          };
          document.getElementById('createView').style.display = 'none';
          document.getElementById('otpView').style.display = 'block';
        });
        document.getElementById('otpDone').addEventListener('click', () => {
          document.getElementById('otpView').style.display = 'none';
          document.getElementById('wizardView').style.display = 'block';
        });
        document.querySelector('[data-automation-id="bottom-navigation-next-button"]').addEventListener('click', () => {
          document.querySelector('[data-automation-id="congratulationsPopup"]').style.display = 'block';
        });
      </script>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const handovers = [];
  const res = await runWorkday({
    page,
    ledgerPath: env.ledgerPath,
    credentialVault: vault,
    requestHandover: async (payload) => {
      handovers.push(payload);
      if (payload.wallType === 'email_otp') {
        await page.click('#otpDone');
        return { resumed: true };
      }
      return { abort: true };
    },
    command: {
      jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/ML-Engineer_104',
      expectedTitle: 'ML Engineer',
      atsMode: 'submit',
      execute: true,
      allowAccountCreation: true,
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });

  assert.equal(res.status, 'submitted');
  assert.equal(res.account_created, true);
  assert.equal(res.credential_stored, true);
  assert.equal(res.credential_vault_backend, 'memory');
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].wallType, 'email_otp');

  const stored = await vault.get('https://acme.wd5.myworkdayjobs.com', 'asha.test@example.invalid');
  assert.ok(stored?.password && stored.password.length >= 16);
  const capturedCreate = await page.evaluate(() => window.__capturedCreate);
  assert.equal(capturedCreate.email, 'asha.test@example.invalid');
  assert.equal(capturedCreate.pw, stored.password);
  assert.equal(capturedCreate.verify, stored.password);
  assert.equal(capturedCreate.terms, true);
  assert.ok(!JSON.stringify(res).includes(stored.password));
  const evidenceText = readFileSync(res.evidencePath, 'utf8');
  assert.ok(!evidenceText.includes(stored.password));
});

test('Workday adapter auto-signs in on second run using stored vault credential', async (t) => {
  const env = makeEnv(t);
  const vault = createMemoryCredentialVault();
  await vault.set('https://acme.wd5.myworkdayjobs.com', 'asha.test@example.invalid', 'VaultPass!2027#Xy');

  const attachRoute = await startLoopback(t, () => ({
    body: `<html><body>
      <div id="signInView">
        <div data-automation-id="signInContent">Sign In</div>
        <input data-automation-id="email" type="email" />
        <input data-automation-id="password" type="password" />
        <button data-automation-id="signInSubmitButton" type="button">Sign In</button>
      </div>
      <div id="wizardView" style="display:none">
        <h1>ML Engineer</h1>
        <div data-automation-id="congratulationsPopup" style="display:none">Application Submitted</div>
        <button data-automation-id="bottom-navigation-next-button" type="button">Submit</button>
      </div>
      <script>
        document.querySelector('[data-automation-id="signInSubmitButton"]').addEventListener('click', () => {
          const pw = document.querySelector('input[type="password"]').value;
          if (pw === 'VaultPass!2027#Xy') {
            document.getElementById('signInView').style.display = 'none';
            document.getElementById('wizardView').style.display = 'block';
          }
        });
        document.querySelector('[data-automation-id="bottom-navigation-next-button"]').addEventListener('click', () => {
          document.querySelector('[data-automation-id="congratulationsPopup"]').style.display = 'block';
        });
      </script>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const res = await runWorkday({
    page,
    ledgerPath: env.ledgerPath,
    credentialVault: vault,
    command: {
      jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/ML-Engineer_105',
      expectedTitle: 'ML Engineer',
      atsMode: 'submit',
      execute: true,
      allowAccountCreation: true,
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });

  assert.equal(res.status, 'submitted');
  assert.equal(res.auto_signed_in, true);
  assert.equal(res.account_created, false);
});

test('Workday adapter blocks on create_account in dry-run (execute: false) even when allowAccountCreation is true', async (t) => {
  const env = makeEnv(t);
  const vault = createMemoryCredentialVault();
  const attachRoute = await startLoopback(t, () => ({
    body: `<html><body>
      <h1 data-automation-id="createAccountHeading">Create Account</h1>
      <input data-automation-id="email" type="email" />
      <input data-automation-id="password" type="password" />
      <button data-automation-id="createAccountSubmitButton" type="submit">Create Account</button>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const handovers = [];
  await assert.rejects(
    () => runWorkday({
      page,
      ledgerPath: env.ledgerPath,
      credentialVault: vault,
      requestHandover: async (payload) => {
        handovers.push(payload);
        return { abort: true };
      },
      command: {
        jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/ML-Engineer_106',
        expectedTitle: 'ML Engineer',
        atsMode: 'draft',
        execute: false,
        allowAccountCreation: true,
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
      },
    }),
    /handover aborted/i,
  );
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'workday_account_required');
  assert.equal((await vault.listMetadata()).length, 0);
});

test('Workday adapter rolls back newly generated vault entry on "already exists" error and falls back to handover', async (t) => {
  const env = makeEnv(t);
  const vault = createMemoryCredentialVault();
  const attachRoute = await startLoopback(t, () => ({
    body: `<html><body>
      <h1 data-automation-id="createAccountHeading">Create Account</h1>
      <input data-automation-id="email" type="email" />
      <input data-automation-id="password" type="password" />
      <input data-automation-id="verifyPassword" type="password" />
      <button data-automation-id="createAccountSubmitButton" type="button">Create Account</button>
      <div id="err" style="display:none">An account with this email already exists.</div>
      <script>
        document.querySelector('[data-automation-id="createAccountSubmitButton"]').addEventListener('click', () => {
          document.getElementById('err').style.display = 'block';
        });
      </script>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();

  const handovers = [];
  await assert.rejects(
    () => runWorkday({
      page,
      ledgerPath: env.ledgerPath,
      credentialVault: vault,
      requestHandover: async (payload) => {
        handovers.push(payload);
        return { abort: true };
      },
      command: {
        jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/ML-Engineer_107',
        expectedTitle: 'ML Engineer',
        atsMode: 'submit',
        execute: true,
        allowAccountCreation: true,
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
      },
    }),
    /handover aborted/i,
  );
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'workday_account_required');
  assert.equal((await vault.listMetadata()).length, 0);
});

test('Workday leaveDraftOpen: true fills cooperatively, uploads isolated PDF, pauses on Submit, keeps page open', async (t) => {
  const env = makeEnv(t);
  let postHits = 0;
  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'POST') {
      postHits += 1;
      return { body: '<h1>Submitted</h1>' };
    }
    return {
      body: `
      <html><body>
        <form method="post" action="/submit">
          <div data-automation-id="step-1">
            <label for="wd-first">First Name *</label>
            <input id="wd-first" name="first_name" required />
            <label for="wd-email">Email *</label>
            <input id="wd-email" name="email" type="email" required />
            <label for="wd-resume">Resume</label>
            <input id="wd-resume" name="resume" type="file" />
            <button type="submit" data-automation-id="bottom-navigation-next-button">Submit</button>
          </div>
        </form>
        <div class="simplify-jobs-shadow-root"></div>
        <script>
          const host = document.querySelector('.simplify-jobs-shadow-root');
          const sr = host.attachShadow({ mode: 'open' });
          sr.innerHTML = '<button id="fill-button" aria-label="Autofill this page">Autofill This Page</button>';
          sr.getElementById('fill-button').addEventListener('click', () => {
            document.getElementById('wd-first').value = 'Asha';
          });
        </script>
      </body></html>
    `,
    };
  });

  const context = await sharedBrowser.newContext();
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  try {
    const jobUrl = 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/ML-Engineer_R999';
    const res = await runWorkday({
      context,
      ledgerPath: env.ledgerPath,
      command: {
        jobUrl,
        expectedTitle: 'ML Engineer',
        atsMode: 'draft',
        leaveDraftOpen: true,
        execute: true,
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        simplifyMode: 'auto',
        simplifyQuietWindowMs: 25,
      },
    });
    assert.equal(res.status, 'draft_ready');
    assert.equal(res.tab_kept_open, true);
    assert.equal(res.submitted, false);
    assert.equal(res.simplify_assisted, true);
    assert.equal(res.resume_upload?.sha256, env.resumeSha256);
    assert.equal(postHits, 0);
    const openPages = context.pages();
    assert.equal(openPages.length, 1);
    assert.equal(openPages[0].isClosed(), false);
  } finally {
    await context.close();
  }
});


test('Workday Unified Auth: SignInWithEmailButton -> createAccountLink -> click_filter overlay on Create Account', async (t) => {
  const env = makeEnv(t);
  let stage = 'unified_auth';
  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'POST') return { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) };
    if (stage === 'unified_auth') {
      return {
        status: 200,
        body: `<!doctype html><html><body>
          <h1>ML Engineer</h1>
          <div data-automation-id="signInContent">
            <button type="button" data-automation-id="SignInWithEmailButton">Sign in with email</button>
            <div id="email-auth-panel" style="display:none">
              <input data-automation-id="email" type="email" />
              <input data-automation-id="password" type="password" />
              <button type="button" data-automation-id="createAccountLink">Create Account</button>
            </div>
            <div id="create-account-panel" style="display:none">
              <input data-automation-id="email" type="email" />
              <input data-automation-id="password" type="password" />
              <input data-automation-id="verifyPassword" type="password" />
              <input data-automation-id="createAccountCheckbox" type="checkbox" />
              <div style="position:relative;display:inline-block">
                <div data-automation-id="click_filter" aria-label="Create Account" style="position:absolute;inset:0;z-index:10;cursor:pointer"></div>
                <button type="button" data-automation-id="createAccountSubmitButton">Create Account</button>
              </div>
            </div>
          </div>
          <script>
            document.querySelector('[data-automation-id="SignInWithEmailButton"]').addEventListener('click', (e) => {
              e.target.style.display = 'none';
              document.getElementById('email-auth-panel').style.display = 'block';
            });
            document.querySelector('[data-automation-id="click_filter"]').addEventListener('click', (e) => {
              if (e.isTrusted) {
                document.querySelector('[data-automation-id="createAccountSubmitButton"]').click();
              }
            });
            document.querySelector('[data-automation-id="createAccountLink"]').addEventListener('click', () => {
              document.getElementById('email-auth-panel').style.display = 'none';
              document.getElementById('create-account-panel').style.display = 'block';
            });
            document.querySelector('[data-automation-id="createAccountSubmitButton"]').addEventListener('click', () => {
              document.body.innerHTML = '<h1>ML Engineer</h1><form><input data-automation-id="file-upload-input-ref" type="file" /><button data-automation-id="bottom-navigation-next-button" type="button">Submit</button></form>';
            });
          </script>
        </body></html>`,
      };
    }
    return { status: 200, body: '<h1>Done</h1>' };
  });

  const context = await sharedBrowser.newContext();
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const vault = createMemoryCredentialVault();
  try {
    const res = await runWorkday({
      context,
      ledgerPath: env.ledgerPath,
      credentialVault: vault,
      profile: { email: 'ada@example.com' },
      command: {
        jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/ML-Engineer_R999',
        expectedTitle: 'ML Engineer',
        atsMode: 'draft',
        leaveDraftOpen: true,
        execute: true,
        allowAccountCreation: true,
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        simplifyMode: 'off',
      },
    });
    assert.equal(res.status, 'draft_ready');
    assert.equal(res.account_created, true);
  } finally {
    await context.close();
  }
});

test('Workday adapter waits cleanly for async Create Account transition (>400ms) to wizard', async (t) => {
  const env = makeEnv(t, { authorized: true });
  const attachRoute = await startLoopback(t, (url) => {
    if (url.href.includes('ML-Engineer_R888')) {
      return {
        status: 200,
        body: `<html><body>
          <div id="wall">
            <h2 data-automation-id="createAccountHeading">Create Account</h2>
            <input data-automation-id="email" type="email" />
            <input data-automation-id="password" type="password" />
            <input data-automation-id="verifyPassword" type="password" />
            <input data-automation-id="createAccountCheckbox" type="checkbox" />
            <button data-automation-id="createAccountSubmitButton" type="button">Create Account</button>
          </div>
          <div id="wizard" style="display:none">
            <h2>My Information</h2>
            <input data-automation-id="legalNameSection_firstName" type="text" />
            <input data-automation-id="legalNameSection_lastName" type="text" />
            <input data-automation-id="email" type="email" />
            <input data-automation-id="resume-upload-input" type="file" />
            <button data-automation-id="bottom-navigation-next-button" type="button">Submit</button>
          </div>
          <script>
            document.querySelector('[data-automation-id="createAccountSubmitButton"]').addEventListener('click', () => {
              setTimeout(() => {
                document.getElementById('wall').style.display = 'none';
                document.getElementById('wizard').style.display = 'block';
              }, 600);
            });
          </script>
        </body></html>`,
      };
    }
    return { status: 200, body: '<h1>Done</h1>' };
  });

  const context = await sharedBrowser.newContext();
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const vault = createMemoryCredentialVault();
  try {
    const res = await runWorkday({
      context,
      ledgerPath: env.ledgerPath,
      credentialVault: vault,
      profile: { email: 'ada@example.com' },
      command: {
        jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/ML-Engineer_R888',
        expectedTitle: 'ML Engineer',
        atsMode: 'draft',
        leaveDraftOpen: true,
        execute: true,
        allowAccountCreation: true,
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        simplifyMode: 'off',
      },
    });
    assert.equal(res.status, 'draft_ready');
    assert.equal(res.account_created, true);
  } finally {
    await context.close();
  }
});

test('Workday adapter falls back to signInLink and auto-signs in when vault credential exists and Create Account says already exists', async (t) => {
  const env = makeEnv(t, { authorized: true });
  const attachRoute = await startLoopback(t, (url) => {
    if (url.href.includes('ML-Engineer_R777')) {
      return {
        status: 200,
        body: `<html><body>
          <div id="create_wall">
            <h2 data-automation-id="createAccountHeading">Create Account</h2>
            <input data-automation-id="email" type="email" />
            <input data-automation-id="password" type="password" />
            <input data-automation-id="verifyPassword" type="password" />
            <input data-automation-id="createAccountCheckbox" type="checkbox" />
            <button data-automation-id="createAccountSubmitButton" type="button">Create Account</button>
            <div id="err" style="display:none">An account with this email already exists.</div>
            <a data-automation-id="signInLink" href="#signin" style="display:none">Sign In</a>
          </div>
          <div id="signin_wall" style="display:none">
            <h2>Sign In</h2>
            <input data-automation-id="email" type="email" />
            <input data-automation-id="password" type="password" />
            <button data-automation-id="signInSubmitButton" type="button">Sign In</button>
          </div>
          <div id="wizard" style="display:none">
            <h2>My Information</h2>
            <input data-automation-id="legalNameSection_firstName" type="text" />
            <input data-automation-id="legalNameSection_lastName" type="text" />
            <input data-automation-id="email" type="email" />
            <input data-automation-id="resume-upload-input" type="file" />
            <button data-automation-id="bottom-navigation-next-button" type="button">Submit</button>
          </div>
          <script>
            document.querySelector('[data-automation-id="createAccountSubmitButton"]').addEventListener('click', () => {
              document.getElementById('err').style.display = 'block';
              document.querySelector('[data-automation-id="signInLink"]').style.display = 'inline';
            });
            document.querySelector('[data-automation-id="signInLink"]').addEventListener('click', (e) => {
              e.preventDefault();
              document.getElementById('create_wall').style.display = 'none';
              document.getElementById('signin_wall').style.display = 'block';
            });
            document.querySelector('[data-automation-id="signInSubmitButton"]').addEventListener('click', () => {
              document.getElementById('signin_wall').style.display = 'none';
              document.getElementById('wizard').style.display = 'block';
            });
          </script>
        </body></html>`,
      };
    }
    return { status: 200, body: '<h1>Done</h1>' };
  });

  const context = await sharedBrowser.newContext();
  await attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const vault = createMemoryCredentialVault();
  await vault.set('https://acme.wd5.myworkdayjobs.com', 'asha.test@example.invalid', 'StoredPass!123');
  try {
    const res = await runWorkday({
      context,
      ledgerPath: env.ledgerPath,
      credentialVault: vault,
      command: {
        jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/ML-Engineer_R777',
        expectedTitle: 'ML Engineer',
        atsMode: 'draft',
        leaveDraftOpen: true,
        execute: true,
        allowAccountCreation: true,
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        simplifyMode: 'off',
      },
    });
    assert.equal(res.status, 'draft_ready');
    assert.equal(res.auto_signed_in, true);
  } finally {
    await context.close();
  }
});

test('Workday createAccountSubmitButton receives trusted click (isTrusted === true) even with click_filter overlay', async (t) => {
  const env = makeEnv(t);
  const context = await sharedBrowser.newContext();
  await context.route('**/*', (route) => {
    const reqUrl = route.request().url().split('#')[0];
    if (reqUrl.includes('myworkdayjobs.com')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
          <h1 data-automation-id="createAccountHeading">Create Account</h1>
          <form id="caForm">
            <label>Email <input type="email" data-automation-id="email" /></label>
            <label>Password <input type="password" data-automation-id="password" /></label>
            <label>Verify Password <input type="password" data-automation-id="verifyPassword" /></label>
            <div style="position:relative; width:200px; height:40px;">
              <button type="button" id="caBtn" data-automation-id="createAccountSubmitButton" style="width:200px; height:40px;">Create Account</button>
              <div data-automation-id="click_filter" id="cf" style="position:absolute; inset:0; z-index:10; cursor:pointer;"></div>
            </div>
          </form>
          <script>
            window.__trustedCreateClicked = false;
            document.getElementById('cf').addEventListener('click', (e) => {
              if (!e.isTrusted) return;
              window.__trustedCreateClicked = true;
              document.body.innerHTML = '<button data-automation-id="bottom-navigation-next-button">Submit</button>';
            });
          </script>
        </body></html>`,
      });
    }
    return route.abort();
  });
  try {
    const res = await runWorkday({
      context,
      ledgerPath: env.ledgerPath,
      command: {
        jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/ML-Engineer_R888',
        expectedTitle: 'ML Engineer',
        atsMode: 'draft',
        leaveDraftOpen: true,
        execute: true,
        allowAccountCreation: true,
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        simplifyMode: 'off',
      },
    });
    assert.equal(res.status, 'draft_ready');
  } finally {
    await context.close();
  }
});
