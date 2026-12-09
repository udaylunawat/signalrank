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
import {
  buildCollegeMatcher,
  completeCutshortPostApplyQuestionnaire,
  computeRemainingNoticeDays,
  formatNoticeEndDate,
  matchExperienceYearsToBucket,
  matchJoiningDaysToBucket,
  run as runCutshort,
} from '../autoapply/pilot_adapters/cutshort.mjs';
import {
  assertPageJobSuitability,
  autoReconcileUnconfirmedAttempt,
  createSessionIdentityCache,
  markPortalIdentityVerifiedInSession,
} from '../autoapply/pilot_adapters/_shared.mjs';
import { run as runHirist } from '../autoapply/pilot_adapters/hirist.mjs';
import {
  resolveDeterministicFact,
  resolveOptionSelection,
  run as runNaukri,
} from '../autoapply/pilot_adapters/naukri.mjs';
import { run as runInstahyre } from '../autoapply/pilot_adapters/instahyre.mjs';
import { recordSharedProfileResumeUpload } from '../autoapply/pilot_guard.mjs';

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
  // uses sharedBrowser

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
  const ctx = await sharedBrowser.newContext();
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
  // uses sharedBrowser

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
  const ctx = await sharedBrowser.newContext();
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
  const ctx2 = await sharedBrowser.newContext();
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
  const ctx4 = await sharedBrowser.newContext();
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
  const ctx5 = await sharedBrowser.newContext();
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
                + '<input type="checkbox" id="Bengaluru" class="mcc__checkbox" style="display:none" /><label for="Bengaluru" class="mcc__label">Bengaluru</label>'
                + '<input type="checkbox" id="Jaipur" class="mcc__checkbox" style="display:none" /><label for="Jaipur" class="mcc__label">Jaipur</label>'
                + '</div><div id="saveMsg" class="sendMsg" tabindex="0">Save</div>';
              document.body.appendChild(box);
              let stage = 0;
              document.getElementById('saveMsg').addEventListener('click', () => {
                if (stage === 0 && document.getElementById('Bengaluru').checked && !document.getElementById('Jaipur').checked) {
                  stage = 1;
                  box.innerHTML = '<ul class="list"><li class="botItem"><div class="botMsg"><span>Are you comfortable with client site deployment?</span></div></li></ul>'
                    + '<input type="radio" id="optYes" name="site" style="display:none" /><label for="optYes">Yes</label>'
                    + '<input type="radio" id="optNo" name="site" style="display:none" /><label for="optNo">No</label>'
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

test('naukri deterministic fact and option resolvers cover CTC, notice, relocation, and resume skills', async () => {
  const facts = {
    city: 'Pune',
    experience_years: 9,
    notice_days: 60,
    notice_period_label: '2 months',
    current_ctc_lpa: 24,
    expected_ctc_lpa: 40,
    willing_to_relocate: 'Yes',
    notice_negotiable: 'Yes',
    ctc_negotiable: 'Yes',
    relocation_cities: ['Pune', 'Bengaluru', 'Hyderabad', 'Chennai', 'Mumbai', 'Remote'],
    skill_experience_years: {
      automation: 9,
      selenium: 6,
      java: 6,
      postman: 6,
      bdd: 6,
      cucumber: 6,
      playwright: 4,
      typescript: 4,
      python: 4,
      genai: 4,
      llm: 4,
      rag: 4,
      sql: 6,
      jenkins: 6,
      git: 6,
      appium: 3,
    },
  };

  assert.equal(await resolveDeterministicFact('What is your current annual CTC (in LPA)?', facts), '24');
  assert.equal(await resolveDeterministicFact('What is your expected fixed CTC?', facts), '40');
  assert.equal(await resolveDeterministicFact('What is your notice period (in days)?', facts), '60');
  assert.equal(await resolveDeterministicFact('What is your notice period?', facts), '2 months');
  assert.equal(await resolveDeterministicFact('Is your notice period negotiable?', facts), 'Yes');
  assert.equal(await resolveDeterministicFact('Is your expected salary negotiable?', facts), 'Yes');
  assert.equal(await resolveDeterministicFact('Which cities are you willing to relocate to?', facts), 'Pune, Bengaluru, Hyderabad, Chennai, Mumbai, Remote');
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in Selenium WebDriver?', facts), '6');
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in Playwright?', facts), '4');
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in GenAI?', facts), '4');
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in Appium?', facts), '3');

  assert.deepEqual(
    resolveOptionSelection('Which of these locations are you willing to relocate to?', ['Pune', 'Bangalore', 'Hyderabad', 'Chennai', 'Mumbai', 'Remote', 'Jaipur'], facts),
    ['Pune', 'Bangalore', 'Hyderabad', 'Chennai', 'Mumbai', 'Remote'],
  );
  assert.deepEqual(
    resolveOptionSelection('What is your notice period?', ['Immediate', '15 Days', '2 Months', '3 Months'], facts),
    ['2 Months'],
  );
  assert.deepEqual(
    resolveOptionSelection('Is your notice period negotiable?', ['Yes', 'No'], facts),
    ['Yes'],
  );
  assert.deepEqual(
    resolveOptionSelection('Do you have experience in Cucumber?', ['Yes', 'No'], facts),
    ['Yes'],
  );
  assert.equal(
    resolveOptionSelection('Do you hold an active US visa?', ['Yes', 'No'], facts),
    null,
  );
});

test('naukri chatbot clears .send.disabled, handles chips, confirms /myapply/saveApply, and uses schema-only OpenRouter', async t => {
  // uses sharedBrowser

  const openRouterBodies = [];
  const openRouterFetcher = async (url, init) => {
    if (String(url).endsWith('/models')) {
      return {
        ok: true,
        json: async () => ({
          data: [{
            id: 'liquid/lfm-3-1.7b:free',
            architecture: { output_modalities: ['text'] },
            pricing: { prompt: '0', completion: '0' },
            supported_parameters: ['response_format', 'structured_outputs'],
          }],
        }),
      };
    }
    const body = JSON.parse(init.body);
    openRouterBodies.push(body);
    return {
      ok: true,
      json: async () => ({
        model: 'liquid/lfm-3-1.7b:free',
        choices: [{ message: { content: JSON.stringify({ q0: 'college' }) } }],
        usage: { cost: 0 },
      }),
    };
  };

  let applied = false;
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-widgets-231126006841') {
      return {
        body: `<h1>Senior SDET</h1>
          ${applied ? '<span id="already-applied" class="styles_already-applied__4KDhw already-applied">Applied</span>' : '<button id="apply">Apply</button>'}
          <script>
            document.getElementById('apply')?.addEventListener('click', () => {
              const box = document.createElement('div');
              box.className = 'chatbot_Drawer chatbot_right';
              box.innerHTML = '<ul class="list"><li class="botItem"><div class="botMsg"><span>What is your current annual CTC (in LPA)?</span></div></li></ul>'
                + '<div id="userInput" class="textArea" contenteditable="true" data-placeholder="Type message here..."></div>'
                + '<div id="sendWrap" class="send disabled"><div id="saveMsg" class="sendMsg" tabindex="0">Save</div></div>';
              document.body.appendChild(box);
              const inp = document.getElementById('userInput');
              const sendWrap = document.getElementById('sendWrap');
              inp.addEventListener('input', () => {
                if (inp.innerText.trim().length > 0) sendWrap.classList.remove('disabled');
              });
              document.getElementById('saveMsg').addEventListener('click', () => {
                if (sendWrap.classList.contains('disabled') || inp.innerText.trim() !== '24') return;
                box.innerHTML = '<ul class="list"><li class="botItem"><div class="botMsg"><span>What is your notice period?</span></div></li></ul>'
                  + '<div class="chipInDrawer">15 Days</div><div class="chipInDrawer">2 Months</div>';
                box.querySelectorAll('.chipInDrawer').forEach(chip => {
                  chip.addEventListener('click', () => {
                    if (chip.textContent.trim() !== '2 Months') return;
                    box.innerHTML = '<ul class="list"><li class="botItem"><div class="botMsg"><span>Which university did you graduate from?</span></div></li></ul>'
                      + '<div id="userInput2" class="textArea" contenteditable="true"></div>'
                      + '<div id="saveWrap2" class="send disabled"><div id="saveMsg2" class="sendMsg" tabindex="0">Save</div></div>';
                    const inp2 = document.getElementById('userInput2');
                    const saveWrap2 = document.getElementById('saveWrap2');
                    inp2.addEventListener('input', () => {
                      if (inp2.innerText.trim().length > 0) saveWrap2.classList.remove('disabled');
                    });
                    document.getElementById('saveMsg2').addEventListener('click', () => {
                      if (!saveWrap2.classList.contains('disabled') && inp2.innerText.trim() === 'SYNTHETIC_UNI_SECRET') {
                        history.pushState({}, '', '/myapply/saveApply?strJobsarr=[231126006841]');
                        document.body.innerHTML = '<div class="job-title-text">Applied to <span class="job-title">"Senior SDET"</span></div>';
                      }
                    });
                  });
                });
              });
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute(ctx, ['naukri.com', 'www.naukri.com']);
  let loads = 0;
  ctx.on('response', r => {
    if (r.url().includes('/job-listings-widgets-231126006841')) {
      loads += 1;
      if (loads >= 2) applied = true;
    }
  });

  const env = makeFixtureEnv(t);
  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  ledger.candidate_facts = {
    current_ctc_lpa: 24,
    notice_days: 60,
    notice_period_label: '2 months',
    college: 'SYNTHETIC_UNI_SECRET',
  };
  writeFileSync(env.ledgerPath, JSON.stringify(ledger, null, 2));

  const res = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-widgets-231126006841',
      expectedTitle: 'Senior SDET',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
      openRouterKey: 'sk-or-synthetic-test',
      openRouterFetcher,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(openRouterBodies.length, 1);
  // Schema-only guarantee: actual candidate values must never be sent to OpenRouter
  assert.equal(JSON.stringify(openRouterBodies[0]).includes('SYNTHETIC_UNI_SECRET'), false);
  const evidence = JSON.parse(readFileSync(res.evidencePath, 'utf8'));
  assert.equal(evidence.chatbot_trace[0].submitParentDisabled, false);
  assert.equal(evidence.chatbot_trace[2].answerSource, 'openrouter_fact_map');
});

test('naukri handover abort marks attempt unconfirmed and blocks submit', async t => {
  // uses sharedBrowser
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-abort-231126006842') {
      return {
        body: `<h1>Senior SDET</h1><button id="apply">Apply</button>
          <script>
            document.getElementById('apply').addEventListener('click', () => {
              const box = document.createElement('div');
              box.className = 'chatbot_Drawer chatbot_right';
              box.innerHTML = '<ul class="list"><li class="botItem"><div class="botMsg"><span>Do you hold a security clearance?</span></div></li></ul>'
                + '<input type="radio" id="rYes" name="sec" /><label for="rYes">Yes</label>'
                + '<input type="radio" id="rNo" name="sec" /><label for="rNo">No</label>'
                + '<div class="sendMsg" tabindex="0">Save</div>';
              document.body.appendChild(box);
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute(ctx, ['naukri.com', 'www.naukri.com']);
  const env = makeFixtureEnv(t);
  await assert.rejects(() => runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-abort-231126006842',
      expectedTitle: 'Senior SDET',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
    requestHandover: async () => ({ abort: true, reason: 'user_cancelled' }),
  }), /questionnaire/);
  const ledgerAfter = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.playwright_attempts[0].status, 'unconfirmed');
});

test('naukri #apply-button falls back cleanly when intercepted by sticky header', async t => {
  // uses sharedBrowser
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  let submitted = false;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-sticky-261126034172') {
      return {
        body: `<h1>Senior SDET</h1>
          <div id="sticky-header" style="position:fixed;inset:0;z-index:9999;background:transparent;"></div>
          ${submitted
            ? '<span id="already-applied" class="styles_already-applied__4KDhw already-applied">Applied</span>'
            : '<button id="apply-button" class="styles_apply-button__uJI3A apply-button">Apply</button>'}
          <script>
            document.getElementById('apply-button')?.addEventListener('click', () => {
              document.body.insertAdjacentHTML('beforeend', '<p>Applied to "Senior SDET"</p>');
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute(ctx, ['naukri.com', 'www.naukri.com']);
  let loads = 0;
  ctx.on('response', r => {
    if (r.url().includes('/job-listings-sticky-261126034172')) {
      loads += 1;
      if (loads >= 2) submitted = true;
    }
  });
  const env = makeFixtureEnv(t);
  const res = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-sticky-261126034172',
      expectedTitle: 'Senior SDET',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
});

test('instahyre adapter blocks on mobile OTP gate, enforces deferred batch, and submits when authorized', async t => {
  // uses sharedBrowser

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

  const ctx = await sharedBrowser.newContext();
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
  // uses sharedBrowser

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
      return {
        body: `<span>Change</span><input id="editCv" type="file" accept=".pdf" />
          <div id="editToast" style="display:none">Resume updated</div>
          <script>document.getElementById('editCv').addEventListener('change', () => { document.getElementById('editToast').style.display = 'block'; });</script>`,
      };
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
  const ctx = await sharedBrowser.newContext();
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

test('cutshort adapter handles all-jobs modal with dd-mm-yyyy notice date and custom label declaration checkbox', async t => {
  // uses sharedBrowser

  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/profile/candidate-settings/profile') {
      return { body: '<input name="fullName" value="Asha Test" /><p>Connected Google as (asha.test@example.invalid)</p>' };
    }
    if (url.pathname === '/profile/candidate-dashboard') {
      return {
        body: `<p>Your talent card</p><p>Asha Test</p><p>Conversations with companies</p>
          <button>Update resume</button><input id="cvInput" type="file" accept=".pdf" />
          <div id="cutshortToast" style="display:none">Resume updated</div>
          <script>document.getElementById('cvInput').addEventListener('change', () => { document.getElementById('cutshortToast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job/Senior-Quality-Engineer-LSsBCTlZ') {
      return {
        body: `<h1>Senior Quality Engineer</h1><button id="applyJob">Apply to this job</button>
          <script>
            document.getElementById('applyJob').addEventListener('click', () => {
              location.href = 'https://cutshort.io/profile/all-jobs?jobid=6aa295f5369e1cd8f3fb0c08';
            });
          </script>`,
      };
    }
    if (url.pathname === '/profile/all-jobs') {
      return {
        body: `<div id="mixpanel-notification-overlay" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.1)"></div>
          <div id="card"><h2>Senior Quality Engineer</h2><button id="applyNow">Apply now</button></div>
          <div id="modal-root"></div>
          <script>
            document.getElementById('applyNow').addEventListener('click', () => {
              const mr = document.getElementById('modal-root');
              mr.innerHTML = '<div role="dialog" aria-modal="true">'
                + '<h2>Please verify your data before applying</h2>'
                + '<form id="verifyForm">'
                + '<fieldset><label>Resume</label><span id="modalUpload" tabindex="0">Upload resume</span></fieldset>'
                + '<div>On notice period</div>'
                + '<input type="text" placeholder="dd-mm-yyyy" value="" />'
                + '<label id="declLabel" class="sc-85c097fa-1 pzoQO" tabindex="0">'
                + '  <div class="sc-85c097fa-2 dMFobs"><div id="declBox" class="sc-85c097fa-3 sc-85c097fa-4 yqKVr debTyi" style="width:16px;height:16px;background:transparent"><img id="declImg" style="display:none;width:12px;height:12px" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" /></div></div>'
                + '  <div class="sc-85c097fa-5 jIfIXW">I hereby declare that the information furnished in my resume and talent card are true, complete and correct to the best of my knowledge and belief.</div>'
                + '</label>'
                + '<button id="saveContinue" type="submit">Save and continue</button>'
                + '<div id="err" style="display:none">Required</div>'
                + '</form>'
                + '</div>';
              let modalResumeUploaded = false;
              let declared = false;
              document.getElementById('modalUpload').addEventListener('click', () => {
                const inp = document.createElement('input');
                inp.type = 'file';
                inp.accept = '.pdf';
                inp.style.display = 'none';
                inp.addEventListener('change', () => {
                  const fs = document.getElementById('modalUpload').closest('fieldset');
                  // Simulate Cutshort hiding "Upload resume" into an empty "Resume" loading state for 400ms
                  document.getElementById('modalUpload').style.display = 'none';
                  setTimeout(() => {
                    modalResumeUploaded = true;
                    const done = document.createElement('span');
                    done.textContent = 'resume_test.pdf Change';
                    fs.appendChild(done);
                  }, 400);
                });
                inp.click();
              });
              const declLabel = document.getElementById('declLabel');
              const declBox = document.getElementById('declBox');
              const declImg = document.getElementById('declImg');
              declLabel.addEventListener('click', () => {
                declared = !declared;
                declBox.className = declared ? 'sc-85c097fa-3 sc-85c097fa-4 yqKVr gmRUEN' : 'sc-85c097fa-3 sc-85c097fa-4 yqKVr debTyi';
                declBox.style.backgroundColor = declared ? 'rgb(255, 255, 255)' : 'transparent';
                declImg.style.display = declared ? 'block' : 'none';
              });
              document.getElementById('verifyForm').addEventListener('submit', e => e.preventDefault());
              document.getElementById('saveContinue').addEventListener('click', () => {
                const dateVal = mr.querySelector('input[placeholder="dd-mm-yyyy"]').value.trim();
                if (!modalResumeUploaded || !declared || !/^\\d{2}-\\d{2}-\\d{4}$/.test(dateVal)) {
                  document.getElementById('err').style.display = 'block';
                  return;
                }
                mr.innerHTML = '';
                document.getElementById('card').innerHTML = "<p>That's all folks!</p>";
              });
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['cutshort.io', 'www.cutshort.io']);

  const envBlocked = makeFixtureEnv(t, {
    sites: { cutshort: { pending: [], notice_period_days: 60 } },
  });
  await assert.rejects(() => runCutshort({
    context: ctx, ledgerPath: envBlocked.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: envBlocked.batchId,
      jobUrl: 'https://cutshort.io/job/Senior-Quality-Engineer-LSsBCTlZ', expectedTitle: 'Senior Quality Engineer',
      resumePath: envBlocked.resumePath, resumeSha256: envBlocked.resumeSha256,
    },
  }), /profile_accuracy_user_confirmed/);

  const envOk = makeFixtureEnv(t, {
    sites: {
      cutshort: {
        pending: [],
        notice_period_days: 60,
        employment_status: 'On notice period',
        profile_accuracy_user_confirmed: true,
      },
    },
  });
  const res = await runCutshort({
    context: ctx, ledgerPath: envOk.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: envOk.batchId,
      jobUrl: 'https://cutshort.io/job/Senior-Quality-Engineer-LSsBCTlZ', expectedTitle: 'Senior Quality Engineer',
      resumePath: envOk.resumePath, resumeSha256: envOk.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  const ev = JSON.parse(readFileSync(res.evidencePath, 'utf8'));
  assert.equal(ev.confirmation.signal, 'card_dismissed');
  assert.equal(ev.modal_resume_upload.attempted, true);
  assert.equal(ev.modal_resume_upload.triggered, true);
  assert.equal(ev.modal_resume_upload.cleared, true);
});

test('cutshort adapter supports skipDashboardResumeUpload and redacts 400 /save-resume-in-user bodySnippet', async t => {
  // uses sharedBrowser

  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/profile/candidate-settings/profile') {
      return { body: '<input name="fullName" value="Asha Test" /><p>Connected Google as (asha.test@example.invalid)</p>' };
    }
    if (url.pathname === '/profile/candidate-dashboard') {
      return {
        body: `<p>Your talent card</p><p>Asha Test</p><p>Conversations with companies</p>
          <button data-intercom-target="tc-resume-button">View resume</button>`,
      };
    }
    if (url.pathname === '/job/Senior-Quality-Engineer-LSsBCTlZ') {
      return {
        body: `<h1>Senior Quality Engineer</h1><button id="applyJob">Apply to this job</button>
          <script>
            document.getElementById('applyJob').addEventListener('click', () => {
              location.href = 'https://cutshort.io/profile/all-jobs?jobid=6aa295f5369e1cd8f3fb0c08';
            });
          </script>`,
      };
    }
    if (url.pathname === '/profile/all-jobs') {
      return {
        body: `<div id="card"><h2>Senior Quality Engineer</h2><button id="applyNow">Apply now</button></div>
          <div id="modal-root"></div>
          <script>
            document.getElementById('applyNow').addEventListener('click', () => {
              const mr = document.getElementById('modal-root');
              mr.innerHTML = '<div role="dialog" aria-modal="true">'
                + '<h2>Please verify your data before applying</h2>'
                + '<form><fieldset><label>Resume</label><span id="modalUpload" tabindex="0">Upload resume</span></fieldset>'
                + '<button id="saveContinue" type="submit">Save and continue</button></form></div>';
              document.getElementById('modalUpload').addEventListener('click', () => {
                const inp = document.createElement('input');
                inp.type = 'file';
                inp.style.display = 'none';
                inp.addEventListener('change', async () => {
                  await fetch('/save-resume-in-user', { method: 'POST', body: '{}' });
                  document.getElementById('modalUpload').style.display = 'none';
                });
                inp.click();
              });
              document.getElementById('saveContinue').addEventListener('click', e => {
                e.preventDefault();
                mr.innerHTML = '';
                document.getElementById('card').innerHTML = "<p>That's all folks!</p>";
              });
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['cutshort.io', 'www.cutshort.io']);
  await ctx.route('**/save-resume-in-user', route => route.fulfill({
    status: 400,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'Rejected for secret.user@example.invalid Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456' }),
  }));

  const env = makeFixtureEnv(t);
  const res = await runCutshort({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env.batchId,
      skipDashboardResumeUpload: true,
      jobUrl: 'https://cutshort.io/job/Senior-Quality-Engineer-LSsBCTlZ', expectedTitle: 'Senior Quality Engineer',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  const ev = JSON.parse(readFileSync(res.evidencePath, 'utf8'));
  assert.equal(ev.resume_upload.via, 'existing_profile_resume');
  const errResp = ev.modal_resume_upload.responses.find(r => r.url === 'cutshort.io/save-resume-in-user');
  assert.equal(errResp.status, 400);
  assert.match(errResp.bodySnippet, /\[redacted-email\]/);
  assert.match(errResp.bodySnippet, /Bearer \[redacted\]/);
  assert.doesNotMatch(errResp.bodySnippet, /secret\.user@example\.invalid|eyJhbGciOi/);
});

test('cutshort adapter handles 2-screen verification modal with achievements and blocks when achievements missing', async t => {
  // uses sharedBrowser

  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/profile/candidate-settings/profile') {
      return { body: '<input name="fullName" value="Asha Test" /><p>Connected Google as (asha.test@example.invalid)</p>' };
    }
    if (url.pathname === '/profile/candidate-dashboard') {
      return {
        body: `<p>Your talent card</p><p>Asha Test</p><p>Conversations with companies</p>
          <button data-intercom-target="tc-resume-button">View resume</button>`,
      };
    }
    if (url.pathname === '/job/Java-SDET-e7TLxlly') {
      return {
        body: `<h1>Java SDET</h1><button id="applyJob">Apply to this job</button>
          <script>
            document.getElementById('applyJob').addEventListener('click', () => {
              location.href = 'https://cutshort.io/profile/all-jobs?jobid=6aa295f5369e1cd8f3fb0c09';
            });
          </script>`,
      };
    }
    if (url.pathname === '/profile/all-jobs') {
      return {
        body: `<div id="card"><h2>Java SDET</h2><button id="applyNow">Apply now</button></div>
          <div id="modal-root"></div>
          <script>
            document.getElementById('applyNow').addEventListener('click', () => {
              const mr = document.getElementById('modal-root');
              let screen = 1;
              function renderScreen1() {
                mr.innerHTML = '<div role="dialog" aria-modal="true">'
                  + '<h2>Please verify your data before applying</h2>'
                  + '<form id="verifyForm">'
                  + '<fieldset><label>Resume</label><span id="modalUpload" tabindex="0">Upload resume</span></fieldset>'
                  + '<label id="declLabel" class="sc-85c097fa-1 pzoQO" tabindex="0">'
                  + '  <div class="sc-85c097fa-2 dMFobs"><div id="declBox" class="sc-85c097fa-3 sc-85c097fa-4 yqKVr debTyi" style="width:16px;height:16px;background:transparent"><img id="declImg" style="display:none;width:12px;height:12px" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" /></div></div>'
                  + '  <div class="sc-85c097fa-5 jIfIXW">I hereby declare that the information furnished in my resume and talent card are true, complete and correct to the best of my knowledge and belief.</div>'
                  + '</label>'
                  + '<button id="saveContinue" type="submit">Save and continue</button>'
                  + '</form></div>';
                let uploaded = false;
                let declared = false;
                document.getElementById('modalUpload').addEventListener('click', () => {
                  const inp = document.createElement('input');
                  inp.type = 'file';
                  inp.style.display = 'none';
                  inp.addEventListener('change', () => {
                    const fs = document.getElementById('modalUpload').closest('fieldset');
                    document.getElementById('modalUpload').style.display = 'none';
                    uploaded = true;
                    const done = document.createElement('span');
                    done.textContent = 'resume_test.pdf Change';
                    fs.appendChild(done);
                  });
                  inp.click();
                });
                const declLabel = document.getElementById('declLabel');
                const declBox = document.getElementById('declBox');
                const declImg = document.getElementById('declImg');
                declLabel.addEventListener('click', () => {
                  declared = !declared;
                  declBox.className = declared ? 'sc-85c097fa-3 sc-85c097fa-4 yqKVr gmRUEN' : 'sc-85c097fa-3 sc-85c097fa-4 yqKVr debTyi';
                  declBox.style.backgroundColor = declared ? 'rgb(255, 255, 255)' : 'transparent';
                  declImg.style.display = declared ? 'block' : 'none';
                });
                document.getElementById('saveContinue').addEventListener('click', async e => {
                  e.preventDefault();
                  if (screen === 1) {
                    if (!uploaded || !declared) return;
                    await fetch('/updatejssignal', { method: 'POST', body: '{}' });
                    screen = 2;
                    mr.innerHTML = '<div role="dialog" aria-modal="true">'
                      + '<h2>Please verify your data before applying</h2>'
                      + '<form id="verifyForm2">'
                      + '<fieldset><label>Your achievements</label><textarea name="achievements"></textarea></fieldset>'
                      + '<button id="saveContinue2" type="submit">Save and continue</button>'
                      + '</form></div>';
                    document.getElementById('saveContinue2').addEventListener('click', async e2 => {
                      e2.preventDefault();
                      const val = mr.querySelector('textarea[name="achievements"]').value.trim();
                      if (!val) return;
                      await fetch('/setusersettings', { method: 'POST', body: '{}' });
                      mr.innerHTML = '';
                      document.getElementById('card').innerHTML = "<p>That's all folks!</p>";
                    });
                  }
                });
              }
              renderScreen1();
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['cutshort.io', 'www.cutshort.io']);
  await ctx.route('**/updatejssignal', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await ctx.route('**/setusersettings', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));

  const envMissingAch = makeFixtureEnv(t, {
    sites: { cutshort: { pending: [], profile_accuracy_user_confirmed: true } },
  });
  await assert.rejects(() => runCutshort({
    context: ctx, ledgerPath: envMissingAch.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: envMissingAch.batchId,
      skipDashboardResumeUpload: true,
      jobUrl: 'https://cutshort.io/job/Java-SDET-e7TLxlly', expectedTitle: 'Java SDET',
      resumePath: envMissingAch.resumePath, resumeSha256: envMissingAch.resumeSha256,
    },
  }), /achievements/);

  const envOk = makeFixtureEnv(t, {
    sites: {
      cutshort: {
        pending: [],
        profile_accuracy_user_confirmed: true,
        achievements: 'Built scalable Playwright and Java test automation frameworks.',
      },
    },
  });
  const res = await runCutshort({
    context: ctx, ledgerPath: envOk.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: envOk.batchId,
      skipDashboardResumeUpload: true,
      jobUrl: 'https://cutshort.io/job/Java-SDET-e7TLxlly', expectedTitle: 'Java SDET',
      resumePath: envOk.resumePath, resumeSha256: envOk.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  const ev = JSON.parse(readFileSync(res.evidencePath, 'utf8'));
  assert.equal(ev.confirmation.signal, 'card_dismissed');
  assert.ok(ev.post_save_responses.some(r => r.url === 'cutshort.io/updatejssignal' && r.status === 200));
  assert.ok(ev.post_save_responses.some(r => r.url === 'cutshort.io/setusersettings' && r.status === 200));
});

test('cutshort adapter submits Direct Apply Dialog (You are applying for + intro_message + Send) and reconciles history', async t => {
  // uses sharedBrowser

  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/profile/candidate-settings/profile') {
      return { body: '<input name="fullName" value="Asha Test" /><p>Connected Google as (asha.test@example.invalid)</p>' };
    }
    if (url.pathname === '/profile/candidate-dashboard') {
      return {
        body: `<p>Your talent card</p><p>Asha Test</p><p>Conversations with companies</p>
          <button data-intercom-target="tc-resume-button">View resume</button>`,
      };
    }
    if (url.pathname === '/job/Senior-SDET-dle0esmh') {
      return {
        body: `<h1>Senior SDET</h1><button id="applyJob">Apply to this job</button>
          <script>
            document.getElementById('applyJob').addEventListener('click', () => {
              location.href = 'https://cutshort.io/profile/all-jobs?jobid=6aa295f5369e1cd8f3fb0c10';
            });
          </script>`,
      };
    }
    if (url.pathname === '/profile/all-jobs') {
      return {
        body: `<div id="card"><h2>Senior SDET</h2><button id="applyNow">Apply now</button></div>
          <div id="modal-root"></div>
          <script>
            document.getElementById('applyNow').addEventListener('click', () => {
              const mr = document.getElementById('modal-root');
              mr.innerHTML = '<div role="dialog" aria-modal="true"><div id="modal__content">'
                + '<h2>You are applying for Senior SDET at Talentoj</h2>'
                + '<textarea name="message" placeholder="Type your message..."></textarea>'
                + '<div>resume_xjAm pdf</div><button type="button">Upload another resume</button>'
                + '<button id="sendApply" type="button">Send</button>'
                + '</div></div>';
              document.getElementById('sendApply').addEventListener('click', async () => {
                const msg = mr.querySelector('textarea[name="message"]').value.trim();
                if (!msg) return;
                await fetch('/apply-job', { method: 'POST', body: '{}' });
                mr.innerHTML = '';
                document.getElementById('card').innerHTML = '<p>Application sent</p>';
              });
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['cutshort.io', 'www.cutshort.io']);
  await ctx.route('**/apply-job', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));

  const env = makeFixtureEnv(t, {
    sites: {
      cutshort: {
        pending: [],
        intro_message: 'Hi, I have 9 years of SDET automation experience with Java and Playwright.',
      },
    },
  });
  const res = await runCutshort({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env.batchId,
      skipDashboardResumeUpload: true,
      jobUrl: 'https://cutshort.io/job/Senior-SDET-dle0esmh', expectedTitle: 'Senior SDET',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  const ev = JSON.parse(readFileSync(res.evidencePath, 'utf8'));
  assert.equal(ev.confirmation.signal, 'confirmed_text');
  assert.ok(ev.post_save_responses.some(r => r.url === 'cutshort.io/apply-job' && r.status === 200));
  assert.equal(ev.history.url, 'https://cutshort.io/profile/candidate-dashboard');
});

function advanceFixtureBatch(ledgerPath, nextBatchId, extraSitesPatch = {}) {
  const cur = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  cur.playwright_batch = {
    ...(cur.playwright_batch ?? {}),
    id: nextBatchId,
    limits: { cutshort: 1, hirist: 1, naukri: 1, instahyre: 1 },
    deferred: [],
  };
  for (const [k, v] of Object.entries(extraSitesPatch)) {
    cur.sites[k] = { ...(cur.sites[k] ?? {}), ...v };
  }
  writeFileSync(ledgerPath, JSON.stringify(cur, null, 2));
}

test('naukri skips redundant profile resume upload when SHA-256 matches and re-uploads on new hash, forceResumeUpload, or account switch', async t => {
  // uses sharedBrowser
  let uploadVisits = 0;
  let activeEmail = 'asha.test@example.invalid';
  const appliedNaukri = new Set();
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<h1>Profile</h1><div>Asha Test</div><div>${activeEmail}</div><div>Resume headline</div>
          <input id="attachCV" type="file" accept=".pdf" onchange="window._naukriUp()" />
          <div id="upmsg"></div>
          <script>window._naukriUp = () => { fetch('/upload-cv-endpoint', { method: 'POST' }); document.getElementById('upmsg').textContent = 'Resume has been successfully uploaded!'; };</script>`,
      };
    }
    if (url.pathname.startsWith('/job-listings-')) {
      const id = url.pathname.slice(-12);
      if (appliedNaukri.has(id)) {
        return { body: `<h1>Senior SDET</h1><span id="already-applied">Applied</span>` };
      }
      return {
        body: `<h1>Senior SDET</h1>
          <button id="apply-button" onclick="location.href='/myapply/saveApply?strJobsarr=[${id}]'">Apply</button>`,
      };
    }
    if (url.pathname === '/myapply/saveApply') {
      const raw = url.searchParams.get('strJobsarr') ?? '';
      const m = raw.match(/(\d{12})/);
      if (m) appliedNaukri.add(m[1]);
      return { body: `<div>Applied to "Senior SDET"</div>` };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['naukri.com', 'www.naukri.com']);
  await ctx.route('**/upload-cv-endpoint', route => {
    uploadVisits += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  const env = makeFixtureEnv(t);
  const run1 = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-role-one-111126000001',
      expectedTitle: 'Senior SDET', resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(run1.status, 'submitted');
  assert.equal(uploadVisits, 1);
  assert.equal(JSON.parse(readFileSync(run1.evidencePath, 'utf8')).resume_upload.skipped, false);
  assert.equal(JSON.parse(readFileSync(env.ledgerPath, 'utf8')).sites.naukri.uploaded_resume_sha256, env.resumeSha256);

  // Run 2: same resume hash -> skips upload & reloads cleanly
  advanceFixtureBatch(env.ledgerPath, 'batch-loopback-2');
  const run2 = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: 'batch-loopback-2',
      jobUrl: 'https://www.naukri.com/job-listings-role-two-111126000002',
      expectedTitle: 'Senior SDET', resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(run2.status, 'submitted');
  assert.equal(uploadVisits, 1);
  const ev2 = JSON.parse(readFileSync(run2.evidencePath, 'utf8'));
  assert.equal(ev2.resume_upload.skipped, true);
  assert.equal(ev2.resume_upload.reason, 'unchanged_shared_profile_resume');

  // Run 3: forceResumeUpload overrides cache
  advanceFixtureBatch(env.ledgerPath, 'batch-loopback-3');
  const run3 = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: 'batch-loopback-3', forceResumeUpload: true,
      jobUrl: 'https://www.naukri.com/job-listings-role-three-111126000003',
      expectedTitle: 'Senior SDET', resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(run3.status, 'submitted');
  assert.equal(uploadVisits, 2);

  // Run 4: switched observed Naukri email invalidates cache & re-uploads even with same PDF
  activeEmail = 'alt.profile@example.invalid';
  advanceFixtureBatch(env.ledgerPath, 'batch-loopback-4', { naukri: { status: 'mixed_profile_test_authorized' } });
  const run4 = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: 'batch-loopback-4', allowMixedProfile: true,
      jobUrl: 'https://www.naukri.com/job-listings-role-four-111126000004',
      expectedTitle: 'Senior SDET', resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(run4.status, 'submitted');
  assert.equal(uploadVisits, 3);

  // Run 5: new PDF hash triggers upload and updates cached SHA-256
  const resumePath2 = join(env.dir, 'resume-v2.pdf');
  const bytes2 = Buffer.from('%PDF-1.4\nsynthetic test resume v2\n');
  writeFileSync(resumePath2, bytes2);
  const sha2 = createHash('sha256').update(bytes2).digest('hex');
  advanceFixtureBatch(env.ledgerPath, 'batch-loopback-5');
  const run5 = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: 'batch-loopback-5', allowMixedProfile: true,
      jobUrl: 'https://www.naukri.com/job-listings-role-five-111126000005',
      expectedTitle: 'Senior SDET', resumePath: resumePath2, resumeSha256: sha2,
    },
  });
  assert.equal(run5.status, 'submitted');
  assert.equal(uploadVisits, 4);
  assert.equal(JSON.parse(readFileSync(env.ledgerPath, 'utf8')).sites.naukri.uploaded_resume_sha256, sha2);
});

test('hirist and cutshort skip redundant shared-profile uploads when resume SHA-256 is unchanged', async t => {
  // uses sharedBrowser
  let hiristUploadPages = 0;
  let cutshortDashboardUploads = 0;

  const appliedHirist = new Set();
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.hostname.includes('hirist')) {
      if (url.pathname === '/myprofile') {
        return { body: '<div>Asha Test</div><div>asha.test@example.invalid</div>' };
      }
      if (url.pathname === '/registration/addPersonalDetails') {
        hiristUploadPages += 1;
        return {
          body: `<input name="name" value="Asha Test" />
            <input type="file" accept=".pdf" onchange="document.getElementById('hmsg').textContent='Your resume has been uploaded successfully!'" />
            <div id="hmsg"></div>`,
        };
      }
      if (url.pathname.startsWith('/j/')) {
        const id = url.pathname.split('-').pop();
        if (appliedHirist.has(id)) {
          return { body: '<h1>Hirist SDET</h1><button>Applied</button>' };
        }
        return {
          body: `<h1>Hirist SDET</h1>
            <button onclick="location.href='/job/applied?jobId=${id}'">Apply</button>`,
        };
      }
      if (url.pathname === '/job/applied') {
        const id = url.searchParams.get('jobId');
        if (id) appliedHirist.add(id);
        return { body: '<div>Your application has been submitted successfully!</div>' };
      }
      if (url.pathname === '/applied-jobs') {
        return {
          body: `<table>${[...appliedHirist].map(id => `<tr class="job-card"><td>Hirist SDET ${id}</td></tr>`).join('')}</table>`,
        };
      }
    }
    if (url.hostname.includes('cutshort')) {
      if (url.pathname === '/profile/candidate-settings/profile') {
        return { body: '<div>Asha Test</div><div>asha.test@example.invalid</div>' };
      }
      if (url.pathname === '/profile/candidate-dashboard') {
        return {
          body: `<div>Conversations with companies</div><div>Asha Test</div>
            <input type="file" accept=".pdf" onchange="window._csDashUp()" />
            <script>window._csDashUp = () => fetch('/save-resume-in-user', { method: 'POST' });</script>`,
        };
      }
      if (url.pathname.startsWith('/job/')) {
        return {
          body: `<h1>Cutshort SDET</h1>
            <button onclick="document.getElementById('done').textContent='Application submitted successfully'">Apply to this job</button>
            <div id="done"></div>`,
        };
      }
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['hirist.com', 'www.hirist.com', 'cutshort.io', 'www.cutshort.io']);
  await ctx.route('**/save-resume-in-user', route => {
    cutshortDashboardUploads += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  const env = makeFixtureEnv(t);
  const h1 = await runHirist({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.hirist.com/j/hirist-sdet-1687001',
      expectedTitle: 'Hirist SDET', resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(h1.status, 'submitted');
  assert.equal(hiristUploadPages, 1);

  const c1 = await runCutshort({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env.batchId,
      jobUrl: 'https://cutshort.io/job/Cutshort-SDET-cs0001',
      expectedTitle: 'Cutshort SDET', resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(c1.status, 'submitted');
  assert.equal(cutshortDashboardUploads, 1);

  advanceFixtureBatch(env.ledgerPath, 'batch-loopback-2');
  const h2 = await runHirist({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist', execute: true, batchId: 'batch-loopback-2',
      jobUrl: 'https://www.hirist.com/j/hirist-sdet-1687002',
      expectedTitle: 'Hirist SDET', resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(h2.status, 'submitted');
  assert.equal(hiristUploadPages, 1);
  assert.equal(JSON.parse(readFileSync(h2.evidencePath, 'utf8')).resume_upload.skipped, true);

  const c2 = await runCutshort({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: 'batch-loopback-2',
      jobUrl: 'https://cutshort.io/job/Cutshort-SDET-cs0002',
      expectedTitle: 'Cutshort SDET', resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(c2.status, 'submitted');
  assert.equal(cutshortDashboardUploads, 1);
  assert.equal(JSON.parse(readFileSync(c2.evidencePath, 'utf8')).resume_upload.skipped, true);
});

test('cutshort deterministic helpers buildCollegeMatcher and formatNoticeEndDate', () => {
  const matcher = buildCollegeMatcher('IIT Bombay, Mumbai');
  assert.equal(matcher.query, 'IIT Bombay');
  assert.equal(matcher.pattern.test('Indian Institute of Technology - IIT Bombay'), true);
  assert.equal(matcher.pattern.test('Mumbai'), true);
  assert.equal(matcher.pattern.test('PRPCOE Amravati'), false);

  const parenMatcher = buildCollegeMatcher('NIT-Surat (SVNIT)');
  assert.equal(parenMatcher.query, 'NIT-Surat (SVNIT)');
  assert.equal(parenMatcher.pattern.test('SVNIT Campus'), true);

  // Explicit notice_end_date precedence (ledger > candidateFacts > days calculation)
  const fixedNow = new Date(2026, 0, 1, 12, 0, 0).getTime();
  assert.equal(
    formatNoticeEndDate(
      { notice_end_date: ' 20-02-2026 ', notice_period_days: 30 },
      { notice_end_date: '10-02-2026', notice_days: 15 },
      fixedNow,
    ),
    '20-02-2026',
  );
  assert.equal(
    formatNoticeEndDate(
      { notice_period_days: 30 },
      { notice_end_date: '10-02-2026', notice_days: 15 },
      fixedNow,
    ),
    '10-02-2026',
  );
  assert.equal(
    formatNoticeEndDate({ notice_period_days: 30 }, {}, fixedNow),
    '31-01-2026',
  );
  assert.equal(
    formatNoticeEndDate({}, { notice_days: 10 }, fixedNow),
    '11-01-2026',
  );
  assert.equal(formatNoticeEndDate({}, {}, fixedNow), null);
});

test('cutshort adapter selects arbitrary college and toggles hash-free custom checkbox without double-toggling', async t => {
  // uses sharedBrowser

  let submittedCollege = '';
  let declaredOnSubmit = false;
  let toggleCount = 0;

  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/profile/candidate-settings/profile') {
      return {
        body: '<input name="fullName" value="Asha Test" /><p>Connected Google as (asha.test@example.invalid)</p>',
      };
    }
    if (url.pathname === '/profile/candidate-dashboard') {
      return {
        body: '<p>Asha Test</p><h2>Conversations with companies</h2><button data-intercom-target="tc-resume-button">resume_existing.pdf</button>',
      };
    }
    if (url.pathname === '/record-submit') {
      submittedCollege = url.searchParams.get('college') ?? '';
      declaredOnSubmit = url.searchParams.get('declared') === 'true';
      toggleCount = Number(url.searchParams.get('toggles') ?? 0);
      return { body: 'ok' };
    }
    if (url.pathname === '/job/Cutshort-HashFree-cs9999') {
      return {
        body: `<h1>Cutshort HashFree</h1>
          <button id="applyBtn">Apply to this job</button>
          <script>
            document.getElementById('applyBtn').addEventListener('click', () => {
              if (${declaredOnSubmit}) {
                document.getElementById('applyBtn').outerHTML = '<button>Applied</button>';
              } else {
                location.href = 'https://cutshort.io/profile/matches/123?view=survey';
              }
            });
          </script>`,
      };
    }
    if (url.pathname === '/profile/matches/123') {
      return {
        body: `<style>
            .cls-box-off { width: 16px; height: 16px; border: 1px solid #333; background: transparent; }
            .cls-box-off svg { opacity: 0; }
            .cls-box-on { width: 16px; height: 16px; border: 1px solid #16a34a; background: #16a34a; }
            .cls-box-on svg { opacity: 1; }
          </style>
          <h2>Step 2: Complete your talent card</h2>
          <input name="currentSalary" value="12" />
          <input name="desiredSalary" value="18" />
          <input name="linkedinProfileLink" value="https://linkedin.com/in/asha-test" />
          <input placeholder="dd-mm-yyyy" value="15-05-2026" />
          <input id="collegeInp" placeholder="Search your institute" value="" />
          <div id="collegeOpts" style="display:none">
            <button type="button" id="optOther">Delhi Technological University</button>
            <button type="button" id="optIitb">IIT Bombay - Powai, Mumbai</button>
          </div>
          <label id="declLabel" tabindex="0">
            <div id="declBox" class="cls-box-off">
              <svg width="12" height="12" viewBox="0 0 12 12"><path d="M2 6l3 3 5-5" /></svg>
            </div>
            <div>I hereby declare that the information furnished is true and correct.</div>
          </label>
          <button id="saveContinue" type="button">Save and continue</button>
          <div id="status"></div>
          <script>
            let declared = false;
            const collegeInp = document.getElementById('collegeInp');
            const collegeOpts = document.getElementById('collegeOpts');
            collegeInp.addEventListener('input', () => {
              if (collegeInp.value.trim().length > 0) {
                collegeOpts.style.display = 'block';
              }
            });
            document.getElementById('optIitb').addEventListener('click', () => {
              collegeInp.value = 'IIT Bombay - Powai, Mumbai';
              collegeOpts.style.display = 'none';
            });
            const declBox = document.getElementById('declBox');
            document.getElementById('declLabel').addEventListener('click', () => {
              declared = !declared;
              window.__toggleCount = (window.__toggleCount || 0) + 1;
              declBox.className = declared ? 'cls-box-on' : 'cls-box-off';
            });
            document.getElementById('saveContinue').addEventListener('click', () => {
              fetch('/record-submit?college=' + encodeURIComponent(collegeInp.value) + '&declared=' + declared + '&toggles=' + (window.__toggleCount || 0));
              if (!declared || !collegeInp.value) return;
              document.getElementById('status').textContent = 'Application submitted successfully';
              history.pushState({}, '', '/job/Cutshort-HashFree-cs9999');
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['cutshort.io', 'www.cutshort.io']);

  const envBlocked = makeFixtureEnv(t, {
    sites: {
      cutshort: {
        pending: [],
        notice_period_days: 30,
        college: 'IIT Bombay, Mumbai',
      },
    },
  });
  await assert.rejects(() => runCutshort({
    context: ctx, ledgerPath: envBlocked.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: envBlocked.batchId,
      skipDashboardResumeUpload: true,
      jobUrl: 'https://cutshort.io/job/Cutshort-HashFree-cs9999',
      expectedTitle: 'Cutshort HashFree',
      resumePath: envBlocked.resumePath, resumeSha256: envBlocked.resumeSha256,
    },
  }), /profile_accuracy_user_confirmed/);

  const envOk = makeFixtureEnv(t, {
    sites: {
      cutshort: {
        pending: [],
        notice_period_days: 30,
        college: 'IIT Bombay, Mumbai',
        profile_accuracy_user_confirmed: true,
      },
    },
  });
  const res = await runCutshort({
    context: ctx, ledgerPath: envOk.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: envOk.batchId,
      skipDashboardResumeUpload: true,
      jobUrl: 'https://cutshort.io/job/Cutshort-HashFree-cs9999',
      expectedTitle: 'Cutshort HashFree',
      resumePath: envOk.resumePath, resumeSha256: envOk.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(submittedCollege, 'IIT Bombay - Powai, Mumbai');
  assert.equal(declaredOnSubmit, true);
  assert.equal(toggleCount, 1);
});

test('naukri OpenRouter semantic cache persists mappings, resolves live updated facts on paraphrases, and works offline', async t => {
  const openRouterBodies = [];
  const openRouterFetcher = async (url, init) => {
    if (String(url).endsWith('/models')) {
      return {
        ok: true,
        json: async () => ({
          data: [{
            id: 'liquid/lfm-3-1.7b:free',
            architecture: { output_modalities: ['text'] },
            pricing: { prompt: '0', completion: '0' },
            supported_parameters: ['response_format', 'structured_outputs'],
          }],
        }),
      };
    }
    openRouterBodies.push(JSON.parse(init.body));
    return {
      ok: true,
      json: async () => ({
        model: 'liquid/lfm-3-1.7b:free',
        choices: [{ message: { content: JSON.stringify({ q0: 'college' }) } }],
        usage: { cost: 0 },
      }),
    };
  };

  const appliedJobs = new Set();
  const jobSpecs = {
    '/job-listings-cache-one-231126006851': {
      id: '231126006851',
      question: 'Which university did you graduate from?',
      expectedValue: 'SYNTHETIC_UNI_V1',
    },
    '/job-listings-cache-two-231126006852': {
      id: '231126006852',
      question: 'What university did you graduate from?',
      expectedValue: 'SYNTHETIC_UNI_V2',
    },
    '/job-listings-cache-three-231126006853': {
      id: '231126006853',
      question: 'What university did you graduate from?',
      expectedValue: 'SYNTHETIC_UNI_V2',
    },
  };

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/_mark_applied') {
      const p = url.searchParams.get('path');
      if (p) appliedJobs.add(p);
      return { body: 'ok' };
    }
    const spec = jobSpecs[url.pathname];
    if (spec) {
      const isApplied = appliedJobs.has(url.pathname);
      return {
        body: `<h1>Senior SDET</h1>
          ${isApplied ? '<span id="already-applied" class="styles_already-applied__4KDhw already-applied">Applied</span>' : '<button id="apply">Apply</button>'}
          <script>
            document.getElementById('apply')?.addEventListener('click', () => {
              const box = document.createElement('div');
              box.className = 'chatbot_Drawer chatbot_right';
              box.innerHTML = '<ul class="list"><li class="botItem"><div class="botMsg"><span>' + ${JSON.stringify(spec.question)} + '</span></div></li></ul>'
                + '<div id="userInput" class="textArea" contenteditable="true"></div>'
                + '<div id="sendWrap" class="send disabled"><div id="saveMsg" class="sendMsg" tabindex="0">Save</div></div>';
              document.body.appendChild(box);
              const inp = document.getElementById('userInput');
              const sendWrap = document.getElementById('sendWrap');
              inp.addEventListener('input', () => {
                if (inp.innerText.trim().length > 0) sendWrap.classList.remove('disabled');
              });
              document.getElementById('saveMsg').addEventListener('click', async () => {
                if (!sendWrap.classList.contains('disabled') && inp.innerText.trim() === ${JSON.stringify(spec.expectedValue)}) {
                  await fetch('/_mark_applied?path=' + encodeURIComponent(location.pathname)).catch(() => null);
                  history.pushState({}, '', '/myapply/saveApply?strJobsarr=[' + ${JSON.stringify(spec.id)} + ']');
                  document.body.innerHTML = '<div class="job-title-text">Applied to <span class="job-title">"Senior SDET"</span></div>';
                }
              });
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute(ctx, ['naukri.com', 'www.naukri.com']);

  const env = makeFixtureEnv(t, {
    playwright_batch: {
      id: 'batch-loopback-1',
      limits: { cutshort: 1, hirist: 1, naukri: 5, instahyre: 1 },
      deferred: [],
    },
  });
  const ledgerInit = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  ledgerInit.candidate_facts = { college: 'SYNTHETIC_UNI_V1' };
  writeFileSync(env.ledgerPath, JSON.stringify(ledgerInit, null, 2));

  // Job #1: live OpenRouter inference populates ledger.openrouter_fact_map_cache
  const res1 = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-cache-one-231126006851',
      expectedTitle: 'Senior SDET',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
      openRouterKey: 'sk-or-synthetic-test',
      openRouterFetcher,
    },
  });
  assert.equal(res1.status, 'submitted');
  assert.equal(openRouterBodies.length, 1);
  const evidence1 = JSON.parse(readFileSync(res1.evidencePath, 'utf8'));
  assert.equal(evidence1.chatbot_trace[0].answerSource, 'openrouter_fact_map');

  const ledgerAfter1 = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter1.openrouter_fact_map_cache?.length, 1);
  assert.equal(ledgerAfter1.openrouter_fact_map_cache[0].fact_id, 'college');

  // Job #2: update candidate_facts.college to SYNTHETIC_UNI_V2 and ask paraphrased question -> 0 extra LLM calls
  ledgerAfter1.candidate_facts.college = 'SYNTHETIC_UNI_V2';
  writeFileSync(env.ledgerPath, JSON.stringify(ledgerAfter1, null, 2));

  const res2 = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-cache-two-231126006852',
      expectedTitle: 'Senior SDET',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
      openRouterKey: 'sk-or-synthetic-test',
      openRouterFetcher,
    },
  });
  assert.equal(res2.status, 'submitted');
  assert.equal(openRouterBodies.length, 1);
  const evidence2 = JSON.parse(readFileSync(res2.evidencePath, 'utf8'));
  assert.equal(evidence2.chatbot_trace[0].answerSource, 'openrouter_fact_map_cached');
  assert.ok(evidence2.chatbot_trace[0].cachedMappingId);

  const ledgerAfter2 = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.ok(ledgerAfter2.openrouter_fact_map_cache[0].aliases?.includes('What university did you graduate from?'));

  // Job #3: offline (no openRouterKey) still submits via openrouter_fact_map_cached
  const res3 = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-cache-three-231126006853',
      expectedTitle: 'Senior SDET',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
      openRouterKey: '',
      openRouterFetcher: () => { throw new Error('unexpected network call while offline'); },
    },
  });
  assert.equal(res3.status, 'submitted');
  const evidence3 = JSON.parse(readFileSync(res3.evidencePath, 'utf8'));
  assert.equal(evidence3.chatbot_trace[0].answerSource, 'openrouter_fact_map_cached');
});

test('resolveDeterministicFact prioritizes specific skills over generic QA/testing and fails closed on unknown skills', async () => {
  const facts = {
    experience_years: 9,
    skill_experience_years: {
      automation: 9,
      qa: 9,
      testing: 9,
      selenium: 6,
      java: 6,
      api: 6,
      python: 4,
      playwright: 4,
    },
  };
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in Python Testing?', facts), '4');
  assert.equal(await resolveDeterministicFact('How may years in API Automation Testing', facts), '6');
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in Selenium Testing/Automation testing', facts), '6');
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in Core Java?', facts), '6');
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in Playwright?', facts), '4');
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in Automation Testing?', facts), '9');
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in SDET?', facts), '9');
  assert.equal(await resolveDeterministicFact('What is your total years of experience?', facts), '9');
  // Unknown specific skill paired with "Testing" must fail closed (return null -> handover/Q&A) rather than guessing 9!
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in ETL Testing?', facts), null);
  assert.equal(await resolveDeterministicFact('How many years of experience do you have in SAP Automation?', facts), null);
  assert.equal(await resolveDeterministicFact('Could you please confirm your total years of professional experience?', facts), '9');
});

test('resolveOptionSelection never matches "No" inside "Noida" and maps skill years to radio buckets', () => {
  const facts = {
    willing_to_relocate: 'Yes',
    relocation_cities: ['Pune', 'Noida', 'Bengaluru'],
    skill_experience_years: { python: 4, selenium: 6, automation: 9, 'agentic ai': 2 },
  };
  assert.deepEqual(
    resolveOptionSelection(
      'Are you currently residing in Pune, Maharashtra or willing to relocate to Pune, Maharashtra?',
      ['Yes, residing in Pune', 'Yes, willing to relocate', 'No'],
      facts,
    ),
    ['Yes, residing in Pune'],
  );
  assert.deepEqual(
    resolveOptionSelection(
      'How many years of experience do you have in "Python Testing" ?',
      ['No experience', '<3 years', '3-5 years', '5-7 years', '7-9 years', '>9 years'],
      facts,
    ),
    ['3-5 years'],
  );
  assert.equal(
    matchExperienceYearsToBucket(6, ['Not much', '6 months - 1 year', '1-2 years', '2-3 years', '3-5 years', '5+ years']),
    '5+ years',
  );
  assert.equal(
    matchExperienceYearsToBucket(2, ['Not much', '6 months - 1 year', '1-2 years', '2-3 years', '3-5 years', '5+ years']),
    '2-3 years',
  );
  assert.equal(
    matchJoiningDaysToBucket(47, ['Immediately', 'Within 15 days', 'Within 15-30 days']),
    null,
  );
  assert.equal(
    matchJoiningDaysToBucket(47, ['Immediately', 'Within 15-30 days', 'Within 30-60 days']),
    'Within 30-60 days',
  );
});

test('P0-9 & P1-13: instahyre SPA modal scopes title/Apply strictly to modal, rejects login redirect, and honors forceResumeUpload', async t => {
  let modalMode = 'mismatch';
  let profileUploads = 0;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/candidate/profile/') {
      return {
        body: `<p>Asha Test</p><p>asha.test@example.invalid</p>
          <input type="file" accept=".pdf" id="cv" />
          <div id="toast" style="display:none">Resume uploaded successfully</div>
          <script>
            document.getElementById('cv').addEventListener('change', () => {
              fetch('/candidate/profile/upload', { method: 'POST' });
              document.getElementById('toast').style.display = 'block';
            });
          </script>`,
      };
    }
    if (url.pathname === '/candidate/profile/upload') {
      profileUploads += 1;
      return { status: 200, body: '{"ok":true}' };
    }
    if (url.pathname === '/login/') {
      return { body: '<h1>Sign In</h1><input type="password" />' };
    }
    if (url.pathname === '/candidate/opportunities/') {
      return {
        body: `
          <div class="employer-block">
            <h3>Other Company - Frontend Engineer</h3>
            <ul id="job-skills-999999"><li>React</li></ul>
            <button>Applied</button>
          </div>
          <div class="employer-block">
            <h3>Acme - Python Engineer</h3>
            <ul id="job-skills-446412"><li>Python</li></ul>
            <button class="btn-interested" id="viewJob">View</button>
          </div>
          <button id="strayApply">Apply</button>
          <div id="candidate-opportunity-modal" class="modal" style="display:none"></div>
          <script>
            document.getElementById('viewJob').addEventListener('click', () => {
              const modal = document.getElementById('candidate-opportunity-modal');
              modal.style.display = 'block';
              modal.classList.add('show');
              if ('${modalMode}' === 'mismatch') {
                modal.innerHTML = '<h2>Wrong Role Title</h2><button id="modalApply">Apply</button>';
              } else if ('${modalMode}' === 'login_redirect') {
                modal.innerHTML = '<h2>Python Engineer</h2><button id="modalApply">Apply</button>';
                document.getElementById('modalApply').addEventListener('click', () => {
                  location.href = 'https://www.instahyre.com/login/';
                });
              } else {
                modal.innerHTML = '<h2>Python Engineer</h2><button id="modalApply">Apply</button>';
                document.getElementById('modalApply').addEventListener('click', async () => {
                  await fetch('/api/v1/candidate_opportunity/446412/apply', { method: 'POST' });
                  document.getElementById('modalApply').textContent = 'Applied';
                });
              }
            });
          </script>`,
      };
    }
    if (url.pathname === '/api/v1/candidate_opportunity/446412/apply') {
      return { status: 200, body: '{"ok":true}' };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['instahyre.com', 'www.instahyre.com']);

  // 1. Modal title mismatch fails closed even though document.body contains "Python Engineer"
  const envMismatch = makeFixtureEnv(t);
  await assert.rejects(() => runInstahyre({
    context: ctx, ledgerPath: envMismatch.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre', execute: false, useSpaOpportunities: true,
      jobUrl: 'https://www.instahyre.com/job-446412-python-engineer-at-acme-2/',
      expectedTitle: 'Acme - Python Engineer',
      resumePath: envMismatch.resumePath, resumeSha256: envMismatch.resumeSha256,
    },
  }), /modal title mismatch/i);

  // 2. forceResumeUpload: true overrides skipDashboardResumeUpload: true and confirms scoped SPA submit
  modalMode = 'ok';
  const envForce = makeFixtureEnv(t);
  const resOk = await runInstahyre({
    context: ctx, ledgerPath: envForce.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre', execute: true, batchId: envForce.batchId,
      useSpaOpportunities: true, skipDashboardResumeUpload: true, forceResumeUpload: true,
      jobUrl: 'https://www.instahyre.com/job-446412-python-engineer-at-acme-2/',
      expectedTitle: 'Acme - Python Engineer',
      resumePath: envForce.resumePath, resumeSha256: envForce.resumeSha256,
    },
  });
  assert.equal(resOk.status, 'submitted');
  assert.equal(profileUploads, 1);
  const evOk = JSON.parse(readFileSync(resOk.evidencePath, 'utf8'));
  assert.equal(evOk.resume_upload.skipped, false);
});

test('P1-14, P1-15, P1-18: cutshort fails closed on mismatched all-jobs, login redirect, and 400 /save-resume-in-user cache guard', async t => {
  let mode = 'mismatch_all_jobs';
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
            document.getElementById('cvInput').addEventListener('change', async () => {
              await fetch('/save-resume-in-user', { method: 'POST', body: '{}' });
              document.getElementById('cutshortToast').style.display = 'block';
            });
          </script>`,
      };
    }
    if (url.pathname === '/save-resume-in-user') {
      return { status: mode === 'save_400' ? 400 : 200, body: '{"error":"bad"}' };
    }
    if (url.pathname === '/login') {
      return { body: '<h1>Login</h1><input type="password" />' };
    }
    if (url.pathname === '/job/Senior-Quality-Engineer-LSsBCTlZ') {
      return {
        body: `<h1>Senior Quality Engineer</h1><button id="applyJob">Apply to this job</button>
          <script>
            document.getElementById('applyJob').addEventListener('click', () => {
              if ('${mode}' === 'login_redirect') {
                location.href = 'https://cutshort.io/login';
              } else {
                location.href = 'https://cutshort.io/profile/all-jobs?jobid=other-job-id';
              }
            });
          </script>`,
      };
    }
    if (url.pathname === '/profile/all-jobs') {
      return { body: '<div id="card"><h2>Unrelated Marketing Role</h2><button id="applyNow">Apply now</button></div>' };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['cutshort.io', 'www.cutshort.io']);

  // P1-14: mismatched all-jobs detail panel fails closed
  const env1 = makeFixtureEnv(t);
  await assert.rejects(() => runCutshort({
    context: ctx, ledgerPath: env1.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env1.batchId,
      jobUrl: 'https://cutshort.io/job/Senior-Quality-Engineer-LSsBCTlZ',
      expectedTitle: 'Senior Quality Engineer',
      resumePath: env1.resumePath, resumeSha256: env1.resumeSha256,
    },
  }), /all-jobs detail panel does not match/i);

  // P1-15 & P1-18: /login redirect rejected as unconfirmed AND 400 /save-resume-in-user not cached in ledger
  mode = 'save_400';
  const env2 = makeFixtureEnv(t);
  await assert.rejects(() => runCutshort({
    context: ctx, ledgerPath: env2.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env2.batchId, forceResumeUpload: true,
      jobUrl: 'https://cutshort.io/job/Senior-Quality-Engineer-LSsBCTlZ',
      expectedTitle: 'Senior Quality Engineer',
      resumePath: env2.resumePath, resumeSha256: env2.resumeSha256,
    },
  }), /all-jobs detail panel does not match/i);
  const ledgerAfter400 = JSON.parse(readFileSync(env2.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter400.shared_profile_resumes?.cutshort, undefined);

  mode = 'login_redirect';
  const env3 = makeFixtureEnv(t);
  await assert.rejects(() => runCutshort({
    context: ctx, ledgerPath: env3.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: env3.batchId,
      jobUrl: 'https://cutshort.io/job/Senior-Quality-Engineer-LSsBCTlZ',
      expectedTitle: 'Senior Quality Engineer',
      resumePath: env3.resumePath, resumeSha256: env3.resumeSha256,
    },
  }), /auth page/i);
  assert.equal(JSON.parse(readFileSync(env3.ledgerPath, 'utf8')).playwright_attempts[0].status, 'unconfirmed');
});

test('P1-16: cutshort post-apply questionnaire preserves DOM indices, accepts reply.value, honors saveAnswer=false, and requires submit to hide', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  await page.route('**/*', route => {
    if (route.request().url().includes('/profile/conversations/candidate/123')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `
          <div id="message_response_type_screening"></div>
          <div>
            <form>
              <ol role="list">
                <li role="listitem">
                  <legend>Are you comfortable with weekend on-call?</legend>
                  <fieldset>
                    <div tabindex="0" data-idx="0">   </div>
                    <div tabindex="0" data-idx="1" onclick="window.__clickedIdx = 1">Yes</div>
                    <div tabindex="0" data-idx="2" onclick="window.__clickedIdx = 2">No</div>
                  </fieldset>
                </li>
              </ol>
              <button type="button" id="submitBtn">Submit</button>
            </form>
          </div>`,
      });
    }
    return route.abort();
  });
  await page.goto('https://cutshort.io/profile/conversations/candidate/123');
  const env = makeFixtureEnv(t);
  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  const report = await completeCutshortPostApplyQuestionnaire(page, ledger, env.ledgerPath, { posting_id: '123' }, {
    command: { handoverPostApply: true },
    requestHandover: async () => ({ value: 'Yes', saveAnswer: false }),
  });
  const clickedIdx = await page.evaluate(() => window.__clickedIdx);
  assert.equal(clickedIdx, 1);
  assert.equal(report.submitted, false);
  const ledgerAfter = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal((ledgerAfter.saved_form_answers ?? []).length, 0);
});

test('Defect #5: middle-name + mixed-case email passes on Naukri, Instahyre, Hirist, and Cutshort; mismatched email or name fails without PII', async t => {
  const makeIdentityEnv = (overrides = {}) => {
    const env = makeFixtureEnv(t, overrides);
    const data = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
    data.candidate = overrides.candidate ?? 'Alex Example';
    data.email = overrides.email ?? 'alex.example@example.invalid';
    writeFileSync(env.ledgerPath, JSON.stringify(data, null, 2));
    return env;
  };

  let displayedName = 'Alex Kumar Example';
  let displayedEmail = 'ALEX.EXAMPLE@example.invalid';
  let naukriApplied = false;
  let instahyreApplied = false;
  let hiristApplied = false;

  const attachRoute = await startLoopbackFixture(t, url => {
    // Naukri
    if (url.hostname.includes('naukri.com')) {
      if (url.pathname === '/mnjuser/profile') {
        return {
          body: `<p>${displayedName}</p><p>${displayedEmail}</p><p>Resume headline</p>
            <input id="attachCV" type="file" accept=".pdf" />
            <div id="toast" style="display:none">Resume has been successfully uploaded</div>
            <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
        };
      }
      if (url.pathname === '/job-listings-ident-131026039991') {
        return {
          body: `<h1>Senior SDET</h1>${naukriApplied ? '<button>Applied</button>' : '<button id="apply">Apply</button>'}
            <script>document.getElementById('apply')?.addEventListener('click', () => { document.body.insertAdjacentHTML('beforeend', '<p>You have successfully applied</p>'); });</script>`,
        };
      }
    }
    // Instahyre
    if (url.hostname.includes('instahyre.com')) {
      if (url.pathname === '/candidate/opportunities/') {
        return { body: '<p>Opportunities</p>' };
      }
      if (url.pathname === '/candidate/profile/') {
        return {
          body: `<p>${displayedName}</p><p>${displayedEmail}</p>
            <input type="file" accept=".pdf" id="cv" />
            <div id="toast" style="display:none">Resume uploaded successfully</div>
            <script>document.getElementById('cv').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
        };
      }
      if (url.pathname === '/job-998877-staff-sdet') {
        return {
          body: `<h1>Staff SDET</h1>${instahyreApplied ? '<button>Applied</button>' : '<button id="apply">Apply</button>'}
            <script>document.getElementById('apply')?.addEventListener('click', () => { document.getElementById('apply').outerHTML = '<button>Applied</button>'; });</script>`,
        };
      }
    }
    // Hirist
    if (url.hostname.includes('hirist.com')) {
      if (url.pathname === '/myprofile') {
        return { body: `<p>${displayedName}</p><p>${displayedEmail}</p>` };
      }
      if (url.pathname === '/registration/addPersonalDetails') {
        return {
          body: `<input name="name" value="${displayedName}" />
            <input type="file" accept=".pdf" id="hiristCv" />
            <div id="hToast" style="display:none">Your resume has been uploaded successfully!</div>
            <script>document.getElementById('hiristCv').addEventListener('change', () => { document.getElementById('hToast').style.display = 'block'; });</script>`,
        };
      }
      if (url.pathname === '/j/senior-qa-991122') {
        return {
          body: `<h1>Senior QA</h1>${hiristApplied ? '<button>Applied</button>' : '<button id="apply">Apply</button>'}
            <script>document.getElementById('apply')?.addEventListener('click', () => { location.href = 'https://www.hirist.com/job/applied?jobId=991122'; });</script>`,
        };
      }
      if (url.pathname === '/job/applied') {
        return { body: '<p>Your application has been submitted successfully!</p>' };
      }
      if (url.pathname === '/applied-jobs') {
        return {
          body: '<div class="job-card"><a href="/j/senior-qa-991122">Senior QA</a><span>Applied/Sent</span></div>',
        };
      }
    }
    // Cutshort
    if (url.hostname.includes('cutshort.io')) {
      if (url.pathname === '/profile/candidate-settings/profile') {
        return { body: `<input name="fullName" value="${displayedName}" /><p>Email: ${displayedEmail}</p>` };
      }
      if (url.pathname === '/profile/candidate-dashboard') {
        return {
          body: `<p>Your talent card</p><p>${displayedName}</p><p>Conversations with companies</p>
            <button>Update resume</button><input id="cvInput" type="file" accept=".pdf" />
            <div id="cutshortToast" style="display:none">Resume updated</div>
            <script>document.getElementById('cvInput').addEventListener('change', () => { document.getElementById('cutshortToast').style.display = 'block'; });</script>`,
        };
      }
      if (url.pathname === '/job/SDET-MiddleName-Abc123XY') {
        return {
          body: `<h1>SDET MiddleName</h1><button id="apply">Apply to this job</button>
            <script>document.getElementById('apply').addEventListener('click', () => { document.getElementById('apply').outerHTML = '<button>Applied</button>'; });</script>`,
        };
      }
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, [
    'naukri.com', 'www.naukri.com',
    'instahyre.com', 'www.instahyre.com',
    'hirist.com', 'www.hirist.com',
    'cutshort.io', 'www.cutshort.io',
  ]);

  let naukriLoads = 0;
  let instahyreLoads = 0;
  ctx.on('response', r => {
    if (r.url().includes('/job-listings-ident-131026039991')) {
      naukriLoads += 1;
      if (naukriLoads >= 2) naukriApplied = true;
    }
    if (r.url().includes('/job-998877-staff-sdet')) {
      instahyreLoads += 1;
      if (instahyreLoads >= 2) instahyreApplied = true;
    }
  });

  // 1) Positive middle-name + mixed-case email across all 4 adapters
  const envOk = makeIdentityEnv();
  const nRes = await runNaukri({
    context: ctx, ledgerPath: envOk.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: envOk.batchId, forceProfileCheck: true,
      jobUrl: 'https://www.naukri.com/job-listings-ident-131026039991', expectedTitle: 'Senior SDET',
      resumePath: envOk.resumePath, resumeSha256: envOk.resumeSha256,
    },
  });
  assert.equal(nRes.status, 'submitted');

  const iRes = await runInstahyre({
    context: ctx, ledgerPath: envOk.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre', execute: true, batchId: envOk.batchId, forceProfileCheck: true,
      jobUrl: 'https://www.instahyre.com/job-998877-staff-sdet', expectedTitle: 'Staff SDET',
      resumePath: envOk.resumePath, resumeSha256: envOk.resumeSha256,
    },
  });
  assert.equal(iRes.status, 'submitted');

  const hRes = await runHirist({
    context: ctx, ledgerPath: envOk.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist', execute: true, batchId: envOk.batchId, forceProfileCheck: true,
      jobUrl: 'https://www.hirist.com/j/senior-qa-991122', expectedTitle: 'Senior QA',
      resumePath: envOk.resumePath, resumeSha256: envOk.resumeSha256,
    },
  });
  assert.equal(hRes.status, 'submitted');

  const cRes = await runCutshort({
    context: ctx, ledgerPath: envOk.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: true, batchId: envOk.batchId, forceProfileCheck: true,
      jobUrl: 'https://cutshort.io/job/SDET-MiddleName-Abc123XY', expectedTitle: 'SDET MiddleName',
      resumePath: envOk.resumePath, resumeSha256: envOk.resumeSha256,
    },
  });
  assert.equal(cRes.status, 'submitted');

  // 2) Negative: mismatched email rejected without leaking raw email/name PII
  displayedEmail = 'someone.else@example.invalid';
  const assertNoPiiMismatch = err => {
    assert.match(err.message, /profile identity mismatch/i);
    assert.equal(err.message.includes('alex.example@example.invalid'), false);
    assert.equal(err.message.includes('Alex Example'), false);
    return true;
  };
  const envBadEmail = makeIdentityEnv();
  await assert.rejects(() => runNaukri({
    context: ctx, ledgerPath: envBadEmail.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false, forceProfileCheck: true,
      jobUrl: 'https://www.naukri.com/job-listings-ident-131026039991', expectedTitle: 'Senior SDET',
      resumePath: envBadEmail.resumePath, resumeSha256: envBadEmail.resumeSha256,
    },
  }), assertNoPiiMismatch);
  await assert.rejects(() => runInstahyre({
    context: ctx, ledgerPath: envBadEmail.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre', execute: false, forceProfileCheck: true,
      jobUrl: 'https://www.instahyre.com/job-998877-staff-sdet', expectedTitle: 'Staff SDET',
      resumePath: envBadEmail.resumePath, resumeSha256: envBadEmail.resumeSha256,
    },
  }), assertNoPiiMismatch);

  // 3) Negative: unrelated name with matching email rejected without leaking PII
  displayedName = 'Jordan Sample';
  displayedEmail = 'alex.example@example.invalid';
  await assert.rejects(() => runHirist({
    context: ctx, ledgerPath: envBadEmail.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist', execute: false, forceProfileCheck: true,
      jobUrl: 'https://www.hirist.com/j/senior-qa-991122', expectedTitle: 'Senior QA',
      resumePath: envBadEmail.resumePath, resumeSha256: envBadEmail.resumeSha256,
    },
  }), assertNoPiiMismatch);
  await assert.rejects(() => runCutshort({
    context: ctx, ledgerPath: envBadEmail.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: false, forceProfileCheck: true,
      jobUrl: 'https://cutshort.io/job/SDET-MiddleName-Abc123XY', expectedTitle: 'SDET MiddleName',
      resumePath: envBadEmail.resumePath, resumeSha256: envBadEmail.resumeSha256,
    },
  }), assertNoPiiMismatch);
});

test('Onboarding LWD fix: Cutshort & _shared accept ISO YYYY-MM-DD and DD-MM-YYYY and format Cutshort modal to DD-MM-YYYY', async t => {
  const fixedNow = Date.UTC(2026, 11, 1); // 2026-12-01 UTC
  // Both ISO and DD-MM-YYYY format to DD-MM-YYYY for Cutshort modal
  assert.equal(formatNoticeEndDate({}, { notice_end_date: '2026-12-31' }, fixedNow), '31-12-2026');
  assert.equal(formatNoticeEndDate({ notice_end_date: '2026-12-31' }, {}, fixedNow), '31-12-2026');
  assert.equal(formatNoticeEndDate({}, { notice_end_date: '31-12-2026' }, fixedNow), '31-12-2026');

  // computeRemainingNoticeDays handles both ISO and DD-MM-YYYY identically
  assert.equal(computeRemainingNoticeDays({ notice_end_date: '2026-12-31' }, fixedNow), 30);
  assert.equal(computeRemainingNoticeDays({ notice_end_date: '31-12-2026' }, fixedNow), 30);

  // _shared.mjs assertPageJobSuitability enforces skip_immediate_only_if_notice_gt_days using ISO LWD
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  await page.setContent('<h1>Senior SDET</h1><p>Immediate joiners only. Bengaluru. 25 - 35 LPA.</p>');
  const farIso = new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10);
  const nearIso = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);

  await assert.rejects(
    () => assertPageJobSuitability(page, {
      site: 'naukri',
      expectedTitle: 'Senior SDET',
      ledger: {
        candidate_facts: { notice_end_date: farIso },
        job_filters: { skip_immediate_only_if_notice_gt_days: 15 },
      },
    }),
    /immediate_joiner_only_mismatch/,
  );
  const nearVerdict = await assertPageJobSuitability(page, {
    site: 'naukri',
    expectedTitle: 'Senior SDET',
    ledger: {
      candidate_facts: { notice_end_date: nearIso },
      job_filters: { skip_immediate_only_if_notice_gt_days: 15 },
    },
  });
  assert.equal(nearVerdict.allowed, true);

  // Cutshort Step 2 modal fills DD-MM-YYYY ("31-12-2026") when candidate_facts.notice_end_date is ISO ("2026-12-31")
  let observedFilledDate = null;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/profile/candidate-settings/profile') {
      return { body: '<input name="fullName" value="Asha Test" /><p>asha.test@example.invalid</p>' };
    }
    if (url.pathname === '/profile/candidate-dashboard') {
      return {
        body: `<p>Your talent card</p><p>Asha Test</p><p>Conversations with companies</p>
          <button>Update resume</button><input id="cvInput" type="file" accept=".pdf" />
          <div id="cutshortToast" style="display:none">Resume updated</div>
          <script>document.getElementById('cvInput').addEventListener('change', () => { document.getElementById('cutshortToast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job/SDET-ISO-LWD-Abc999XY') {
      return {
        body: `<h1>SDET ISO LWD</h1><button id="applyJob">Apply to this job</button>
          <script>
            document.getElementById('applyJob').addEventListener('click', () => {
              const mr = document.createElement('div');
              mr.id = 'modal-root';
              mr.innerHTML = '<div role="dialog" aria-modal="true">'
                + '<h2>Please verify your data before applying</h2>'
                + '<input id="lwdInput" type="text" placeholder="dd-mm-yyyy" value="" />'
                + '<button id="saveContinue" type="button">Save and continue</button>'
                + '</div>';
              document.body.appendChild(mr);
              document.getElementById('saveContinue').addEventListener('click', () => {
                const v = document.getElementById('lwdInput').value.trim();
                window.__filledLwd = v;
                if (/^\\d{2}-\\d{2}-\\d{4}$/.test(v)) {
                  mr.remove();
                  document.getElementById('applyJob').outerHTML = '<button>Applied</button>';
                }
              });
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  const ctxCut = await sharedBrowser.newContext();
  t.after(() => ctxCut.close());
  await attachRoute(ctxCut, ['cutshort.io', 'www.cutshort.io']);
  const env = makeFixtureEnv(t, {
    sites: { cutshort: { pending: [], profile_accuracy_user_confirmed: true } },
  });
  const ledgerData = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  ledgerData.candidate_facts = { notice_end_date: '2026-12-31', notice_days: 30 };
  writeFileSync(env.ledgerPath, JSON.stringify(ledgerData, null, 2));

  const cutPage = await ctxCut.newPage();
  const res = await runCutshort({
    context: ctxCut,
    page: cutPage,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort',
      execute: true,
      batchId: env.batchId,
      deferHistoryReconciliation: true,
      jobUrl: 'https://cutshort.io/job/SDET-ISO-LWD-Abc999XY',
      expectedTitle: 'SDET ISO LWD',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  observedFilledDate = await cutPage.evaluate(() => window.__filledLwd);
  assert.equal(res.status, 'submitted');
  assert.equal(observedFilledDate, '31-12-2026');
});

test('Workstream 3: sessionIdentityCache verifies Hirist identity on Job #1, skips profile navigation on Job #2, and job_preflight completes < 1500ms', async t => {
  const { createSessionIdentityCache } = await import('../autoapply/pilot_adapters/_shared.mjs');
  const { run: runHirist } = await import('../autoapply/pilot_adapters/hirist.mjs');

  const env = makeFixtureEnv(t, {
    site: 'hirist',
    jobUrl: 'https://www.hirist.com/j/sdet-one-900001',
    title: 'SDET One',
  });
  const envLedger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));

  let profileHits = 0;
  const attachRoute = await startLoopbackFixture(t, url => {
    if (url.pathname === '/myprofile') {
      profileHits += 1;
      return { body: `<p>${envLedger.candidate}</p><p>${envLedger.email}</p>` };
    }
    if (url.pathname === '/j/sdet-one-900001') {
      return { body: '<h1>SDET One</h1><button>Apply</button>' };
    }
    if (url.pathname === '/j/sdet-two-900002') {
      return { body: '<h1>SDET Two</h1><button>Apply</button>' };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attachRoute(ctx, ['hirist.com', 'www.hirist.com']);
  const sessionIdentityCache = createSessionIdentityCache();

  const bm1 = new PilotBenchmark();
  const res1 = await runHirist({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: bm1,
    command: {
      site: 'hirist',
      execute: false,
      batchId: env.batchId,
      jobUrl: 'https://www.hirist.com/j/sdet-one-900001',
      expectedTitle: 'SDET One',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      sessionIdentityCache,
    },
  });
  assert.equal(res1.status, 'ready');
  assert.equal(profileHits, 1);
  const preflight1 = bm1.report().stages.find(s => s.stage === 'hirist.job_preflight');
  assert.ok(preflight1 && preflight1.elapsed_ms < 1500, `Expected hirist.job_preflight < 1500ms, got ${preflight1?.elapsed_ms}`);

  // Use a fresh page/context? Same sessionIdentityCache on a new context proves sessionIdentityCache (not just context cache) skips /myprofile!
  const ctx2 = await sharedBrowser.newContext();
  t.after(() => ctx2.close());
  await attachRoute(ctx2, ['hirist.com', 'www.hirist.com']);
  const bm2 = new PilotBenchmark();
  const res2 = await runHirist({
    context: ctx2,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: bm2,
    command: {
      site: 'hirist',
      execute: false,
      batchId: env.batchId,
      jobUrl: 'https://www.hirist.com/j/sdet-two-900002',
      expectedTitle: 'SDET Two',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      sessionIdentityCache,
    },
  });
  assert.equal(res2.status, 'ready');
  assert.equal(profileHits, 1);
  assert.equal(res2.evidence.identity_session_cached, true);
});

test('Audit #19: recommendation-card Applied button does not trigger submitted_observed in autoReconcileUnconfirmedAttempt', async t => {
  const env = makeFixtureEnv(t);
  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  const targetUrl = 'https://www.naukri.com/job-listings-target-role-990011223344';
  ledger.playwright_attempts = [{
    id: 'att-rec-1',
    batch_id: env.batchId,
    site: 'naukri',
    key: 'naukri:990011223344',
    url: targetUrl,
    status: 'unconfirmed',
  }];
  writeFileSync(env.ledgerPath, JSON.stringify(ledger, null, 2));

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname.includes('naukri.com')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `
          <h1>Target Role</h1>
          <button id="apply-button">Apply</button>
          <section class="similar-jobs">
            <div class="job-card"><button>Applied</button></div>
          </section>`,
      });
    }
    return route.abort();
  });

  const res = await autoReconcileUnconfirmedAttempt({
    context: ctx,
    ledgerPath: env.ledgerPath,
    attemptId: 'att-rec-1',
    site: 'naukri',
    jobUrl: targetUrl,
  });
  assert.equal(res.status_observed, 'not_applied_observed');
});

test('Audit #19: cutshort non-confirmation redirect (/404) does not mark submitted', async t => {
  const env = makeFixtureEnv(t);
  recordSharedProfileResumeUpload(env.ledgerPath, 'cutshort', { resumeSha256: env.resumeSha256 });
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname.includes('cutshort.io')) {
      if (url.pathname.startsWith('/profile/candidate-settings/profile')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<p>Asha Test</p><p>asha.test@example.invalid</p><div data-intercom-target="tc-resume-button">resume.pdf</div><input type="file" accept=".pdf" />',
        });
      }
      if (url.pathname === '/404') {
        return route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<h1>Page Not Found</h1>',
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `
          <h1>QA Engineer</h1>
          <button id="applyNow">Apply Now</button>
          <div id="modal__content" role="dialog" style="display:none">
            <p>You are applying for QA Engineer</p>
            <button id="sendBtn">Send</button>
          </div>
          <script>
            document.getElementById('applyNow').addEventListener('click', () => {
              document.getElementById('modal__content').style.display = 'block';
            });
            document.getElementById('sendBtn').addEventListener('click', () => {
              history.pushState({}, '', '/404');
              document.body.innerHTML = '<h1>Page Not Found</h1>';
            });
          </script>`,
      });
    }
    return route.abort();
  });

  await assert.rejects(() => runCutshort({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort',
      execute: true,
      completeModal: true,
      batchId: env.batchId,
      skipDashboardResumeUpload: true,
      jobUrl: 'https://cutshort.io/job/QA-Engineer-404test1',
      expectedTitle: 'QA Engineer',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  }), /unconfirmed outcome: post_save_redirect/i);
  const saved = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(saved.playwright_attempts[0].status, 'unconfirmed');
});

