import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  sharedBrowser = await chromium.launch(browserOptions({ headless: true, chromiumSandbox: true }));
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
    email: 'alex.synthetic@example.test',
    candidate_facts: {
      full_name: 'Alex Synthetic',
      email: 'alex.synthetic@example.test',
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
      limits: { greenhouse: 10 },
    },
    sites: {
      greenhouse: { batchAuthorized: true, batchLimit: 10 },
    },
    playwright_attempts: [],
    attempts: [],
    assisted_ats_queue: [],
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, resumePath, resumeSha256, resumeBytes: bytes };
}

function makeJob(url, title = 'Staff Engineer', company = 'ExampleTestCorp') {
  return {
    ...canonicalJob('greenhouse', 'https://boards.greenhouse.io/exampletest/jobs/12345'),
    company,
    title,
    targetUrl: url,
  };
}

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function routeToLoopback(page, baseUrl) {
  await page.route('https://boards.greenhouse.io/**', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const response = await route.fetch({ url: `${baseUrl}${u.pathname}${u.search}` });
    await route.fulfill({ response });
  });
}

test('1. Light DOM Simplify containers (#simplify-jobs-container, .simplify-sidebar, [data-simplify]) + role/aria-label triggers', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="name" /></form>
      <div id="simplify-jobs-container">
        <div role="button" tabindex="0" aria-label="Autofill this page" id="sf-role-btn"
             onclick="document.getElementById('name').value='Alex Synthetic'">Fill</div>
      </div>
    `);
    const d1 = await detectSimplifyCopilot(page);
    assert.equal(d1.detected, true);
    assert.equal(d1.hasTrigger, true);
    assert.equal(d1.location, 'main_dom');
    assert.equal(d1.triggerText, 'Autofill this page');

    const r1 = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 25 });
    assert.equal(r1.triggered, true);
    assert.equal(r1.filledFieldCount, 1);
    assert.ok(r1.timingMs && typeof r1.timingMs.totalMs === 'number');

    await page.setContent(`
      <form><input id="city" /></form>
      <aside class="simplify-sidebar" data-simplify="true">
        <button onclick="document.getElementById('city').value='San Francisco'">Autofill</button>
      </aside>
    `);
    const r2 = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 25 });
    assert.equal(r2.triggered, true);
    assert.equal(r2.filledFieldCount, 1);
  } finally {
    await context.close();
  }
});

test('2. Nested multi-level open Shadow DOM (<simplify-copilot> -> nested shadow root -> Autofill this page)', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><label>Full Name <input id="name" name="name" /></label></form>
      <simplify-copilot id="simplify-root"></simplify-copilot>
      <script>
        const outer = document.getElementById('simplify-root');
        const s1 = outer.attachShadow({ mode: 'open' });
        const inner = document.createElement('div');
        s1.appendChild(inner);
        const s2 = inner.attachShadow({ mode: 'open' });
        s2.innerHTML = '<button id="nested-btn">Autofill this page</button>';
        s2.getElementById('nested-btn').addEventListener('click', () => {
          document.getElementById('name').value = 'Alex Synthetic';
        });
      </script>
    `);
    const detected = await detectSimplifyCopilot(page);
    assert.equal(detected.detected, true);
    assert.equal(detected.hasTrigger, true);
    assert.equal(detected.location, 'shadow_dom');
    assert.match(detected.triggerText, /Autofill this page/i);

    const res = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 25 });
    assert.equal(res.triggered, true);
    assert.equal(res.filledFieldCount, 1);
  } finally {
    await context.close();
  }
});

