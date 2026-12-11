import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { run as runInstahyre } from '../autoapply/pilot_adapters/instahyre.mjs';

const noopCapture = async () => null;

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), 'instahyre-hardening-'));
}

function makeLedgerAndResume(dir, limits = { instahyre: 5 }) {
  const ledgerPath = join(dir, 'pilot_ledger.json');
  const resumePath = join(dir, 'synthetic_resume.pdf');
  writeFileSync(resumePath, '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
  writeFileSync(ledgerPath, JSON.stringify({
    playwright_batch: { id: 'batch-instahyre-hardening', limits, deferred: [] },
    jobs: {},
  }));
  return { ledgerPath, resumePath, batchId: 'batch-instahyre-hardening' };
}

async function withLoopbackServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'www.instahyre.com' || url.hostname === 'instahyre.com') {
        const target = `${baseUrl}${url.pathname}${url.search}`;
        const res = await fetch(target, {
          method: route.request().method(),
          headers: route.request().headers(),
        });
        const body = await res.text();
        await route.fulfill({
          status: res.status,
          contentType: res.headers.get('content-type') || 'text/html',
          body,
        });
        return;
      }
      await route.abort();
    });
    await fn({ context, baseUrl });
  } finally {
    await browser.close();
    server.close();
  }
}

test('direct /job-<id>-... page matches "Company - Role" against <h1>Role</h1> and submits cleanly', async () => {
  const dir = makeTmpDir();
  try {
    const { ledgerPath, batchId } = makeLedgerAndResume(dir);
    let applied = false;
    await withLoopbackServer((req, res) => {
      if (req.url === '/api/apply') {
        applied = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <h1>Staff SDET</h1>
        ${applied
          ? '<button type="button" disabled>Applied</button><p>Application submitted</p>'
          : '<button type="button" onclick="fetch(\'/api/apply\').then(() => location.reload())">Apply</button>'}
      </body></html>`);
    }, async ({ context }) => {
      const result = await runInstahyre({
        context,
        ledgerPath,
        capture: noopCapture,
        command: {
          site: 'instahyre',
          execute: true,
          batchId,
          jobUrl: 'https://www.instahyre.com/job-900101-staff-sdet-at-acme-corp/',
          expectedTitle: 'Acme Corp - Staff SDET',
        },
      });
      assert.equal(result.status, 'submitted');
      assert.equal(applied, true);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('direct /job-<id>-... page fails closed when <h1> is completely unrelated', async () => {
  const dir = makeTmpDir();
  try {
    const { ledgerPath, batchId } = makeLedgerAndResume(dir);
    await withLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <h1>Marketing Intern</h1>
        <button type="button">Apply</button>
      </body></html>`);
    }, async ({ context }) => {
      await assert.rejects(
        () => runInstahyre({
          context,
          ledgerPath,
          capture: noopCapture,
          command: {
            site: 'instahyre',
            execute: true,
            batchId,
            jobUrl: 'https://www.instahyre.com/job-900102-staff-sdet-at-acme-corp/',
            expectedTitle: 'Acme Corp - Staff SDET',
          },
        }),
        /Expected heading "Acme Corp - Staff SDET" not found/
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SPA opportunities flow opens modern .modal-content/.job-details-drawer without .modal.in/.modal.show and submits cleanly', async () => {
  const dir = makeTmpDir();
  try {
    const { ledgerPath, batchId } = makeLedgerAndResume(dir);
    let applied = false;
    await withLoopbackServer((req, res) => {
      if (req.url === '/api/spa-apply') {
        applied = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (req.url.startsWith('/candidate/opportunities')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><html><body>
          <div class="employer-block">
            <ul id="job-skills-900103"><li>Playwright</li></ul>
            <button id="employer-profile-opportunity" class="btn-interested" onclick="document.getElementById('drawer').style.display='block'">View »</button>
          </div>
          <div id="drawer" class="modal-content job-details-drawer" style="display:none">
            <h2>Staff SDET</h2>
            <button type="button" id="drawer-apply" onclick="fetch('/api/spa-apply').then(() => { this.textContent = 'Applied'; })">Apply</button>
          </div>
        </body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><body><h1>Staff SDET</h1></body></html>');
    }, async ({ context }) => {
      const result = await runInstahyre({
        context,
        ledgerPath,
        capture: noopCapture,
        command: {
          site: 'instahyre',
          execute: true,
          useSpaOpportunities: true,
          batchId,
          jobUrl: 'https://www.instahyre.com/job-900103-staff-sdet-at-acme-corp/',
          expectedTitle: 'Acme Corp - Staff SDET',
        },
      });
      assert.equal(result.status, 'submitted');
      assert.equal(applied, true);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SPA opportunities flow handles View navigation to /job-<id>-... and submits cleanly', async () => {
  const dir = makeTmpDir();
  try {
    const { ledgerPath, batchId } = makeLedgerAndResume(dir);
    let applied = false;
    await withLoopbackServer((req, res) => {
      if (req.url === '/api/nav-apply') {
        applied = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (req.url.startsWith('/candidate/opportunities')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><html><body>
          <div class="employer-block">
            <ul id="job-skills-900104"><li>Node.js</li></ul>
            <button class="btn-interested" onclick="location.href='https://www.instahyre.com/job-900104-staff-sdet-at-acme-corp/'">View »</button>
          </div>
        </body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <h1>Staff SDET</h1>
        ${applied
          ? '<button type="button" disabled>Applied</button><p>Application submitted</p>'
          : '<button type="button" onclick="fetch(\'/api/nav-apply\').then(() => location.reload())">Apply</button>'}
      </body></html>`);
    }, async ({ context }) => {
      const result = await runInstahyre({
        context,
        ledgerPath,
        capture: noopCapture,
        command: {
          site: 'instahyre',
          execute: true,
          useSpaOpportunities: true,
          batchId,
          jobUrl: 'https://www.instahyre.com/job-900104-staff-sdet-at-acme-corp/',
          expectedTitle: 'Acme Corp - Staff SDET',
        },
      });
      assert.equal(result.status, 'submitted');
      assert.equal(applied, true);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