test('Audit #19: cutshort post-apply text input invokes handover and saves answer', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  await page.route('**/*', route => {
    if (route.request().url().includes('/profile/conversations/candidate/456')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `
          <div id="message_response_type_screening"></div>
          <form>
            <ol role="list">
              <li role="listitem">
                <legend>Why do you want to join this team?</legend>
                <textarea name="reason"></textarea>
              </li>
            </ol>
            <button type="button" onclick="this.style.display='none'">Submit</button>
          </form>`,
      });
    }
    return route.abort();
  });
  await page.goto('https://cutshort.io/profile/conversations/candidate/456');
  const env = makeFixtureEnv(t);
  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  let handoverReq = null;
  const report = await completeCutshortPostApplyQuestionnaire(page, ledger, env.ledgerPath, {
    posting_id: '456',
    job_url: 'https://cutshort.io/job/Role-456',
  }, {
    command: { handoverPostApply: true },
    requestHandover: async req => {
      handoverReq = req;
      return { value: 'Strong distributed systems experience' };
    },
  });
  assert.equal(handoverReq?.controlType, 'text');
  assert.equal(report.submitted, true);
  assert.equal(report.answers[0]?.source, 'handover');
  const ledgerAfter = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.saved_form_answers?.length, 1);
});

test('Audit #19: instahyre SPA with warm sessionIdentityCache triggers handover on expired login/OTP gate', async t => {
  const env = makeFixtureEnv(t);
  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  const sessionIdentityCache = createSessionIdentityCache();
  markPortalIdentityVerifiedInSession(sessionIdentityCache, 'instahyre', ledger);

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname.includes('instahyre.com')) {
      if (url.pathname.includes('/candidate/opportunities')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<h1>Login</h1><p>Verify your mobile</p><input type="password" />',
        });
      }
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<p>OK</p>' });
    }
    return route.abort();
  });

  let handoverStage = null;
  await assert.rejects(() => runInstahyre({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    requestHandover: async req => {
      handoverStage = req.stage;
      return { abort: true };
    },
    command: {
      site: 'instahyre',
      execute: false,
      useSpaOpportunities: true,
      batchId: env.batchId,
      jobUrl: 'https://www.instahyre.com/job-446499-sdet/',
      expectedTitle: 'SDET',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      sessionIdentityCache,
    },
  }), /abort|login|otp/i);
  assert.equal(handoverStage, 'job_preflight');
});