test('3. Closed Shadow DOM graceful fallback (detected=true, hasTrigger=false, no hang/crash)', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="name" /></form>
      <div id="simplify-closed-host" style="width:20px;height:20px;"></div>
      <script>
        const host = document.getElementById('simplify-closed-host');
        const closed = host.attachShadow({ mode: 'closed' });
        closed.innerHTML = '<button>Autofill this page</button>';
      </script>
    `);
    const detected = await detectSimplifyCopilot(page);
    assert.equal(detected.detected, true);
    assert.equal(detected.hasTrigger, false);

    const res = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 25 });
    assert.equal(res.detected, true);
    assert.equal(res.triggered, false);
    assert.equal(res.filledFieldCount, 0);
  } finally {
    await context.close();
  }
});

test('4. Delayed/lazy-mounted Simplify widget in mode=prefer triggers rapidly via MutationObserver', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="name" /></form>
      <script>
        setTimeout(() => {
          const box = document.createElement('div');
          box.id = 'simplify-late';
          const btn = document.createElement('button');
          btn.textContent = 'Autofill this page';
          btn.onclick = () => { document.getElementById('name').value = 'Alex Synthetic'; };
          box.appendChild(btn);
          document.body.appendChild(box);
        }, 60);
      </script>
    `);
    const res = await runCooperativeSimplifyAutofill(page, {
      mode: 'prefer',
      preferWaitMs: 900,
      quietWindowMs: 25,
    });
    assert.equal(res.triggered, true);
    assert.equal(res.filledFieldCount, 1);
    assert.equal(res.warnings.length, 0);
    assert.ok(res.timingMs.detectMs < 500, `Expected fast detectMs, got ${res.timingMs.detectMs}`);
  } finally {
    await context.close();
  }
});

test('5. Absent Simplify widget in mode=prefer (bounded wait, warning emitted, clean fallback)', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent('<form><input id="n" /></form>');
    const res = await runCooperativeSimplifyAutofill(page, {
      mode: 'prefer',
      preferWaitMs: 80,
      quietWindowMs: 25,
    });
    assert.equal(res.triggered, false);
    assert.ok(res.warnings.length > 0);
  } finally {
    await context.close();
  }
});

test('6. Absent Simplify widget in mode=auto (near-zero-latency clean no-op)', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent('<form><input id="n" /></form>');
    const res = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 25 });
    assert.equal(res.detected, false);
    assert.equal(res.triggered, false);
    assert.equal(res.warnings.length, 0);
    assert.ok(res.timingMs.totalMs < 200, `Expected near-zero latency, got ${res.timingMs.totalMs}`);
  } finally {
    await context.close();
  }
});

test('7. mode=off is an instant zero-DOM-touch no-op even when Simplify widget is present', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="n" /></form>
      <div id="simplify-host"><button onclick="window.__clicked=true">Autofill this page</button></div>
    `);
    const res = await runCooperativeSimplifyAutofill(page, { mode: 'off' });
    assert.equal(res.mode, 'off');
    assert.equal(res.triggered, false);
    assert.equal(res.filledFieldCount, 0);
    const clicked = await page.evaluate(() => Boolean(window.__clicked));
    assert.equal(clicked, false);
  } finally {
    await context.close();
  }
});

test('8. Safety guardrail: NEVER clicks Submit/Next/Continue/Apply/Sign In/Create Account inside Simplify container', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="name" /></form>
      <div id="simplify-widget">
        <button onclick="window.__bad.push('submit')">Submit Application</button>
        <button onclick="window.__bad.push('next')">Next</button>
        <button onclick="window.__bad.push('continue')">Continue</button>
        <button onclick="window.__bad.push('apply')">Apply</button>
        <button onclick="window.__bad.push('signin')">Sign In</button>
        <button onclick="window.__bad.push('create')">Create Account</button>
        <button onclick="window.__good=true; document.getElementById('name').value='Alex Synthetic'">Autofill this page</button>
      </div>
      <script>window.__bad = []; window.__good = false;</script>
    `);
    const res = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 25 });
    assert.equal(res.triggered, true);
    const state = await page.evaluate(() => ({ bad: window.__bad, good: window.__good }));
    assert.deepEqual(state.bad, []);
    assert.equal(state.good, true);
  } finally {
    await context.close();
  }
});

