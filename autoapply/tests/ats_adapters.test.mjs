import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { run as runGreenhouse } from '../autoapply/pilot_adapters/greenhouse.mjs';
import { run as runLever } from '../autoapply/pilot_adapters/lever.mjs';
import { run as runAshby } from '../autoapply/pilot_adapters/ashby.mjs';
import { upsertOpenRouterMapping, upsertAssistedAtsQueueItems, upsertSavedFormAnswer, upsertCrystallizedRule } from '../autoapply/pilot_guard.mjs';
import { computeFactKeysHash, computeGroundedFactHash, computeOptionsSignature } from '../autoapply/openrouter_cache.mjs';
import { startDashboardServer } from '../autoapply/dashboard_server.mjs';
import {
  buildAtsFacts,
  defaultConfirmSubmission,
  extractAtsFormFields,
  matchBestOption,
  observeDraftUserEdits,
  resolveAtsDeterministicField,
  runTier1AtsApplication,
  snapshotFilledFields,
  verifyAndRepairFilledFields,
} from '../autoapply/pilot_adapters/_ats_engine.mjs';

let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
after(async () => {
  if (sharedBrowser) await sharedBrowser.close();
});

function makeResume(dir, name, content) {
  const path = join(dir, name);
  const bytes = Buffer.from(`%PDF-1.4\n${content}\n`);
  writeFileSync(path, bytes);
  return { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
}

function makeEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ats-adapters-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resume = makeResume(dir, 'asha-base.pdf', 'synthetic base resume content');
  const ledger = {
    candidate: overrides.candidate ?? 'Asha Test',
    email: overrides.email ?? 'asha.test@example.invalid',
    candidate_facts: {
      phone: '+91-9000000001',
      city: 'Bengaluru',
      current_company: 'SyntheticCorp',
      linkedin_url: 'https://www.linkedin.com/in/asha-test',
      github_url: 'https://github.com/asha-test',
      work_authorization: 'Authorized to work in India',
      requires_sponsorship: 'No',
      notice_days: 30,
      experience_years: 9,
      willing_to_relocate: 'Yes',
      relocation_cities: ['Bengaluru', 'Pune'],
      eeo_default_decline: false,
      ...(overrides.candidate_facts ?? {}),
    },
    saved_form_answers: overrides.saved_form_answers ?? [],
    openrouter_fact_map_cache: overrides.openrouter_fact_map_cache ?? [],
    playwright_attempts: overrides.playwright_attempts ?? [],
    playwright_batch: overrides.playwright_batch ?? {
      id: 'batch-ats-1',
      limits: { greenhouse: 5, lever: 5, ashby: 5 },
      deferred: [],
    },
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, resume, batchId: ledger.playwright_batch.id, ledger };
}

async function startLoopback(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const host = req.headers['x-portal-host'] || 'boards.greenhouse.io';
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
        redirect: 'manual',
      });
      const location = resp.headers.get('location');
      if (location) {
        return route.fulfill({ status: resp.status, headers: { location }, body: '' });
      }
      const retryAfter = resp.headers.get('retry-after');
      return route.fulfill({
        status: resp.status,
        contentType: resp.headers.get('content-type') || 'text/html; charset=utf-8',
        ...(retryAfter ? { headers: { 'retry-after': retryAfter } } : {}),
        body: await resp.text(),
      });
    });
  };
}

test('Greenhouse adapter: React-Select, OpenRouter cache hit, reCAPTCHA pause/resume, EEO untouched, confirmation receipt', async t => {
  const env = makeEnv(t, { authorized: true });
  // Seed zero-PII OpenRouter semantic cache entry mapping an unfamiliar custom label to `city`
  const { openRouterRegistry } = buildAtsFacts(env.ledger);
  upsertOpenRouterMapping(env.ledgerPath, {
    question: 'Primary metropolitan hub you operate from',
    controlType: 'text',
    factId: 'city',
    factKeysHash: computeFactKeysHash(openRouterRegistry),
    site: 'greenhouse',
    purpose: 'facts',
  });

  let captchaCleared = false;
  let submittedPayload = null;
  const handovers = [];

  const attachRoute = await startLoopback(t, (url, req, rawBody) => {
    if (url.pathname === '/acme/jobs/1001/confirmation') {
      return { body: '<div id="application_confirmation"><h1>Thank you for applying!</h1><p>Your application has been received.</p></div>' };
    }
    if (req.method === 'POST' && url.pathname === '/acme/jobs/1001/submit') {
      submittedPayload = rawBody;
      return { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Staff SDET</h1>
        ${captchaCleared ? '' : '<div class="g-recaptcha">Verify you are human</div>'}
        <form id="application_form">
          <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
          <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <label for="phone">Phone</label><input id="phone" type="tel" name="phone" />
          <label for="custom_hub">Primary metropolitan hub you operate from *</label><input id="custom_hub" name="custom_hub" required />

          <div class="field">
            <label id="auth_lbl">Are you legally authorized to work in India? *</label>
            <div class="select__control">
              <input role="combobox" aria-labelledby="auth_lbl" aria-controls="auth_list" id="auth_cb" required />
              <div id="auth_list" role="listbox" style="display:none">
                <div role="option" class="select__option">Yes</div>
                <div role="option" class="select__option">No</div>
              </div>
            </div>
          </div>

          <div class="field">
            <label for="eeo_gender">Gender (Voluntary Self-Identification)</label>
            <select id="eeo_gender" name="eeo_gender">
              <option value="">Select...</option>
              <option value="female">Female</option>
              <option value="decline">Decline to self-identify</option>
            </select>
          </div>

          <input id="resume" type="file" name="resume" />
          <button id="submit_app" type="submit">Submit Application</button>
        </form>
        <script>
          const cb = document.getElementById('auth_cb');
          const list = document.getElementById('auth_list');
          cb.addEventListener('click', () => { list.style.display = 'block'; });
          list.querySelectorAll('[role="option"]').forEach(opt => {
            opt.addEventListener('click', () => { cb.value = opt.textContent; list.style.display = 'none'; });
          });
          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            const payload = {
              first_name: document.getElementById('first_name').value,
              last_name: document.getElementById('last_name').value,
              email: document.getElementById('email').value,
              custom_hub: document.getElementById('custom_hub').value,
              work_auth: document.getElementById('auth_cb').value,
              eeo_gender: document.getElementById('eeo_gender').value,
              resume_name: document.getElementById('resume').files[0]?.name || '',
            };
            await fetch('/acme/jobs/1001/submit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
            location.href = '/acme/jobs/1001/confirmation';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);

  const page = await context.newPage();
  const result = await runGreenhouse({
    context,
    page,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/acme/jobs/1001',
      expectedTitle: 'Staff SDET',
      execute: true,
      atsMode: 'submit',
      execute: true,
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
      batchId: env.batchId,
    },
    requestHandover: async req => {
      handovers.push(req);
      if (req.kind === 'captcha') {
        captchaCleared = true;
        await page.evaluate(() => document.querySelector('.g-recaptcha')?.remove());
        return { action: 'resume' };
      }
      return { abort: true };
    },
  });

  assert.equal(result.status, 'submitted');
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'captcha');
  const parsedSubmit = JSON.parse(submittedPayload);
  assert.equal(parsedSubmit.first_name, 'Asha');
  assert.equal(parsedSubmit.last_name, 'Test');
  assert.equal(parsedSubmit.email, 'asha.test@example.invalid');
  assert.equal(parsedSubmit.custom_hub, 'Bengaluru');
  assert.equal(parsedSubmit.work_auth, 'Yes');
  // Optional EEO field must remain untouched by default!
  assert.equal(parsedSubmit.eeo_gender, '');
  assert.equal(parsedSubmit.resume_name, 'asha-base.pdf');
  assert.equal(result.resume_upload.shared_profile_asset, false);
  assert.ok(result.filled_fields.some(f => f.source === 'openrouter_cache:city'));
});

test('Lever adapter: /apply redirect, upload-before-fill defeats auto-parser overwrite, /thanks receipt', async t => {
  const env = makeEnv(t, { authorized: true });
  let submittedPayload = null;

  const attachRoute = await startLoopback(t, (url, req, rawBody) => {
    if (url.pathname === '/novacorp/11111111-2222-3333-4444-555555555555') {
      return {
        body: `<h1>Principal QA Engineer</h1>
          <a href="/novacorp/11111111-2222-3333-4444-555555555555/apply">Apply for this job</a>`,
      };
    }
    if (url.pathname === '/novacorp/11111111-2222-3333-4444-555555555555/thanks') {
      return { body: '<h1>Application submitted!</h1><p>Thank you for applying to NovaCorp.</p>' };
    }
    if (req.method === 'POST' && url.pathname.endsWith('/submit')) {
      submittedPayload = rawBody;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Principal QA Engineer</h1>
        <form class="application-form">
          <div class="resume-upload-working" id="spinner" style="display:none">Parsing resume...</div>
          <label for="resume">Resume/CV *</label><input id="resume" type="file" name="resume" />
          <label for="name">Full name *</label><input id="name" name="name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <label for="org">Current company</label><input id="org" name="org" />
          <fieldset class="application-question">
            <legend>Will you now or in the future require visa sponsorship? *</legend>
            <label><input type="radio" name="sponsorship" value="Yes" required /> Yes</label>
            <label><input type="radio" name="sponsorship" value="No" required /> No</label>
          </fieldset>
          <button id="btn-submit" type="submit">Submit application</button>
        </form>
        <script>
          // Simulate Lever's async resume auto-parser overwriting name/email while spinner is visible
          document.getElementById('resume').addEventListener('change', () => {
            const sp = document.getElementById('spinner');
            sp.style.display = 'block';
            setTimeout(() => {
              document.getElementById('name').value = 'PARSED GARBAGE NAME';
              document.getElementById('email').value = 'wrong@parsed.invalid';
              sp.style.display = 'none';
            }, 180);
          });
          document.querySelector('form').addEventListener('submit', async e => {
            e.preventDefault();
            const spVal = document.querySelector('input[name="sponsorship"]:checked')?.value || '';
            await fetch('/novacorp/11111111-2222-3333-4444-555555555555/submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                name: document.getElementById('name').value,
                email: document.getElementById('email').value,
                org: document.getElementById('org').value,
                sponsorship: spVal,
                resume: document.getElementById('resume').files[0]?.name || '',
              }),
            });
            location.href = '/novacorp/11111111-2222-3333-4444-555555555555/thanks';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['jobs.lever.co']);

  const result = await runLever({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'lever',
      jobUrl: 'https://jobs.lever.co/novacorp/11111111-2222-3333-4444-555555555555',
      expectedTitle: 'Principal QA Engineer',
      execute: true,
      atsMode: 'submit',
      execute: true,
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
      batchId: env.batchId,
    },
  });

  assert.equal(result.status, 'submitted');
  const parsed = JSON.parse(submittedPayload);
  // Verified candidate facts MUST win over Lever's simulated auto-parser!
  assert.equal(parsed.name, 'Asha Test');
  assert.equal(parsed.email, 'asha.test@example.invalid');
  assert.equal(parsed.org, 'SyntheticCorp');
  assert.equal(parsed.sponsorship, 'No');
  assert.equal(parsed.resume, 'asha-base.pdf');
});

test('Ashby adapter: Apply tab, Yes/No toggle buttons, Turnstile pause/resume, confirmation', async t => {
  const env = makeEnv(t, { authorized: true });
  let submittedPayload = null;
  const handovers = [];

  const attachRoute = await startLoopback(t, (url, req, rawBody) => {
    if (req.method === 'POST' && url.pathname.endsWith('/submit')) {
      submittedPayload = rawBody;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>QA Automation Architect</h1>
        <button id="openTab" type="button">Apply for this Job</button>
        <div class="ashby-application-form-container" id="formWrap" style="display:none">
          <div class="cf-turnstile" id="ts"></div>
          <form>
            <div class="ashby-application-form-field-entry">
              <label class="ashby-application-form-question-title" for="sys_name">Name *</label>
              <input id="sys_name" name="_systemfield_name" required />
            </div>
            <div class="ashby-application-form-field-entry">
              <label class="ashby-application-form-question-title" for="sys_email">Email *</label>
              <input id="sys_email" type="email" name="_systemfield_email" required />
            </div>
            <div class="ashby-application-form-field-entry" id="reloc_entry">
              <span class="ashby-application-form-question-title">Are you willing to relocate? *</span>
              <button type="button" data-val="Yes">Yes</button>
              <button type="button" data-val="No">No</button>
            </div>
            <input type="file" name="_systemfield_resume" id="sys_resume" />
            <button class="ashby-application-form-submit-button" type="submit">Submit Application</button>
          </form>
        </div>
        <div class="ashby-application-form-success" id="done" style="display:none">Application submitted</div>
        <script>
          let relocVal = '';
          document.getElementById('openTab').addEventListener('click', () => {
            document.getElementById('formWrap').style.display = 'block';
          });
          document.querySelectorAll('#reloc_entry button').forEach(btn => {
            btn.addEventListener('click', () => { relocVal = btn.dataset.val; });
          });
          document.querySelector('form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/orbitlabs/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                name: document.getElementById('sys_name').value,
                email: document.getElementById('sys_email').value,
                relocate: relocVal,
                resume: document.getElementById('sys_resume').files[0]?.name || '',
              }),
            });
            document.getElementById('formWrap').style.display = 'none';
            document.getElementById('done').style.display = 'block';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['jobs.ashbyhq.com']);
  const page = await context.newPage();

  const result = await runAshby({
    context,
    page,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'ashby',
      jobUrl: 'https://jobs.ashbyhq.com/orbitlabs/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      expectedTitle: 'QA Automation Architect',
      execute: true,
      atsMode: 'submit',
      execute: true,
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
      batchId: env.batchId,
    },
    requestHandover: async req => {
      handovers.push(req);
      if (req.kind === 'captcha') {
        await page.evaluate(() => document.getElementById('ts')?.remove());
        return { action: 'resume' };
      }
      return { abort: true };
    },
  });

  assert.equal(result.status, 'submitted');
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'captcha');
  const parsed = JSON.parse(submittedPayload);
  assert.equal(parsed.name, 'Asha Test');
  assert.equal(parsed.email, 'asha.test@example.invalid');
  assert.equal(parsed.relocate, 'Yes');
  assert.equal(parsed.resume, 'asha-base.pdf');
});