test('Audit #19: instahyre SPA card disappearing without 2xx response does not mark submitted', async t => {
  const env = makeFixtureEnv(t);
  recordSharedProfileResumeUpload(env.ledgerPath, 'instahyre', { resumeSha256: env.resumeSha256 });
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname.includes('instahyre.com')) {
      if (url.pathname.includes('/candidate/profile')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<p>Asha Test</p><p>asha.test@example.invalid</p>',
        });
      }
      if (url.pathname.includes('/candidate/opportunities')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: `
            <div class="employer-block">
              <ul id="job-skills-446500"><li>Playwright</li></ul>
              <button class="btn-interested" onclick="document.getElementById('candidate-opportunity-modal').style.display='block'">View</button>
            </div>
            <div id="candidate-opportunity-modal" class="modal show" style="display:none">
              <h2>SDET</h2>
              <button id="modalApply" onclick="document.querySelector('.employer-block').remove(); fetch('/api/v1/candidate_opportunity/446500/apply', { method: 'POST' });">Apply</button>
            </div>`,
        });
      }
      if (url.pathname === '/api/v1/candidate_opportunity/446500/apply') {
        return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"server"}' });
      }
    }
    return route.abort();
  });

  await assert.rejects(() => runInstahyre({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre',
      execute: true,
      useSpaOpportunities: true,
      spaApiConfirmTimeoutMs: 300,
      batchId: env.batchId,
      jobUrl: 'https://www.instahyre.com/job-446500-sdet/',
      expectedTitle: 'SDET',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  }), /without 2xx apply response/i);
  const saved = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(saved.playwright_attempts[0].status, 'unconfirmed');
});
