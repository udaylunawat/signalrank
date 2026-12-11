import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireTestBrowser, closeHttpServerFast } from './_shared_browser.mjs';
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';
import { run as runHirist } from '../autoapply/pilot_adapters/hirist.mjs';

const noopCapture = async (page, stage) => ({ stage, url: page.url(), synthetic: true });

function makeFixtureEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hirist-screening-hardening-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic hirist screening resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');
  const batchId = 'batch-hirist-scr-1';
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    candidate_facts: {
      notice_days: 30,
      notice_period_label: '30 days',
      current_ctc_lpa: 24,
      expected_ctc_lpa: 36,
      experience_years: 9,
      willing_to_relocate: 'Yes',
      city: 'Pune',
    },
    playwright_attempts: [],
    playwright_batch: { id: batchId, limits: { hirist: 5 }, deferred: [] },
    saved_form_answers: [],
    shared_profile_resumes: {
      hirist: { resume_sha256: resumeSha256, uploaded_at: new Date().toISOString() },
    },
  }, null, 2));
  return { ledgerPath, resumePath, resumeSha256, batchId };
}

async function setupHiristRoute(t, handler) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/myprofile') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Asha Test</h1><p>asha.test@example.invalid</p><p>SDET</p></body></html>');
      return;
    }
    if (url.pathname === '/registration/addPersonalDetails') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><input name="name" value="Asha Test" /><input type="file" accept=".pdf" onchange="document.getElementById(\'msg\').style.display=\'block\'" /><p id="msg" style="display:none">Your resume has been uploaded successfully!</p></body></html>');
      return;
    }
    if (url.pathname === '/applied-jobs') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><div data-job-id="101010">Senior QA Engineer</div></body></html>');
      return;
    }
    handler(url, req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeHttpServerFast(server));
  const { port } = server.address();
  const browser = await acquireTestBrowser();
  const ctx = await browser.newContext();
  t.after(async () => { await ctx.close(); await browser.close(); });
  await ctx.route('**/*', async route => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.hostname === 'www.hirist.com' || reqUrl.hostname === 'www.hirist.tech') {
      const target = `http://127.0.0.1:${port}${reqUrl.pathname}${reqUrl.search}`;
      const resp = await fetch(target, { method: route.request().method() });
      const body = await resp.text();
      await route.fulfill({ status: resp.status, contentType: resp.headers.get('content-type') || 'text/html', body });
      return;
    }
    await route.abort();
  });
  return ctx;
}

test('Hirist /screening handles delayed React hydration (400ms), MUI opacity:0 radios, [role="combobox"], and disabled-until-filled submit', async t => {
  const env = makeFixtureEnv(t);
  let submitted = false;
  const ctx = await setupHiristRoute(t, (url, _req, res) => {
    if (url.pathname === '/j/senior-qa-101010') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body><h1>Senior QA Engineer</h1>${submitted ? '<button disabled>Applied</button>' : `<button onclick="location.href='/job/101010/screening?src=apply'">Apply</button>`}</body></html>`);
      return;
    }
    if (url.pathname === '/job/101010/screening') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body>
        <div id="root"><p>Loading screening questions...</p></div>
        <script>
          setTimeout(() => {
            document.getElementById('root').innerHTML = \`
              <form id="scr-form">
                <div class="question-block">
                  <p class="question-text">Are you willing to relocate?</p>
                  <label id="lbl-yes" style="display:inline-block;padding:6px;cursor:pointer;">
                    <input type="radio" name="reloc" value="Yes" style="opacity:0;width:0;height:0;position:absolute;" />
                    Yes
                  </label>
                  <label id="lbl-no" style="display:inline-block;padding:6px;cursor:pointer;">
                    <input type="radio" name="reloc" value="No" style="opacity:0;width:0;height:0;position:absolute;" />
                    No
                  </label>
                </div>
                <div class="question-block">
                  <p class="question-text">What is your notice period?</p>
                  <div id="notice-combo" role="combobox" aria-haspopup="listbox" tabindex="0" style="padding:6px;border:1px solid #999;">Select</div>
                  <ul id="notice-list" role="listbox" style="display:none;">
                    <li role="option" data-val="15 days">15 days</li>
                    <li role="option" data-val="30 days">30 days</li>
                    <li role="option" data-val="60 days">60 days</li>
                  </ul>
                </div>
                <button id="submit-scr" type="button" disabled>Save &amp; Apply</button>
              </form>
            \`;
            const state = { reloc: '', notice: '' };
            const checkEnable = () => {
              if (state.reloc && state.notice) document.getElementById('submit-scr').disabled = false;
            };
            document.querySelectorAll('input[name="reloc"]').forEach(r => {
              r.addEventListener('change', () => { state.reloc = r.value; checkEnable(); });
            });
            const combo = document.getElementById('notice-combo');
            const list = document.getElementById('notice-list');
            combo.addEventListener('click', () => { list.style.display = 'block'; });
            list.querySelectorAll('[role="option"]').forEach(opt => {
              opt.addEventListener('click', () => {
                state.notice = opt.dataset.val;
                combo.textContent = state.notice;
                list.style.display = 'none';
                checkEnable();
              });
            });
            document.getElementById('submit-scr').addEventListener('click', () => {
              location.href = '/job/applied?jobId=101010';
            });
          }, 350);
        </script>
      </body></html>`);
      return;
    }
    if (url.pathname === '/job/applied') {
      submitted = true;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Successfully Applied</h1></body></html>');
      return;
    }
    res.writeHead(404); res.end('Not found');
  });

  const res = await runHirist({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist',
      execute: true,
      batchId: env.batchId,
      jobUrl: 'https://www.hirist.com/j/senior-qa-101010',
      expectedTitle: 'Senior QA Engineer',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      allowScreeningAutoFill: true,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(submitted, true);
});

test('Hirist /screening triggers requestHandover with kind: unknown_question for unrecognized questions', async t => {
  const env = makeFixtureEnv(t);
  let capturedReq = null;
  const ctx = await setupHiristRoute(t, (url, _req, res) => {
    if (url.pathname === '/j/senior-qa-101011') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body><h1>Senior QA Engineer</h1><button onclick="location.href='/job/101011/screening?src=apply'">Apply</button></body></html>`);
      return;
    }
    if (url.pathname === '/job/101011/screening') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body>
        <form>
          <label for="secret">What is your favorite quantum algorithm?</label>
          <input id="secret" type="text" />
          <button type="submit">Submit</button>
        </form>
      </body></html>`);
      return;
    }
    res.writeHead(404); res.end('Not found');
  });

  await assert.rejects(
    runHirist({
      context: ctx,
      ledgerPath: env.ledgerPath,
      capture: noopCapture,
      benchmark: new PilotBenchmark(),
      requestHandover: async req => {
        capturedReq = req;
        return { abort: true, reason: 'deferred_to_post_session' };
      },
      command: {
        site: 'hirist',
        execute: true,
        batchId: env.batchId,
        jobUrl: 'https://www.hirist.com/j/senior-qa-101011',
        expectedTitle: 'Senior QA Engineer',
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        allowScreeningAutoFill: true,
      },
    }),
    /deferred_to_post_session|screening/i,
  );
  assert.ok(capturedReq);
  assert.equal(capturedReq.kind, 'unknown_question');
  assert.match(capturedReq.question, /quantum algorithm/i);
});
