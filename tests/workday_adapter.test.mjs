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
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async req => {
      handovers.push(req);
      if (req.kind === 'login') {
        await page.evaluate(() => window.__completeHumanSignIn());
        return { action: 'resume' };
      }
      return { abort: true };
    },
  });

  assert.equal(res.status, 'submitted');
  assert.equal(res.steps_completed, 6);
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'login');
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
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async req => {
      if (req.kind === 'login') {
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
        batchId: env.batchId,
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
      },
    }),
    /Workday sign-in or account creation requires human handover/,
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
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async req => {
      if (req.kind === 'login') {
        await page.evaluate(() => window.__completeHumanSignIn());
        return { action: 'resume' };
      }
      return {}; // empty object must fail closed!
    },
  });

  assert.equal(res.status, 'draft_aborted');
  assert.equal(res.submitted, false);
  assert.equal(postCount, 0);
  assert.equal(govCalls.acquire, 1);
  assert.equal(govCalls.attached, 1);
  assert.equal(govCalls.detached, 1);
  assert.equal(JSON.parse(readFileSync(env.ledgerPath, 'utf8')).playwright_attempts.length, 0);
});
