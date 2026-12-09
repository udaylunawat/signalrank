import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import {
  SIMPLIFY_EXTENSION_ID,
  browserOptions,
  detectInstalledSimplifyExtension,
} from '../autoapply/browser_config.mjs';
import {
  inspectSimplifyTargets,
  isHostAllowedByRules,
  normalizeAllowedHostRule,
  probeSimplifyExtension,
} from '../autoapply/cdp_bridge.mjs';
import { upsertOpenRouterMapping, upsertSavedFormAnswer } from '../autoapply/pilot_guard.mjs';
import { computeFactKeysHash } from '../autoapply/openrouter_cache.mjs';
import {
  buildAtsFacts,
  fillAtsFieldsSimplifyFirst,
  runExternalPortalAutofill,
} from '../autoapply/pilot_adapters/_ats_engine.mjs';
import { run as runGreenhouse } from '../autoapply/pilot_adapters/greenhouse.mjs';
import { run as runLever } from '../autoapply/pilot_adapters/lever.mjs';
import { run as runAshby } from '../autoapply/pilot_adapters/ashby.mjs';
import { run as runWorkday } from '../autoapply/pilot_adapters/workday.mjs';
import { fillVerifiedSimplifyFirst } from '../autoapply/generic_autofill.mjs';
import {
  buildFieldMatchKeys,
  detectSimplifyCopilot,
  isFieldValidlyFilledBySimplify,
  runSimplifyFirstPass,
  toPublicSimplifyReport,
} from '../autoapply/simplify_copilot.mjs';

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'simplify-first-ats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'asha-synthetic.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic simplify-first test resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');

  const ledger = {
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    candidate_facts: {
      first_name: 'Asha',
      last_name: 'Test',
      phone: '+91-9000000009',
      city: 'Bengaluru',
      current_company: 'SyntheticCorp',
      linkedin_url: 'https://www.linkedin.com/in/asha-test',
      github_url: 'https://github.com/asha-test',
      work_authorization: 'Authorized to work in India',
      requires_sponsorship: 'No',
      experience_years: 8,
      notice_days: 30,
      current_ctc_lpa: 28,
      expected_ctc_lpa: 36,
      eeo_default_decline: false,
    },
    saved_form_answers: [],
    openrouter_fact_map_cache: [],
    playwright_attempts: [],
    playwright_batch: {
      id: 'batch-simplify-1',
      limits: {
        greenhouse: 5,
        lever: 5,
        ashby: 5,
        workday: 5,
      },
      deferred: [],
    },
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, resumePath, resumeSha256, batchId: ledger.playwright_batch.id, ledger };
}