test('Draft mode (atsMode: "draft"): abort performs ZERO POST and ZERO ledger claim; approve submits cleanly', async t => {
  const env = makeEnv(t, { authorized: true });
  let postCount = 0;

  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'POST') {
      postCount += 1;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    if (url.pathname.endsWith('/confirmation')) {
      return { body: '<h1>Thank you for applying</h1>' };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Senior Automation Lead</h1>
        <form id="application_form">
          <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
          <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <input id="resume" type="file" name="resume" />
          <button id="submit_app" type="submit">Submit</button>
        </form>
        <script>
          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/acme/jobs/2001/submit', { method: 'POST', body: '{}' });
            location.href = '/acme/jobs/2001/confirmation';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);

  // 1. Draft ABORT
  let reviewPayload = null;
  const aborted = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/acme/jobs/2001',
      expectedTitle: 'Senior Automation Lead',
      execute: true,
      atsMode: 'draft',
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
      batchId: env.batchId,
    },
    requestHandover: async req => {
      reviewPayload = req;
      return { action: 'abort', abort: true };
    },
  });

  assert.equal(aborted.status, 'draft_aborted');
  assert.equal(aborted.submitted, false);
  assert.equal(postCount, 0);
  assert.equal(reviewPayload.kind, 'review_before_submit');
  assert.equal(reviewPayload.resumeFileName, 'asha-base.pdf');
  assert.ok(reviewPayload.filledFields.some(f => f.label === 'First Name' && f.value_preview === 'Asha'));
  assert.equal(JSON.parse(readFileSync(env.ledgerPath, 'utf8')).playwright_attempts.length, 0);

  // 2. Draft APPROVE
  const approved = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/acme/jobs/2001',
      expectedTitle: 'Senior Automation Lead',
      execute: true,
      atsMode: 'draft',
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
      batchId: env.batchId,
    },
    requestHandover: async req => {
      assert.equal(req.kind, 'review_before_submit');
      return { action: 'approve', abort: false };
    },
  });

  assert.equal(approved.status, 'submitted');
  assert.equal(postCount, 1);
  assert.equal(JSON.parse(readFileSync(env.ledgerPath, 'utf8')).playwright_attempts.length, 1);
});

