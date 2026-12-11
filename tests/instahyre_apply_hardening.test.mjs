import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireTestBrowser, closeHttpServerFast } from './_shared_browser.mjs';
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';
import { run as runInstahyre } from '../autoapply/pilot_adapters/instahyre.mjs';

const noopCapture = async (page, stage) => ({ stage, url: page.url(), synthetic: true });

function makeFixtureEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'instahyre-hardening-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic instahyre resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');
  const batchId = 'batch-instahyre-hardening';
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    candidate_facts: { city: 'Pune', experience_years: 9 },
    playwright_attempts: [],
    playwright_batch: { id: batchId, limits: { instahyre: 5 }, deferred: [] },
    shared_profile_resumes: {
      instahyre: { resume_sha256: resumeSha256, uploaded_at: new Date().toISOString() },
    },
  }, null, 2));
  return { ledgerPath, resumePath, resumeSha256, batchId };
}

async function setupInstahyreRoute(t, handler) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/candidate/profile/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body><p>Asha Test</p><p>asha.test@example.invalid</p><a href="/logout">SIGN OUT</a>
        <input type="file" accept=".pdf" id="cv" />
        <div id="toast" style="display:none">Resume uploaded successfully</div>
        <script>document.getElementById('cv').addEventListener('change', () => { document.getElementById('toast').style.display = 'block'; });</script>
      </body></html>`);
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
    if (reqUrl.hostname === 'www.instahyre.com' || reqUrl.hostname === 'instahyre.com') {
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

test('Instahyre direct /job-<id>-... matches "Company - Role" against <h1>Role</h1> and submits cleanly', async t => {
  const env = makeFixtureEnv(t);
  let applied = false;
  const ctx = await setupInstahyreRoute(t, (url, _req, res) => {
    if (url.pathname === '/candidate/opportunities/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Opportunities</h1></body></html>');
      return;
    }
    if (url.pathname === '/api/apply') {
      applied = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname.startsWith('/job-900101-')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body>
        <h1>Staff SDET</h1>
        ${applied
          ? '<button type="button" disabled>Applied</button><p>Application submitted</p>'
          : '<button type="button" onclick="fetch(\'/api/apply\').then(() => location.reload())">Apply</button>'}
      </body></html>`);
      return;
    }
    res.writeHead(404); res.end('Not found');
  });

  const res = await runInstahyre({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre',
      execute: true,
      batchId: env.batchId,
      jobUrl: 'https://www.instahyre.com/job-900101-staff-sdet-at-acme-corp/',
      expectedTitle: 'Acme Corp - Staff SDET',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(applied, true);
});

test('Instahyre direct page fails closed when <h1> is completely unrelated', async t => {
  const env = makeFixtureEnv(t);
  const ctx = await setupInstahyreRoute(t, (url, _req, res) => {
    if (url.pathname === '/candidate/opportunities/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Opportunities</h1></body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body><h1>Marketing Intern</h1><button type="button">Apply</button></body></html>');
  });

  await assert.rejects(
    runInstahyre({
      context: ctx,
      ledgerPath: env.ledgerPath,
      capture: noopCapture,
      benchmark: new PilotBenchmark(),
      command: {
        site: 'instahyre',
        execute: true,
        batchId: env.batchId,
        jobUrl: 'https://www.instahyre.com/job-900102-staff-sdet-at-acme-corp/',
        expectedTitle: 'Acme Corp - Staff SDET',
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
      },
    }),
    /heading|mismatch|timeout/i,
  );
});

test('Instahyre SPA View opening modern .job-details-drawer (without .modal.in) applies cleanly', async t => {
  const env = makeFixtureEnv(t);
  let applied = false;
  const ctx = await setupInstahyreRoute(t, (url, _req, res) => {
    if (url.pathname === '/api/apply-spa') {
      applied = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname.startsWith('/job-900103-')) {
      // Public job page without Apply button -> triggers SPA fallback
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Senior QA Automation</h1><p>Sign in on opportunities feed to apply</p></body></html>');
      return;
    }
    if (url.pathname === '/candidate/opportunities/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body>
        <div class="employer-block">
          <div class="company-name">Acme Corp - Senior QA Automation</div>
          <ul id="job-skills-900103"><li>Playwright</li></ul>
          <button type="button" class="btn-interested" id="employer-profile-opportunity" onclick="openDrawer()">View »</button>
        </div>
        <div id="drawer" class="job-details-drawer" style="display:none;padding:12px;">
          <h2>Senior QA Automation</h2>
          <button id="drawer-apply" type="button" onclick="doApply()">Apply</button>
        </div>
        <script>
          function openDrawer() { document.getElementById('drawer').style.display = 'block'; }
          async function doApply() {
            await fetch('/api/apply-spa');
            document.getElementById('drawer-apply').outerHTML = '<button disabled>Applied</button><p>Application submitted</p>';
          }
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(404); res.end('Not found');
  });

  const res = await runInstahyre({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre',
      execute: true,
      batchId: env.batchId,
      jobUrl: 'https://www.instahyre.com/job-900103-senior-qa-automation-at-acme-corp/',
      expectedTitle: 'Acme Corp - Senior QA Automation',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(res.status, 'submitted');
  assert.equal(applied, true);
});