describe('Simplify Copilot & ATS pure-logic unit tests', () => {
  test('buildFieldMatchKeys & isFieldValidlyFilledBySimplify enforce validity and reject empty/invalid/bad-email', () => {
    const keys = buildFieldMatchKeys({ type: 'text', idAttr: 'first_name', nameAttr: 'first_name', label: 'First Name *' });
    assert.ok(keys.includes('id:text:first_name'));
    assert.ok(keys.includes('name:text:first_name'));
    assert.ok(keys.includes('label:text:first name'));

    const pass = {
      filledFieldKeys: new Set(['id:text:first_name', 'id:text:email', 'id:text:phone']),
    };
    assert.equal(
      isFieldValidlyFilledBySimplify({ type: 'text', inputType: 'text', idAttr: 'first_name', label: 'First Name', currentValue: 'Asha', isInvalid: false }, pass),
      true,
    );
    // Empty value -> AutoApply must fill
    assert.equal(
      isFieldValidlyFilledBySimplify({ type: 'text', inputType: 'text', idAttr: 'first_name', label: 'First Name', currentValue: '', isInvalid: false }, pass),
      false,
    );
    // aria-invalid="true" -> AutoApply must repair
    assert.equal(
      isFieldValidlyFilledBySimplify({ type: 'text', inputType: 'tel', idAttr: 'phone', label: 'Phone', currentValue: 'bad', isInvalid: true }, pass),
      false,
    );
    // Malformed email -> AutoApply must repair
    assert.equal(
      isFieldValidlyFilledBySimplify({ type: 'text', inputType: 'email', idAttr: 'email', label: 'Email', currentValue: 'not-an-email', isInvalid: false }, pass),
      false,
    );
    // Valid email -> Simplify value preserved
    assert.equal(
      isFieldValidlyFilledBySimplify({ type: 'text', inputType: 'email', idAttr: 'email', label: 'Email', currentValue: 'asha@example.invalid', isInvalid: false }, pass),
      true,
    );
  });

  test('toPublicSimplifyReport produces strictly JSON-safe PII-free output', () => {
    const disabled = toPublicSimplifyReport(null);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.status, 'disabled');
    assert.equal(disabled.filledCount, 0);

    const pub = toPublicSimplifyReport({
      enabled: true,
      detected: true,
      triggered: true,
      settled: true,
      status: 'partial_fill',
      location: 'shadow_dom',
      filledCount: 2,
      filledFieldLabels: ['First Name', 'Email'],
      filledFieldKeys: new Set(['id:text:first_name']),
      resumeFilledBySimplify: false,
      remainingCount: 1,
      totalFields: 3,
      elapsedMs: 142.6,
    });
    assert.equal('filledFieldKeys' in pub, false);
    assert.equal(pub.elapsedMs, 143);
    assert.deepEqual(pub.filledFieldLabels, ['First Name', 'Email']);
  });

  test('runSimplifyFirstPass handles disabled, absent, passive overlay, and mock launcher+settle+diff cleanly', async () => {
    // 1. Disabled short-circuits without touching page
    const noopPage = { evaluate: () => assert.fail('must not evaluate when disabled') };
    const dis = await runSimplifyFirstPass(noopPage, { enabled: false });
    assert.equal(dis.status, 'disabled');
    assert.equal(dis.triggered, false);

    // 2. Absent widget returns fast with zero sleep
    const absentPage = {
      frames: () => [],
      evaluate: async () => ({ detected: false, hasAutofillButton: false, hasLauncher: false, location: null, triggerLabel: null, hasSimplifyIframe: false }),
    };
    const absent = await runSimplifyFirstPass(absentPage);
    assert.equal(absent.status, 'not_detected');
    assert.equal(absent.detected, false);

    // 3. Passive overlay (no autofill button, no launcher) returns no_autofill_trigger without clicking
    const passivePage = {
      frames: () => [],
      evaluate: async () => ({ detected: true, hasAutofillButton: false, hasLauncher: false, location: 'light_dom', triggerLabel: null, hasSimplifyIframe: false }),
    };
    const passive = await runSimplifyFirstPass(passivePage);
    assert.equal(passive.status, 'no_autofill_trigger');
    assert.equal(passive.detected, true);
    assert.equal(passive.triggered, false);

    // 4. Active shadow_dom widget: pre-snapshot -> click -> settle -> post-snapshot diff (excludes invalid field!)
    let stage = 'initial';
    let probeCalls = 0;
    const mockPage = {
      frames: () => [],
      waitForTimeout: async () => {},
      evaluate: async (fn, arg) => {
        const src = String(fn);
        if (src.includes('hasSimplifyIframe')) {
          return { detected: true, hasAutofillButton: true, hasLauncher: false, location: 'shadow_dom', triggerLabel: 'Autofill this page', hasSimplifyIframe: false };
        }
        if (src.includes('__autoapplySimplifyMonitor') && src.includes('MutationObserver')) {
          return null;
        }
        if (src.includes('__autoapplySimplifyMonitor') && src.includes('cleanup')) {
          return null;
        }
        if (arg?.actionKind === 'autofill') {
          stage = 'filled';
          return true;
        }
        if (src.includes('isDone') && src.includes('isBusy')) {
          probeCalls += 1;
          return {
            digest: stage === 'filled' ? 'after_hash' : 'before_hash',
            events: stage === 'filled' ? 2 : 0,
            isBusy: false,
            isDone: stage === 'filled' && probeCalls >= 2,
          };
        }
        if (src.includes('resumeHasFile')) {
          if (stage === 'initial') {
            return {
              totalFields: 3,
              filledCount: 0,
              resumeHasFile: false,
              fields: [
                { fieldKey: 'id:text:first_name', type: 'text', label: 'First Name', idAttr: 'first_name', nameAttr: 'first_name', filled: false, valid: false, valueHash: '', fileCount: 0, markedBySimplify: false },
                { fieldKey: 'id:text:email', type: 'text', label: 'Email', idAttr: 'email', nameAttr: 'email', filled: false, valid: false, valueHash: '', fileCount: 0, markedBySimplify: false },
                { fieldKey: 'id:text:city', type: 'text', label: 'City', idAttr: 'city', nameAttr: 'city', filled: false, valid: false, valueHash: '', fileCount: 0, markedBySimplify: false },
              ],
            };
          }
          return {
            totalFields: 3,
            filledCount: 1,
            resumeHasFile: false,
            fields: [
              { fieldKey: 'id:text:first_name', type: 'text', label: 'First Name', idAttr: 'first_name', nameAttr: 'first_name', filled: true, valid: true, valueHash: 'h1', fileCount: 0, markedBySimplify: false },
              // Invalid email filled by Simplify -> MUST NOT be counted as validly filled!
              { fieldKey: 'id:text:email', type: 'text', label: 'Email', idAttr: 'email', nameAttr: 'email', filled: true, valid: false, valueHash: 'h_bad', fileCount: 0, markedBySimplify: false },
              { fieldKey: 'id:text:city', type: 'text', label: 'City', idAttr: 'city', nameAttr: 'city', filled: false, valid: false, valueHash: '', fileCount: 0, markedBySimplify: false },
            ],
          };
        }
        return null;
      },
    };
    const res = await runSimplifyFirstPass(mockPage, { settleQuietMs: 60, pollIntervalMs: 20, timeoutMs: 1000 });
    assert.equal(res.detected, true);
    assert.equal(res.triggered, true);
    assert.equal(res.settled, true);
    assert.equal(res.location, 'shadow_dom');
    assert.equal(res.status, 'partial_fill');
    assert.equal(res.filledCount, 1);
    assert.deepEqual(res.filledFieldLabels, ['First Name']);
    assert.equal(res.filledFieldKeys.has('id:text:first_name'), true);
    assert.equal(res.filledFieldKeys.has('id:text:email'), false);
  });

  test('fillAtsFieldsSimplifyFirst skips Simplify-filled fields and fills ONLY residual fields (Tier 0 + OpenRouter cache)', async t => {
    const env = makeEnv(t);
    const { atsFacts, openRouterRegistry } = buildAtsFacts(env.ledger);
    upsertSavedFormAnswer(env.ledgerPath, {
      question: 'Preferred engineering track',
      answer: 'Distributed Systems',
      site: 'greenhouse',
      controlType: 'text',
    });
    upsertOpenRouterMapping(env.ledgerPath, {
      question: 'Primary metropolitan hub',
      controlType: 'text',
      factId: 'city',
      factKeysHash: computeFactKeysHash(openRouterRegistry),
      site: 'greenhouse',
      purpose: 'facts',
    });
    const refreshedLedger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));

    let clickedSimplify = false;
    const writtenByAutoApply = [];
    const mockPage = {
      url: () => 'https://boards.greenhouse.io/simco/jobs/1',
      frames: () => [],
      waitForTimeout: async () => {},
      evaluate: async (fn, arg) => {
        const src = String(fn);
        if (src.includes('hasSimplifyIframe')) {
          return { detected: true, hasAutofillButton: true, hasLauncher: false, location: 'light_dom', triggerLabel: 'Autofill', hasSimplifyIframe: false };
        }
        if (arg?.actionKind === 'autofill') {
          clickedSimplify = true;
          return true;
        }
        if (src.includes('isDone') && src.includes('isBusy')) {
          return { digest: clickedSimplify ? 'd2' : 'd1', events: clickedSimplify ? 1 : 0, isBusy: false, isDone: clickedSimplify };
        }
        if (src.includes('resumeHasFile')) {
          return {
            totalFields: 4,
            filledCount: clickedSimplify ? 1 : 0,
            resumeHasFile: false,
            fields: [
              { fieldKey: 'id:text:first_name', type: 'text', label: 'First Name', idAttr: 'first_name', nameAttr: 'first_name', filled: clickedSimplify, valid: clickedSimplify, valueHash: clickedSimplify ? 's1' : '', fileCount: 0, markedBySimplify: false },
              { fieldKey: 'id:text:email', type: 'text', label: 'Email', idAttr: 'email', nameAttr: 'email', filled: false, valid: false, valueHash: '', fileCount: 0, markedBySimplify: false },
              { fieldKey: 'id:text:track', type: 'text', label: 'Preferred engineering track', idAttr: 'track', nameAttr: 'track', filled: false, valid: false, valueHash: '', fileCount: 0, markedBySimplify: false },
              { fieldKey: 'id:text:hub', type: 'text', label: 'Primary metropolitan hub', idAttr: 'hub', nameAttr: 'hub', filled: false, valid: false, valueHash: '', fileCount: 0, markedBySimplify: false },
            ],
          };
        }
        if (src.includes('data-autoapply-field')) {
          return [
            { fieldId: 'f_1', type: 'text', inputType: 'text', label: 'First Name', rawLabel: 'First Name *', required: true, nameAttr: 'first_name', idAttr: 'first_name', options: [], currentValue: 'AshaSimplify', isInvalid: false },
            { fieldId: 'f_2', type: 'text', inputType: 'email', label: 'Email', rawLabel: 'Email *', required: true, nameAttr: 'email', idAttr: 'email', options: [], currentValue: '', isInvalid: false },
            { fieldId: 'f_3', type: 'text', inputType: 'text', label: 'Preferred engineering track', rawLabel: 'Preferred engineering track *', required: true, nameAttr: 'track', idAttr: 'track', options: [], currentValue: '', isInvalid: false },
            { fieldId: 'f_4', type: 'text', inputType: 'text', label: 'Primary metropolitan hub', rawLabel: 'Primary metropolitan hub *', required: true, nameAttr: 'hub', idAttr: 'hub', options: [], currentValue: '', isInvalid: false },
          ];
        }
        return null;
      },
    };

    const out = await fillAtsFieldsSimplifyFirst({
      page: mockPage,
      site: 'greenhouse',
      ledger: refreshedLedger,
      ledgerPath: env.ledgerPath,
      atsFacts,
      openRouterRegistry,
      command: { jobUrl: 'https://boards.greenhouse.io/simco/jobs/1', simplifySettleMs: 60 },
      fillControl: async (_page, field, value) => {
        writtenByAutoApply.push({ label: field.label, value });
        return value;
      },
    });

    assert.equal(out.simplifyReport.filledCount, 1);
    assert.deepEqual(out.simplifyReport.filledFieldLabels, ['First Name']);
    assert.equal(out.autoapplyReport.filledCount, 3);
    assert.equal(out.autoapplyReport.residualCount, 3);
    // First Name MUST NOT be written by AutoApply
    assert.equal(writtenByAutoApply.some(w => w.label === 'First Name'), false);
    assert.deepEqual(writtenByAutoApply, [
      { label: 'Email', value: 'asha.test@example.invalid' },
      { label: 'Preferred engineering track', value: 'Distributed Systems' },
      { label: 'Primary metropolitan hub', value: 'Bengaluru' },
    ]);
  });

  test('runExternalPortalAutofill enforces URL protocol & credential guards', async t => {
    const env = makeEnv(t);
    await assert.rejects(
      () => runExternalPortalAutofill({ context: {}, ledgerPath: env.ledgerPath, command: { jobUrl: 'http://evil.example.com/job' } }),
      /Unsupported external portal protocol/,
    );
    await assert.rejects(
      () => runExternalPortalAutofill({ context: {}, ledgerPath: env.ledgerPath, command: { jobUrl: 'https://user:pass@careers.acme.com/job' } }),
      /Credential-bearing URLs/,
    );
  });

  test('CDP wildcard rules, Simplify extension target inspection, and local profile detection work without sockets', async () => {
    const rules = new Set([normalizeAllowedHostRule('*.myworkdayjobs.com'), normalizeAllowedHostRule('Boards.Greenhouse.io')]);
    assert.equal(isHostAllowedByRules('acme.wd5.myworkdayjobs.com', rules), true);
    assert.equal(isHostAllowedByRules('myworkdayjobs.com', rules), true);
    assert.equal(isHostAllowedByRules('evilmyworkdayjobs.com', rules), false);
    assert.equal(isHostAllowedByRules('boards.greenhouse.io', rules), true);
    assert.throws(() => normalizeAllowedHostRule('https://evil.com'), /Invalid allowed host rule/);
    assert.throws(() => normalizeAllowedHostRule('*'), /Invalid allowed host rule/);

    const simTargets = inspectSimplifyTargets([
      { type: 'page', url: 'https://boards.greenhouse.io/a/jobs/1', title: 'Job' },
      { type: 'service_worker', url: `chrome-extension://${SIMPLIFY_EXTENSION_ID}/sw.js`, title: 'Simplify Copilot' },
    ]);
    assert.equal(simTargets.installed, true);
    assert.equal(simTargets.extensionId, SIMPLIFY_EXTENSION_ID);
    assert.deepEqual(simTargets.targetTypes, ['service_worker']);

    const local = detectInstalledSimplifyExtension({
      platform: 'darwin',
      env: {},
      homeDir: '/Users/synthetic',
      pathExists: p => p.endsWith('Google/Chrome') || p.includes(`Extensions/${SIMPLIFY_EXTENSION_ID}`),
      listDir: () => ['1.9.0', '2.3.1'],
    });
    assert.equal(local.installed, true);
    assert.equal(local.version, '2.3.1');

    const opts = browserOptions({
      platform: 'linux',
      headless: false,
      env: {},
      pathExists: p => p === '/opt/ext',
      extensionPaths: ['/opt/ext'],
    });
    assert.deepEqual(opts.args, ['--disable-extensions-except=/opt/ext', '--load-extension=/opt/ext']);

    await assert.rejects(
      () => probeSimplifyExtension({ cdpUrl: 'ws://remote.example.com:9222/devtools/browser', pathExists: () => false }),
      /loopback/,
    );
  });
});