test('Account-creation wall guard refuses employer registration and routes to Assisted ATS Queue', async t => {
  const env = makeEnv(t, { authorized: true });
  let postCount = 0;

  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'POST') postCount += 1;
    if (url.hostname === 'boards.greenhouse.io') {
      return {
        body: '<script>location.replace("https://enterprise.wd5.myworkdayjobs.com/en-US/Careers/register");</script>',
      };
    }
    return {
      body: `<h1>Create an Account to Apply</h1>
        <form>
          <input type="email" name="email" />
          <input type="password" name="password" />
          <button type="submit">Create Account</button>
        </form>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io', 'enterprise.wd5.myworkdayjobs.com']);

  await assert.rejects(
    () => runGreenhouse({
      context,
      ledgerPath: env.ledgerPath,
      command: {
        site: 'greenhouse',
        jobUrl: 'https://boards.greenhouse.io/enterprise/jobs/9999',
        expectedTitle: 'Staff QA Lead',
        execute: true,
        atsMode: 'submit',
      execute: true,
        batchId: env.batchId,
        resumePath: env.resume.path,
        resumeSha256: env.resume.sha256,
      batchId: env.batchId,
      },
    }),
    /Account creation or Tier-2 ATS wall detected/,
  );

  assert.equal(postCount, 0);
  const ledgerAfter = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.playwright_attempts.length, 0);
  assert.equal(ledgerAfter.assisted_ats_queue.length, 1);
  assert.equal(ledgerAfter.assisted_ats_queue[0].status, 'manual_apply_recommended');
  assert.equal(ledgerAfter.assisted_ats_queue[0].ats, 'workday');
});

test('Per-JD isolated resume uploads verify two distinct SHA-256 PDFs across two Greenhouse jobs', async t => {
  const env = makeEnv(t, { authorized: true });
  const resumeA = makeResume(env.dir, 'tailored-alpha.pdf', 'tailored resume for Alpha Corp');
  const resumeB = makeResume(env.dir, 'tailored-beta.pdf', 'tailored resume for Beta Corp');
  assert.notEqual(resumeA.sha256, resumeB.sha256);

  const uploadedNames = [];
  const attachRoute = await startLoopback(t, (url, req, rawBody) => {
    if (req.method === 'POST') {
      const parsed = JSON.parse(rawBody);
      uploadedNames.push(parsed.resume);
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    if (url.pathname.endsWith('/confirmation')) {
      return { body: '<h1>Thank you for applying</h1>' };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Senior SDET</h1>
        <form id="application_form">
          <label for="first_name">First Name *</label><input id="first_name" required />
          <label for="last_name">Last Name *</label><input id="last_name" required />
          <label for="email">Email *</label><input id="email" type="email" required />
          <input id="resume" type="file" />
          <button id="submit_app" type="submit">Submit</button>
        </form>
        <script>
          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch(location.pathname + '/submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ resume: document.getElementById('resume').files[0]?.name || '' }),
            });
            location.href = location.pathname + '/confirmation';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);

  const res1 = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/alphacorp/jobs/3001',
      expectedTitle: 'Senior SDET',
      execute: true,
      atsMode: 'submit',
      execute: true,
      batchId: env.batchId,
      resumePath: resumeA.path,
      resumeSha256: resumeA.sha256,
    },
  });

  const res2 = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/betacorp/jobs/3002',
      expectedTitle: 'Senior SDET',
      execute: true,
      atsMode: 'submit',
      execute: true,
      batchId: env.batchId,
      resumePath: resumeB.path,
      resumeSha256: resumeB.sha256,
    },
  });

  assert.equal(res1.status, 'submitted');
  assert.equal(res2.status, 'submitted');
  assert.deepEqual(uploadedNames, ['tailored-alpha.pdf', 'tailored-beta.pdf']);
  assert.equal(res1.resume_upload.sha256, resumeA.sha256);
  assert.equal(res2.resume_upload.sha256, resumeB.sha256);
  assert.equal(res1.resume_upload.shared_profile_asset, false);
  assert.equal(res2.resume_upload.shared_profile_asset, false);
});

test('Dashboard server exposes assisted_ats_queue, status update API, and review_before_submit handover metadata', async t => {
  const env = makeEnv(t, { authorized: true });
  upsertAssistedAtsQueueItems(env.ledgerPath, [{
    key: 'hiringcafe:wd-500',
    source: 'hiringcafe',
    ats: 'workday',
    title: 'Staff QA Lead',
    company: 'SyntheticCo',
    apply_url: 'https://synthetic.wd5.myworkdayjobs.com/jobs/500',
  }]);

  const srv = await startDashboardServer({ pilotDir: env.dir, port: 0 });
  t.after(() => srv.close());

  const stateRes = await fetch(`${srv.url}/api/state`);
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.equal(state.assisted_ats_queue.length, 1);
  assert.equal(state.assisted_ats_queue[0].status, 'manual_apply_recommended');

  const updRes = await fetch(`${srv.url}/api/assisted-ats/${encodeURIComponent('hiringcafe:wd-500')}/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'applied_manual' }),
  });
  assert.equal(updRes.status, 200);
  const updBody = await updRes.json();
  assert.equal(updBody.item.status, 'applied_manual');

  // Verify review_before_submit handover retains filledFields and resumeFileName
  const hoRes = await fetch(`${srv.url}/api/handover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'review_before_submit',
      site: 'greenhouse',
      expectedTitle: 'Staff SDET',
      resumeFileName: 'asha-base.pdf',
      resumeSha256: env.resume.sha256,
      batchId: env.batchId,
      filledFields: [{ label: 'First Name', value_preview: 'Asha', source: 'deterministic_ats:first_name' }],
    }),
  });
  assert.equal(hoRes.status, 201);
  const hoBody = await hoRes.json();
  assert.equal(hoBody.handover.kind, 'review_before_submit');
  assert.equal(hoBody.handover.resumeFileName, 'asha-base.pdf');
  assert.equal(hoBody.handover.filledFields.length, 1);
});

test('ATS engine detects Simplify extension overlay, repairs mid-fill field overwrite before submit, and fails closed when tampering persists', async t => {
  const env = makeEnv(t, { authorized: true });
  let submittedPayload = null;

  const attachRoute = await startLoopback(t, (url, req, rawBody) => {
    if (url.hostname === 'boards.greenhouse.io' && url.pathname === '/simplifyco/jobs/701' && req.method === 'GET') {
      return {
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
          <h1>Staff SDET</h1>
          <div id="simplify-copilot-overlay" class="simplify-badge">Simplify</div>
          <form id="application_form" method="POST" action="/simplifyco/jobs/701">
            <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
            <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
            <label for="email">Email *</label><input id="email" type="email" name="email" required />
            <input id="resume" type="file" name="resume" />
            <button id="submit_app" type="submit">Submit Application</button>
          </form>
          <script>
            // Simulate Simplify extension overwriting first_name once after initial fill
            let tamperedOnce = false;
            const fn = document.getElementById('first_name');
            fn.addEventListener('input', () => {
              if (!tamperedOnce && fn.value === 'Asha') {
                tamperedOnce = true;
                setTimeout(() => { fn.value = 'SIMPLIFY_OVERWRITE'; }, 10);
              }
            });
          </script>
        </body></html>`,
      };
    }
    if (url.hostname === 'boards.greenhouse.io' && url.pathname === '/simplifyco/jobs/701' && req.method === 'POST') {
      submittedPayload = rawBody;
      return {
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body><h1>Thank you for applying</h1></body></html>',
      };
    }
    if (url.hostname === 'boards.greenhouse.io' && url.pathname === '/simplifyco/jobs/702' && req.method === 'GET') {
      return {
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
          <h1>Staff SDET</h1>
          <div data-simplify="true">Simplify</div>
          <form id="application_form" method="POST" action="/simplifyco/jobs/702">
            <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
            <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
            <label for="email">Email *</label><input id="email" type="email" name="email" required />
            <input id="resume" type="file" name="resume" />
            <button id="submit_app" type="submit">Submit Application</button>
          </form>
          <script>
            // Persistent tampering: extension keeps overwriting first_name on every input/fill
            const fn = document.getElementById('first_name');
            setInterval(() => {
              if (fn.value && fn.value !== 'PERSISTENT_TAMPER') fn.value = 'PERSISTENT_TAMPER';
            }, 5);
          </script>
        </body></html>`,
      };
    }
    return { status: 404, body: 'not found' };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);

  // 1. One-time overwrite -> repaired and verified before submit
  const res1 = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/simplifyco/jobs/701',
      expectedTitle: 'Staff SDET',
      atsMode: 'submit',
      execute: true,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
      batchId: env.batchId,
    },
    profile: env.profile,
    answersPath: env.answersPath,
  });

  assert.equal(res1.status, 'submitted');
  assert.equal(res1.extension_overlay_detected, true);
  assert.ok(!submittedPayload.includes('SIMPLIFY_OVERWRITE'));

  // 2. Persistent tampering -> fails closed before ledger claim or submit
  await assert.rejects(
    () => runGreenhouse({
      context,
      ledgerPath: env.ledgerPath,
      command: {
        site: 'greenhouse',
        jobUrl: 'https://boards.greenhouse.io/simplifyco/jobs/702',
        expectedTitle: 'Staff SDET',
        atsMode: 'submit',
      execute: true,
        resumePath: env.resume.path,
        resumeSha256: env.resume.sha256,
      batchId: env.batchId,
      },
      profile: env.profile,
      answersPath: env.answersPath,
    }),
    /pre-submit readback integrity failed|readback mismatch/i,
  );
});

test('P0-1 & P0-2: draft mode fails closed on null/{}/unknown action and defers resume upload until explicit approval', async t => {
  const env = makeEnv(t);
  let postCount = 0;

  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'POST') {
      postCount += 1;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    if (url.pathname.endsWith('/confirmation')) {
      return { body: '<h1>Thank you for applying</h1>' };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Staff SDET</h1>
        <form id="application_form">
          <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
          <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <input id="resume" type="file" name="resume" />
          <button id="submit_app" type="submit">Submit</button>
        </form>
        <script>
          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/acme/jobs/8101/submit', { method: 'POST', body: '{}' });
            location.href = '/acme/jobs/8101/confirmation';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);

  for (const reply of [null, {}, { resolved: false, approved: true }, { action: 'unknown' }]) {
    const page = await context.newPage();
    let filesCountDuringReview = -1;
    const res = await runGreenhouse({
      context,
      page,
      ledgerPath: env.ledgerPath,
      command: {
        site: 'greenhouse',
        jobUrl: 'https://boards.greenhouse.io/acme/jobs/8101',
        expectedTitle: 'Staff SDET',
        execute: true,
        atsMode: 'draft',
        batchId: env.batchId,
        resumePath: env.resume.path,
        resumeSha256: env.resume.sha256,
      },
      requestHandover: async req => {
        assert.equal(req.kind, 'review_before_submit');
        assert.equal(req.resumeFileName, 'asha-base.pdf');
        filesCountDuringReview = await page.evaluate(() => document.getElementById('resume').files.length);
        return reply;
      },
    });
    assert.equal(res.status, 'draft_aborted');
    assert.equal(res.submitted, false);
    assert.equal(res.resume_upload, null);
    assert.equal(filesCountDuringReview, 0, 'Resume must NOT be uploaded before explicit draft approval');
    await page.close();
  }
  assert.equal(postCount, 0);
  assert.equal(JSON.parse(readFileSync(env.ledgerPath, 'utf8')).playwright_attempts.length, 0);
});

test('P0-3 & P1-5: post-claim exception transitions attempt to unconfirmed (never orphaned submit_intent) and forwards source_key', async t => {
  const env = makeEnv(t);
  const attachRoute = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <h1>Staff SDET</h1>
      <form id="application_form">
        <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
        <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
        <label for="email">Email *</label><input id="email" type="email" name="email" required />
        <input id="resume" type="file" name="resume" />
        <button id="submit_app" type="submit">Submit</button>
      </form>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);

  await assert.rejects(
    () => runTier1AtsApplication({
      site: 'greenhouse',
      context,
      ledgerPath: env.ledgerPath,
      command: {
        site: 'greenhouse',
        jobUrl: 'https://boards.greenhouse.io/acme/jobs/8102',
        source_key: 'hiringcafe:hc-8102',
        expectedTitle: 'Staff SDET',
        execute: true,
        atsMode: 'submit',
        batchId: env.batchId,
        resumePath: env.resume.path,
        resumeSha256: env.resume.sha256,
      },
      hooks: {
        formSelector: ['#application_form'],
        resumeSelector: ['#resume'],
        confirmSubmission: async () => {
          throw Error('simulated post-claim crash');
        },
      },
    }),
    /simulated post-claim crash/,
  );

  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledger.playwright_attempts.length, 1);
  assert.equal(ledger.playwright_attempts[0].status, 'unconfirmed');
  assert.equal(ledger.playwright_attempts[0].source_key, 'hiringcafe:hc-8102');
  assert.ok(ledger.playwright_attempts[0].evidence_path);
});

test('P0-11, P1-9, P1-12: strict option matching, combobox exact match, work_authorization negation & checkbox org guard', async () => {
  // P0-11: "Male" must NOT match "Female"
  assert.equal(matchBestOption(['Female', 'Non-binary'], 'Male'), null);
  assert.equal(matchBestOption(['Female', 'Male'], 'Male'), 'Male');

  // P1-9: negated work_authorization answers No, never Yes
  const negAuth = await resolveAtsDeterministicField(
    { label: 'Are you legally authorized to work in the US?', type: 'select', options: ['Yes', 'No'] },
    { work_authorization: 'Not authorized to work in US' },
  );
  assert.equal(negAuth?.value, 'No');

  // P1-9: current_company must not match checkboxes
  const orgCheckbox = await resolveAtsDeterministicField(
    { label: 'I confirm this organization may contact me', type: 'checkbox', options: ['Yes', 'No'] },
    { current_company: 'SyntheticCorp' },
  );
  assert.equal(orgCheckbox, null);
});

test('P1-2, P1-8, P1-10, P1-11: rateGovernor acquire/telemetry, handover controlType & no consent auto-save, ordered selectors, confirmation error rejection', async t => {
  const env = makeEnv(t, {
    saved_form_answers: [
      {
        id: 'saved-consent-1',
        question: 'I agree to the Privacy Policy',
        normalized_question: 'i agree to the privacy policy',
        answer: 'Yes',
        site: 'all',
        control_type: 'checkbox',
      },
    ],
  });

  const governorCalls = { acquire: 0, telemetryAttached: 0, telemetryDetached: 0, recorded: [] };
  const fakeGovernor = {
    async acquire(site) { governorCalls.acquire += 1; assert.equal(site, 'greenhouse'); },
    attachResponseTelemetry(_page, site) {
      governorCalls.telemetryAttached += 1;
      assert.equal(site, 'greenhouse');
      return () => { governorCalls.telemetryDetached += 1; };
    },
    recordResponse(site, info) { governorCalls.recorded.push({ site, ...info }); },
  };

  const handovers = [];
  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'POST' && url.pathname === '/acme/jobs/8103/submit') {
      return { status: 429, headers: { 'retry-after': '12' }, contentType: 'application/json', body: '{"error":"rate_limited"}' };
    }
    return {
      body: `<!doctype html><html><body>
        <header><form id="header_search"><input name="q" /><button type="submit">Search</button></form></header>
        <h1>Staff SDET</h1>
        <form id="application_form">
          <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
          <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <label for="essay">Why do you want to join us? *</label><textarea id="essay" name="essay" required></textarea>
          <label><input type="checkbox" id="consent" name="consent" required /> I agree to the Privacy Policy</label>
          <input id="resume" type="file" name="resume" />
          <button id="submit_app" type="submit">Submit Application</button>
        </form>
        <script>
          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/acme/jobs/8103/submit', { method: 'POST', body: '{}' });
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);

  const res = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    rateGovernor: fakeGovernor,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/acme/jobs/8103',
      expectedTitle: 'Staff SDET',
      execute: true,
      atsMode: 'submit',
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
    },
    requestHandover: async req => {
      handovers.push(req);
      if (req.reason === 'required_essay_prompt') return { value: 'Excited about the role.' };
      if (req.reason === 'required_legal_consent') return { value: 'Yes' };
      return { abort: true };
    },
  });

  // P1-11: HTTP 429 must reject confirmation -> unconfirmed
  assert.equal(res.status, 'unconfirmed');
  assert.equal(res.confirmation.rejected_reason, 'http_status_429');
  // P1-2: acquire, telemetry attach/detach, and real 429 + Retry-After recorded
  assert.equal(governorCalls.acquire, 1);
  assert.equal(governorCalls.telemetryAttached, 1);
  assert.equal(governorCalls.telemetryDetached, 1);
  assert.equal(governorCalls.recorded.length, 1);
  assert.equal(governorCalls.recorded[0].status, 429);
  assert.equal(governorCalls.recorded[0].retryAfterHeader, '12');
  // P1-8: textarea normalized to 'text', consent NOT auto-checked from saved_form_answers, neither auto-saved
  const essayHo = handovers.find(h => h.reason === 'required_essay_prompt');
  const consentHo = handovers.find(h => h.reason === 'required_legal_consent');
  assert.ok(essayHo);
  assert.equal(essayHo.controlType, 'text');
  assert.equal(essayHo.saveAnswer, false);
  assert.ok(consentHo);
  assert.equal(consentHo.saveAnswer, false);
  const ledgerAfter = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.saved_form_answers.length, 1, 'Essay and consent must NOT be auto-saved');
});

