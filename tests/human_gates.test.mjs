import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { advancePilotBatch } from '../autoapply/pilot_guard.mjs';
import { detectHumanGate } from '../autoapply/pilot_adapters/_shared.mjs';
import { run as runCutshort } from '../autoapply/pilot_adapters/cutshort.mjs';
import { run as runHirist } from '../autoapply/pilot_adapters/hirist.mjs';
import { run as runInstahyre } from '../autoapply/pilot_adapters/instahyre.mjs';
import { resolveDeterministicFact, run as runNaukri } from '../autoapply/pilot_adapters/naukri.mjs';

function makeFixtureEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'human-gates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic human gate test resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');
  const ledger = {
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    candidate_facts: overrides.candidate_facts ?? {
      current_ctc_lpa: '12',
      fixed_ctc_lpa: '10',
      variable_ctc_lpa: '2',
      expected_ctc_lpa: '16',
      notice_days: 30,
      notice_period_label: '30 days',
      city: 'Bengaluru',
      willing_to_relocate: 'Yes',
    },
    sites: overrides.sites ?? {},
    playwright_batch: overrides.playwright_batch ?? {
      id: 'batch-gates-1',
      limits: { cutshort: 1, hirist: 1, naukri: 1, instahyre: 1 },
      deferred: [],
    },
    saved_form_answers: overrides.saved_form_answers ?? [],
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
      const location = resp.headers.get('location');
      if (location) {
        return route.fulfill({ status: resp.status, headers: { location }, body: '' });
      }
      return route.fulfill({
        status: resp.status,
        contentType: 'text/html; charset=utf-8',
        body: await resp.text(),
      });
    });
  };
}

const noopCapture = async (page, stage) => ({ stage, url: page.url(), synthetic: true });

test('naukri login wall pauses via requestHandover, resumes, and submits the exact same job', async t => {
  // uses sharedBrowser

  let loggedIn = false;
  let applied = false;
  let jobLoads = 0;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (!loggedIn) {
      return {
        body: '<h1>Sign in to continue</h1><p>Session expired</p><input type="password" name="pwd" />',
      };
    }
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<h1>Profile</h1><p>Asha Test</p><p>asha.test@example.invalid</p>
          <p>Resume headline</p><input id="attachCV" type="file" accept=".pdf" />
          <div id="naukriToast" style="display:none">Resume has been successfully uploaded</div>
          <script>
            document.getElementById('attachCV').addEventListener('change', () => {
              document.getElementById('naukriToast').style.display = 'block';
            });
          </script>`,
      };
    }
    if (url.pathname === '/job-listings-sdet-role-123456789012') {
      jobLoads += 1;
      if (jobLoads >= 3) applied = true;
      return {
        body: applied
          ? '<h1>SDET Role</h1><button>Applied</button>'
          : `<h1>SDET Role</h1><button id="apply-button">Apply</button>
             <div id="status"></div>
             <script>
               document.getElementById('apply-button').addEventListener('click', () => {
                 document.getElementById('status').innerText = 'You have successfully applied';
               });
             </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeFixtureEnv(t);
  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['www.naukri.com', 'naukri.com']);

  const handovers = [];
  const res = await runNaukri({
    context,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      op: 'run',
      site: 'naukri',
      execute: true,
      batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-sdet-role-123456789012',
      expectedTitle: 'SDET Role',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async payload => {
      handovers.push(payload);
      loggedIn = true;
      return { resume: true };
    },
  });
  // Simulate applied state after submit for history reconciliation.
  assert.equal(res.status, 'submitted');
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'login');
  assert.equal(handovers[0].site, 'naukri');
  const evidence = JSON.parse(readFileSync(res.evidencePath, 'utf8'));
  assert.equal(evidence.human_gates?.length, 1);
  assert.equal(evidence.human_gates[0].kind, 'login');
});