test('9. Safety guardrail: ignores hidden/disabled Simplify triggers and non-Simplify page buttons', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="name" /></form>
      <button id="workday-btn" onclick="window.__workdayClicked=true">Autofill with Resume</button>
      <div id="simplify-widget">
        <button style="display:none" onclick="window.__hiddenClicked=true">Autofill this page</button>
        <button style="visibility:hidden" onclick="window.__hiddenClicked=true">Autofill this page</button>
        <button style="opacity:0" onclick="window.__hiddenClicked=true">Autofill this page</button>
        <button disabled onclick="window.__disabledClicked=true">Autofill this page</button>
        <button aria-disabled="true" onclick="window.__disabledClicked=true">Autofill this page</button>
      </div>
      <script>
        window.__workdayClicked = false;
        window.__hiddenClicked = false;
        window.__disabledClicked = false;
      </script>
    `);
    const detected = await detectSimplifyCopilot(page);
    assert.equal(detected.detected, true);
    assert.equal(detected.hasTrigger, false);

    const res = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 25 });
    assert.equal(res.triggered, false);
    const flags = await page.evaluate(() => ({
      w: window.__workdayClicked,
      h: window.__hiddenClicked,
      d: window.__disabledClicked,
    }));
    assert.deepEqual(flags, { w: false, h: false, d: false });
  } finally {
    await context.close();
  }
});

test('10. Staggered async React-style multi-burst Simplify autofill (text, textarea, select, radio, checkbox)', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form>
        <input id="f_text" name="f_text" />
        <textarea id="f_area" name="f_area"></textarea>
        <select id="f_sel" name="f_sel">
          <option value="">--</option>
          <option value="yes">Yes</option>
        </select>
        <input type="radio" id="f_rad" name="f_rad" value="opt1" />
        <input type="checkbox" id="f_chk" name="f_chk" value="agree" />
      </form>
      <div id="simplify-widget">
        <button id="sf-btn">Autofill this page</button>
      </div>
      <script>
        function fire(el, type) {
          el.dispatchEvent(new Event(type, { bubbles: true }));
        }
        document.getElementById('sf-btn').addEventListener('click', () => {
          setTimeout(() => {
            const t = document.getElementById('f_text');
            t.value = 'Alex Synthetic';
            fire(t, 'input');
          }, 15);
          setTimeout(() => {
            const a = document.getElementById('f_area');
            a.value = 'Bio text';
            fire(a, 'input');
            const s = document.getElementById('f_sel');
            s.value = 'yes';
            fire(s, 'change');
          }, 45);
          setTimeout(() => {
            const r = document.getElementById('f_rad');
            r.checked = true;
            fire(r, 'change');
            const c = document.getElementById('f_chk');
            c.checked = true;
            fire(c, 'change');
          }, 80);
        });
      </script>
    `);
    const res = await runCooperativeSimplifyAutofill(page, {
      mode: 'auto',
      quietWindowMs: 60,
      settleTimeoutMs: 1500,
    });
    assert.equal(res.triggered, true);
    assert.equal(res.filledFieldCount, 5);
    assert.deepEqual(res.populatedSelectors.sort(), ['f_area', 'f_chk', 'f_rad', 'f_sel', 'f_text']);
  } finally {
    await context.close();
  }
});

test('11. shouldPreserveSimplifyValue & cooperation: preserves valid fields, normalizes phone, rejects conflicts/sensitive', () => {
  assert.equal(
    shouldPreserveSimplifyValue(
      { label: 'LinkedIn Profile', type: 'text' },
      'https://www.linkedin.com/in/alex-synthetic-custom',
      { value: 'https://www.linkedin.com/in/alex-synthetic', source: 'saved_qa' },
    ),
    true,
  );
  // Phone formatting normalization
  assert.equal(
    shouldPreserveSimplifyValue(
      { label: 'Phone', type: 'tel' },
      '+1 (555) 010-9999',
      { value: '+1-555-010-9999', source: 'candidate_facts' },
    ),
    true,
  );
  // Hard fact conflict (including shared 7+ digits on non-phone fields)
  assert.equal(
    shouldPreserveSimplifyValue(
      { label: 'Email', type: 'text' },
      'wrong@example.test',
      { value: 'alex.synthetic@example.test', source: 'candidate_facts' },
    ),
    false,
  );
  assert.equal(
    shouldPreserveSimplifyValue(
      { label: 'Email', type: 'email' },
      'wrong1234567@example.test',
      { value: 'alex1234567@example.test', source: 'candidate_facts' },
    ),
    false,
  );
  // Sensitive / EEO / legal / password rejections
  for (const label of ['Current Salary / CTC', 'Notice Period', 'Gender (EEO)', 'I agree to the Privacy Policy and Terms of Service']) {
    assert.equal(shouldPreserveSimplifyValue({ label, type: 'text' }, 'some value', null), false);
  }
  assert.equal(shouldPreserveSimplifyValue({ label: 'Account', type: 'password' }, 'secret', null), false);
});