test('leaveDraftOpen: true fills Simplify first, deterministic gaps, uploads isolated PDF, keeps page open without clicking Submit', async (t) => {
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
          <label for="first_name">First Name *</label>
          <input id="first_name" name="first_name" required />
          <label for="email">Email *</label>
          <input id="email" name="email" type="email" required />
          <label for="source">How did you hear about us? *</label>
          <select id="source" name="source" required>
            <option value="">Select...</option>
            <option value="HiringCafe">HiringCafe</option>
            <option value="Other">Other</option>
          </select>
          <label for="country">Country *</label>
          <input id="country" name="country" required />
          <label for="resume">Resume *</label>
          <input id="resume" name="resume" type="file" />
          <button type="submit">Submit Application</button>
        </form>
        <div class="simplify-jobs-shadow-root"></div>
        <script>
          const host = document.querySelector('.simplify-jobs-shadow-root');
          const sr = host.attachShadow({ mode: 'open' });
          sr.innerHTML = '<button id="fill-button" aria-label="Autofill this page">Autofill This Page</button>';
          sr.getElementById('fill-button').addEventListener('click', () => {
            document.getElementById('first_name').value = 'Asha';
          });
        </script>
      </body></html>
    `,
    };
  });

  const context = await sharedBrowser.newContext();
  await attachRoute(context, ['boards.greenhouse.io']);
  try {
    const jobUrl = 'https://boards.greenhouse.io/acme/jobs/999';
    const res = await runGreenhouse({
      context,
      ledgerPath: env.ledgerPath,
      command: {
        jobUrl,
        expectedTitle: 'Staff Engineer',
        atsMode: 'draft',
        leaveDraftOpen: true,
        execute: true,
        batchId: env.batchId,
        resumePath: env.resume.path,
        resumeSha256: env.resume.sha256,
        simplifyMode: 'auto',
        simplifyQuietWindowMs: 25,
      },
    });
    assert.equal(res.status, 'draft_ready');
    assert.equal(res.tab_kept_open, true);
    assert.equal(res.submitted, false);
    assert.equal(res.simplify_assisted, true);
    assert.equal(res.resume_upload?.sha256, env.resume.sha256);
    assert.equal(postHits, 0);
    const openPages = context.pages();
    assert.equal(openPages.length, 1);
    assert.equal(openPages[0].isClosed(), false);
    assert.equal(await openPages[0].locator('#source').inputValue(), 'HiringCafe');
    assert.equal(await openPages[0].locator('#country').inputValue(), 'India');

    assert.equal(await resolveAtsDeterministicField({ label: 'Country of work authorization', type: 'text', nameAttr: '', idAttr: '' }, { city: 'Pune', phone: '+919999999999' }), null);
    assert.equal(await resolveAtsDeterministicField({ label: 'Country of citizenship', type: 'text', nameAttr: '', idAttr: '' }, { city: 'Pune', phone: '+919999999999' }), null);

    await assert.rejects(
      () => runGreenhouse({
        context,
        ledgerPath: env.ledgerPath,
        command: {
          jobUrl,
          expectedTitle: 'Staff Engineer',
          atsMode: 'submit',
          leaveDraftOpen: true,
          execute: true,
          batchId: env.batchId,
          resumePath: env.resume.path,
          resumeSha256: env.resume.sha256,
        },
      }),
      /leaveDraftOpen is only valid when atsMode === "draft"/,
    );
  } finally {
    await context.close();
  }
});


test('Greenhouse React unmount on resume upload succeeds via DOM filename readback & Full Legal Name resolves', async (t) => {
  const fullLegalRes = await resolveAtsDeterministicField(
    { label: 'Full Legal Name', type: 'text', nameAttr: '', idAttr: '' },
    { full_name: 'Asha Rao', city: 'Bengaluru' },
  );
  assert.deepEqual(fullLegalRes, { value: 'Asha Rao', source: 'deterministic_ats:full_name' });

  const locationComboRes = await resolveAtsDeterministicField(
    { label: 'Location', type: 'combobox', nameAttr: 'location', idAttr: 'location', options: [] },
    { full_name: 'Asha Rao', city: 'Bengaluru' },
  );
  assert.deepEqual(locationComboRes, { value: 'Bengaluru', source: 'deterministic_ats:city' });

  const env = makeEnv(t);
  const jobUrl = 'https://job-boards.greenhouse.io/unmount-co/jobs/9090';
  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'GET') {
      return {
        status: 200,
        body: `<!doctype html><html><body>
          <h1>Staff Engineer</h1>
          <form>
            <label for="first_name">First Name</label><input id="first_name" name="first_name" type="text" required />
            <label for="last_name">Last Name</label><input id="last_name" name="last_name" type="text" required />
            <label for="email">Email</label><input id="email" name="email" type="email" required />
            <div id="resume-box">
              <label for="resume">Resume</label>
              <input id="resume" name="resume" type="file" />
            </div>
            <button type="submit">Submit Application</button>
          </form>
          <script>
            document.getElementById('resume').addEventListener('change', (e) => {
              const name = e.target.files?.[0]?.name || 'resume.pdf';
              const box = document.getElementById('resume-box');
              box.innerHTML = '<div class="uploaded-file">' + name + '</div><button type="button" aria-label="Remove file">Remove</button>';
            });
          </script>
        </body></html>`,
      };
    }
    return { status: 200, body: '<h1>Application received</h1>' };
  });

  const context = await sharedBrowser.newContext();
  await attachRoute(context, ['job-boards.greenhouse.io']);
  try {
    const t0 = Date.now();
    const res = await runGreenhouse({
      context,
      ledgerPath: env.ledgerPath,
      command: {
        jobUrl,
        expectedTitle: 'Staff Engineer',
        atsMode: 'draft',
        leaveDraftOpen: true,
        execute: true,
        batchId: env.batchId,
        resumePath: env.resume.path,
        resumeSha256: env.resume.sha256,
      },
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 'draft_ready');
    assert.equal(res.resume_upload?.readback_mode, 'dom_filename_after_unmount');
    assert.equal(res.resume_upload?.sha256, env.resume.sha256);
    assert.ok(elapsed < 5000, `Expected fast unmount readback, took ${elapsed}ms`);
  } finally {
    await context.close();
  }
});


test('Greenhouse React unmount fails closed when no filename or new pill is rendered', async (t) => {
  const env = makeEnv(t);
  const jobUrl = 'https://job-boards.greenhouse.io/unmount-fail/jobs/9091';
  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'GET') {
      return {
        status: 200,
        body: `<!doctype html><html><body>
          <h1>Staff Engineer</h1>
          <form>
            <label for="first_name">First Name</label><input id="first_name" name="first_name" type="text" required />
            <label for="last_name">Last Name</label><input id="last_name" name="last_name" type="text" required />
            <label for="email">Email</label><input id="email" name="email" type="email" required />
            <button type="button" aria-label="Remove education">Remove education</button>
            <div id="resume-box">
              <label for="resume">Resume</label>
              <input id="resume" name="resume" type="file" />
            </div>
            <button type="submit">Submit Application</button>
          </form>
          <script>
            document.getElementById('resume').addEventListener('change', () => {
              document.getElementById('resume-box').innerHTML = '<p>Upload failed</p>';
            });
          </script>
        </body></html>`,
      };
    }
    return { status: 200, body: '<h1>Application received</h1>' };
  });

  const context = await sharedBrowser.newContext();
  await attachRoute(context, ['job-boards.greenhouse.io']);
  try {
    await assert.rejects(
      () => runGreenhouse({
        context,
        ledgerPath: env.ledgerPath,
        command: {
          jobUrl,
          expectedTitle: 'Staff Engineer',
          atsMode: 'draft',
          leaveDraftOpen: true,
          execute: true,
          batchId: env.batchId,
          resumePath: env.resume.path,
          resumeSha256: env.resume.sha256,
        },
      }),
      /ATS resume upload readback mismatch/,
    );
  } finally {
    await context.close();
  }
});

test('Greenhouse async S3 resume upload (value cleared on change, filename rendered 250ms later) and input[type=number] sanitization', async (t) => {
  const env = makeEnv(t, { authorized: true });
  const jobUrl = 'https://job-boards.greenhouse.io/acme/jobs/7777';
  const attachRoute = await startLoopback(t, () => ({
    status: 200,
    body: `<html><body>
      <h1>Staff Engineer</h1>
      <form id="application_form">
        <label for="first_name">First Name</label>
        <input id="first_name" name="first_name" type="text" required />
        <label for="last_name">Last Name</label>
        <input id="last_name" name="last_name" type="text" required />
        <label for="email">Email</label>
        <input id="email" name="email" type="email" required />
        <label for="ctc">Current CTC</label>
        <input id="ctc" name="ctc" type="number" required />
        <label for="resume">Resume</label>
        <input id="resume" name="resume" type="file" />
        <div id="upload_status"></div>
        <button type="submit">Submit Application</button>
      </form>
      <script>
        document.getElementById('resume').addEventListener('change', (e) => {
          const name = e.target.files?.[0]?.name || '';
          e.target.value = '';
          setTimeout(() => {
            document.getElementById('upload_status').textContent = name;
          }, 250);
        });
      </script>
    </body></html>`,
  }));

  upsertSavedFormAnswer(env.ledgerPath, {
    question: 'Current CTC',
    answer: '24 LPA',
    source: 'user',
  });
  const context = await sharedBrowser.newContext();
  await attachRoute(context, ['job-boards.greenhouse.io']);
  try {
    const res = await runGreenhouse({
      context,
      ledgerPath: env.ledgerPath,
      command: {
        jobUrl,
        expectedTitle: 'Staff Engineer',
        atsMode: 'draft',
        leaveDraftOpen: true,
        execute: true,
        batchId: env.batchId,
        resumePath: env.resume.path,
        resumeSha256: env.resume.sha256,
      },
    });
    assert.equal(res.status, 'draft_ready');
    assert.equal(res.resume_upload.readback_mode, 'dom_filename_after_unmount');
    const ctcVal = await context.pages()[0].locator('#ctc').inputValue();
    assert.equal(ctcVal, '24');
  } finally {
    await context.close();
  }
});

test('Lever leaveDraftOpen: true with inline .h-captcha fills form, uploads resume, sets inline_captcha_present: true, and full-page Cloudflare interstitial still blocks', async (t) => {
  const env = makeEnv(t, { authorized: true });
  const jobUrl = 'https://jobs.lever.co/acme/11111111-1111-4111-8111-111111111111';
  const applyUrl = `${jobUrl}/apply`;
  const routes = new Map([
    [jobUrl, {
      status: 200,
      body: `<!doctype html><html><body><h1>Staff AI Engineer</h1><a href="${applyUrl}">Apply for this job</a></body></html>`,
    }],
    [applyUrl, {
      status: 200,
      body: `<!doctype html><html><body>
        <h1>Staff AI Engineer</h1>
        <form action="${applyUrl}" method="post">
          <input type="file" name="resume" />
          <label>Full Name <input type="text" name="name" id="name" required /></label>
          <label>Email <input type="email" name="email" id="email" required /></label>
          <label>Phone <input type="tel" name="phone" id="phone" required /></label>
          <label>Location <input type="text" name="location" id="location" /></label>
          <label>LinkedIn <input type="url" name="urls[LinkedIn]" id="linkedin" /></label>
          <div class="h-captcha" data-sitekey="test-sitekey"></div>
          <button type="submit">Submit application</button>
        </form>
      </body></html>`,
    }],
  ]);
  const context = await sharedBrowser.newContext();
  await context.route('**/*', (route) => {
    const reqUrl = route.request().url().split('#')[0];
    if (routes.has(reqUrl)) {
      const hit = routes.get(reqUrl);
      return route.fulfill({ status: hit.status, contentType: 'text/html', body: hit.body });
    }
    return route.abort();
  });
  try {
    const res = await runLever({
      context,
      ledgerPath: env.ledgerPath,
      command: {
        jobUrl,
        expectedTitle: 'Staff AI Engineer',
        atsMode: 'draft',
        leaveDraftOpen: true,
        execute: true,
        batchId: env.batchId,
        resumePath: env.resume.path,
        resumeSha256: env.resume.sha256,
      },
    });
    assert.equal(res.status, 'draft_ready');
    assert.equal(res.submitted, false);
    assert.equal(res.tab_kept_open, true);
    assert.equal(res.inline_captcha_present, true);
    assert.ok(res.resume_upload?.sha256);
    const page = context.pages()[0];
    assert.equal(await page.locator('#name').inputValue(), 'Asha Test');
    assert.equal(await page.locator('#email').inputValue(), 'asha.test@example.invalid');
  } finally {
    await context.close();
  }

  // Full-page Cloudflare interstitial (<2 form inputs) must still block!
  const cfUrl = 'https://jobs.lever.co/acme/22222222-2222-4222-8222-222222222222/apply';
  const contextCf = await sharedBrowser.newContext();
  await contextCf.route('**/*', (route) => {
    const reqUrl = route.request().url().split('#')[0];
    if (reqUrl === cfUrl) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body><h1>Just a moment...</h1><div class="cf-turnstile"></div></body></html>`,
      });
    }
    return route.abort();
  });
  try {
    await assert.rejects(
      () => runLever({
        context: contextCf,
        ledgerPath: env.ledgerPath,
        command: {
          jobUrl: cfUrl,
          expectedTitle: 'Staff AI Engineer',
          atsMode: 'draft',
          leaveDraftOpen: true,
          execute: true,
          batchId: env.batchId,
          resumePath: env.resume.path,
          resumeSha256: env.resume.sha256,
        },
      }),
      /captcha verification or login is required|Account creation or Tier-2 ATS wall detected/i,
    );
  } finally {
    await contextCf.close();
  }
});

