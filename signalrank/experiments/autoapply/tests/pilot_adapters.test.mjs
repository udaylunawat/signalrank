import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';
import { run as runCutshort } from '../autoapply/pilot_adapters/cutshort.mjs';
import { run as runNaukri } from '../autoapply/pilot_adapters/naukri.mjs';
import { run as runInstahyre } from '../autoapply/pilot_adapters/instahyre.mjs';

function makeFixtureEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-adapters-'));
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
      id: 'batch-loopback-1',
      limits: { cutshort: 1, hirist: 1, naukri: 1, instahyre: 1 },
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

test('cutshort adapter supports preflight, pending onboarding guard, submit, and survey unconfirmed handling', async t => {
  const browser = await chromium.launch(browserOptions({ headless: true }));
  t.after(() => browser.close());

  let applied = false;
  let surveyRedirect = false;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/profile/candidate-settings/profile') {
      return { body: '<input name="fullName" value="Asha Test" /><p>Connected Google as (asha.test@example.invalid)</p>' };
    }
    if (url.pathname === '/profile/candidate-dashboard') {
      return {
        body: `<p>Your talent card</p><p>Asha Test</p><p>Conversations with companies</p>
          <button>Update resume</button><input id="cvInput" type="file" accept=".pdf" />
          <div id="cutshortToast" style="display:none">Resume updated</div>
          <script>
            document.getElementById('cvInput').addEventListener('change', () => {
              document.getElementById('cutshortToast').style.display = 'block';
            });
          </script>`,
      };
    }
    if (url.pathname === '/profile/matches/c/abc') {
      return {
        body: `<p>Step 2: Complete your talent card</p>
          <input name="currentSalary" value="" />
          <input name="desiredSalary" value="" />
          <input name="linkedinProfileLink" value="" />`,
      };
    }
    if (url.pathname === '/job/SDET-3-GenAI-1zpKRqKQ') {
      return {
        body: `<h1>SDET 3 - GenAI</h1>
          ${applied ? '<button>Applied</button>' : '<button id="apply">Apply to this job</button>'}
          <script>
            document.getElementById('apply')?.addEventListener('click', () => {
              if (${surveyRedirect}) {
                history.pushState({}, '', '/profile/matches/c/abc?view=survey');
                document.body.innerHTML = '<p>Step 2</p>';
              } else {
                document.getElementById('apply').outerHTML = '<button>Applied</button>';
              }
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeFixtureEnv(t, { sites: { cutshort: { pending: ['college selection'] } } });
  const ctx = await browser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['cutshort.io', 'www.cutshort.io']);

  const jobUrl = 'https://cutshort.io/job/SDET-3-GenAI-1zpKRqKQ';
  const preflight = await runCutshort({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: false, jobUrl, expectedTitle: 'SDET 3 - GenAI',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(preflight.status, 'ready');
  assert.deepEqual(preflight.onboarding_pending, ['college selection']);

  await assert.rejects(() => runCutshort({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env.batchId, jobUrl, expectedTitle: 'SDET 3 - GenAI',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  }), /pending items/);
  assert.equal(JSON.parse(readFileSync(env.ledgerPath, 'utf8')).playwright_attempts, undefined);

  const ledgerData = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  ledgerData.sites.cutshort.pending = [];
  writeFileSync(env.ledgerPath, JSON.stringify(ledgerData, null, 2));

  const submitRes = await runCutshort({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env.batchId, jobUrl, expectedTitle: 'SDET 3 - GenAI',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(submitRes.status, 'submitted');
  const after = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(after.playwright_attempts[0].status, 'submitted');
  assert.equal(JSON.parse(readFileSync(submitRes.evidencePath, 'utf8')).status, 'submitted');

  surveyRedirect = true;
  const env2 = makeFixtureEnv(t);
  await assert.rejects(() => runCutshort({
    context: ctx, ledgerPath: env2.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env2.batchId, jobUrl, expectedTitle: 'SDET 3 - GenAI',
      resumePath: env2.resumePath, resumeSha256: env2.resumeSha256,
    },
  }), /Step 2 onboarding/);
  assert.equal(JSON.parse(readFileSync(env2.ledgerPath, 'utf8')).playwright_attempts[0].status, 'unconfirmed');
});

test('naukri adapter classifies employer redirect, enforces mixed-profile opt-in, submits native Apply, and catches questionnaires', async t => {
  const browser = await chromium.launch(browserOptions({ headless: true }));
  t.after(() => browser.close());

  let profileName = 'Raj Synthetic';
  let profileEmail = 'raj.synthetic@example.invalid';
  let appliedNative = false;
  let openChatbot = false;

  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>${profileName}</p><p>${profileEmail}</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>
            document.getElementById('attachCV').addEventListener('change', () => {
              document.getElementById('toast').style.display = 'block';
            });
          </script>`,
      };
    }
    if (url.pathname === '/job-listings-redirect-120326501725') {
      return { body: '<h1>Cloud Engineer</h1><button>Apply on company site</button>' };
    }
    if (url.pathname === '/job-listings-native-131026030335') {
      return {
        body: `<h1>Senior Data Engineer</h1>
          ${appliedNative ? '<button>Applied</button>' : '<button id="apply">Apply</button>'}
          <script>
            document.getElementById('apply')?.addEventListener('click', () => {
              if (${openChatbot}) {
                const div = document.createElement('div');
                div.className = 'chatbot_container';
                div.innerHTML = '<input type="text" placeholder="Notice period?" />';
                document.body.appendChild(div);
              } else {
                ${'appliedNativeFlag'}
                document.body.insertAdjacentHTML('beforeend', '<p>You have successfully applied</p>');
              }
            });
          </script>`.replace('appliedNativeFlag', ''),
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeFixtureEnv(t, { sites: { naukri: { status: 'mixed_profile_test_authorized' } } });
  const ctx = await browser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['naukri.com', 'www.naukri.com']);

  const redirectPreflight = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false,
      jobUrl: 'https://www.naukri.com/job-listings-redirect-120326501725',
      expectedTitle: 'Cloud Engineer',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(redirectPreflight.classification.status, 'employer_redirect_entry');
  assert.equal(redirectPreflight.profile_matches_ledger, false);
  assert.equal(redirectPreflight.observed_profile.observed_email, 'raj.synthetic@example.invalid');

  await assert.rejects(() => runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-native-131026030335',
      expectedTitle: 'Senior Data Engineer',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  }), /allowMixedProfile/);

  profileName = 'Asha Test';
  profileEmail = 'asha.test@example.invalid';
  await assert.rejects(() => runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-redirect-120326501725',
      expectedTitle: 'Cloud Engineer',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  }), /employer_redirect_entry/);

  // Override handler response after click so reload shows Applied
  const envSubmit = makeFixtureEnv(t);
  appliedNative = false;
  const ctx2 = await browser.newContext();
  t.after(() => ctx2.close());
  const attachRoute2 = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-native-131026030335') {
      return {
        body: `<h1>Senior Data Engineer</h1>
          ${appliedNative ? '<button>Applied</button>' : '<button id="apply">Apply</button>'}
          <script>
            document.getElementById('apply')?.addEventListener('click', () => {
              document.body.insertAdjacentHTML('beforeend', '<p>You have successfully applied</p>');
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute2(ctx2, ['naukri.com', 'www.naukri.com']);
  // Flip appliedNative once the job page is loaded the second time (post-upload)
  let jobLoads = 0;
  ctx2.on('response', r => {
    if (r.url().includes('/job-listings-native-131026030335')) {
      jobLoads += 1;
      if (jobLoads >= 2) appliedNative = true;
    }
  });
  const res = await runNaukri({
    context: ctx2, ledgerPath: envSubmit.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: envSubmit.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-native-131026030335',
      expectedTitle: 'Senior Data Engineer',
      resumePath: envSubmit.resumePath, resumeSha256: envSubmit.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(JSON.parse(readFileSync(envSubmit.ledgerPath, 'utf8')).playwright_attempts[0].status, 'submitted');

  openChatbot = true;
  appliedNative = false;
  const envChat = makeFixtureEnv(t);
  await assert.rejects(() => runNaukri({
    context: ctx, ledgerPath: envChat.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: envChat.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-native-131026030335',
      expectedTitle: 'Senior Data Engineer',
      resumePath: envChat.resumePath, resumeSha256: envChat.resumeSha256,
    },
  }), /questionnaire/);
  assert.equal(JSON.parse(readFileSync(envChat.ledgerPath, 'utf8')).playwright_attempts[0].status, 'unconfirmed');

  // Verify Naukri contenteditable chatbot answers verified skill/CTC/notice facts and submits
  const ctx4 = await browser.newContext();
  t.after(() => ctx4.close());
  let chatPageLoads = 0;
  let postConfirm = false;
  const attachRoute4 = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-chatbot-231126006839') {
      return {
        body: `<h1>Senior SDET</h1>
          ${postConfirm ? '<button>Applied</button>' : '<button id="apply">Apply</button>'}
          <script>
            document.getElementById('apply')?.addEventListener('click', () => {
              const box = document.createElement('div');
              box.className = 'chatbot_Drawer chatbot_right';
              box.innerHTML = '<ul class="list"><li class="botItem"><div class="botMsg"><span>How many years of experience do you have in selenium?</span></div></li></ul>'
                + '<div id="userInput" class="textArea" contenteditable="true" data-placeholder="Type message here..."></div>'
                + '<div class="send disabled"><div id="saveMsg" class="sendMsg" tabindex="0">Save</div></div>';
              document.body.appendChild(box);
              document.getElementById('saveMsg').addEventListener('click', () => {
                if (document.getElementById('userInput').innerText.trim() === '6') {
                  box.innerHTML = '<p>You have successfully applied</p>';
                }
              });
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute4(ctx4, ['naukri.com', 'www.naukri.com']);
  ctx4.on('response', r => {
    if (r.url().includes('/job-listings-chatbot-231126006839')) {
      chatPageLoads += 1;
      if (chatPageLoads >= 2) postConfirm = true;
    }
  });
  const envChatOk = makeFixtureEnv(t);
  const chatLedger = JSON.parse(readFileSync(envChatOk.ledgerPath, 'utf8'));
  chatLedger.candidate_facts = { skill_experience_years: { selenium: 6 } };
  writeFileSync(envChatOk.ledgerPath, JSON.stringify(chatLedger, null, 2));
  const chatRes = await runNaukri({
    context: ctx4, ledgerPath: envChatOk.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: envChatOk.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-chatbot-231126006839',
      expectedTitle: 'Senior SDET',
      resumePath: envChatOk.resumePath, resumeSha256: envChatOk.resumeSha256,
    },
  });
  assert.equal(chatRes.status, 'submitted');

  // Verify Naukri multi-checkbox relocation + interactive handover pause/resume on unknown radio
  const ctx5 = await browser.newContext();
  t.after(() => ctx5.close());
  let handoverConfirmed = false;
  const handoverPrompts = [];
  const attachRoute5 = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-handover-231126006840') {
      return {
        body: `<h1>Senior SDET</h1>
          ${handoverConfirmed ? '<button>Applied</button>' : '<button id="apply">Apply</button>'}
          <script>
            document.getElementById('apply')?.addEventListener('click', () => {
              const box = document.createElement('div');
              box.className = 'chatbot_Drawer chatbot_right';
              box.innerHTML = '<ul class="list"><li class="botItem"><div class="botMsg"><span>Which of these locations are you willing to relocate to?</span></div></li></ul>'
                + '<div class="multicheckboxes-container">'
                + '<input type="checkbox" id="Bengaluru" class="mcc__checkbox" /><label for="Bengaluru" class="mcc__label">Bengaluru</label>'
                + '<input type="checkbox" id="Jaipur" class="mcc__checkbox" /><label for="Jaipur" class="mcc__label">Jaipur</label>'
                + '</div><div id="saveMsg" class="sendMsg" tabindex="0">Save</div>';
              document.body.appendChild(box);
              let stage = 0;
              document.getElementById('saveMsg').addEventListener('click', () => {
                if (stage === 0 && document.getElementById('Bengaluru').checked && !document.getElementById('Jaipur').checked) {
                  stage = 1;
                  box.innerHTML = '<ul class="list"><li class="botItem"><div class="botMsg"><span>Are you comfortable with client site deployment?</span></div></li></ul>'
                    + '<input type="radio" id="optYes" name="site" /><label for="optYes">Yes</label>'
                    + '<input type="radio" id="optNo" name="site" /><label for="optNo">No</label>'
                    + '<div id="saveMsg2" class="sendMsg" tabindex="0">Save</div>';
                  document.getElementById('saveMsg2').addEventListener('click', () => {
                    if (document.getElementById('optYes').checked) {
                      box.innerHTML = '<p>Applied to "Senior SDET"</p>';
                    }
                  });
                }
              });
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute5(ctx5, ['naukri.com', 'www.naukri.com']);
  let route5Loads = 0;
  ctx5.on('response', r => {
    if (r.url().includes('/job-listings-handover-231126006840')) {
      route5Loads += 1;
      if (route5Loads >= 2) handoverConfirmed = true;
    }
  });
  const envHandover = makeFixtureEnv(t);
  const hLedger = JSON.parse(readFileSync(envHandover.ledgerPath, 'utf8'));
  hLedger.candidate_facts = { relocation_cities: ['Bengaluru', 'Pune'] };
  writeFileSync(envHandover.ledgerPath, JSON.stringify(hLedger, null, 2));
  const handoverRes = await runNaukri({
    context: ctx5, ledgerPath: envHandover.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: envHandover.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-handover-231126006840',
      expectedTitle: 'Senior SDET',
      resumePath: envHandover.resumePath, resumeSha256: envHandover.resumeSha256,
    },
    requestHandover: async req => {
      handoverPrompts.push(req);
      return { values: ['Yes'], source: 'test_handover' };
    },
  });
  assert.equal(handoverRes.status, 'submitted');
  assert.equal(handoverPrompts.length, 1);
  assert.match(handoverPrompts[0].questionText, /client site deployment/i);
});

test('instahyre adapter blocks on mobile OTP gate, enforces deferred batch, and submits when authorized', async t => {
  const browser = await chromium.launch(browserOptions({ headless: true }));
  t.after(() => browser.close());

  let otpVerified = false;
  let jobApplied = false;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/candidate/opportunities/') {
      if (!otpVerified) {
        return {
          status: 302,
          headers: { location: 'https://www.instahyre.com/change_mobile_number/?next=/candidate/opportunities/' },
        };
      }
      return { body: '<p>Opportunities</p>' };
    }
    if (url.pathname === '/change_mobile_number/') {
      return { body: '<h2>Change your mobile number</h2><button>Send OTP</button>' };
    }
    if (url.pathname === '/candidate/profile/') {
      return {
        body: `<p>Asha Test</p><p>asha.test@example.invalid</p>
          <input type="file" accept=".pdf" id="cv" />
          <div id="toast" style="display:none">Resume uploaded successfully</div>
          <script>document.getElementById('cv').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-446412-python-engineer-at-nineleaps-2') {
      return {
        body: `<h1>Python Engineer</h1>
          ${jobApplied ? '<button>Applied</button>' : '<button id="apply">Apply</button>'}
          <script>
            document.getElementById('apply')?.addEventListener('click', () => {
              document.getElementById('apply').outerHTML = '<button>Applied</button>';
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await browser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['instahyre.com', 'www.instahyre.com']);

  const envDeferred = makeFixtureEnv(t, {
    playwright_batch: { id: 'batch-loopback-1', limits: { instahyre: 1 }, deferred: ['instahyre'] },
  });
  const jobUrl = 'https://www.instahyre.com/job-446412-python-engineer-at-nineleaps-2/';
  await assert.rejects(() => runInstahyre({
    context: ctx, ledgerPath: envDeferred.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre', execute: false, jobUrl, expectedTitle: 'Python Engineer',
      resumePath: envDeferred.resumePath, resumeSha256: envDeferred.resumeSha256,
    },
  }), /OTP verification/);

  otpVerified = true;
  const preflight = await runInstahyre({
    context: ctx, ledgerPath: envDeferred.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre', execute: false, jobUrl, expectedTitle: 'Python Engineer',
      resumePath: envDeferred.resumePath, resumeSha256: envDeferred.resumeSha256,
    },
  });
  assert.equal(preflight.status, 'ready');
  assert.equal(preflight.deferred_in_ledger, true);

  await assert.rejects(() => runInstahyre({
    context: ctx, ledgerPath: envDeferred.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre', execute: true, batchId: envDeferred.batchId, jobUrl, expectedTitle: 'Python Engineer',
      resumePath: envDeferred.resumePath, resumeSha256: envDeferred.resumeSha256,
    },
  }), /not authorized/);

  const envAuth = makeFixtureEnv(t);
  let instahyreJobLoads = 0;
  ctx.on('response', r => {
    if (r.url().includes('/job-446412-python-engineer-at-nineleaps-2')) {
      instahyreJobLoads += 1;
      if (instahyreJobLoads >= 2) jobApplied = true;
    }
  });
  const res = await runInstahyre({
    context: ctx, ledgerPath: envAuth.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre', execute: true, batchId: envAuth.batchId, jobUrl, expectedTitle: 'Python Engineer',
      resumePath: envAuth.resumePath, resumeSha256: envAuth.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(JSON.parse(readFileSync(envAuth.ledgerPath, 'utf8')).playwright_attempts[0].status, 'submitted');
});

test('cutshort adapter falls back to edit-signal Change upload when dashboard lacks direct input', async t => {
  const browser = await chromium.launch(browserOptions({ headless: true }));
  t.after(() => browser.close());

  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/profile/candidate-settings/profile') {
      return { body: '<input name="fullName" value="Asha Test" /><p>Connected Google as (asha.test@example.invalid)</p>' };
    }
    if (url.pathname === '/profile/candidate-dashboard') {
      return {
        body: `<p>Your talent card</p><p>Asha Test</p><p>Conversations with companies</p>
          <a href="/profile/edit-signal/abc123">Edit talent card</a>`,
      };
    }
    if (url.pathname === '/profile/edit-signal/abc123') {
      return { body: '<span>Change</span><input type="file" accept=".pdf" />' };
    }
    if (url.pathname === '/job/SDET-3-GenAI-1zpKRqKQ') {
      return {
        body: `<h1>SDET 3 - GenAI</h1><button id="apply">Apply to this job</button>
          <script>document.getElementById('apply').addEventListener('click', () => { document.getElementById('apply').outerHTML = '<button>Applied</button>'; });</script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeFixtureEnv(t);
  const ctx = await browser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['cutshort.io', 'www.cutshort.io']);

  const res = await runCutshort({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env.batchId,
      jobUrl: 'https://cutshort.io/job/SDET-3-GenAI-1zpKRqKQ', expectedTitle: 'SDET 3 - GenAI',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
});