test('11b. E2E cooperation: preserves valid Simplify required+optional fields, overrides hard-fact conflicts & sensitive fields', async (t) => {
  const env = makeEnv(t);
  let submittedBody = '';
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <form id="app-form" action="/submit" method="POST">
          <label>Full Name <input id="full_name" name="full_name" required /></label>
          <label>Email Address <input id="email" name="email" required /></label>
          <label>Phone <input id="phone" name="phone" required /></label>
          <label>Portfolio <input id="portfolio" name="portfolio" /></label>
          <label>Current Salary / CTC <input id="salary" name="salary" /></label>
          <label>Resume <input id="resume" type="file" name="resume" /></label>
          <button type="submit">Submit Application</button>
        </form>
        <div id="simplify-widget"><button id="sf-btn">Autofill this page</button></div>
        <script>
          document.getElementById('sf-btn').addEventListener('click', () => {
            document.getElementById('full_name').value = 'Wrong Name';
            document.getElementById('email').value = 'wrong@example.test';
            document.getElementById('phone').value = '+1-999-999-9999';
            document.getElementById('portfolio').value = 'https://simplify-preserved.example.test';
            document.getElementById('salary').value = '999999';
          });
        </script>
      </body></html>`);
      return;
    }
    if (req.method === 'POST' && req.url === '/submit') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        submittedBody = decodeURIComponent(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h1>Application Submitted</h1>');
      });
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => server.close());

  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  await routeToLoopback(page, baseUrl);
  await routeToLoopback(page, baseUrl);
  try {
    const res = await runTier1AtsApplication({
      page,
      site: 'greenhouse',
      job: makeJob(`${baseUrl}/job/coop`),
      command: {
        jobUrl: 'https://boards.greenhouse.io/exampletest/jobs/12345',
        expectedTitle: 'Staff Engineer',
        execute: true,
        atsMode: 'submit',
        batchId: 'batch-1',
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        simplifyMode: 'auto',
        simplifyQuietWindowMs: 25,
      },
      ledgerPath: env.ledgerPath,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      mode: 'live_submit',
      dryRun: false,
      expectedTitle: 'Staff Engineer',
    });
    assert.equal(res.status, 'submitted');
    assert.match(submittedBody, /full_name=Alex\+Synthetic/);
    assert.match(submittedBody, /email=alex\.synthetic@example\.test/);
    assert.match(submittedBody, /phone=\+1-555-010-9999/);
    assert.match(submittedBody, /portfolio=https:\/\/simplify-preserved\.example\.test/);
    assert.ok(!(res.skipped_optional || []).includes('portfolio'), 'Preserved optional field must not be in skipped_optional');
  } finally {
    await context.close();
  }
});

test('12. Mid-fill delayed Simplify DOM race clobber -> detected & repaired by verifyAndRepairFilledFields()', async (t) => {
  const env = makeEnv(t);
  let submittedBody = '';
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <form id="app-form" action="/submit" method="POST">
          <label>Full Name <input id="full_name" name="full_name" required /></label>
          <label>Email Address <input id="email" name="email" required /></label>
          <label>Phone <input id="phone" name="phone" required /></label>
          <label>Work Authorization <select id="work_auth" name="work_auth" required>
            <option value="">--</option><option value="Authorized">Authorized</option><option value="No">No</option>
          </select></label>
          <label><input type="checkbox" id="authorized_chk" name="authorized_chk" value="yes" required /> Are you legally authorized to work?</label>
          <label>Resume <input id="resume" type="file" name="resume" /></label>
          <button type="submit">Submit Application</button>
        </form>
        <div id="simplify-widget"><button id="sf-btn">Autofill this page</button></div>
        <script>
          document.getElementById('sf-btn').addEventListener('click', () => {
            document.getElementById('full_name').value = 'Alex Synthetic';
          });
          // One-time delayed clobber AFTER AutoApply fills email, select, and checkbox
          let clobberedOnce = false;
          const emailEl = document.getElementById('email');
          emailEl.addEventListener('input', () => {
            if (!clobberedOnce && emailEl.value === 'alex.synthetic@example.test') {
              clobberedOnce = true;
              setTimeout(() => {
                emailEl.value = 'clobbered@example.test';
                document.getElementById('work_auth').value = 'No';
                document.getElementById('authorized_chk').checked = false;
              }, 10);
            }
          });
        </script>
      </body></html>`);
      return;
    }
    if (req.method === 'POST' && req.url === '/submit') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        submittedBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h1>Application Submitted</h1>');
      });
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => server.close());

  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  await routeToLoopback(page, baseUrl);
  try {
    const res = await runTier1AtsApplication({
      page,
      site: 'greenhouse',
      job: makeJob(`${baseUrl}/job/clobber`),
      command: {
        jobUrl: 'https://boards.greenhouse.io/exampletest/jobs/12345',
        expectedTitle: 'Staff Engineer',
        execute: true,
        atsMode: 'submit',
        batchId: 'batch-1',
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        simplifyMode: 'auto',
        simplifyQuietWindowMs: 25,
      },
      ledgerPath: env.ledgerPath,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      mode: 'live_submit',
      dryRun: false,
      expectedTitle: 'Staff Engineer',
    });
    assert.equal(res.status, 'submitted');
    const decoded = decodeURIComponent(submittedBody);
    assert.match(decoded, /alex\.synthetic@example\.test/);
    assert.doesNotMatch(decoded, /clobbered@example\.test/);
    assert.match(decoded, /work_auth=Authorized/);
    assert.match(decoded, /authorized_chk=yes/);
  } finally {
    await context.close();
  }
});