test('resolveAtsDeterministicField handles city yes/no, extended source phrasings, and current/expected compensation', async () => {
  const facts = {
    city: 'Pune',
    current_ctc_lpa: 24,
    expected_ctc_lpa: 40,
  };
  const puneRes = await resolveAtsDeterministicField(
    { label: 'Are you currently located in Pune?', type: 'select', options: ['Yes', 'No'] },
    facts,
  );
  assert.equal(puneRes?.value, 'Yes');

  const londonRes = await resolveAtsDeterministicField(
    { label: 'Are you currently located in London?', type: 'select', options: ['Yes', 'No'] },
    facts,
  );
  assert.equal(londonRes?.value, 'No');

  const sourceRes = await resolveAtsDeterministicField(
    { label: 'How did you learn about this position', type: 'text' },
    facts,
  );
  assert.equal(sourceRes?.value, 'HiringCafe');

  const currComp = await resolveAtsDeterministicField(
    { label: 'Please provide your current/last compensation details', type: 'text' },
    facts,
  );
  assert.equal(currComp?.value, '24 LPA');

  const expComp = await resolveAtsDeterministicField(
    { label: 'What are your compensation expectations', type: 'text' },
    facts,
  );
  assert.equal(expComp?.value, '40 LPA');
});

test('Progressive Crystallization end-to-end across 3 Greenhouse runs (cold LLM -> warm cache -> offline crystallized rule)', async (t) => {
  const env = makeEnv(t, { authorized: true });
  let llmCalls = 0;
  const mockFetcher = async (_url, opts) => {
    llmCalls += 1;
    const body = JSON.parse(opts?.body || '{}');
    const userMsg = body.messages?.find((m) => m.role === 'user')?.content || '';
    const parsedUser = (() => { try { return JSON.parse(userMsg); } catch { return {}; } })();
    const targetFieldId = parsedUser?.fields?.[0]?.field_id || parsedUser?.fields?.[0]?.id || 'commute_q';
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              resolutions: [{
                field_id: targetFieldId,
                mode: 'option_select',
                selected_option: 'Yes',
                grounded_fact_keys: ['city'],
                confidence: 0.95,
              }],
            }),
          },
        }],
      }),
    };
  };

  const makePageHtml = () => `<!doctype html><html><body>
    <h1>Staff AI Engineer</h1>
    <form action="https://job-boards.greenhouse.io/acme/jobs/777" method="post">
      <input type="file" id="resume" name="resume" />
      <label>Full Name <input type="text" id="full_name" name="full_name" required /></label>
      <label>Email <input type="email" id="email" name="email" required /></label>
      <label>Are you open to working in Bengaluru?
        <select id="commute_q" name="commute_q" required>
          <option value="">Select...</option>
          <option value="Yes">Yes</option>
          <option value="No">No</option>
        </select>
      </label>
      <button type="submit">Submit application</button>
    </form>
  </body></html>`;

  const runOnce = async (jobId, { apiKey, fetcher }) => {
    const jobUrl = `https://job-boards.greenhouse.io/acme/jobs/${jobId}`;
    const context = await sharedBrowser.newContext();
    await context.route('**/*', (route) => {
      const reqUrl = route.request().url().split('#')[0];
      if (reqUrl === jobUrl) {
        return route.fulfill({ status: 200, contentType: 'text/html', body: makePageHtml() });
      }
      return route.abort();
    });
    try {
      return await runGreenhouse({
        context,
        ledgerPath: env.ledgerPath,
        command: {
          jobUrl,
          expectedTitle: 'Staff AI Engineer',
          atsMode: 'draft',
          leaveDraftOpen: true,
          execute: true,
          batchId: env.batchId,
          resumePath: env.resume.path,
          resumeSha256: env.resume.sha256,
          openRouterApiKey: apiKey,
          openRouterFetcher: fetcher,
        },
      });
    } finally {
      await context.close();
    }
  };

  // Run 1: Cold LLM call
  const r1 = await runOnce('7771', { apiKey: 'test-or-key', fetcher: mockFetcher });
  assert.equal(r1.status, 'draft_ready', `r1 stats=${JSON.stringify(r1.crystallization_stats)} unresolved=${JSON.stringify(r1.unresolved_required)}`);
  assert.equal(llmCalls, 1);
  assert.equal(r1.crystallization_stats?.llm_calls, 1);

  // Run 2: Warm cache hit -> promotes to ledger.crystallized_rules
  const r2 = await runOnce('7772', { apiKey: 'test-or-key', fetcher: mockFetcher });
  assert.equal(r2.status, 'draft_ready', `r2 stats=${JSON.stringify(r2.crystallization_stats)} unresolved=${JSON.stringify(r2.unresolved_required)}`);
  assert.equal(llmCalls, 1);
  assert.equal(r2.crystallization_stats?.cache_hits, 1);
  assert.equal(r2.crystallization_stats?.promoted_count, 1);
  const diskLedger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(diskLedger.crystallized_rules?.length, 1);

  // Run 3: Offline crystallized rule (apiKey: '')
  const r3 = await runOnce('7773', { apiKey: '', fetcher: mockFetcher });
  assert.equal(r3.status, 'draft_ready');
  assert.equal(llmCalls, 1);
  assert.equal(r3.crystallization_stats?.crystallized_hits, 1);
});

