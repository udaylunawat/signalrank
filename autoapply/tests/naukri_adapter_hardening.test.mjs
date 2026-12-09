import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';
import { classifyObservedPage } from '../autoapply/naukri.mjs';
import {
  resolveOptionSelection,
  run as runNaukri,
  tryHandleChatbot,
} from '../autoapply/pilot_adapters/naukri.mjs';

let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
after(async () => {
  if (sharedBrowser) await sharedBrowser.close();
});

test('P0-10: resolveOptionSelection never fabricates Yes for background check, WFO, hybrid, shift, or full-time', () => {
  const facts = {
    willing_to_relocate: 'Yes',
    relocation_cities: ['Bengaluru', 'Pune'],
    city: 'Pune',
  };

  assert.equal(
    resolveOptionSelection('Are you okay with a background verification check?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Are you comfortable with work from office 5 days a week?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Are you open to a hybrid work model?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Are you willing to work rotational night shift?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Are you looking for a full-time role?', ['Yes', 'No'], facts),
    null,
  );
});

test('P0-10: resolveOptionSelection requires positive skill years and respects experience thresholds', () => {
  const facts = {
    skill_experience_years: {
      Playwright: 4,
      Go: 0,
    },
  };

  assert.equal(
    resolveOptionSelection('Do you have experience with Go?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Do you have 10+ years of experience in Playwright?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Do you have more than 4 years of experience in Playwright?', ['Yes', 'No'], facts),
    null,
  );
  assert.deepEqual(
    resolveOptionSelection('Do you have 3+ years of experience in Playwright?', ['Yes', 'No'], facts),
    ['Yes'],
  );
  assert.deepEqual(
    resolveOptionSelection('Do you have hands-on experience in Playwright?', ['Yes', 'No'], facts),
    ['Yes'],
  );
});

test('P0-10: resolveOptionSelection blocks unlisted relocation city ("relocate to Chennai") and guards "currently residing"', () => {
  const facts = {
    willing_to_relocate: 'Yes',
    city: 'Pune',
    relocation_cities: ['Bengaluru', 'Pune'],
  };

  // Unlisted city in both 2-option and multi-variant prompts
  assert.equal(
    resolveOptionSelection('Are you willing to relocate to Chennai?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection(
      'Are you willing to relocate to Chennai?',
      ['Yes, currently residing', 'Yes, willing to relocate', 'No'],
      facts,
    ),
    null,
  );

  // Allowed city that is NOT current city -> must pick willing to relocate, not currently residing
  assert.deepEqual(
    resolveOptionSelection(
      'Are you willing to relocate to Bengaluru?',
      ['Yes, currently residing', 'Yes, willing to relocate', 'No'],
      facts,
    ),
    ['Yes, willing to relocate'],
  );

  // Allowed city that IS current city -> may pick currently residing
  assert.deepEqual(
    resolveOptionSelection(
      'Are you willing to work in Pune?',
      ['Yes, currently residing', 'Yes, willing to relocate', 'No'],
      facts,
    ),
    ['Yes, currently residing'],
  );
});

test('P1-17: tryHandleChatbot ignores hidden chatbot_Drawer, avoids "No" matching "Noida", and supports [role="radio"]', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();

  // Hidden drawer should not be treated as visible
  await page.setContent(`
    <div class="chatbot_Drawer" style="display:none">
      <div class="botMsg">Hidden question?</div>
      <input type="text" />
    </div>
  `);
  const hiddenTrace = [];
  const hiddenRes = await tryHandleChatbot(page, {}, hiddenTrace, {});
  assert.equal(hiddenRes, null);

  // Word-bounded option matching: "No" must NOT match "Noida"
  await page.setContent(`
    <div class="chatbot_Drawer">
      <div class="botMsg">Select preferred location</div>
      <input type="radio" id="r_noida" name="loc" /><label for="r_noida">Noida</label>
      <input type="radio" id="r_delhi" name="loc" /><label for="r_delhi">Delhi</label>
      <button type="button" id="saveBtn">Save</button>
    </div>
  `);
  const noidaTrace = [];
  const noidaRes = await tryHandleChatbot(page, {}, noidaTrace, {
    savedAnswers: [{
      id: 'qa-no',
      question: 'Select preferred location',
      values: ['No'],
      site: 'naukri',
      controlType: 'radio',
    }],
  });
  assert.equal(noidaRes, 'unverified_questionnaire');
  assert.equal(await page.locator('#r_noida').isChecked(), false);

  // [role="radio"] support
  await page.setContent(`
    <div class="chatbot_Drawer">
      <div class="botMsg">Do you have hands-on experience in Playwright?</div>
      <div role="radiogroup">
        <div role="radio" id="rr_yes" aria-checked="false" onclick="this.setAttribute('aria-checked','true')">Yes</div>
        <div role="radio" id="rr_no" aria-checked="false" onclick="this.setAttribute('aria-checked','true')">No</div>
      </div>
      <button type="button" id="saveBtn" onclick="document.body.innerHTML='<p>You have successfully applied</p>'">Save</button>
    </div>
  `);
  const roleRadioTrace = [];
  const roleRadioRes = await tryHandleChatbot(page, { skill_experience_years: { Playwright: 4 } }, roleRadioTrace, {});
  assert.equal(roleRadioRes, 'confirmed_text');
});