test('13. Persistent unrepairable clobber throws integrity error BEFORE claiming submitted attempt in ledger', async (t) => {
  const env = makeEnv(t);
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <form id="app-form" action="/submit" method="POST">
          <label>Full Name <input id="full_name" name="full_name" required /></label>
          <label>Email Address <input id="email" name="email" required /></label>
          <label>Phone <input id="phone" name="phone" required /></label>
          <label>Resume <input id="resume" type="file" name="resume" /></label>
          <button type="submit">Submit Application</button>
        </form>
        <script>
          setInterval(() => {
            const el = document.getElementById('email');
            if (el) el.value = 'wiped@example.test';
          }, 5);
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<h1>Should not submit</h1>');
  });
  t.after(() => server.close());

  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  await routeToLoopback(page, baseUrl);
  try {
    await assert.rejects(
      () =>
        runTier1AtsApplication({
          page,
          site: 'greenhouse',
          job: makeJob(`${baseUrl}/job/hostile`),
          command: {
            jobUrl: 'https://boards.greenhouse.io/exampletest/jobs/12345',
            expectedTitle: 'Staff Engineer',
            execute: true,
            atsMode: 'submit',
            batchId: 'batch-1',
            resumePath: env.resumePath,
            resumeSha256: env.resumeSha256,
            simplifyMode: 'off',
          },
          ledgerPath: env.ledgerPath,
          resumePath: env.resumePath,
          resumeSha256: env.resumeSha256,
          mode: 'live_submit',
          dryRun: false,
          expectedTitle: 'Staff Engineer',
        }),
      /integrity|mismatch|repair|verify/i,
    );
    const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
    const submitted = (ledger.playwright_attempts || []).filter((a) => a.status === 'submitted');
    assert.equal(submitted.length, 0);
  } finally {
    await context.close();
  }
});