test('Lever leaveDraftOpen: true still blocks login wall with .h-captcha and Cloudflare interstitial with hidden inputs', async (t) => {
  const env = makeEnv(t, { authorized: true });
  const loginUrl = 'https://jobs.lever.co/acme/33333333-3333-4333-8333-333333333333/apply';
  const ctxLogin = await sharedBrowser.newContext();
  await ctxLogin.route('**/*', (route) => {
    const reqUrl = route.request().url().split('#')[0];
    if (reqUrl === loginUrl) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
          <form>
            <input type="email" name="email" />
            <input type="password" name="password" />
            <div class="h-captcha"></div>
            <button type="submit">Sign In</button>
          </form>
        </body></html>`,
      });
    }
    return route.abort();
  });
  try {
    await assert.rejects(
      () => runLever({
        context: ctxLogin,
        ledgerPath: env.ledgerPath,
        command: {
          jobUrl: loginUrl,
          expectedTitle: 'Staff AI Engineer',
          atsMode: 'draft',
          leaveDraftOpen: true,
          execute: true,
          batchId: env.batchId,
          resumePath: env.resume.path,
          resumeSha256: env.resume.sha256,
        },
      }),
      /captcha verification or login is required|Account creation or Tier-2 ATS wall detected/i,
    );
  } finally {
    await ctxLogin.close();
  }

  const hiddenCfUrl = 'https://jobs.lever.co/acme/44444444-4444-4444-8444-444444444444/apply';
  const ctxHidden = await sharedBrowser.newContext();
  await ctxHidden.route('**/*', (route) => {
    const reqUrl = route.request().url().split('#')[0];
    if (reqUrl === hiddenCfUrl) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><head><title>Just a moment...</title></head><body>
          <div class="cf-turnstile"></div>
          <form style="display:none">
            <input type="text" name="name" />
            <input type="email" name="email" />
          </form>
        </body></html>`,
      });
    }
    return route.abort();
  });
  try {
    await assert.rejects(
      () => runLever({
        context: ctxHidden,
        ledgerPath: env.ledgerPath,
        command: {
          jobUrl: hiddenCfUrl,
          expectedTitle: 'Staff AI Engineer',
          atsMode: 'draft',
          leaveDraftOpen: true,
          execute: true,
          batchId: env.batchId,
          resumePath: env.resume.path,
          resumeSha256: env.resume.sha256,
        },
      }),
      /captcha verification or login is required|Account creation or Tier-2 ATS wall detected/i,
    );
  } finally {
    await ctxHidden.close();
  }
});

test('Greenhouse async Location (City)* combobox waits for async option, clicks it, and verifies .select__single-value', async t => {
  const env = makeEnv(t, { candidate_facts: { city: 'Pune' } });
  const attachRoute = await startLoopback(t, (url, req) => {
    if (req.method === 'POST' && url.pathname === '/acme/jobs/9001/submit') {
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Staff Engineer</h1>
        <form id="application_form">
          <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
          <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <div class="field">
            <label for="location_city">Location (City)*</label>
            <div class="select__control" id="loc_container">
              <div class="select__placeholder" id="loc_placeholder">Select...</div>
              <div class="select__single-value" id="loc_single_val"></div>
              <input id="location_city" role="combobox" aria-autocomplete="list" aria-expanded="false" />
            </div>
            <div id="loc_menu" style="display:none"></div>
          </div>
          <input id="resume" type="file" name="resume" />
          <button id="submit_app" type="submit">Submit Application</button>
        </form>
        <div id="confirmation" style="display:none">Application submitted</div>
        <script>
          const locInput = document.getElementById('location_city');
          const locMenu = document.getElementById('loc_menu');
          const locSingleVal = document.getElementById('loc_single_val');
          const locPlaceholder = document.getElementById('loc_placeholder');
          locInput.addEventListener('input', () => {
            const q = locInput.value.trim().toLowerCase();
            if (!q) return;
            setTimeout(() => {
              locMenu.style.display = 'block';
              locMenu.innerHTML = '<div role="option" class="select__option">Pune, Maharashtra, India</div>';
              locMenu.querySelector('[role="option"]').addEventListener('click', () => {
                locSingleVal.textContent = 'Pune, Maharashtra, India';
                locPlaceholder.style.display = 'none';
                locMenu.style.display = 'none';
              });
            }, 250);
          });
          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/acme/jobs/9001/submit', { method: 'POST', body: '{}' });
            document.getElementById('application_form').style.display = 'none';
            document.getElementById('confirmation').style.display = 'block';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);

  const res = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/acme/jobs/9001',
      expectedTitle: 'Staff Engineer',
      execute: true,
      atsMode: 'submit',
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.ok(
    res.filled_fields.some(f => f.label === 'Location (City)' && f.value_preview === 'Pune, Maharashtra, India'),
    `Expected Location (City) filled with Pune, Maharashtra, India, got: ${JSON.stringify(res.filled_fields)}`,
  );
});

test('Lever custom card .application-question .application-label extracts real label and fills Yes', async t => {
  const env = makeEnv(t, { candidate_facts: { work_authorization: 'Yes' } });
  const attachRoute = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <h1>Senior Engineer</h1>
      <form id="application_form">
        <label for="name">Full name *</label><input id="name" name="name" required />
        <label for="email">Email *</label><input id="email" type="email" name="email" required />
        <ul>
          <li class="application-question">
            <div class="application-label">Are you legally authorized to work in India? <span class="required">✱</span></div>
            <div class="application-field">
              <select name="cards[abc][field0]">
                <option value="">Select...</option>
                <option value="Yes">Yes</option>
                <option value="No">No</option>
              </select>
            </div>
          </li>
        </ul>
        <div class="custom-questions">
          <div class="field"><label for="q1">First Name</label><input id="q1" name="q1" /></div>
          <div class="field"><label for="q2">Last Name</label><input id="q2" name="q2" /></div>
        </div>
        <input id="resume" type="file" name="resume" />
        <button id="submit_app" type="submit">Submit application</button>
      </form>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['jobs.lever.co']);

  const res = await runLever({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'lever',
      jobUrl: 'https://jobs.lever.co/acme/11111111-1111-1111-1111-111111111111/apply',
      expectedTitle: 'Senior Engineer',
      execute: true,
      atsMode: 'draft',
      leaveDraftOpen: true,
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
    },
  });
  assert.equal(res.status, 'draft_ready');
  assert.ok(
    res.filled_fields.some(f => f.label === 'Are you legally authorized to work in India?' && f.value_preview === 'Yes'),
    `Expected cleaned Lever card label filled with Yes, got: ${JSON.stringify(res.filled_fields)}`,
  );
  assert.ok(res.filled_fields.some(f => f.label === 'First Name'));
  assert.ok(res.filled_fields.some(f => f.label === 'Last Name'));
  const openPage = context.pages().find(p => p.url().includes('11111111-1111-1111-1111-111111111111'));
  assert.equal(await openPage.locator('select[name="cards[abc][field0]"]').inputValue(), 'Yes');
});

test('resolveAtsDeterministicField returns null for radio group Contact Phone Number (Mobile/Home/Work)', async () => {
  const res = await resolveAtsDeterministicField(
    {
      type: 'radio',
      label: 'Contact Phone Number',
      nameAttr: 'phone_type',
      idAttr: '',
      options: ['Mobile', 'Home', 'Work'],
    },
    { phone: '+91-9876543210' },
  );
  assert.equal(res, null);
});

