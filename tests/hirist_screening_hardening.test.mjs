import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

import { run as runHirist } from '../autoapply/pilot_adapters/hirist.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hirist-screening-test-'));
}

function makeLedger(tmpDir) {
  const ledgerPath = path.join(tmpDir, 'ledger.json');
  const ledger = {
    candidate_facts: {
      notice_period: 'Immediate',
      current_ctc_lpa: '12',
      expected_ctc_lpa: '18',
      total_experience_years: '4',
      willing_to_relocate: 'Yes',
      location: 'Bengaluru',
    },
    saved_form_answers: [],
    attempts: {},
  };
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { ledger, ledgerPath };
}

function makeFakeResume(tmpDir) {
  const p = path.join(tmpDir, 'resume.pdf');
  fs.writeFileSync(p, '%PDF-1.4\n% synthetic test resume\n%%EOF\n');
  return p;
}

function startServer(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('Hirist /screening handles delayed React hydration (400ms), MUI opacity:0 radios, [role="combobox"], and disabled-until-filled submit', async () => {
  const tmpDir = makeTmpDir();
  const { ledger, ledgerPath } = makeLedger(tmpDir);
  const resumePath = makeFakeResume(tmpDir);

  let submittedPayload = null;
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.url === '/job/101') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`
        <html><body>
          <h1>Senior QA Engineer</h1>
          <button id="apply-btn" onclick="location.href='/job/101/screening?src=apply'">Apply</button>
        </body></html>
      `);
      return;
    }
    if (req.url.startsWith('/job/101/screening')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`
        <html>
          <head>
            <style>
              .mui-hidden-input {
                opacity: 0;
                position: absolute;
                width: 0;
                height: 0;
                margin: 0;
              }
              .mui-radio-label {
                display: inline-block;
                padding: 6px 12px;
                border: 1px solid #ccc;
                cursor: pointer;
              }
              [role="listbox"] {
                border: 1px solid #999;
                background: #fff;
              }
            </style>
          </head>
          <body>
            <div id="root">Loading screening questions...</div>
            <script>
              setTimeout(() => {
                const root = document.getElementById('root');
                root.innerHTML = \`
                  <form id="screening-form">
                    <div class="question-card">
                      <p class="question-text">Are you willing to relocate?</p>
                      <label for="reloc-yes" class="mui-radio-label">
                        <input id="reloc-yes" class="mui-hidden-input" type="radio" name="relocate" value="Yes" />
                        Yes
                      </label>
                      <label for="reloc-no" class="mui-radio-label">
                        <input id="reloc-no" class="mui-hidden-input" type="radio" name="relocate" value="No" />
                        No
                      </label>
                    </div>
                    <div class="question-card">
                      <p id="notice-label" class="question-text">What is your notice period?</p>
                      <div id="notice-combobox" role="combobox" aria-labelledby="notice-label" aria-expanded="false" tabindex="0" style="display:inline-block;padding:6px;border:1px solid #333;">
                        Select notice period
                      </div>
                      <div id="notice-listbox" role="listbox" style="display:none;">
                        <div role="option" data-val="Immediate">Immediate</div>
                        <div role="option" data-val="15 Days">15 Days</div>
                        <div role="option" data-val="30 Days">30 Days</div>
                      </div>
                    </div>
                    <button id="submit-screening" type="submit" disabled>Submit Application</button>
                  </form>
                \`;

                const state = { relocate: '', notice: '' };
                const submitBtn = document.getElementById('submit-screening');
                const updateSubmit = () => {
                  submitBtn.disabled = !(state.relocate && state.notice);
                };

                document.querySelectorAll('input[name="relocate"]').forEach(r => {
                  r.addEventListener('change', () => {
                    state.relocate = r.value;
                    updateSubmit();
                  });
                });

                const cb = document.getElementById('notice-combobox');
                const lb = document.getElementById('notice-listbox');
                cb.addEventListener('click', () => {
                  const open = lb.style.display !== 'none';
                  lb.style.display = open ? 'none' : 'block';
                  cb.setAttribute('aria-expanded', String(!open));
                });
                lb.querySelectorAll('[role="option"]').forEach(opt => {
                  opt.addEventListener('click', () => {
                    state.notice = opt.getAttribute('data-val');
                    cb.innerText = state.notice;
                    lb.style.display = 'none';
                    cb.setAttribute('aria-expanded', 'false');
                    updateSubmit();
                  });
                });

                document.getElementById('screening-form').addEventListener('submit', e => {
                  e.preventDefault();
                  fetch('/api/submit-screening', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(state),
                  }).then(() => {
                    location.href = '/job/applied';
                  });
                });
              }, 400);
            </script>
          </body>
        </html>
      `);
      return;
    }
    if (req.url === '/api/submit-screening' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        submittedPayload = JSON.parse(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.url === '/job/applied') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><h1>Successfully Applied</h1></body></html>');
      return;
    }
    res.writeHead(404).end('not found');
  });

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const result = await runHirist({
      page,
      job: {
        posting_id: 'hirist-101',
        url: `${baseUrl}/job/101`,
        title: 'Senior QA Engineer',
        company: 'Synthetic Corp',
      },
      mode: 'live',
      resumePath,
      ledger,
      ledgerPath,
      allowLoopbackTarget: true,
      allowScreeningAutoFill: true,
    });

    assert.equal(result.status, 'submitted');
    assert.equal(result.evidence.screening_filled_count, 2);
    assert.deepEqual(submittedPayload, { relocate: 'Yes', notice: 'Immediate' });
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Hirist /screening triggers requestHandover with kind: unknown_question for unrecognized questions', async () => {
  const tmpDir = makeTmpDir();
  const { ledger, ledgerPath } = makeLedger(tmpDir);
  const resumePath = makeFakeResume(tmpDir);

  const handoverCalls = [];
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.url === '/job/202') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`
        <html><body>
          <h1>Backend Engineer</h1>
          <button id="apply-btn" onclick="location.href='/job/202/screening'">Apply</button>
        </body></html>
      `);
      return;
    }
    if (req.url.startsWith('/job/202/screening')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`
        <html><body>
          <form id="screening-form" onsubmit="event.preventDefault(); location.href='/job/applied';">
            <div class="question">
              <label for="q-custom">Describe your favorite distributed consensus algorithm</label>
              <input id="q-custom" name="custom_q" type="text" />
            </div>
            <button type="submit">Submit</button>
          </form>
        </body></html>
      `);
      return;
    }
    if (req.url === '/job/applied') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><h1>Successfully Applied</h1></body></html>');
      return;
    }
    res.writeHead(404).end('not found');
  });

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const result = await runHirist({
      page,
      job: {
        posting_id: 'hirist-202',
        url: `${baseUrl}/job/202`,
        title: 'Backend Engineer',
        company: 'Synthetic Corp',
      },
      mode: 'live',
      resumePath,
      ledger,
      ledgerPath,
      allowLoopbackTarget: true,
      allowScreeningAutoFill: true,
      requestHandover: async payload => {
        handoverCalls.push(payload);
        return { answer: 'Raft', saveAnswer: false };
      },
    });

    assert.equal(result.status, 'submitted');
    assert.equal(handoverCalls.length, 1);
    assert.equal(handoverCalls[0].kind, 'unknown_question');
    assert.equal(handoverCalls[0].question, 'Describe your favorite distributed consensus algorithm');
    assert.equal(handoverCalls[0].site, 'hirist');
    assert.equal(handoverCalls[0].stage, 'screening');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
