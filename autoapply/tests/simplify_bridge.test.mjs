import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { canonicalJob } from '../autoapply/pilot_guard.mjs';
import {
  detectSimplifyCopilot,
  runCooperativeSimplifyAutofill,
  shouldPreserveSimplifyValue,
} from '../autoapply/pilot_adapters/_simplify_bridge.mjs';
import { runTier1AtsApplication } from '../autoapply/pilot_adapters/_ats_engine.mjs';

let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
after(async () => {
  if (sharedBrowser) await sharedBrowser.close();
});

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'simplify-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'alex-synthetic.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic simplify resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');
  const ledger = {
    candidate: 'Alex Synthetic',
    email: 'alex.synthetic@example.invalid',
    candidate_facts: {
      full_name: 'Alex Synthetic',
      email: 'alex.synthetic@example.invalid',
      phone: '+1-555-010-9999',
      city: 'San Francisco',
      current_company: 'SyntheticLabs',
      linkedin_url: 'https://www.linkedin.com/in/alex-synthetic',
      work_authorization: 'Authorized',
      requires_sponsorship: 'No',
    },
    saved_form_answers: [],
    openrouter_field_mappings: [],
    playwright_batch: {
      id: 'batch-1',
      limits: { greenhouse: 5 },
    },
    playwright_attempts: [],
    attempts: [],
    assisted_ats_queue: [],
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, resumePath, resumeSha256 };
}

test('detectSimplifyCopilot finds Light DOM and Shadow DOM triggers and runCooperativeSimplifyAutofill honors mode=off', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form>
        <label>Full Name <input id="name" name="name" /></label>
      </form>
      <div id="simplify-host"></div>
      <script>
        const host = document.getElementById('simplify-host');
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = '<div class="simplify-widget"><button id="sf-btn">Autofill this page</button></div>';
      </script>
    `);

    const detected = await detectSimplifyCopilot(page);
    assert.equal(detected.detected, true);
    assert.equal(detected.hasTrigger, true);
    assert.equal(detected.location, 'shadow_dom');
    assert.match(detected.triggerText, /Autofill this page/i);

    const offRes = await runCooperativeSimplifyAutofill(page, { mode: 'off' });
    assert.equal(offRes.mode, 'off');
    assert.equal(offRes.triggered, false);
    assert.equal(offRes.filledFieldCount, 0);

    await page.evaluate(() => {
      const host = document.getElementById('simplify-host');
      host.shadowRoot.getElementById('sf-btn').addEventListener('click', () => {
        document.getElementById('name').value = 'Alex Synthetic';
      });
    });
    const shadowRes = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 150, settleTimeoutMs: 1000 });
    assert.equal(shadowRes.triggered, true);
    assert.equal(shadowRes.filledFieldCount, 1);

    await page.setContent('<form><label>Name <input id="n" /></label></form>');
    const preferRes = await runCooperativeSimplifyAutofill(page, { mode: 'prefer' });
    assert.equal(preferRes.triggered, false);
    assert.ok(preferRes.warnings.length > 0);
  } finally {
    await context.close();
  }
});

test('shouldPreserveSimplifyValue preserves valid non-conflicting values and rejects conflicts/sensitive fields', () => {
  assert.equal(
    shouldPreserveSimplifyValue(
      { label: 'LinkedIn Profile', type: 'text' },
      'https://www.linkedin.com/in/alex-synthetic-custom',
      { value: 'https://www.linkedin.com/in/alex-synthetic', source: 'saved_qa' },
    ),
    true,
  );
  assert.equal(
    shouldPreserveSimplifyValue(
      { label: 'Email', type: 'text' },
      'wrong@example.invalid',
      { value: 'alex.synthetic@example.invalid', source: 'candidate_facts' },
    ),
    false,
  );
  assert.equal(
    shouldPreserveSimplifyValue(
      { label: 'Current Salary / CTC', type: 'text' },
      '100000',
      null,
    ),
    false,
  );
});

test('runTier1AtsApplication cooperates with Simplify (Light DOM), fills gaps, repairs clobbers, and uploads isolated resume', async (t) => {
  const env = makeEnv(t);
  let submittedBody = null;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/job/1') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <!doctype html>
        <html>
          <body>
            <h1>Staff Engineer</h1>
            <form id="app-form" action="/submit" method="POST">
              <label>Full Name <input id="full_name" name="full_name" required /></label>
              <label>Email Address <input id="email" name="email" required /></label>
              <label>Phone <input id="phone" name="phone" required /></label>
              <label>Portfolio <input id="portfolio" name="portfolio" /></label>
              <label>Resume <input id="resume" type="file" name="resume" /></label>
              <button type="submit">Submit Application</button>
            </form>
            <div id="simplify-copilot-panel" class="simplify-extension">
              <button type="button" id="simplify-autofill-btn">Autofill this page</button>
            </div>
            <script>
              document.getElementById('simplify-autofill-btn').addEventListener('click', () => {
                setTimeout(() => {
                  // Valid non-conflicting value
                  document.getElementById('portfolio').value = 'https://alex.example.invalid';
                  // Conflicting hard fact that AutoApply should overwrite
                  document.getElementById('email').value = 'stale@old.invalid';
                }, 80);
              });
              document.getElementById('app-form').addEventListener('submit', async (e) => {
                e.preventDefault();
                const payload = {
                  full_name: document.getElementById('full_name').value,
                  email: document.getElementById('email').value,
                  phone: document.getElementById('phone').value,
                  portfolio: document.getElementById('portfolio').value,
                  resume_name: document.getElementById('resume').files[0]?.name || null,
                };
                await fetch('/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
                document.body.innerHTML = '<h1>Application Received</h1>';
              });
            </script>
          </body>
        </html>
      `);
      return;
    }
    if (req.method === 'POST' && req.url === '/submit') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        submittedBody = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const jobUrl = 'https://boards.greenhouse.io/synthetic/jobs/1';

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await context.route('https://boards.greenhouse.io/**', async route => {
    const reqUrl = new URL(route.request().url());
    const target = `${baseUrl}${reqUrl.pathname === '/synthetic/jobs/1' ? '/job/1' : reqUrl.pathname}`;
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

  const result = await runTier1AtsApplication({
    site: 'greenhouse',
    context,
    ledgerPath: env.ledgerPath,
    command: {
      execute: true,
      atsMode: 'submit',
      simplifyMode: 'auto',
      batchId: 'batch-1',
      jobUrl,
      expectedTitle: 'Staff Engineer',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      reviewed: true,
    },
    requestHandover: async () => { throw new Error('unexpected handover'); },
  });

  assert.equal(result.simplify_detected, true);
  assert.equal(result.simplify_assisted, true);
  assert.ok(result.simplify_filled_count >= 1);
  assert.equal(result.skipped_optional.some(s => s.label === 'Portfolio'), false);
  assert.equal(submittedBody.full_name, 'Alex Synthetic');
  assert.equal(submittedBody.email, 'alex.synthetic@example.invalid');
  assert.equal(submittedBody.phone, '+1-555-010-9999');
  assert.equal(submittedBody.portfolio, 'https://alex.example.invalid');
  assert.equal(submittedBody.resume_name, 'alex-synthetic.pdf');
});