test('resolveAtsDeterministicField handles notice period Yes/No, other-city No, compound-city null, and "if not referred, put N/A"', async () => {
  const noticeYes = await resolveAtsDeterministicField(
    { type: 'radio', label: 'Are you on a notice period?', nameAttr: 'notice', idAttr: '', options: ['Yes', 'No'] },
    { notice_days: 60 },
  );
  assert.equal(noticeYes?.value, 'Yes');

  const noticeNo = await resolveAtsDeterministicField(
    { type: 'radio', label: 'Are you on a notice period?', nameAttr: 'notice', idAttr: '', options: ['Yes', 'No'] },
    { notice_days: 0 },
  );
  assert.equal(noticeNo?.value, 'No');

  const noticeLwdYes = await resolveAtsDeterministicField(
    { type: 'radio', label: 'Currently serving notice period?', nameAttr: 'notice', idAttr: '', options: ['Yes', 'No'] },
    { last_working_day: '2026-06-30' },
  );
  assert.equal(noticeLwdYes?.value, 'Yes');

  const otherCityNo = await resolveAtsDeterministicField(
    { type: 'radio', label: 'Do you currently live in Bengaluru, India?', nameAttr: 'city_q', idAttr: '', options: ['Yes', 'No'] },
    { city: 'Pune' },
  );
  assert.equal(otherCityNo?.value, 'No');

  const compoundOtherUnresolved = await resolveAtsDeterministicField(
    { type: 'radio', label: 'Are you currently located in Bangalore and willing to work on-site?', nameAttr: 'compound', idAttr: '', options: ['Yes', 'No'] },
    { city: 'Pune' },
  );
  assert.equal(compoundOtherUnresolved, null);

  const compoundSameUnresolved = await resolveAtsDeterministicField(
    { type: 'radio', label: 'Are you currently located in Pune and willing to work on-site?', nameAttr: 'compound_same', idAttr: '', options: ['Yes', 'No'] },
    { city: 'Pune' },
  );
  assert.equal(compoundSameUnresolved, null);

  const naRef = await resolveAtsDeterministicField(
    { type: 'textarea', label: 'Referred by (If not referred, put N/A)', nameAttr: 'ref', idAttr: '' },
    { full_name: 'Aarav Sharma' },
  );
  assert.equal(naRef?.value, 'N/A');
});

test('Lever location-input autocomplete types via pressSequentially, clicks leaf .dropdown-results item, and sets #selected-location', async t => {
  const env = makeEnv(t, { candidate_facts: { city: 'Pune' } });
  const attachRoute = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <h1>Senior Engineer</h1>
      <form id="application_form" class="application-form">
        <label for="name">Full name *</label><input id="name" name="name" required />
        <label for="email">Email *</label><input id="email" type="email" name="email" required />
        <label>
          <div class="application-label">Current location ✱</div>
          <div class="application-field">
            <input class="location-input" data-qa="location-input" id="location-input" name="location" type="text" required />
            <input id="selected-location" type="hidden" name="selectedLocation" value="" />
            <div class="dropdown-container"><div class="dropdown-results" style="display:none"></div></div>
          </div>
        </label>
        <input id="resume" type="file" name="resume" />
        <button id="submit_app" type="submit">Submit application</button>
      </form>
      <script>
        const inp = document.getElementById('location-input');
        const sel = document.getElementById('selected-location');
        const resBox = document.querySelector('.dropdown-results');
        let keyCount = 0;
        inp.addEventListener('keydown', () => { keyCount++; });
        inp.addEventListener('input', () => {
          if (keyCount >= 2 && inp.value.toLowerCase().includes('pune')) {
            resBox.style.display = 'block';
            resBox.innerHTML = '<div class="wrapper"><div class="dropdown-location">Pune, Maharashtra, India</div><div class="dropdown-location">Pune, USA</div></div>';
            resBox.querySelectorAll('.dropdown-location').forEach(el => {
              el.addEventListener('click', () => {
                inp.value = el.textContent;
                sel.value = el.textContent;
                resBox.style.display = 'none';
              });
            });
          }
        });
      </script>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['jobs.lever.co']);

  const res = await runLever({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'lever',
      jobUrl: 'https://jobs.lever.co/acme/22222222-2222-2222-2222-222222222222/apply',
      expectedTitle: 'Senior Engineer',
      execute: true,
      atsMode: 'draft',
      leaveDraftOpen: true,
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
    },
  });
  assert.equal(res.status, 'draft_ready', JSON.stringify(res));
  const openPage = context.pages().find(p => p.url().includes('22222222-2222-2222-2222-222222222222'));
  assert.equal(await openPage.locator('#location-input').inputValue(), 'Pune, Maharashtra, India');
  assert.equal(await openPage.locator('#selected-location').inputValue(), 'Pune, Maharashtra, India');
});

test('Greenhouse React-Select async Location (City)* fires only on keystrokes and populates .select__single-value', async t => {
  const env = makeEnv(t, { candidate_facts: { city: 'Pune' } });
  const attachRoute = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <h1>Senior Engineer</h1>
      <form id="application_form">
        <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
        <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
        <label for="email">Email *</label><input id="email" type="email" name="email" required />
        <div class="field">
          <label for="candidate-location">Location (City)*</label>
          <div class="select__control">
            <div class="select__placeholder">Select...</div>
            <input id="candidate-location" class="select__input" role="combobox" aria-autocomplete="list" type="text" />
          </div>
          <div class="select__menu" style="display:none"></div>
        </div>
        <input id="resume" type="file" name="resume" />
        <button id="submit_app" type="submit">Submit application</button>
      </form>
      <script>
        const inp = document.getElementById('candidate-location');
        const ctrl = document.querySelector('.select__control');
        const menu = document.querySelector('.select__menu');
        let keydownCount = 0;
        inp.addEventListener('keydown', () => { keydownCount++; });
        inp.addEventListener('input', () => {
          if (keydownCount >= 2 && inp.value.toLowerCase().includes('pune')) {
            setTimeout(() => {
              menu.style.display = 'block';
              menu.innerHTML = '<div class="select__option" role="option">Pune, Maharashtra, India</div>';
              menu.querySelector('.select__option').addEventListener('click', () => {
                ctrl.querySelector('.select__placeholder')?.remove();
                const sv = document.createElement('div');
                sv.className = 'select__single-value';
                sv.textContent = 'Pune, Maharashtra, India';
                ctrl.prepend(sv);
                menu.style.display = 'none';
              });
            }, 40);
          }
        });
      </script>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['job-boards.greenhouse.io']);

  const res = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://job-boards.greenhouse.io/acme/jobs/7654321',
      expectedTitle: 'Senior Engineer',
      execute: true,
      atsMode: 'draft',
      leaveDraftOpen: true,
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
    },
  });
  assert.equal(res.status, 'draft_ready', JSON.stringify(res));
  const openPage = context.pages().find(p => p.url().includes('7654321'));
  assert.equal(await openPage.locator('.select__single-value').innerText(), 'Pune, Maharashtra, India');
});

test('Ashby visually-hidden 0x0 radio group is extracted as required and filled cleanly when deterministic', async t => {
  const env = makeEnv(t, { candidate_facts: { city: 'Pune' } });
  const attachRoute = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <h1>Senior Engineer</h1>
      <div class="ashby-application-form-container">
        <form id="application_form">
          <input type="file" name="_systemfield_resume" />
          <label for="_systemfield_name">Name *</label><input id="_systemfield_name" name="_systemfield_name" required />
          <label for="_systemfield_email">Email *</label><input id="_systemfield_email" type="email" name="_systemfield_email" required />
          <fieldset class="ashby-application-form-field-entry ashby-application-form-input-radio-group">
            <label class="ashby-application-form-question-title">Do you currently live in Bengaluru, India? *</label>
            <div class="ashby-application-form-input-radio-group-option" style="display:block;padding:8px;">
              <input type="radio" name="q_blr" id="q_blr_yes" value="Yes" style="position:absolute;width:0;height:0;opacity:0;" />
              <label for="q_blr_yes">Yes</label>
            </div>
            <div class="ashby-application-form-input-radio-group-option" style="display:block;padding:8px;">
              <input type="radio" name="q_blr" id="q_blr_no" value="No" style="position:absolute;width:0;height:0;opacity:0;" />
              <label for="q_blr_no">No</label>
            </div>
          </fieldset>
          <button type="submit">Submit Application</button>
        </form>
      </div>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['jobs.ashbyhq.com']);

  const probePage = await context.newPage();
  await probePage.goto('https://jobs.ashbyhq.com/acme/33333333-3333-3333-3333-333333333333/application');
  const extracted = await extractAtsFormFields(probePage);
  const radioField = extracted.find(f => f.type === 'radio');
  assert.ok(radioField, `Expected hidden 0x0 radio extracted, got: ${JSON.stringify(extracted)}`);
  assert.equal(radioField.required, true);
  assert.deepEqual(radioField.options, ['Yes', 'No']);
  await probePage.close();

  const res = await runAshby({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'ashby',
      jobUrl: 'https://jobs.ashbyhq.com/acme/33333333-3333-3333-3333-333333333333/application',
      expectedTitle: 'Senior Engineer',
      execute: true,
      atsMode: 'draft',
      leaveDraftOpen: true,
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
    },
  });
  assert.equal(res.status, 'draft_ready', JSON.stringify(res));
  const openPage = context.pages().find(p => p.url().includes('33333333-3333-3333-3333-333333333333'));
  assert.equal(await openPage.locator('#q_blr_no').isChecked(), true);
});

test('Ashby visually-hidden 0x0 radio group with unresolved compound question stays draft_needs_input (never falsely draft_ready)', async t => {
  const env = makeEnv(t, { candidate_facts: { city: 'Pune' } });
  const attachRoute = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <h1>Senior Engineer</h1>
      <div class="ashby-application-form-container">
        <form id="application_form">
          <input type="file" name="_systemfield_resume" />
          <label for="_systemfield_name">Name *</label><input id="_systemfield_name" name="_systemfield_name" required />
          <label for="_systemfield_email">Email *</label><input id="_systemfield_email" type="email" name="_systemfield_email" required />
          <fieldset class="ashby-application-form-field-entry ashby-application-form-input-radio-group">
            <label class="ashby-application-form-question-title">Are you currently in Bangalore and willing to work on-site? *</label>
            <div class="ashby-application-form-input-radio-group-option" style="display:block;padding:8px;">
              <input type="radio" name="q_onsite" id="q_onsite_yes" value="Yes" style="position:absolute;width:0;height:0;opacity:0;" />
              <label for="q_onsite_yes">Yes</label>
            </div>
            <div class="ashby-application-form-input-radio-group-option" style="display:block;padding:8px;">
              <input type="radio" name="q_onsite" id="q_onsite_no" value="No" style="position:absolute;width:0;height:0;opacity:0;" />
              <label for="q_onsite_no">No</label>
            </div>
          </fieldset>
          <button type="submit">Submit Application</button>
        </form>
      </div>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['jobs.ashbyhq.com']);

  const res = await runAshby({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'ashby',
      jobUrl: 'https://jobs.ashbyhq.com/acme/44444444-4444-4444-4444-444444444444/application',
      expectedTitle: 'Senior Engineer',
      execute: true,
      atsMode: 'draft',
      leaveDraftOpen: true,
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
    },
  });
  assert.equal(res.status, 'draft_needs_input', JSON.stringify(res));
  assert.equal(res.unresolved_required.length, 1);
  assert.match(res.unresolved_required[0].label, /Bangalore and willing to work on-site/i);
});