test('instahyre mobile OTP gate pauses via requestHandover, resumes, and submits the exact same job', async t => {
  // uses sharedBrowser

  let otpCleared = false;
  let applied = false;
  let jobLoads = 0;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (!otpCleared) {
      return {
        body: '<h1>Verify your mobile</h1><p>Enter OTP to continue</p><input name="otp" /><button>Send OTP</button>',
      };
    }
    if (url.pathname === '/candidate/opportunities/') {
      return { body: '<h1>Opportunities</h1>' };
    }
    if (url.pathname === '/candidate/profile/') {
      return {
        body: `<h1>Profile</h1><p>Asha Test</p><p>asha.test@example.invalid</p>
          <input id="cv" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume uploaded successfully</div>
          <script>
            document.getElementById('cv').addEventListener('change', () => {
              document.getElementById('toast').style.display = 'block';
            });
          </script>`,
      };
    }
    if (url.pathname === '/job-99001-qa-lead') {
      jobLoads += 1;
      if (jobLoads >= 3) applied = true;
      return {
        body: applied
          ? '<h1>QA Lead</h1><button>Applied</button>'
          : `<h1>QA Lead</h1><button id="applyBtn">Apply</button>
             <div id="msg"></div>
             <script>
               document.getElementById('applyBtn').addEventListener('click', () => {
                 document.getElementById('msg').innerText = 'Successfully applied';
               });
             </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeFixtureEnv(t);
  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['www.instahyre.com', 'instahyre.com']);

  const handovers = [];
  const res = await runInstahyre({
    context,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      op: 'run',
      site: 'instahyre',
      execute: true,
      batchId: env.batchId,
      jobUrl: 'https://www.instahyre.com/job-99001-qa-lead',
      expectedTitle: 'QA Lead',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async payload => {
      handovers.push(payload);
      otpCleared = true;
      return { resume: true };
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'otp');
  assert.equal(handovers[0].site, 'instahyre');
  const evidence = JSON.parse(readFileSync(res.evidencePath, 'utf8'));
  assert.equal(evidence.human_gates?.length, 1);
  assert.equal(evidence.human_gates[0].kind, 'otp');
});

test('cutshort Cloudflare Turnstile / CAPTCHA gate pauses via requestHandover, resumes, and submits', async t => {
  // uses sharedBrowser

  let captchaSolved = false;
  let applied = false;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/profile/candidate-settings/profile') {
      return { body: '<input name="fullName" value="Asha Test" /><p>asha.test@example.invalid</p>' };
    }
    if (url.pathname === '/profile/candidate-dashboard') {
      return {
        body: `<p>Asha Test</p><p>Conversations with companies</p>
          <button>Update resume</button><input id="cvInput" type="file" accept=".pdf" />
          <div id="cutshortToast" style="display:none">Resume updated</div>
          <script>
            document.getElementById('cvInput').addEventListener('change', () => {
              document.getElementById('cutshortToast').style.display = 'block';
            });
          </script>`,
      };
    }
    if (url.pathname === '/job/test-automation-abc123') {
      if (!captchaSolved) {
        return {
          body: '<title>Just a moment...</title><div class="cf-turnstile"></div><p>Verify you are human</p>',
        };
      }
      return {
        body: applied
          ? '<h1>Test Automation</h1><button>Applied</button>'
          : `<h1>Test Automation</h1><button id="applyBtn">Apply to this job</button>
             <div id="out"></div>
             <script>
               document.getElementById('applyBtn').addEventListener('click', () => {
                 document.getElementById('out').innerText = 'Application submitted';
               });
             </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeFixtureEnv(t);
  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['cutshort.io', 'www.cutshort.io']);

  const handovers = [];
  const res = await runCutshort({
    context,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      op: 'run',
      site: 'cutshort',
      execute: true,
      batchId: env.batchId,
      jobUrl: 'https://cutshort.io/job/test-automation-abc123',
      expectedTitle: 'Test Automation',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async payload => {
      handovers.push(payload);
      captchaSolved = true;
      return { resume: true };
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'captcha');
  assert.equal(handovers[0].site, 'cutshort');
  const evidence = JSON.parse(readFileSync(res.evidencePath, 'utf8'));
  assert.equal(evidence.human_gates?.length, 1);
  assert.equal(evidence.human_gates[0].kind, 'captcha');
});

test('hirist CAPTCHA gate submits on resume, and aborting fails closed with no submission', async t => {
  // uses sharedBrowser

  let captchaSolved = false;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (!captchaSolved) {
      return {
        body: '<div class="g-recaptcha"></div><p>Solve the captcha to continue</p>',
      };
    }
    if (url.pathname === '/myprofile') {
      return { body: '<h1>Profile</h1><p>Asha Test</p><p>asha.test@example.invalid</p>' };
    }
    if (url.pathname === '/registration/addPersonalDetails') {
      return {
        body: `<input name="name" value="Asha Test" />
          <input id="cv" type="file" accept=".pdf" />
          <div id="msg" style="display:none">Your resume has been uploaded successfully!</div>
          <script>
            document.getElementById('cv').addEventListener('change', () => {
              document.getElementById('msg').style.display = 'block';
            });
          </script>`,
      };
    }
    if (url.pathname === '/j/senior-sdet-55501') {
      return {
        body: `<h1>Senior SDET</h1><button id="applyBtn">Apply</button>
          <script>
            document.getElementById('applyBtn').addEventListener('click', () => {
              location.href = '/job/applied?jobId=55501';
            });
          </script>`,
      };
    }
    if (url.pathname === '/job/applied') {
      return { body: '<p>Your application has been submitted successfully!</p>' };
    }
    if (url.pathname === '/applied-jobs') {
      return { body: '<div class="job-row">Senior SDET Applied/Sent</div>' };
    }
    return { status: 404, body: 'Not found' };
  });

  // Case 1: Abort fails closed without claiming an attempt.
  const abortEnv = makeFixtureEnv(t);
  const abortContext = await sharedBrowser.newContext();
  t.after(() => abortContext.close());
  await attachRoute(abortContext, ['www.hirist.com', 'hirist.com']);

  await assert.rejects(
    runHirist({
      context: abortContext,
      ledgerPath: abortEnv.ledgerPath,
      capture: noopCapture,
      benchmark: new PilotBenchmark(),
      command: {
        op: 'run',
        site: 'hirist',
        execute: true,
        batchId: abortEnv.batchId,
        jobUrl: 'https://www.hirist.com/j/senior-sdet-55501',
        expectedTitle: 'Senior SDET',
        resumePath: abortEnv.resumePath,
        resumeSha256: abortEnv.resumeSha256,
      },
      requestHandover: async () => ({ abort: true, reason: 'user_cancelled' }),
    }),
    /hirist captcha assistance aborted: user_cancelled/i,
  );
  const abortedLedger = JSON.parse(readFileSync(abortEnv.ledgerPath, 'utf8'));
  assert.equal((abortedLedger.playwright_attempts ?? []).length, 0);

  // Case 2: Resume clears gate and submits.
  const resumeEnv = makeFixtureEnv(t);
  const resumeContext = await sharedBrowser.newContext();
  t.after(() => resumeContext.close());
  await attachRoute(resumeContext, ['www.hirist.com', 'hirist.com']);

  const handovers = [];
  const res = await runHirist({
    context: resumeContext,
    ledgerPath: resumeEnv.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      op: 'run',
      site: 'hirist',
      execute: true,
      batchId: resumeEnv.batchId,
      jobUrl: 'https://www.hirist.com/j/senior-sdet-55501',
      expectedTitle: 'Senior SDET',
      resumePath: resumeEnv.resumePath,
      resumeSha256: resumeEnv.resumeSha256,
    },
    requestHandover: async payload => {
      handovers.push(payload);
      captchaSolved = true;
      return { resume: true };
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'captcha');
  const evidence = JSON.parse(readFileSync(res.evidencePath, 'utf8'));
  assert.equal(evidence.human_gates?.length, 1);
  assert.equal(evidence.human_gates[0].kind, 'captcha');
});

test('naukri handover auto-saves unknown Q&A for reuse on second job, and Fixed/Variable CTC resolve deterministically', async t => {
  // Deterministic Fixed & Variable CTC checks (must not return total current_ctc_lpa '12')
  const facts = {
    current_ctc_lpa: '12',
    fixed_ctc_lpa: '10',
    variable_ctc_lpa: '2',
    expected_ctc_lpa: '16',
  };
  assert.equal(await resolveDeterministicFact('What is your current Fixed CTC (LPA)?', facts), '10');
  assert.equal(await resolveDeterministicFact('What is your Variable / Bonus CTC component?', facts), '2');
  assert.equal(await resolveDeterministicFact('What is your current CTC?', facts), '12');

  // uses sharedBrowser

  const submittedJobs = new Set();
  const loadCounts = new Map();
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<h1>Profile</h1><p>Asha Test</p><p>asha.test@example.invalid</p>
          <p>Resume headline</p><input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>
            document.getElementById('attachCV').addEventListener('change', () => {
              document.getElementById('toast').style.display = 'block';
            });
          </script>`,
      };
    }
    if (url.pathname === '/job-listings-sdet-one-111111111111' || url.pathname === '/job-listings-sdet-two-222222222222') {
      const id = url.pathname.endsWith('111111111111') ? '1' : '2';
      const title = id === '1' ? 'SDET One' : 'SDET Two';
      const count = (loadCounts.get(id) ?? 0) + 1;
      loadCounts.set(id, count);
      // Job 1 loads: preflight (1), final_job_validation after resume upload (2), history_reconciliation (3).
      // Job 2 loads: preflight (1; resume upload skipped so no reload in final_job_validation), history_reconciliation (2).
      if ((id === '1' && count >= 3) || (id === '2' && count >= 2)) {
        submittedJobs.add(id);
      }
      if (submittedJobs.has(id)) {
        return { body: `<h1>${title}</h1><button id="already-applied">Already Applied</button>` };
      }
      return {
        body: `<h1>${title}</h1>
          <button id="apply-button">Apply</button>
          <div class="chatbot_Drawer" style="display:none">
            <div class="botMsg">Do you have an active passport for international travel?</div>
            <input type="text" id="chatInput" />
            <button id="chatSend">Save</button>
          </div>
          <div id="doneMsg"></div>
          <script>
            document.getElementById('apply-button').addEventListener('click', () => {
              document.querySelector('.chatbot_Drawer').style.display = 'block';
            });
            document.getElementById('chatSend').addEventListener('click', () => {
              const val = document.getElementById('chatInput').value;
              if (val) {
                document.querySelector('.chatbot_Drawer').style.display = 'none';
                document.getElementById('doneMsg').innerText = 'You have successfully applied';
              }
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeFixtureEnv(t);
  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['www.naukri.com', 'naukri.com']);

  const handovers = [];
  const res1 = await runNaukri({
    context,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      op: 'run',
      site: 'naukri',
      execute: true,
      batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-sdet-one-111111111111',
      expectedTitle: 'SDET One',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async payload => {
      handovers.push(payload);
      return { value: 'Yes, valid until 2030' };
    },
  });
  submittedJobs.add('1');
  assert.equal(res1.status, 'submitted');
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].kind, 'form_question');

  const ledgerAfter1 = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter1.saved_form_answers.length, 1);
  assert.equal(ledgerAfter1.saved_form_answers[0].answer, 'Yes, valid until 2030');

  // Rotate batch for second Naukri job and verify saved_qa resolves WITHOUT invoking handover!
  advancePilotBatch(env.ledgerPath, {
    id: 'batch-gates-2',
    limits: { naukri: 1 },
    deferred: ['instahyre'],
    authorization: 'Second job saved QA test',
  });

  const res2 = await runNaukri({
    context,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      op: 'run',
      site: 'naukri',
      execute: true,
      batchId: 'batch-gates-2',
      jobUrl: 'https://www.naukri.com/job-listings-sdet-two-222222222222',
      expectedTitle: 'SDET Two',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async payload => {
      handovers.push(payload);
      throw Error(`Unexpected handover on second job: ${payload.questionText}`);
    },
  });
  submittedJobs.add('2');
  assert.equal(res2.status, 'submitted');
  assert.equal(handovers.length, 1);

  const evidence2 = JSON.parse(readFileSync(res2.evidencePath, 'utf8'));
  assert.equal(evidence2.chatbot_trace?.[0]?.answerSource, 'saved_qa');
  const ledgerAfter2 = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter2.saved_form_answers[0].use_count, 1);
});