test('14. Isolated per-JD Resume PDF upload verified intact (exact filename + byte size) when Simplify is active', async (t) => {
  const env = makeEnv(t);
  let submittedRaw = Buffer.alloc(0);
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <form id="app-form" action="/submit" method="POST" enctype="multipart/form-data">
          <label>Full Name <input id="full_name" name="full_name" required /></label>
          <label>Email Address <input id="email" name="email" required /></label>
          <label>Phone <input id="phone" name="phone" required /></label>
          <label>Resume <input id="resume" type="file" name="resume" /></label>
          <button type="submit">Submit Application</button>
        </form>
        <div id="simplify-widget"><button onclick="document.getElementById('full_name').value='Alex Synthetic'">Autofill this page</button></div>
      </body></html>`);
      return;
    }
    if (req.method === 'POST' && req.url === '/submit') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        submittedRaw = Buffer.concat(chunks);
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h1>Application Submitted</h1>');
      });
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => server.close());

  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  await routeToLoopback(page, baseUrl);
  try {
    const res = await runTier1AtsApplication({
      page,
      site: 'greenhouse',
      job: makeJob(`${baseUrl}/job/resume`),
      command: {
        jobUrl: 'https://boards.greenhouse.io/exampletest/jobs/12345',
        expectedTitle: 'Staff Engineer',
        execute: true,
        atsMode: 'submit',
        batchId: 'batch-1',
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        simplifyMode: 'auto',
        simplifyQuietWindowMs: 25,
      },
      ledgerPath: env.ledgerPath,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      mode: 'live_submit',
      dryRun: false,
      expectedTitle: 'Staff Engineer',
    });
    assert.equal(res.status, 'submitted');
    assert.equal(res.resume_upload?.sha256, env.resumeSha256);
    assert.equal(res.resume_upload?.bytes, env.resumeBytes.length);
    const text = submittedRaw.toString('utf8');
    assert.match(text, /filename="alex-synthetic\.pdf"/);
  } finally {
    await context.close();
  }
});

test('15. Latency benchmark: full Simplify detect+trigger+settle+ATS-fill+verify+submit cycle < 1500ms', async (t) => {
  const env = makeEnv(t);
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <form id="app-form" action="/submit" method="POST">
          <label>Full Name <input id="full_name" name="full_name" required /></label>
          <label>Email Address <input id="email" name="email" required /></label>
          <label>Phone <input id="phone" name="phone" required /></label>
          <label>Portfolio <input id="portfolio" name="portfolio" /></label>
          <label>Resume <input id="resume" type="file" name="resume" /></label>
          <button type="submit">Submit Application</button>
        </form>
        <div id="simplify-widget"><button onclick="
          document.getElementById('full_name').value='Alex Synthetic';
          document.getElementById('portfolio').value='https://alex.example.test';
        ">Autofill this page</button></div>
      </body></html>`);
      return;
    }
    if (req.method === 'POST' && req.url === '/submit') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h1>Application Submitted</h1>');
      });
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => server.close());

  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  await routeToLoopback(page, baseUrl);
  try {
    const t0 = Date.now();
    const res = await runTier1AtsApplication({
      page,
      site: 'greenhouse',
      job: makeJob(`${baseUrl}/job/bench`),
      command: {
        jobUrl: 'https://boards.greenhouse.io/exampletest/jobs/12345',
        expectedTitle: 'Staff Engineer',
        execute: true,
        atsMode: 'submit',
        batchId: 'batch-1',
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
        simplifyMode: 'auto',
        simplifyQuietWindowMs: 25,
      },
      ledgerPath: env.ledgerPath,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      mode: 'live_submit',
      dryRun: false,
      expectedTitle: 'Staff Engineer',
    });
    const elapsedMs = Date.now() - t0;
    t.diagnostic(`Benchmark full cycle: ${elapsedMs}ms`);
    assert.equal(res.status, 'submitted');
    assert.ok(elapsedMs < 1500, `Expected full cycle < 1500ms, got ${elapsedMs}ms`);
  } finally {
    await context.close();
  }
});