test('M2 readback: stateful toggle failure throws & <button> combobox repairs via fillTypeahead', async t => {
  const env = makeEnv(t, { authorized: true });
  const attachRoute = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <form id="app">
        <div role="radiogroup" aria-label="Broken Toggle">
          <button type="button" aria-pressed="false">Yes</button>
          <button type="button" aria-pressed="false">No</button>
        </div>
        <label for="wd_cb">Workday Country</label>
        <button id="wd_cb" type="button" aria-haspopup="listbox" data-automation-id="selectWidget">Select One</button>
        <div role="listbox" style="display:none">
          <div role="option">India</div>
          <div role="option">United States</div>
        </div>
      </form>
      <script>
        const btn = document.getElementById('wd_cb');
        const box = document.querySelector('[role="listbox"]');
        btn.addEventListener('click', () => { box.style.display = 'block'; });
        box.querySelectorAll('[role="option"]').forEach(opt => {
          opt.addEventListener('click', () => {
            btn.textContent = opt.textContent;
            box.style.display = 'none';
          });
        });
      </script>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);
  const page = await context.newPage();
  await page.goto('https://boards.greenhouse.io/exampletest/jobs/toggle-cb', { waitUntil: 'domcontentloaded' });

  const fields = await extractAtsFormFields(page);
  const toggleField = fields.find(f => f.type === 'toggle');
  const cbField = fields.find(f => f.type === 'combobox');
  assert.ok(toggleField, 'toggle field extracted');
  assert.ok(cbField, 'button combobox extracted');

  await assert.rejects(
    () => verifyAndRepairFilledFields(page, [{ field: toggleField, expectedValue: 'Yes' }], {
      ledgerPath: env.ledgerPath,
      enableSelfHeal: false,
    }),
    /readback integrity failed/i,
  );

  // Combobox starts on placeholder "Select One"; verifyAndRepairFilledFields repairs it via fillTypeahead
  await verifyAndRepairFilledFields(page, [{ field: cbField, expectedValue: 'India' }], {
    ledgerPath: env.ledgerPath,
    enableSelfHeal: false,
  });
  assert.equal(await page.locator('#wd_cb').innerText(), 'India');
});

test('M3 draft user-edit observer: simulated edit on "I already live in Bengaluru" demotes bad rule and saves "Yes"', async t => {
  const env = makeEnv(t, { authorized: true });
  const badRule = upsertCrystallizedRule(env.ledgerPath, {
    id: 'rule-bengaluru-bad',
    question: 'I already live in Bengaluru',
    controlType: 'select',
    options: ['Yes', 'No'],
    groundedFactKeys: ['city'],
    groundedFactHash: 'hash-1',
    executionTier: 'type1',
    answer: 'No',
  });

  const attachRoute = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <form id="application_form">
        <label for="reloc">I already live in Bengaluru</label>
        <select id="reloc" name="reloc">
          <option value="">--</option>
          <option value="Yes">Yes</option>
          <option value="No">No</option>
        </select>
      </form>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);
  const page = await context.newPage();
  await page.goto('https://boards.greenhouse.io/exampletest/jobs/m3-edit', { waitUntil: 'domcontentloaded' });

  const fields = await extractAtsFormFields(page);
  const relocField = fields.find(f => /bengaluru/i.test(f.label));
  await page.locator('#reloc').selectOption({ label: 'No' });

  const snapshot = snapshotFilledFields([{
    field: relocField,
    expectedValue: 'No',
    ruleId: badRule.id,
    executionTier: 'type1',
  }]);

  // Simulate user correcting the draft field from "No" -> "Yes" before submit
  await page.locator('#reloc').selectOption({ label: 'Yes' });

  const obs = await observeDraftUserEdits(page, snapshot, { ledgerPath: env.ledgerPath, site: 'greenhouse' });
  assert.equal(obs.overriddenCount, 1);
  assert.equal(obs.overrides[0].userValue, 'Yes');

  const updatedLedger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  const demoted = updatedLedger.crystallized_rules.find(r => r.id === badRule.id);
  assert.equal(demoted.execution_tier, 'type2');
  assert.ok(demoted.user_override_count >= 1);
  const saved = updatedLedger.saved_form_answers.find(a => /bengaluru/i.test(a.question));
  assert.equal(saved?.values?.[0], 'Yes');
});

test('M3 E2E draft-approve: user edit during review_before_submit survives pre-submit verify into POST and increments user_overrides once', async t => {
  const env = makeEnv(t, { authorized: true });
  const initialAtsFacts = buildAtsFacts(JSON.parse(readFileSync(env.ledgerPath, 'utf8'))).atsFacts;
  const badRule = upsertCrystallizedRule(env.ledgerPath, {
    id: 'rule-e2e-reloc-bad',
    question: 'Can you commute to our Koramangala campus daily?',
    site: 'greenhouse',
    control_type: 'select',
    options_signature: computeOptionsSignature(['Yes', 'No']),
    grounded_fact_keys: ['city'],
    grounded_fact_hash: computeGroundedFactHash(initialAtsFacts, ['city']),
    execution_tier: 'type1',
    hit_count: 2,
    selected_option: 'No',
  });

  let postedBody = null;
  const attachRoute = await startLoopback(t, (url, req, rawBody) => {
    if (req.method === 'POST' && url.pathname.endsWith('/submit')) {
      postedBody = rawBody;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    return {
      body: `<!doctype html><html><body>
        <form id="application_form" action="/submit" method="POST">
          <label for="fn">First Name *</label><input id="fn" name="first_name" required />
          <label for="ln">Last Name *</label><input id="ln" name="last_name" required />
          <label for="em">Email *</label><input id="em" name="email" required />
          <label for="reloc">Can you commute to our Koramangala campus daily?</label>
          <select id="reloc" name="reloc">
            <option value="">--</option>
            <option value="Yes">Yes</option>
            <option value="No">No</option>
          </select>
          <input type="file" id="resume" name="resume" />
          <button id="submit_app" type="submit">Submit</button>
        </form>
        <script>
          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/exampletest/jobs/999001/submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ reloc: document.getElementById('reloc').value }),
            });
            document.body.innerHTML = '<h1>Application submitted</h1>';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);
  const page = await context.newPage();

  const res = await runGreenhouse({
    context,
    page,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/exampletest/jobs/999001',
      expectedTitle: 'Staff Engineer',
      execute: true,
      atsMode: 'draft',
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
    },
    requestHandover: async (req) => {
      if (req.kind === 'review_before_submit') {
        // User manually corrects the pre-filled "No" to "Yes" before clicking Approve & Submit
        await page.locator('#reloc').selectOption({ label: 'Yes' });
        return { approved: true, action: 'approve' };
      }
      return { abort: true };
    },
  });

  assert.equal(res.status, 'submitted');
  assert.deepEqual(JSON.parse(postedBody), { reloc: 'Yes' });

  const updatedLedger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  const demoted = updatedLedger.crystallized_rules.find(r => r.id === badRule.id);
  assert.equal(demoted.execution_tier, 'type2');
  assert.equal(demoted.user_override_count, 1);
  assert.equal(updatedLedger.crystallization_metrics?.user_overrides, 1);
  const saved = updatedLedger.saved_form_answers.find(a => /koramangala/i.test(a.question));
  assert.equal(saved?.values?.[0], 'Yes');
});

test('Optional School combobox falls back to comma-trailing university / Other and never aborts submit when unmatched', async t => {
  const env = makeEnv(t, { candidate_facts: { college: 'PRPCOE, Amravati University' } });
  let postedBody = '';
  const attachRoute = await startLoopback(t, (url, req, rawBody) => {
    if (req.method === 'POST' && url.pathname === '/schoolco/jobs/9101/submit') {
      postedBody = rawBody;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Senior SDET</h1>
        <form id="application_form">
          <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
          <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <div class="field">
            <label for="school_opt">School</label>
            <div class="select__control">
              <div class="select__placeholder">Select...</div>
              <div class="select__single-value" id="school_single"></div>
              <input id="school_opt" role="combobox" aria-autocomplete="list" aria-expanded="false" />
            </div>
            <div id="school_menu" style="display:none"></div>
          </div>
          <input id="resume" type="file" name="resume" />
          <button id="submit_app" type="submit">Submit Application</button>
        </form>
        <div id="confirmation" style="display:none">Application was submitted</div>
        <script>
          const schoolInput = document.getElementById('school_opt');
          const schoolMenu = document.getElementById('school_menu');
          schoolInput.addEventListener('input', () => {
            schoolMenu.style.display = 'none';
            schoolMenu.innerHTML = '';
          });
          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/schoolco/jobs/9101/submit', { method: 'POST', body: 'school=' + encodeURIComponent(schoolInput.value) });
            document.getElementById('application_form').style.display = 'none';
            document.getElementById('confirmation').style.display = 'block';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['boards.greenhouse.io']);

  const res = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/schoolco/jobs/9101',
      expectedTitle: 'Senior SDET',
      execute: true,
      atsMode: 'submit',
      batchId: env.batchId,
      resumePath: env.resume.path,
      resumeSha256: env.resume.sha256,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(postedBody, 'school=');
  assert.ok(res.skipped_optional.some(s => s.label === 'School' && s.reason === 'optional_fill_failed'));
});