test('P1-20: detectHumanGate handles hidden/solved CAPTCHA, login/sign in to apply, and JD prose false positives', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();

  // 1. Hidden captcha widget should NOT trigger
  await page.setContent(`
    <h1>Senior SDET</h1>
    <div class="g-recaptcha" style="display:none"></div>
    <button>Apply</button>
  `);
  assert.equal(await detectHumanGate(page, { site: 'hirist' }), null);

  // 2. Visible captcha widget WITH solved token should NOT trigger
  await page.setContent(`
    <h1>Senior SDET</h1>
    <div class="cf-turnstile" style="width:100px;height:50px"></div>
    <input type="hidden" name="cf-turnstile-response" value="solved-token-xyz" />
    <button>Apply</button>
  `);
  assert.equal(await detectHumanGate(page, { site: 'cutshort' }), null);

  // 3. "Login to apply" and "Sign in to apply" trigger login gate
  await page.setContent(`<h1>Senior SDET</h1><button>Login to apply</button>`);
  const g1 = await detectHumanGate(page, { site: 'naukri' });
  assert.equal(g1?.kind, 'login');

  await page.setContent(`<h1>Senior SDET</h1><button>Sign in to apply</button>`);
  const g2 = await detectHumanGate(page, { site: 'naukri' });
  assert.equal(g2?.kind, 'login');

  // 4. Long JD prose mentioning "security check" and "one-time password" alongside an Apply button should NOT trigger
  const jdFiller = 'We build distributed fintech systems with high reliability and automated testing. '.repeat(8);
  await page.setContent(`
    <h1>Security QA Engineer</h1>
    <button>Apply</button>
    <p>${jdFiller} You will test our security check pipeline and one-time password authentication flows.</p>
  `);
  assert.equal(await detectHumanGate(page, { site: 'hirist' }), null);
});