test('batched Naukri chatbot completes 5 mixed rounds (text, contenteditable, radio, chip) well under 2000ms', async t => {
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
      const drawer = document.querySelector('.chatbot_Drawer');
      let step = 0;
      function bindSave(btnId, validator) {
        document.getElementById(btnId).addEventListener('click', () => {
          if (validator && !validator()) return;
          step++;
          if (step === 1) {
            drawer.innerHTML = '<div class="botMsg">What is your current CTC in LPA?</div>'
              + '<div id="ce" contenteditable="true"></div>'
              + '<div id="wrap" class="send disabled"><div id="save1" class="sendMsg">Save</div></div>';
            const ce = document.getElementById('ce');
            ce.addEventListener('input', () => {
              if (ce.innerText.trim()) document.getElementById('wrap').classList.remove('disabled');
            });
            bindSave('save1', () => !document.getElementById('wrap').classList.contains('disabled') && ce.innerText.trim() === '24');
          } else if (step === 2) {
            drawer.innerHTML = '<div class="botMsg">Do you have hands-on experience in Playwright?</div>'
              + '<div role="radiogroup"><div role="radio" id="rYes" aria-checked="false" onclick="this.setAttribute(\\'aria-checked\\',\\'true\\')">Yes</div>'
              + '<div role="radio" id="rNo" aria-checked="false" onclick="this.setAttribute(\\'aria-checked\\',\\'true\\')">No</div></div>'
              + '<button id="save2" class="sendMsg">Save</button>';
            bindSave('save2', () => document.getElementById('rYes').getAttribute('aria-checked') === 'true');
          } else if (step === 3) {
            drawer.innerHTML = '<div class="botMsg">What is your notice period?</div>'
              + '<div class="chipInDrawer" id="c15">15 Days</div><div class="chipInDrawer" id="c30">30 Days</div>';
            document.getElementById('c30').addEventListener('click', () => {
              step++;
              drawer.innerHTML = '<div class="botMsg">What is your current city?</div>'
                + '<input type="text" id="cityInput" /><button id="save4" class="sendMsg">Save</button>';
              bindSave('save4', () => document.getElementById('cityInput').value.trim() === 'Pune');
            });
          } else if (step === 5) {
            drawer.innerHTML = '<div class="botMsg">You have successfully applied to "Senior SDET"</div>';
          }
        });
      }
      bindSave('sendBtn', () => document.getElementById('chatInput').value.trim() === '6');
    </script>
  `);

  const facts = {
    experience_years: 6,
    current_ctc_lpa: 24,
    notice_days: 30,
    notice_period_label: '30 days',
    city: 'Pune',
    skill_experience_years: { Playwright: 4 },
  };
  const trace = [];
  const start = Date.now();
  const outcome = await tryHandleChatbot(page, facts, trace);
  const elapsedMs = Date.now() - start;

  assert.equal(outcome, 'confirmed_text');
  assert.equal(trace.filter(entry => entry.resolvedAnswer).length, 5);
  assert.ok(elapsedMs < 2000, `Expected <2000ms for 5 mixed rounds, took ${elapsedMs}ms`);
});

function makeNaukriFixtureEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'naukri-hardening-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic test resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');
  const ledger = {
    candidate: overrides.candidate ?? 'Alex Example',
    email: overrides.email ?? 'alex.example@example.invalid',
    sites: overrides.sites ?? {},
    ...(overrides.job_filters ? { job_filters: overrides.job_filters } : {}),
    playwright_batch: overrides.playwright_batch ?? {
      id: 'batch-naukri-hardening-1',
      limits: { naukri: 5 },
      deferred: [],
    },
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, resumePath, resumeSha256, batchId: ledger.playwright_batch.id };
}

async function startNaukriLoopback(t, handler) {
  const server = http.createServer((req, res) => {
    const host = req.headers['x-portal-host'] || 'www.naukri.com';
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

test('Defect #2: classifyObservedPage marks Apply with external ATS href/redirectUrl as employer_redirect_entry', () => {
  const extHref = classifyObservedPage({
    headings: ['Staff SDET'],
    buttons: ['Apply'],
    applyHref: 'https://jobs.disneycareers.com/job/bengaluru/staff-sdet/12345',
  });
  assert.equal(extHref.status, 'employer_redirect_entry');
  assert.equal(extHref.redirect_url, 'https://jobs.disneycareers.com/job/bengaluru/staff-sdet/12345');

  const extRedirect = classifyObservedPage({
    headings: ['Staff SDET'],
    buttons: ['Apply'],
    redirectUrl: 'https://acme.myworkdayjobs.com/en-US/careers/job/1',
  });
  assert.equal(extRedirect.status, 'employer_redirect_entry');

  const nativeRel = classifyObservedPage({
    headings: ['Staff SDET'],
    buttons: ['Apply'],
    applyHref: '/myapply/saveApply',
  });
  assert.equal(nativeRel.status, 'native_apply_entry');

  const nativeNaukri = classifyObservedPage({
    headings: ['Staff SDET'],
    buttons: ['Apply'],
    applyHref: 'https://www.naukri.com/myapply/saveApply',
  });
  assert.equal(nativeNaukri.status, 'native_apply_entry');
});

test('Defect #2: Naukri directOnly blocks Apply button with external ATS href BEFORE claiming an attempt', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const attachRoute = await startNaukriLoopback(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: '<p>Alex Kumar Example</p><p>ALEX.EXAMPLE@example.invalid</p><p>Resume headline</p><input id="attachCV" type="file" accept=".pdf" />',
      };
    }
    if (url.pathname === '/job-listings-disney-ext-120326501888') {
      return {
        body: '<h1>Senior QA Automation Engineer</h1><a id="apply-button" href="https://jobs.disneycareers.com/job/999">Apply</a>',
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute(ctx, ['naukri.com', 'www.naukri.com', 'jobs.disneycareers.com']);

  const env = makeNaukriFixtureEnv(t);
  await assert.rejects(
    () => runNaukri({
      context: ctx,
      ledgerPath: env.ledgerPath,
      capture: noopCapture,
      benchmark: new PilotBenchmark(),
      command: {
        site: 'naukri',
        execute: true,
        directOnly: true,
        batchId: env.batchId,
        jobUrl: 'https://www.naukri.com/job-listings-disney-ext-120326501888',
        expectedTitle: 'Senior QA Automation Engineer',
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
      },
    }),
    err => {
      assert.equal(err.status, 'blocked_external_redirect');
      assert.match(err.message, /blocked_external_redirect/);
      assert.match(err.message, /jobs\.disneycareers\.com/);
      return true;
    },
  );
  // Zero attempts claimed in ledger!
  const ledgerAfter = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.playwright_attempts, undefined);
});

test('Defect #2: Naukri directOnly intercepts post-click same-tab and popup external ATS redirects and never marks confirmed', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const attachRoute = await startNaukriLoopback(t, url => {
    if (url.hostname === 'jobs.disneycareers.com') {
      // Deliberately contains text that would false-match confirmation if host wasn't guarded!
      return { body: '<h1>Disney Careers</h1><p>Application submitted on external ATS</p>' };
    }
    if (url.hostname === 'acme.myworkdayjobs.com') {
      return { body: '<h1>Workday External Portal</h1><p>Sign in to continue</p>' };
    }
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Alex Example</p><p>alex.example@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-sametab-ext-120326501889') {
      return {
        body: `<h1>Lead SDET</h1><button id="apply-button">Apply</button>
          <script>
            document.getElementById('apply-button').addEventListener('click', () => {
              location.href = 'https://jobs.disneycareers.com/en/job/lead-sdet';
            });
          </script>`,
      };
    }
    if (url.pathname === '/job-listings-popup-ext-120326501890') {
      return {
        body: `<h1>Principal SDET</h1><button id="apply-button">Apply</button>
          <script>
            document.getElementById('apply-button').addEventListener('click', () => {
              window.open('https://acme.myworkdayjobs.com/en-US/careers/job/1', '_blank');
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute(ctx, ['naukri.com', 'www.naukri.com', 'jobs.disneycareers.com', 'acme.myworkdayjobs.com']);

  // 1) Same-tab redirect to external ATS
  const envSameTab = makeNaukriFixtureEnv(t);
  await assert.rejects(
    () => runNaukri({
      context: ctx,
      ledgerPath: envSameTab.ledgerPath,
      capture: noopCapture,
      benchmark: new PilotBenchmark(),
      command: {
        site: 'naukri',
        execute: true,
        directOnly: true,
        batchId: envSameTab.batchId,
        jobUrl: 'https://www.naukri.com/job-listings-sametab-ext-120326501889',
        expectedTitle: 'Lead SDET',
        resumePath: envSameTab.resumePath,
        resumeSha256: envSameTab.resumeSha256,
      },
    }),
    /external_ats_redirect_detected/,
  );
  const ledgerSameTab = JSON.parse(readFileSync(envSameTab.ledgerPath, 'utf8'));
  assert.equal(ledgerSameTab.playwright_attempts[0].status, 'unconfirmed');
  const evSameTab = JSON.parse(readFileSync(ledgerSameTab.playwright_attempts[0].evidence_path, 'utf8'));
  assert.equal(evSameTab.status, 'unconfirmed');
  assert.equal(evSameTab.confirmation, undefined);
  assert.equal(evSameTab.external_redirect.host, 'jobs.disneycareers.com');

  // 2) Popup redirect to external ATS (must close popup & never mark confirmed)
  const envPopup = makeNaukriFixtureEnv(t);
  const pagesBefore = ctx.pages().length;
  await assert.rejects(
    () => runNaukri({
      context: ctx,
      ledgerPath: envPopup.ledgerPath,
      capture: noopCapture,
      benchmark: new PilotBenchmark(),
      command: {
        site: 'naukri',
        execute: true,
        directOnly: true,
        batchId: envPopup.batchId,
        jobUrl: 'https://www.naukri.com/job-listings-popup-ext-120326501890',
        expectedTitle: 'Principal SDET',
        resumePath: envPopup.resumePath,
        resumeSha256: envPopup.resumeSha256,
      },
    }),
    /external_ats_redirect_detected/,
  );
  assert.equal(ctx.pages().length, pagesBefore, 'External ATS popup tab must be closed');
  const ledgerPopup = JSON.parse(readFileSync(envPopup.ledgerPath, 'utf8'));
  assert.equal(ledgerPopup.playwright_attempts[0].status, 'unconfirmed');
  const evPopup = JSON.parse(readFileSync(ledgerPopup.playwright_attempts[0].evidence_path, 'utf8'));
  assert.equal(evPopup.confirmation, undefined);
  assert.equal(evPopup.external_redirect.host, 'acme.myworkdayjobs.com');
  assert.equal(evPopup.external_redirect.source, 'popup');
});

test('Defect #3: Naukri exact publication timestamp gate blocks 25.2h stale or missing timestamp before claiming', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const staleIso = new Date(Date.now() - 25.2 * 3600 * 1000).toISOString();
  const freshIso = new Date(Date.now() - 4 * 3600 * 1000).toISOString();

  const attachRoute = await startNaukriLoopback(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: '<p>Alex Example</p><p>alex.example@example.invalid</p><p>Resume headline</p><input id="attachCV" type="file" accept=".pdf" />',
      };
    }
    if (url.pathname === '/job-listings-stale-120326501891') {
      return {
        body: `<h1>Stale Role</h1><button id="apply-button">Apply</button><script>window.__DATA__={"createdDate":"${staleIso}"};</script>`,
      };
    }
    if (url.pathname === '/job-listings-missing-ts-120326501892') {
      return {
        body: '<h1>Relative Role</h1><span>1 day ago</span><button id="apply-button">Apply</button>',
      };
    }
    if (url.pathname === '/job-listings-fresh-120326501893') {
      return {
        body: `<h1>Fresh Role</h1><time datetime="${freshIso}">4 hours ago</time><button id="apply-button">Apply</button>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  await attachRoute(ctx, ['naukri.com', 'www.naukri.com']);

  const env = makeNaukriFixtureEnv(t, {
    job_filters: { max_age_hours: 24, require_exact_timestamp: true },
  });

  await assert.rejects(() => runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-stale-120326501891',
      expectedTitle: 'Stale Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  }), /stale_posting/);

  await assert.rejects(() => runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-missing-ts-120326501892',
      expectedTitle: 'Relative Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  }), /timestamp_unavailable/);

  // Neither rejected job should have claimed an attempt
  assert.equal(JSON.parse(readFileSync(env.ledgerPath, 'utf8')).playwright_attempts, undefined);

  // Fresh job passes preflight cleanly
  const ready = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false,
      jobUrl: 'https://www.naukri.com/job-listings-fresh-120326501893',
      expectedTitle: 'Fresh Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.evidence.freshness.exact, true);
});

test('Onboarding: Naukri CTC & general YoE range-bucket matching + new facts in tryHandleChatbot', async t => {
  const facts = {
    current_ctc_lpa: 22,
    fixed_ctc_lpa: 18,
    expected_ctc_lpa: 32,
    experience_years: 9,
    current_company: 'Acme Cloud Labs',
    current_title: 'Lead SDET',
    holding_offer: 'Yes',
    offer_ctc_lpa: 30,
    highest_degree: 'B.Tech',
    graduation_year: 2017,
    notice_end_date: '2026-12-31',
    skill_experience_years: { Playwright: 4 },
  };

  // CTC range buckets (current, fixed, expected, offer)
  assert.deepEqual(
    resolveOptionSelection('What is your expected CTC in LPA?', ['Up to 15 LPA', '15-20 LPA', '20-30 Lakhs', '30+ LPA'], facts),
    ['30+ LPA'],
  );
  assert.deepEqual(
    resolveOptionSelection('What is your current annual salary?', ['Up to 15 LPA', '15-20 LPA', '20-30 Lakhs', 'Above 30 LPA'], facts),
    ['20-30 Lakhs'],
  );
  assert.deepEqual(
    resolveOptionSelection('What is your current fixed CTC?', ['Up to 15 LPA', '15-20 LPA', '20-30 Lakhs'], facts),
    ['15-20 LPA'],
  );
  assert.deepEqual(
    resolveOptionSelection('Expected compensation range?', ['Below 25 LPA', 'Above 25 LPA'], facts),
    ['Above 25 LPA'],
  );

  // General experience_years range buckets (without specific skill)
  assert.deepEqual(
    resolveOptionSelection('What is your total work experience?', ['<3 years', '3-5 years', '6-10 years', '10+ years'], facts),
    ['6-10 years'],
  );
  assert.deepEqual(
    resolveOptionSelection('Total years of experience', ['0-3 years', '4-7 years', '8+ years'], facts),
    ['8+ years'],
  );
  // Unknown specific skill must STILL fail closed (must NOT fall back to total experience_years!)
  assert.equal(
    resolveOptionSelection('How many years of experience do you have in Rust?', ['0-3 years', '4-7 years', '8+ years'], facts),
    null,
  );

  // Holding offer Yes/No + highest degree options
  assert.deepEqual(
    resolveOptionSelection('Are you currently holding any offer in hand?', ['Yes', 'No'], facts),
    ['Yes'],
  );
  assert.deepEqual(
    resolveOptionSelection('What is your highest educational qualification?', ['Diploma', 'B.Tech', 'M.Tech', 'MBA'], facts),
    ['B.Tech'],
  );

  // End-to-end multi-round Naukri chatbot using current_company, current_title, holding_offer, expected CTC bucket, and total YoE bucket
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  await page.setContent(`
    <div class="chatbot_Drawer">
      <div class="botMsg">What is your current company?</div>
      <input type="text" id="chatInput" />
      <button id="sendBtn" class="sendMsg">Save</button>
    </div>
    <script>
      const drawer = document.querySelector('.chatbot_Drawer');
      let step = 0;
      function bind(btnId, check) {
        document.getElementById(btnId).addEventListener('click', () => {
          if (!check()) return;
          step++;
          if (step === 1) {
            drawer.innerHTML = '<div class="botMsg">What is your current job title?</div>'
              + '<input type="text" id="titleInput" /><button id="save1" class="sendMsg">Save</button>';
            bind('save1', () => document.getElementById('titleInput').value.trim() === 'Lead SDET');
          } else if (step === 2) {
            drawer.innerHTML = '<div class="botMsg">Are you holding any offer in hand?</div>'
              + '<div role="radiogroup"><div role="radio" id="rYes" aria-checked="false" onclick="this.setAttribute(\\'aria-checked\\',\\'true\\')">Yes</div>'
              + '<div role="radio" id="rNo" aria-checked="false" onclick="this.setAttribute(\\'aria-checked\\',\\'true\\')">No</div></div>'
              + '<button id="save2" class="sendMsg">Save</button>';
            bind('save2', () => document.getElementById('rYes').getAttribute('aria-checked') === 'true');
          } else if (step === 3) {
            drawer.innerHTML = '<div class="botMsg">What is your expected CTC in LPA?</div>'
              + '<div class="chipInDrawer" id="c1">15-20 LPA</div>'
              + '<div class="chipInDrawer" id="c2">20-30 Lakhs</div>'
              + '<div class="chipInDrawer" id="c3">30+ LPA</div>';
            document.getElementById('c3').addEventListener('click', () => {
              step++;
              drawer.innerHTML = '<div class="botMsg">What is your total work experience?</div>'
                + '<div class="chipInDrawer" id="y1">3-5 years</div>'
                + '<div class="chipInDrawer" id="y2">6-10 years</div>';
              document.getElementById('y2').addEventListener('click', () => {
                drawer.innerHTML = '<div class="botMsg">You have successfully applied to "Lead SDET"</div>';
              });
            });
          }
        });
      }
      bind('sendBtn', () => document.getElementById('chatInput').value.trim() === 'Acme Cloud Labs');
    </script>
  `);

  const trace = [];
  const outcome = await tryHandleChatbot(page, facts, trace);
  assert.equal(outcome, 'confirmed_text');
  assert.equal(trace.filter(entry => entry.resolvedAnswer).length, 5);
});

test('Live Naukri fix: round-0 waits up to 4000ms for 600ms async-delayed chatbot drawer and handles role=dialog + case-variant chatBot drawer', async t => {
  // 1) Direct tryHandleChatbot on a drawer that mounts 600ms after invocation (simulates live React fetch/animation)
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  await page.setContent(`
    <div id="mount"></div>
    <script>
      setTimeout(() => {
        const d = document.createElement('div');
        d.className = 'styles_chatBotDrawerWrapper__xyz';
        d.innerHTML = '<div class="botMsg">What is your current CTC in LPA?</div>'
          + '<div id="ce" contenteditable="true"></div>'
          + '<button id="saveBtn" class="sendMsg">Save</button>';
        document.getElementById('mount').appendChild(d);
        document.getElementById('saveBtn').addEventListener('click', () => {
          if (document.getElementById('ce').innerText.trim() === '24') {
            d.innerHTML = '<p>You have successfully applied</p>';
          }
        });
      }, 600);
    </script>
  `);
  const delayedTrace = [];
  const delayedOutcome = await tryHandleChatbot(page, { current_ctc_lpa: 24 }, delayedTrace);
  assert.equal(delayedOutcome, 'confirmed_text');
  assert.equal(delayedTrace.some(entry => entry.outcome === 'drawer_not_visible'), false);

  // 2) End-to-end runNaukri where Apply triggers a 600ms-delayed role="dialog" questionnaire + full confirmation
  let appliedDone = false;
  const attachRoute = await startNaukriLoopback(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Alex Example</p><p>alex.example@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-delayed-drawer-120326501899') {
      return {
        body: `<h1>Senior SDET</h1>
          ${appliedDone ? '<button>Applied</button>' : '<button id="apply-button">Apply</button>'}
          <script>
            document.getElementById('apply-button')?.addEventListener('click', () => {
              setTimeout(() => {
                const dlg = document.createElement('div');
                dlg.setAttribute('role', 'dialog');
                dlg.innerHTML = '<div class="botMsg">What is your notice period (in days)?</div>'
                  + '<input type="text" id="npInput" />'
                  + '<button id="npSave" type="button">Save</button>';
                document.body.appendChild(dlg);
                document.getElementById('npSave').addEventListener('click', () => {
                  if (document.getElementById('npInput').value.trim() === '60') {
                    dlg.innerHTML = '<p>Applied to "Senior SDET"</p>';
                  }
                });
              }, 600);
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });
  const ctx2 = await sharedBrowser.newContext();
  t.after(() => ctx2.close());
  await attachRoute(ctx2, ['naukri.com', 'www.naukri.com']);
  let loads = 0;
  ctx2.on('response', r => {
    if (r.url().includes('/job-listings-delayed-drawer-120326501899')) {
      loads += 1;
      if (loads >= 2) appliedDone = true;
    }
  });
  const env = makeNaukriFixtureEnv(t);
  const ledgerData = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  ledgerData.candidate_facts = { notice_days: 60 };
  writeFileSync(env.ledgerPath, JSON.stringify(ledgerData, null, 2));

  const res = await runNaukri({
    context: ctx2,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri',
      execute: true,
      directOnly: true,
      batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-delayed-drawer-120326501899',
      expectedTitle: 'Senior SDET',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
});

test('Live Naukri fix (#182): ignores pre-existing and visible "Report this job" / offscreen / opacity:0 dialogs during one-click Apply and real chatbot', async t => {
  const reportJobDialogHtml = `
    <div role="dialog" class="styles_reportDrawer__abc" id="report-job-drawer">
      <h3>Report this job</h3>
      <label><input type="radio" name="reportReason" value="inappropriate" /> Inappropriate Content</label>
      <label><input type="radio" name="reportReason" value="incomplete" /> Incomplete information about job / company</label>
      <label><input type="radio" name="reportReason" value="fake" /> Fake job / Non-recruitment related job / Scam</label>
      <label><input type="radio" name="reportReason" value="dup" /> Duplicate of another job on the site</label>
      <label><input type="radio" name="reportReason" value="email" /> Incorrect Email ID</label>
      <label><input type="radio" name="reportReason" value="phone" /> Phone number not contactable</label>
      <textarea id="reportOther" placeholder="Other">500/500 Characters left</textarea>
      <button type="button" id="reportSubmit">Submit</button>
    </div>
    <div role="dialog" class="generic-preexisting-drawer">
      <p>Share feedback about this listing</p>
      <input type="text" id="feedbackInput" />
      <button type="button">Submit</button>
    </div>
    <div class="chatbot_Drawer" style="opacity:0; pointer-events:none;">
      <div class="botMsg">Invisible ghost question</div>
      <input type="text" />
    </div>
    <div class="chatbot_Drawer" style="position:fixed; left:200vw; top:0; width:300px; height:300px;">
      <div class="botMsg">Off-viewport ghost question</div>
      <input type="text" />
    </div>`;

  // 1) One-click Naukri Apply ignores "Report this job" + pre-existing generic dialog + ghost drawers and submits cleanly
  let oneClickApplied = false;
  let chatbotApplied = false;
  const attachRoute = await startNaukriLoopback(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      return {
        body: `<p>Alex Example</p><p>alex.example@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-oneclick-report-dialog-120326501901') {
      return {
        body: `<h1>Senior SDET</h1>
          ${oneClickApplied ? '<button>Applied</button>' : '<button id="apply-button">Apply</button>'}
          ${reportJobDialogHtml}
          <div id="statusBanner"></div>
          <script>
            document.getElementById('apply-button')?.addEventListener('click', () => {
              setTimeout(() => {
                document.getElementById('statusBanner').textContent = 'You have successfully applied to "Senior SDET"';
                const btn = document.getElementById('apply-button');
                if (btn) btn.textContent = 'Applied';
              }, 250);
            });
          </script>`,
      };
    }
    if (url.pathname === '/job-listings-chatbot-report-dialog-120326501902') {
      return {
        body: `<h1>Lead QA Engineer</h1>
          ${chatbotApplied ? '<button>Applied</button>' : '<button id="apply-button">Apply</button>'}
          ${reportJobDialogHtml}
          <script>
            document.getElementById('apply-button')?.addEventListener('click', () => {
              // Also inject a dynamically-created "Report this job" dialog without preexisting attr
              const dynReport = document.createElement('div');
              dynReport.setAttribute('role', 'dialog');
              dynReport.innerHTML = '<h4>Report this job</h4><p>Fake job / Non-recruitment related job</p><textarea></textarea><button>Submit</button>';
              document.body.appendChild(dynReport);

              setTimeout(() => {
                const realDrawer = document.createElement('div');
                realDrawer.className = 'chatbot_Drawer';
                realDrawer.innerHTML = '<div class="botMsg">What is your current CTC in LPA?</div>'
                  + '<input type="text" id="realCtc" />'
                  + '<button type="button" id="realSave">Save</button>';
                document.body.appendChild(realDrawer);
                document.getElementById('realSave').addEventListener('click', () => {
                  if (document.getElementById('realCtc').value.trim() === '24') {
                    realDrawer.innerHTML = '<p>Applied to "Lead QA Engineer"</p>';
                  }
                });
              }, 400);
            });
          </script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx1 = await sharedBrowser.newContext();
  t.after(() => ctx1.close());
  await attachRoute(ctx1, ['naukri.com', 'www.naukri.com']);
  let loads1 = 0;
  ctx1.on('response', r => {
    if (r.url().includes('/job-listings-oneclick-report-dialog-120326501901')) {
      loads1 += 1;
      if (loads1 >= 2) oneClickApplied = true;
    }
  });
  const env1 = makeNaukriFixtureEnv(t);
  const res1 = await runNaukri({
    context: ctx1,
    ledgerPath: env1.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri',
      execute: true,
      directOnly: true,
      batchId: env1.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-oneclick-report-dialog-120326501901',
      expectedTitle: 'Senior SDET',
      resumePath: env1.resumePath,
      resumeSha256: env1.resumeSha256,
    },
  });
  assert.equal(res1.status, 'submitted');
  const evidence1 = JSON.parse(readFileSync(res1.evidencePath, 'utf8'));
  assert.equal(evidence1.chatbot_trace, undefined);
  assert.ok(['confirmed_text', 'applied_button'].includes(evidence1.confirmation?.signal));

  // 2) Delayed real chatbot drawer alongside "Report this job" (both pre-existing & dynamic) submits cleanly
  const ctx2 = await sharedBrowser.newContext();
  t.after(() => ctx2.close());
  await attachRoute(ctx2, ['naukri.com', 'www.naukri.com']);
  let loads2 = 0;
  ctx2.on('response', r => {
    if (r.url().includes('/job-listings-chatbot-report-dialog-120326501902')) {
      loads2 += 1;
      if (loads2 >= 2) chatbotApplied = true;
    }
  });
  const env2 = makeNaukriFixtureEnv(t);
  const ledgerData2 = JSON.parse(readFileSync(env2.ledgerPath, 'utf8'));
  ledgerData2.candidate_facts = { current_ctc_lpa: 24 };
  writeFileSync(env2.ledgerPath, JSON.stringify(ledgerData2, null, 2));

  const res2 = await runNaukri({
    context: ctx2,
    ledgerPath: env2.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri',
      execute: true,
      directOnly: true,
      batchId: env2.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-chatbot-report-dialog-120326501902',
      expectedTitle: 'Lead QA Engineer',
      resumePath: env2.resumePath,
      resumeSha256: env2.resumeSha256,
    },
  });
  assert.equal(res2.status, 'submitted');
  const evidence2 = JSON.parse(readFileSync(res2.evidencePath, 'utf8'));
  assert.equal(evidence2.confirmation?.signal, 'chatbot_confirmed_text');
  assert.ok(Array.isArray(evidence2.chatbot_trace) && evidence2.chatbot_trace.length > 0);
  assert.equal(evidence2.chatbot_trace.some(step => /report this job/i.test(String(step.questionText || ''))), false);
  assert.equal(evidence2.chatbot_trace.some(step => /ghost question/i.test(String(step.questionText || ''))), false);
  assert.equal(evidence2.chatbot_trace[0].questionText, 'What is your current CTC in LPA?');
  assert.deepEqual(evidence2.chatbot_trace[0].resolvedAnswer, ['24']);
});

test('Workstream 3: Naukri chatbot forwards Java SeleniumTesting, Rest Api Testing, and residing-or-relocate to form_answers', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  await page.setContent(`
    <div class="chatbot_Drawer">
      <div class="botMsg">How many years of experience do you have in Java SeleniumTesting?</div>
      <input type="text" id="chatInput" />
      <button id="sendBtn" class="sendMsg">Save</button>
    </div>
    <script>
      let step = 0;
      const drawer = document.querySelector('.chatbot_Drawer');
      drawer.addEventListener('click', e => {
        if (e.target?.id !== 'sendBtn') return;
        const inp = document.getElementById('chatInput');
        if (step === 0 && inp && inp.value.trim() === '6') {
          step = 1;
          drawer.innerHTML = '<div class="botMsg">How many years of experience do you have in Rest Api Testing?</div>'
            + '<input type="text" id="chatInput" />'
            + '<button id="sendBtn" class="sendMsg">Save</button>';
        } else if (step === 1 && inp && inp.value.trim() === '5') {
          step = 2;
          drawer.innerHTML = '<div class="botMsg">Are you currently residing in Bengaluru or willing to relocate to Bengaluru?</div>'
            + '<label><input type="radio" name="reloc" value="Yes" /> Yes</label>'
            + '<label><input type="radio" name="reloc" value="No" /> No</label>'
            + '<button id="sendBtn" class="sendMsg">Save</button>';
        } else if (step === 2) {
          drawer.innerHTML = '<div class="botMsg">You have successfully applied to "Senior SDET"</div>';
        }
      });
    </script>
  `);
  const trace = [];
  const facts = {
    city: 'Pune',
    willing_to_relocate: 'Yes',
    relocation_cities: ['Bengaluru', 'Hyderabad'],
    skill_experience_years: {
      java: 6,
      selenium: 6,
      'rest assured': 5,
    },
  };
  const outcome = await tryHandleChatbot(page, facts, trace);
  assert.equal(outcome, 'confirmed_text');
  assert.deepEqual(trace[0].resolvedAnswer, ['6']);
  assert.deepEqual(trace[1].resolvedAnswer, ['5']);
  assert.deepEqual(trace[2].resolvedAnswer, ['Yes']);
});

test('Workstream 3 (#199): 2-job non-mixed Naukri execution with sessionIdentityCache restores profileMatchesLedger and submits Job #2 with profileHits === 1', async t => {
  const { createSessionIdentityCache } = await import('../autoapply/pilot_adapters/_shared.mjs');
  let profileHits = 0;
  let applied1 = false;
  let applied2 = false;
  const attachRoute = await startNaukriLoopback(t, url => {
    if (url.pathname === '/mnjuser/profile') {
      profileHits += 1;
      return {
        body: `<p>Alex Example</p><p>alex.example@example.invalid</p><p>Resume headline</p>
          <input id="attachCV" type="file" accept=".pdf" />
          <div id="toast" style="display:none">Resume has been successfully uploaded</div>
          <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-session-one-120326502001') {
      return {
        body: `<h1>Senior SDET</h1>
          ${applied1 ? '<button>Applied</button>' : '<button id="apply-button">Apply</button>'}
          <div id="banner"></div>
          <script>document.getElementById('apply-button')?.addEventListener('click', () => { document.getElementById('banner').textContent = 'You have successfully applied to "Senior SDET"'; });</script>`,
      };
    }
    if (url.pathname === '/job-listings-session-two-120326502002') {
      return {
        body: `<h1>Lead SDET</h1>
          ${applied2 ? '<button>Applied</button>' : '<button id="apply-button">Apply</button>'}
          <div id="banner"></div>
          <script>document.getElementById('apply-button')?.addEventListener('click', () => { document.getElementById('banner').textContent = 'You have successfully applied to "Lead SDET"'; });</script>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeNaukriFixtureEnv(t);
  const sessionIdentityCache = createSessionIdentityCache();

  const ctx1 = await sharedBrowser.newContext();
  t.after(() => ctx1.close());
  await attachRoute(ctx1, ['naukri.com', 'www.naukri.com']);
  let loads1 = 0;
  ctx1.on('response', r => {
    if (r.url().includes('/job-listings-session-one-120326502001')) {
      loads1 += 1;
      if (loads1 >= 2) applied1 = true;
    }
  });

  const res1 = await runNaukri({
    context: ctx1,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri',
      execute: true,
      allowMixedProfile: false,
      directOnly: true,
      deferHistoryReconciliation: true,
      batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-session-one-120326502001',
      expectedTitle: 'Senior SDET',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      sessionIdentityCache,
    },
  });
  assert.equal(res1.status, 'submitted');
  assert.equal(profileHits, 2); // 1 for identity_verification + 1 for initial resume_upload

  // Job #2 in a fresh browser context with allowMixedProfile: false must still restore profileMatchesLedger from sessionIdentityCache
  const ctx2 = await sharedBrowser.newContext();
  t.after(() => ctx2.close());
  await attachRoute(ctx2, ['naukri.com', 'www.naukri.com']);
  let loads2 = 0;
  ctx2.on('response', r => {
    if (r.url().includes('/job-listings-session-two-120326502002')) {
      loads2 += 1;
      if (loads2 >= 2) applied2 = true;
    }
  });

  const res2 = await runNaukri({
    context: ctx2,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri',
      execute: true,
      allowMixedProfile: false,
      directOnly: true,
      deferHistoryReconciliation: true,
      batchId: env.batchId,
      jobUrl: 'https://www.naukri.com/job-listings-session-two-120326502002',
      expectedTitle: 'Lead SDET',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      sessionIdentityCache,
    },
  });
  assert.equal(res2.status, 'submitted');
  assert.equal(profileHits, 2); // 0 additional /mnjuser/profile hits on Job #2
  const evidence2 = JSON.parse(readFileSync(res2.evidencePath, 'utf8'));
  assert.equal(evidence2.identity_session_cached, true);
});

test('Audit #19: Naukri chatbot handles opacity:0 input index shift and strips units for type=number with readback', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  await page.setContent(`
    <div class="chatbot_Drawer">
      <div class="botMsg">What is your notice period in days?</div>
      <input type="text" id="hiddenGhost" style="opacity: 0; pointer-events: none;" />
      <input type="number" id="noticeDays" />
      <button id="saveBtn" class="sendMsg">Save</button>
    </div>
    <script>
      document.getElementById('saveBtn').addEventListener('click', () => {
        if (document.getElementById('hiddenGhost').value === '' &&
            document.getElementById('noticeDays').value === '30') {
          document.querySelector('.chatbot_Drawer').innerHTML =
            '<div class="botMsg">You have successfully applied to "Lead SDET"</div>';
        }
      });
    </script>
  `);
  const trace = [];
  const outcome = await tryHandleChatbot(page, { notice_period_label: '30 days' }, trace);
  assert.equal(outcome, 'confirmed_text');
  assert.deepEqual(trace[0]?.resolvedAnswer, ['30 days']);
});