test('16. Real CWS Simplify Shadow DOM: clicks #fill-button ("Autofill This Page"), never nav tab or Generate with AI', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form>
        <input id="first_name" type="text" />
        <div role="combobox" id="country_combo" aria-valuetext=""></div>
      </form>
      <div class="simplify-jobs-shadow-root"></div>
      <div class="simplify-jobs-shadow-root" id="essay-host"></div>
      <script>
        window.__clicks = [];
        const mainHost = document.querySelector('.simplify-jobs-shadow-root');
        const sr = mainHost.attachShadow({ mode: 'open' });
        sr.innerHTML = \`
          <div role="tablist">
            <button id="nav-autofill">Autofill</button>
            <button id="nav-score">Resume Score</button>
            <button id="nav-profile">Profile</button>
          </div>
          <button id="fill-button" aria-label="Autofill this page">Autofill This Page</button>
        \`;
        sr.getElementById('nav-autofill').addEventListener('click', () => window.__clicks.push('nav-autofill'));
        sr.getElementById('fill-button').addEventListener('click', () => {
          window.__clicks.push('fill-button');
          document.getElementById('first_name').value = 'Asha';
          document.getElementById('country_combo').setAttribute('aria-valuetext', 'India');
        });
        const essayHost = document.getElementById('essay-host');
        const essaySr = essayHost.attachShadow({ mode: 'open' });
        essaySr.innerHTML = '<button id="gen-ai">Generate with AI</button>';
        essaySr.getElementById('gen-ai').addEventListener('click', () => window.__clicks.push('gen-ai'));
      </script>
    `);

    const det = await detectSimplifyCopilot(page);
    assert.equal(det.detected, true);
    assert.equal(det.hasTrigger, true);
    assert.equal(det.location, 'shadow_dom');
    assert.match(det.triggerText, /autofill this page/i);

    const res = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 30, settleTimeoutMs: 500 });
    assert.equal(res.triggered, true);
    assert.equal(res.filledFieldCount, 2);
    const clicks = await page.evaluate(() => window.__clicks);
    assert.deepEqual(clicks, ['fill-button']);
  } finally {
    await context.close();
  }
});

test('17. Real CWS Simplify Shadow DOM: clicking Autofill nav tab reveals #fill-button and both are clicked in sequence', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="first_name" type="text" /></form>
      <div class="simplify-jobs-shadow-root"></div>
      <script>
        window.__clicks = [];
        const mainHost = document.querySelector('.simplify-jobs-shadow-root');
        const sr = mainHost.attachShadow({ mode: 'open' });
        sr.innerHTML = \`
          <div id="tabs">
            <button id="nav-autofill">Autofill</button>
            <button id="nav-score">Resume Score</button>
          </div>
          <div id="panel"></div>
        \`;
        sr.getElementById('nav-autofill').addEventListener('click', () => {
          window.__clicks.push('nav-autofill');
          setTimeout(() => {
            const panel = sr.getElementById('panel');
            panel.innerHTML = '<button id="fill-button" aria-label="Autofill this page">Autofill This Page</button>';
            sr.getElementById('fill-button').addEventListener('click', () => {
              window.__clicks.push('fill-button');
              document.getElementById('first_name').value = 'Asha';
            });
          }, 40);
        });
      </script>
    `);

    const res = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 30, settleTimeoutMs: 800 });
    assert.equal(res.triggered, true);
    assert.equal(res.filledFieldCount, 1);
    const clicks = await page.evaluate(() => window.__clicks);
    assert.deepEqual(clicks, ['nav-autofill', 'fill-button']);
  } finally {
    await context.close();
  }
});


test('18. Collapsed Simplify sidebar (#simplify-icon) expands to reveal #fill-button and fills form', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="first_name" type="text" /></form>
      <div class="simplify-jobs-shadow-root"></div>
      <script>
        window.__clicks = [];
        const mainHost = document.querySelector('.simplify-jobs-shadow-root');
        const sr = mainHost.attachShadow({ mode: 'open' });
        sr.innerHTML = \`
          <button id="toggle-btn" aria-label="Open Simplify">
            <span id="simplify-icon">S</span>
          </button>
          <div id="panel"></div>
        \`;
        sr.getElementById('toggle-btn').addEventListener('click', () => {
          window.__clicks.push('toggle-btn');
          setTimeout(() => {
            const panel = sr.getElementById('panel');
            panel.innerHTML = '<button id="fill-button" aria-label="Autofill this page">Autofill This Page</button>';
            sr.getElementById('fill-button').addEventListener('click', () => {
              window.__clicks.push('fill-button');
              document.getElementById('first_name').value = 'Asha';
            });
          }, 40);
        });
      </script>
    `);

    const res = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 30, settleTimeoutMs: 800 });
    assert.equal(res.triggered, true);
    assert.equal(res.filledFieldCount, 1);
    const clicks = await page.evaluate(() => window.__clicks);
    assert.deepEqual(clicks, ['toggle-btn', 'fill-button']);
  } finally {
    await context.close();
  }
});


