import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { shouldUseV2Engine, executeUnifiedTarget } from '../autoapply/autonomous_pilot.mjs';
import { openAutoApplyStore } from '../autoapply/store.mjs';

function startLoopbackServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(res => server.close(() => res())),
      });
    });
  });
}

function createTempLedger() {
  const dir = mkdtempSync(join(tmpdir(), 'autoapply-v2-parity-'));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      phone: '555-0100',
      location: 'London',
    },
    playwright_batch: { id: 'batch-v2-parity' },
    saved_form_answers: [],
    attempts: [],
  }, null, 2));
  return { dir, ledgerPath };
}

test('shouldUseV2Engine resolves legacy default, --engine=v2, and --v2-sites', () => {
  assert.equal(shouldUseV2Engine('greenhouse', {}), false);
  assert.equal(shouldUseV2Engine('greenhouse', { engine: 'legacy' }), false);
  assert.equal(shouldUseV2Engine('greenhouse', { engine: 'v2' }), true);
  assert.equal(shouldUseV2Engine('hirist', { engine: 'legacy', v2Sites: ['hirist', 'greenhouse'] }), true);
  assert.equal(shouldUseV2Engine('greenhouse', { engine: 'legacy', v2Sites: ['hirist', 'greenhouse'] }), true);
  assert.equal(shouldUseV2Engine('naukri', { engine: 'legacy', v2Sites: ['hirist', 'greenhouse'] }), false);
});

test('v2 strangler loopback parity: greenhouse draft & execute, company_portal draft-only, hirist drift demotion', async (t) => {
  let browser = null;
  try {
    const { acquireTestBrowser } = await import('./_shared_browser.mjs');
    browser = await acquireTestBrowser();
  } catch {
    browser = null;
  }
  if (!browser) {
    t.skip('Playwright browser unavailable in this worktree');
    return;
  }

  const { dir, ledgerPath } = createTempLedger();
  const store = openAutoApplyStore(':memory:');
  store.advanceBatch({
    id: 'batch-v2-parity',
    limits: { greenhouse: 5, hirist: 5, company_portal: 5 },
    deferred: [],
    authorization: 'Loopback v2 parity test',
  });
  const { baseUrl, close } = await startLoopbackServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    if (url.pathname === '/greenhouse') {
      res.end(`
        <!doctype html>
        <html>
          <body>
            <h1>Staff Engineer</h1>
            <form id="gh-form" onsubmit="event.preventDefault(); document.body.innerHTML='<h1>Application submitted</h1><p>Thank you for applying</p>';">
              <label for="name">Full Name</label>
              <input id="name" name="name" type="text" value="Ada Lovelace" />
              <label for="email">Email</label>
              <input id="email" name="email" type="email" value="" />
              <button type="submit">Submit Application</button>
            </form>
          </body>
        </html>
      `);
      return;
    }

    if (url.pathname === '/company-portal') {
      res.end(`
        <!doctype html>
        <html>
          <body>
            <h1>Platform Engineer</h1>
            <form id="cp-form" onsubmit="event.preventDefault(); document.body.innerHTML='<h1>Application submitted</h1>';">
              <label for="cp-email">Email</label>
              <input id="cp-email" name="email" type="email" value="" />
              <button type="submit">Submit Application</button>
            </form>
          </body>
        </html>
      `);
      return;
    }

    if (url.pathname === '/hirist') {
      res.end(`
        <!doctype html>
        <html>
          <body>
            <nav><a href="/applied-jobs">Applied Jobs</a></nav>
            <h1>Backend Engineer</h1>
            <form id="hirist-form">
              <label for="h-email">Email</label>
              <input id="h-email" name="email" type="email" value="" />
            </form>
          </body>
        </html>
      `);
      return;
    }

    res.statusCode = 404;
    res.end('Not Found');
  });

  const context = await browser.newContext();
  try {
    // 1a. Tier-1 ATS (greenhouse) in draft mode -> 0 claims, Simplify skips prefilled, AutoApply fills residual
    const ghDraft = await executeUnifiedTarget({
      context,
      ledgerPath,
      command: {
        engine: 'v2',
        site: 'greenhouse',
        jobUrl: `${baseUrl}/greenhouse`,
        expectedTitle: 'Staff Engineer',
        sourceKey: 'greenhouse:draft-1',
        execute: false,
        allowLoopback: true,
        store,
      },
    });
    assert.equal(ghDraft.engine, 'v2');
    assert.equal(ghDraft.site, 'greenhouse');
    assert.equal(ghDraft.claimed, false);
    assert.ok(ghDraft.simplify.filledCount >= 1, 'Simplify-first should count prefilled field');
    assert.ok(ghDraft.autoapply.filledCount >= 1, 'AutoApply should fill residual email field');
    assert.equal(store.getAttempt('greenhouse:draft-1'), null);

    // 1b. Tier-1 ATS (greenhouse) in execute mode -> claimAttempt -> submit -> submitted in SQLite
    const ghExec = await executeUnifiedTarget({
      context,
      ledgerPath,
      command: {
        engine: 'v2',
        site: 'greenhouse',
        jobUrl: `${baseUrl}/greenhouse`,
        expectedTitle: 'Staff Engineer',
        sourceKey: 'greenhouse:exec-1',
        execute: true,
        batchId: 'batch-v2-parity',
        allowLoopback: true,
        store,
      },
    });
    assert.equal(ghExec.engine, 'v2');
    assert.equal(ghExec.claimed, true);
    assert.equal(ghExec.status, 'submitted');
    const ghAttempt = store.getAttempt('greenhouse:exec-1');
    assert.equal(ghAttempt?.status, 'submitted');

    // 2. Generic company_portal strictly refuses autonomous submit even when execute: true
    const cpExec = await executeUnifiedTarget({
      context,
      ledgerPath,
      command: {
        engine: 'v2',
        site: 'company_portal',
        jobUrl: `${baseUrl}/company-portal`,
        expectedTitle: 'Platform Engineer',
        sourceKey: 'company_portal:exec-1',
        execute: true,
        batchId: 'batch-v2-parity',
        allowLoopback: true,
        store,
      },
    });
    assert.equal(cpExec.engine, 'v2');
    assert.equal(cpExec.autonomous_submit_allowed, false);
    assert.notEqual(cpExec.status, 'submitted');

    // 3. Indian portal (hirist) with drifted submit control -> Type 1 -> Type 2 demotion + demoted: 1 event
    const hiristExec = await executeUnifiedTarget({
      context,
      ledgerPath,
      command: {
        engine: 'v2',
        site: 'hirist',
        jobUrl: `${baseUrl}/hirist`,
        expectedTitle: 'Backend Engineer',
        sourceKey: 'hirist:drift-1',
        execute: true,
        batchId: 'batch-v2-parity',
        allowLoopback: true,
        store,
      },
    });
    assert.equal(hiristExec.engine, 'v2');
    assert.equal(hiristExec.demoted, true);
    const hiristPlaybook = store.getPlaybook('hirist');
    assert.equal(hiristPlaybook?.tier, 2);
    const economics = store.getCrystallizationEconomics();
    assert.ok((economics.demotionCount ?? 0) >= 1, 'Expected at least 1 demotion event in SQLite');
  } finally {
    await context.close().catch(() => null);
    await browser.close().catch(() => null);
    await close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