describe('Simplify-first Playwright 127.0.0.1 loopback integration tests', () => {
  let sharedBrowser;
  before(async () => {
    sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
  });
  after(async () => {
    if (sharedBrowser) await sharedBrowser.close();
  });

async function startLoopback(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const host = req.headers['x-portal-host'] || '127.0.0.1';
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

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    async attachRoute(context, hosts) {
      await context.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
          return route.continue();
        }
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
    },
  };
}

test('Greenhouse + Simplify Shadow DOM partial fill: Simplify runs first, AutoApply fills ONLY remaining fields, zero overwrites, PII-free telemetry', async t => {
  const env = makeEnv(t);
  upsertSavedFormAnswer(env.ledgerPath, {
    question: 'What is your preferred engineering track?',
    answer: 'Platform Reliability',
    site: 'greenhouse',
    controlType: 'text',
  });

  let submittedPayload = null;
  const loopback = await startLoopback(t, (url, req, rawBody) => {
    if (req.method === 'POST' && url.pathname.endsWith('/submit')) {
      submittedPayload = rawBody;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Senior Platform Engineer</h1>
        <simplify-copilot id="simplify-copilot-root"></simplify-copilot>
        <form id="application_form">
          <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
          <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <label for="linkedin">LinkedIn Profile *</label><input id="linkedin" name="linkedin" required />
          <label for="spons">Will you require visa sponsorship? *</label>
          <select id="spons" name="spons" required>
            <option value="">Select</option>
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </select>
          <label for="track">What is your preferred engineering track? *</label>
          <input id="track" name="track" required />
          <input id="resume" type="file" name="resume" />
          <button id="submit_app" type="submit">Submit Application</button>
        </form>
        <div id="application_confirmation" style="display:none">Thank you for applying!</div>
        <script>
          // Mount Simplify Copilot widget inside an open Shadow DOM
          const host = document.getElementById('simplify-copilot-root');
          const shadow = host.attachShadow({ mode: 'open' });
          shadow.innerHTML = \`
            <div data-simplify-status="idle" id="sim-panel">
              <button type="button" id="sim-btn" data-simplify-autofill="true">Autofill this page</button>
            </div>
          \`;
          shadow.getElementById('sim-btn').addEventListener('click', () => {
            const panel = shadow.getElementById('sim-panel');
            panel.setAttribute('data-simplify-status', 'filling');
            // Staggered async fill simulating Simplify extension filling core identity fields ONLY
            setTimeout(() => {
              const fn = document.getElementById('first_name');
              fn.value = 'AshaSimplify';
              fn.dispatchEvent(new Event('input', { bubbles: true }));
            }, 25);
            setTimeout(() => {
              const ln = document.getElementById('last_name');
              ln.value = 'TestSimplify';
              ln.dispatchEvent(new Event('input', { bubbles: true }));
              const em = document.getElementById('email');
              em.value = 'asha.simplify@example.invalid';
              em.dispatchEvent(new Event('input', { bubbles: true }));
              panel.setAttribute('data-simplify-status', 'done');
            }, 60);
          });

          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/simco/jobs/9001/submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                first_name: document.getElementById('first_name').value,
                last_name: document.getElementById('last_name').value,
                email: document.getElementById('email').value,
                linkedin: document.getElementById('linkedin').value,
                spons: document.getElementById('spons').value,
                track: document.getElementById('track').value,
                resume: document.getElementById('resume').files[0]?.name || '',
              }),
            });
            document.getElementById('application_confirmation').style.display = 'block';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await loopback.attachRoute(context, ['boards.greenhouse.io']);

  const res = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/simco/jobs/9001',
      expectedTitle: 'Senior Platform Engineer',
      execute: true,
      atsMode: 'submit',
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });

  assert.equal(res.status, 'submitted');
  assert.equal(res.simplify.detected, true);
  assert.equal(res.simplify.triggered, true);
  assert.equal(res.simplify.settled, true);
  assert.equal(res.simplify.location, 'shadow_dom');
  assert.equal(res.simplify.status, 'partial_fill');
  assert.equal(res.simplify.filledCount, 3);
  assert.equal(res.autoapply.filledCount, 3);
  assert.equal(res.autoapply.residualCount, 3);

  // Verify Simplify's valid values were NEVER overwritten by AutoApply
  const parsed = JSON.parse(submittedPayload);
  assert.equal(parsed.first_name, 'AshaSimplify');
  assert.equal(parsed.last_name, 'TestSimplify');
  assert.equal(parsed.email, 'asha.simplify@example.invalid');
  // Verify AutoApply filled ONLY the residual fields
  assert.equal(parsed.linkedin, 'https://www.linkedin.com/in/asha-test');
  assert.equal(parsed.spons, 'no');
  assert.equal(parsed.track, 'Platform Reliability');
  assert.equal(parsed.resume, 'asha-synthetic.pdf');

  // Verify telemetry is strictly PII-free
  const serializedTelemetry = JSON.stringify(res.simplify);
  assert.equal(serializedTelemetry.includes('AshaSimplify'), false);
  assert.equal(serializedTelemetry.includes('asha.simplify@example.invalid'), false);
  assert.equal(serializedTelemetry.includes('9000000009'), false);
});

test('Ashby + collapsed Simplify floating launcher expands and performs full fill (including toggle button) with zero AutoApply overwrites', async t => {
  const env = makeEnv(t);
  let submittedPayload = null;

  const loopback = await startLoopback(t, (url, req, rawBody) => {
    if (req.method === 'POST' && url.pathname.endsWith('/submit')) {
      submittedPayload = rawBody;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Staff QA Engineer</h1>
        <div id="simplify-widget" class="simplify-widget">
          <button type="button" id="sim-launcher" data-simplify-toggle="true" aria-label="Open Simplify Copilot">Simplify</button>
          <div id="sim-drawer" style="display:none">
            <button type="button" id="sim-autofill">Autofill this page</button>
          </div>
        </div>
        <div class="ashby-application-form-container">
          <form>
            <div class="ashby-application-form-field-entry">
              <label class="ashby-application-form-question-title" for="sys_name">Name *</label>
              <input id="sys_name" name="_systemfield_name" required />
            </div>
            <div class="ashby-application-form-field-entry">
              <label class="ashby-application-form-question-title" for="sys_email">Email *</label>
              <input id="sys_email" type="email" name="_systemfield_email" required />
            </div>
            <div class="ashby-application-form-field-entry" id="auth_toggle">
              <span class="ashby-application-form-question-title">Are you legally authorized to work? *</span>
              <button type="button" id="btn_yes" aria-pressed="false">Yes</button>
              <button type="button" id="btn_no" aria-pressed="false">No</button>
            </div>
            <input type="file" name="_systemfield_resume" id="sys_resume" />
            <button type="submit" class="ashby-application-form-submit-button">Submit Application</button>
          </form>
        </div>
        <div data-testid="application-confirmation" style="display:none">Application submitted</div>
        <script>
          document.getElementById('sim-launcher').addEventListener('click', () => {
            document.getElementById('sim-drawer').style.display = 'block';
          });
          document.getElementById('sim-autofill').addEventListener('click', () => {
            document.getElementById('sys_name').value = 'Asha Simplify Full';
            document.getElementById('sys_email').value = 'asha.full@example.invalid';
            document.getElementById('btn_yes').setAttribute('aria-pressed', 'true');
            document.getElementById('btn_yes').classList.add('selected');
          });
          document.querySelector('form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/ashco/11111111-2222-3333-4444-555555555555/submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                name: document.getElementById('sys_name').value,
                email: document.getElementById('sys_email').value,
                authorized: document.getElementById('btn_yes').getAttribute('aria-pressed') === 'true' ? 'Yes' : 'No',
                resume: document.getElementById('sys_resume').files[0]?.name || '',
              }),
            });
            document.querySelector('[data-testid="application-confirmation"]').style.display = 'block';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await loopback.attachRoute(context, ['jobs.ashbyhq.com']);

  const res = await runAshby({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'ashby',
      jobUrl: 'https://jobs.ashbyhq.com/ashco/11111111-2222-3333-4444-555555555555',
      expectedTitle: 'Staff QA Engineer',
      execute: true,
      atsMode: 'submit',
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });

  assert.equal(res.status, 'submitted');
  assert.equal(res.simplify.detected, true);
  assert.equal(res.simplify.triggered, true);
  assert.equal(res.simplify.status, 'filled');
  assert.equal(res.simplify.filledCount, 3);
  assert.equal(res.autoapply.filledCount, 0);

  const parsed = JSON.parse(submittedPayload);
  assert.equal(parsed.name, 'Asha Simplify Full');
  assert.equal(parsed.email, 'asha.full@example.invalid');
  assert.equal(parsed.authorized, 'Yes');
  assert.equal(parsed.resume, 'asha-synthetic.pdf');
});

test('Simplify invalid field repair + disabled mode (--no-simplify) + absent extension fast fallback', async t => {
  const env = makeEnv(t);
  let submittedPayload = null;

  const loopback = await startLoopback(t, (url, req, rawBody) => {
    if (req.method === 'POST' && url.pathname.endsWith('/submit')) {
      submittedPayload = rawBody;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    if (url.pathname.includes('/9002')) {
      return {
        body: `<!doctype html><html><body>
          <h1>Backend Engineer</h1>
          <div id="simplify-copilot-panel"><button type="button" data-simplify-autofill="true">Autofill this page</button></div>
          <form id="application_form">
            <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
            <label for="email">Email *</label><input id="email" type="email" name="email" required />
            <label for="phone">Phone *</label><input id="phone" type="tel" name="phone" required />
            <input id="resume" type="file" name="resume" />
            <button id="submit_app" type="submit">Submit</button>
          </form>
          <div id="application_confirmation" style="display:none">Thank you for applying</div>
          <script>
            document.querySelector('[data-simplify-autofill]').addEventListener('click', () => {
              document.getElementById('first_name').value = 'AshaValid';
              // Malformed email + aria-invalid phone -> AutoApply MUST repair both!
              document.getElementById('email').value = 'not-a-valid-email';
              const ph = document.getElementById('phone');
              ph.value = 'bad';
              ph.setAttribute('aria-invalid', 'true');
            });
            document.getElementById('phone').addEventListener('input', e => {
              if (String(e.target.value || '').replace(/\D/g, '').length >= 8) {
                e.target.removeAttribute('aria-invalid');
              }
            });
            document.getElementById('application_form').addEventListener('submit', async e => {
              e.preventDefault();
              await fetch('/simco/jobs/9002/submit', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  first_name: document.getElementById('first_name').value,
                  email: document.getElementById('email').value,
                  phone: document.getElementById('phone').value,
                }),
              });
              document.getElementById('application_confirmation').style.display = 'block';
            });
          </script>
        </body></html>`,
      };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Backend Engineer</h1>
        <form id="application_form">
          <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <input id="resume" type="file" name="resume" />
          <button id="submit_app" type="submit">Submit</button>
        </form>
        <div id="application_confirmation" style="display:none">Thank you for applying</div>
        <script>
          document.getElementById('application_form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/simco/jobs/9003/submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                first_name: document.getElementById('first_name').value,
                email: document.getElementById('email').value,
              }),
            });
            document.getElementById('application_confirmation').style.display = 'block';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await loopback.attachRoute(context, ['boards.greenhouse.io']);

  // 1. Invalid Simplify fields are automatically repaired by AutoApply while valid ones are preserved
  const resRepair = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/simco/jobs/9002',
      expectedTitle: 'Backend Engineer',
      execute: true,
      atsMode: 'submit',
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(resRepair.status, 'submitted');
  assert.equal(resRepair.simplify.filledCount, 1);
  assert.equal(resRepair.autoapply.filledCount, 2);
  const repairedPayload = JSON.parse(submittedPayload);
  assert.equal(repairedPayload.first_name, 'AshaValid');
  assert.equal(repairedPayload.email, 'asha.test@example.invalid');
  assert.equal(repairedPayload.phone, '+91-9000000009');

  // 2. Absent extension falls back fast to 100% AutoApply
  const resAbsent = await runGreenhouse({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/simco/jobs/9003',
      expectedTitle: 'Backend Engineer',
      execute: true,
      atsMode: 'submit',
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(resAbsent.status, 'submitted');
  assert.equal(resAbsent.simplify.detected, false);
  assert.equal(resAbsent.simplify.status, 'not_detected');
  assert.equal(resAbsent.autoapply.filledCount, 2);
  assert.ok(resAbsent.simplify.elapsedMs < 300, `Expected fast absent detection, got ${resAbsent.simplify.elapsedMs}ms`);

  // 3. simplifyFirst: false skips Simplify completely even when widget is present
  const page = await context.newPage();
  t.after(() => page.close());
  await page.goto('https://boards.greenhouse.io/simco/jobs/9002');
  const disabledPass = await runSimplifyFirstPass(page, { enabled: false });
  assert.equal(disabledPass.status, 'disabled');
  assert.equal(disabledPass.triggered, false);
});

test('Lever + Simplify iframe widget: fills inside iframe, AutoApply completes residual fields', async t => {
  const env = makeEnv(t);
  let submittedPayload = null;

  const loopback = await startLoopback(t, (url, req, rawBody) => {
    if (req.method === 'POST' && url.pathname.endsWith('/submit')) {
      submittedPayload = rawBody;
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    }
    if (url.pathname.endsWith('/thanks')) {
      return { body: '<h1>Thank you for applying</h1>' };
    }
    if (url.pathname === '/simplify-iframe') {
      return {
        body: `<!doctype html><html><body>
          <button type="button" id="iframe-sim-btn">Autofill this page</button>
          <script>
            document.getElementById('iframe-sim-btn').addEventListener('click', () => {
              window.parent.postMessage({ type: 'SIMPLIFY_AUTOFILL' }, '*');
            });
          </script>
        </body></html>`,
      };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>Principal SDET</h1>
        <iframe id="simplify-sidebar-frame" title="Simplify Copilot" src="/simplify-iframe" style="width:200px;height:80px"></iframe>
        <form class="application-form">
          <label for="resume">Resume *</label><input id="resume" type="file" name="resume" />
          <label for="name">Full Name *</label><input id="name" name="name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <label for="org">Current Company *</label><input id="org" name="org" required />
          <button id="btn-submit" type="submit">Submit application</button>
        </form>
        <script>
          window.addEventListener('message', e => {
            if (e.data && e.data.type === 'SIMPLIFY_AUTOFILL') {
              document.getElementById('name').value = 'Asha Iframe';
              document.getElementById('email').value = 'asha.iframe@example.invalid';
            }
          });
          document.querySelector('form').addEventListener('submit', async e => {
            e.preventDefault();
            await fetch('/levco/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                name: document.getElementById('name').value,
                email: document.getElementById('email').value,
                org: document.getElementById('org').value,
              }),
            });
            location.href = '/levco/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/thanks';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await loopback.attachRoute(context, ['jobs.lever.co']);

  const res = await runLever({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'lever',
      jobUrl: 'https://jobs.lever.co/levco/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/apply',
      expectedTitle: 'Principal SDET',
      execute: true,
      atsMode: 'submit',
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });

  assert.equal(res.status, 'submitted');
  assert.equal(res.simplify.location, 'iframe');
  assert.equal(res.simplify.filledCount, 2);
  assert.equal(res.autoapply.filledCount, 1);
  const parsed = JSON.parse(submittedPayload);
  assert.equal(parsed.name, 'Asha Iframe');
  assert.equal(parsed.email, 'asha.iframe@example.invalid');
  assert.equal(parsed.org, 'SyntheticCorp');
});

test('Multi-step Workday wizard re-invokes Simplify Copilot FIRST on EACH step, AutoApply finishes residual fields, draft mode pauses with zero POST', async t => {
  const env = makeEnv(t);
  let postCount = 0;

  const loopback = await startLoopback(t, (url, req) => {
    if (req.method === 'POST') postCount += 1;
    return {
      body: `<!doctype html><html><body>
        <h1>Staff Automation Engineer</h1>
        <div id="simplify-copilot-bar" class="simplify-widget">
          <button type="button" id="sim-step-fill" data-simplify-autofill="true">Autofill this page</button>
        </div>
        <main id="wizard">
          <section id="step1">
            <h2>Step 1: Resume</h2>
            <input data-automation-id="file-upload-input-ref" id="wd_resume" type="file" />
            <button data-automation-id="bottom-navigation-next-button" type="button" onclick="goStep(2)">Save and Continue</button>
          </section>
          <section id="step2" style="display:none">
            <h2>Step 2: My Information</h2>
            <label for="fn">First Name *</label><input id="fn" required />
            <label for="ln">Last Name *</label><input id="ln" required />
            <label for="city">City *</label><input id="city" required />
            <label for="src">How did you hear about us? *</label>
            <select id="src" required><option value="">Select</option><option value="jb">Job Board</option></select>
            <button data-automation-id="bottom-navigation-next-button" type="button" onclick="goStep(3)">Save and Continue</button>
          </section>
          <section id="step3" style="display:none">
            <h2>Step 3: Experience & Questions</h2>
            <label for="li">LinkedIn URL *</label><input id="li" required />
            <label for="spons">Will you require visa sponsorship? *</label>
            <select id="spons" required><option value="">Select</option><option value="yes">Yes</option><option value="no">No</option></select>
            <button data-automation-id="bottom-navigation-next-button" type="button" onclick="goStep(4)">Save and Continue</button>
          </section>
          <section id="step4" style="display:none">
            <h2>Step 4: Review</h2>
            <button data-automation-id="bottom-navigation-next-button" type="button" onclick="submitWd()">Submit</button>
          </section>
        </main>
        <script>
          let activeStep = 1;
          window.__simplifyClicks = 0;
          function goStep(n) {
            activeStep = n;
            for (let i = 1; i <= 4; i++) document.getElementById('step' + i).style.display = (i === n ? 'block' : 'none');
          }
          document.getElementById('sim-step-fill').addEventListener('click', () => {
            window.__simplifyClicks += 1;
            if (activeStep === 2) {
              document.getElementById('fn').value = 'AshaWdSimplify';
              document.getElementById('ln').value = 'TestWdSimplify';
            } else if (activeStep === 3) {
              document.getElementById('li').value = 'https://www.linkedin.com/in/asha-simplify-wd';
            }
          });
          async function submitWd() {
            await fetch('/en-US/Careers/job/Bengaluru/Staff-Auto_R202/submit', { method: 'POST', body: '{}' });
          }
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await loopback.attachRoute(context, ['acme.wd5.myworkdayjobs.com']);
  const page = await context.newPage();
  t.after(() => page.close());

  let reviewHandover = null;
  const res = await runWorkday({
    context,
    page,
    ledgerPath: env.ledgerPath,
    command: {
      site: 'workday',
      jobUrl: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Staff-Auto_R202',
      expectedTitle: 'Staff Automation Engineer',
      execute: true,
      atsMode: 'draft',
      batchId: env.batchId,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
    requestHandover: async req => {
      reviewHandover = req;
      return { action: 'abort', abort: true };
    },
  });

  assert.equal(res.status, 'draft_aborted');
  assert.equal(res.submitted, false);
  assert.equal(postCount, 0);
  assert.equal(reviewHandover.kind, 'review_before_submit');
  assert.equal(res.simplify.detected, true);
  assert.equal(res.simplify.triggered, true);
  assert.equal(res.simplify.filledCount, 3); // fn, ln on step 2 + li on step 3
  assert.equal(res.autoapply.filledCount, 3); // city, src on step 2 + spons on step 3
  assert.ok(Array.isArray(res.simplify.steps) && res.simplify.steps.length === 2);

  // Verify Simplify was invoked on each step with form fields (Steps 2 & 3) and values preserved
  const domState = await page.evaluate(() => ({
    clicks: window.__simplifyClicks,
    fn: document.getElementById('fn').value,
    ln: document.getElementById('ln').value,
    city: document.getElementById('city').value,
    src: document.getElementById('src').value,
    li: document.getElementById('li').value,
    spons: document.getElementById('spons').value,
  }));
  assert.equal(domState.clicks, 2, `Expected Simplify re-invoked on steps 2 & 3, got ${domState.clicks}`);
  assert.equal(domState.fn, 'AshaWdSimplify');
  assert.equal(domState.ln, 'TestWdSimplify');
  assert.equal(domState.city, 'Bengaluru');
  assert.equal(domState.src, 'jb');
  assert.equal(domState.li, 'https://www.linkedin.com/in/asha-simplify-wd');
  assert.equal(domState.spons, 'no');
});

test('runExternalPortalAutofill: Tier-2 ATS (iCIMS) + generic company portal (Naukri redirect useCurrentPage) pre-fill with Simplify-first, NEVER auto-submit', async t => {
  const env = makeEnv(t);
  let postCount = 0;

  const loopback = await startLoopback(t, (url, req) => {
    if (req.method === 'POST') postCount += 1;
    return {
      body: `<!doctype html><html><body>
        <h1>Lead Distributed Systems Engineer</h1>
        <div id="simplify-copilot-overlay" data-simplify="true">
          <button type="button" data-simplify-autofill="true">Autofill this page</button>
        </div>
        <form method="POST" action="/apply/submit">
          <label for="full_name">Full Name *</label><input id="full_name" name="full_name" required />
          <label for="email">Email *</label><input id="email" type="email" name="email" required />
          <label for="city">Current City *</label><input id="city" name="city" required />
          <label for="mystery">Custom Employer Security Phrase *</label><input id="mystery" name="mystery" required />
          <input type="file" id="resume" name="resume" />
          <button type="submit" id="submitBtn">Submit Application</button>
        </form>
        <script>
          document.querySelector('[data-simplify-autofill]').addEventListener('click', () => {
            document.getElementById('full_name').value = 'Asha Simplify External';
            document.getElementById('email').value = 'asha.ext@example.invalid';
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await loopback.attachRoute(context, ['careers-acme.icims.com', 'careers.genericcorp.test']);

  // 1. Tier-2 iCIMS portal even if caller passes atsMode: 'submit' -> MUST stay draft/assisted-only with ZERO submit!
  const icimsRes = await runExternalPortalAutofill({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      jobUrl: 'https://careers-acme.icims.com/jobs/4455/lead-distributed-systems-engineer/job',
      expectedTitle: 'Lead Distributed Systems Engineer',
      sourceSite: 'naukri',
      sourceKey: 'naukri:998877665544',
      execute: true,
      atsMode: 'submit', // must be ignored/forced to draft!
    },
  });

  assert.equal(icimsRes.status, 'draft_ready_for_review');
  assert.equal(icimsRes.ats, 'icims');
  assert.equal(icimsRes.tier, 2);
  assert.equal(icimsRes.ats_mode, 'draft');
  assert.equal(icimsRes.autonomous_submit_allowed, false);
  assert.equal(icimsRes.submitted, false);
  assert.equal(postCount, 0);
  assert.equal(icimsRes.simplify.filledCount, 2); // full_name, email
  assert.equal(icimsRes.autoapply.filledCount, 1); // city
  assert.deepEqual(icimsRes.autoapply.unknownQuestions, ['Custom Employer Security Phrase']);
  assert.equal(icimsRes.unresolved_required.length, 1);

  const ledgerAfterIcims = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(ledgerAfterIcims.playwright_attempts.length, 0);
  assert.ok(ledgerAfterIcims.assisted_ats_queue.some(
    q => q.key === 'naukri:998877665544' && q.ats === 'icims' && q.status === 'manual_apply_recommended' && /prefilled/.test(q.reason),
  ));

  // 2. Generic external company portal already open in a popup tab (useCurrentPage: true)
  const popupPage = await context.newPage();
  t.after(() => popupPage.close());
  await popupPage.goto('https://careers.genericcorp.test/roles/lead-distributed-systems');

  const genericRes = await runExternalPortalAutofill({
    context,
    page: popupPage,
    ledgerPath: env.ledgerPath,
    command: {
      jobUrl: 'https://careers.genericcorp.test/roles/lead-distributed-systems',
      expectedTitle: 'Lead Distributed Systems Engineer',
      sourceSite: 'naukri',
      sourceKey: 'naukri:112233445566',
      useCurrentPage: true,
      execute: true,
    },
  });

  assert.equal(genericRes.status, 'draft_ready_for_review');
  assert.equal(genericRes.ats, 'company_portal');
  assert.equal(genericRes.autonomous_submit_allowed, false);
  assert.equal(genericRes.submitted, false);
  assert.equal(postCount, 0);
  assert.equal(await popupPage.inputValue('#full_name'), 'Asha Simplify External');
  assert.equal(await popupPage.inputValue('#city'), 'Bengaluru');
});

test('generic_autofill fillVerifiedSimplifyFirst preserves Simplify fields and fills residual on 127.0.0.1 loopback', async t => {
  const loopback = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <div id="simplify-copilot-root">
        <button type="button" data-simplify-autofill="true">Autofill this page</button>
      </div>
      <form>
        <label for="full_name">Full name</label><input id="full_name" name="full_name" />
        <label for="city">Current city</label><input id="city" name="city" />
        <label for="notice">Notice period</label>
        <select id="notice" name="notice">
          <option value="">Select</option>
          <option value="30">30 days</option>
          <option value="60">60 days</option>
        </select>
      </form>
      <script>
        document.querySelector('[data-simplify-autofill]').addEventListener('click', () => {
          document.getElementById('full_name').value = 'Asha Generic Simplify';
        });
      </script>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(`${loopback.origin}/generic-form`);

  const detected = await detectSimplifyCopilot(page);
  assert.equal(detected.detected, true);
  assert.equal(detected.hasAutofillButton, true);

  const res = await fillVerifiedSimplifyFirst(page, {
    name: 'Asha Test',
    city: 'Bengaluru',
    notice_days: 30,
  });

  assert.equal(res.simplify.filledCount, 1);
  assert.equal(res.autoapply.filledCount, 2);
  assert.equal(res.final_actions, 0);
  assert.equal(await page.inputValue('#full_name'), 'Asha Generic Simplify');
  assert.equal(await page.inputValue('#city'), 'Bengaluru');
  assert.equal(await page.locator('#notice option:checked').innerText(), '30 days');

  // Verify pure unit helpers
  const keys = buildFieldMatchKeys({ type: 'text', idAttr: 'first_name', nameAttr: 'first_name', label: 'First Name *' });
  assert.ok(keys.includes('id:text:first_name'));
  const pub = toPublicSimplifyReport(null);
  assert.equal(pub.enabled, false);
  assert.equal(pub.status, 'disabled');
});
});