test('19. Collapsed Simplify sidebar NEVER clicks <a> links or forbidden buttons (Close/Collapse/Settings/Report/Generate with AI)', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="first_name" type="text" /></form>
      <div class="simplify-jobs-shadow-root"></div>
      <script>
        window.__clicks = [];
        const mainHost = document.querySelector('.simplify-jobs-shadow-root');
        const sr = mainHost.attachShadow({ mode: 'open' });
        sr.innerHTML = \`
          <a href="#navigated" id="simplify-link">Simplify</a>
          <button id="close-btn" aria-label="Close">Close</button>
          <button id="collapse-btn" aria-label="Collapse">Collapse</button>
          <button id="settings-btn" aria-label="Settings">Settings</button>
          <button id="report-btn" aria-label="Report">Report</button>
          <button id="ai-btn" aria-label="Generate with AI">Generate with AI</button>
        \`;
        for (const el of sr.querySelectorAll('a, button')) {
          el.addEventListener('click', () => window.__clicks.push(el.id));
        }
      </script>
    `);

    const res = await runCooperativeSimplifyAutofill(page, { mode: 'auto', quietWindowMs: 30, settleTimeoutMs: 300 });
    assert.equal(res.triggered, false);
    const clicks = await page.evaluate(() => window.__clicks);
    assert.deepEqual(clicks, []);
  } finally {
    await context.close();
  }
});

test('20. Shadow DOM internal mount on <html> without light-DOM mutation is caught in mode=prefer', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="first_name" type="text" /></form>
      <script>
        const host = document.createElement('div');
        host.className = 'simplify-jobs-shadow-root';
        document.documentElement.appendChild(host);
        const sr = host.attachShadow({ mode: 'open' });
        setTimeout(() => {
          const btn = document.createElement('button');
          btn.id = 'fill-button';
          btn.textContent = 'Autofill This Page';
          btn.addEventListener('click', () => {
            document.querySelector('#first_name').value = 'Ada';
          });
          sr.appendChild(btn);
        }, 250);
      </script>
    `);

    const res = await runCooperativeSimplifyAutofill(page, {
      mode: 'prefer',
      preferWaitMs: 1500,
      quietWindowMs: 30,
      settleTimeoutMs: 400,
    });
    assert.equal(res.detected, true);
    assert.equal(res.triggered, true);
    assert.equal(await page.locator('#first_name').inputValue(), 'Ada');
  } finally {
    await context.close();
  }
});

test('21. Prefer mode clicks #profile-retry-button once to recover and reveal #fill-button', async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`
      <form><input id="first_name" type="text" /></form>
      <div id="simplify-jobs-shadow-root"></div>
      <script>
        window.__clicks = [];
        const host = document.getElementById('simplify-jobs-shadow-root');
        const sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML = '<button id="profile-retry-button" aria-label="Retry loading profile">Retry</button>';
        sr.getElementById('profile-retry-button').addEventListener('click', () => {
          window.__clicks.push('profile-retry-button');
          setTimeout(() => {
            sr.innerHTML = '<button id="fill-button" aria-label="Autofill this page">Autofill This Page</button>';
            sr.getElementById('fill-button').addEventListener('click', () => {
              window.__clicks.push('fill-button');
              document.getElementById('first_name').value = 'Ada';
            });
          }, 250);
        });
      </script>
    `);

    const res = await runCooperativeSimplifyAutofill(page, {
      mode: 'prefer',
      preferWaitMs: 1500,
      quietWindowMs: 30,
      settleTimeoutMs: 400,
    });
    const clicks = await page.evaluate(() => window.__clicks);
    assert.equal(res.detected, true);
    assert.equal(res.triggered, true);
    assert.deepEqual(clicks, ['profile-retry-button', 'fill-button']);
    assert.equal(await page.locator('#first_name').inputValue(), 'Ada');
  } finally {
    await context.close();
  }
});
