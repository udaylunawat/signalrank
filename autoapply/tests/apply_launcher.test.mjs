import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  acquireExecutorLock,
  formatApplyHelp,
  openLoopbackInBrowser,
  parseApplyArgs,
  releaseExecutorLock,
  runOneCommandApply,
  runPreflightChecks,
  stageResumeAndEnsureLedger,
} from '../autoapply/apply_launcher.mjs';
import { assertPrivateFilePermissions } from '../autoapply/file_permissions.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { privateProfile } from '../autoapply/session_browser.mjs';

let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
after(async () => {
  if (sharedBrowser) await sharedBrowser.close();
});

function writeSyntheticPdf(dir, name = 'resume.pdf', content = '%PDF-1.4\nsynthetic autoapply test resume\n') {
  const filePath = join(dir, name);
  const bytes = Buffer.from(content);
  writeFileSync(filePath, bytes);
  return {
    path: filePath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes,
  };
}

test('parseApplyArgs parses Windows and POSIX paths, safe defaults, opt-outs, and rejects invalid combos', () => {
  const helpParsed = parseApplyArgs(['--help'], {}, { rootDir: '/workspace/autoapply' });
  assert.equal(helpParsed.help, true);
  assert.match(formatApplyHelp(), /node apply\.mjs --resume/);

  const winParsed = parseApplyArgs(
    ['--resume', 'C:\\Users\\alex\\Documents\\resume.pdf'],
    {},
    { rootDir: '/workspace/autoapply' },
  );
  assert.equal(winParsed.resumePath, 'C:\\Users\\alex\\Documents\\resume.pdf');
  assert.equal(winParsed.execute, false);
  assert.deepEqual(winParsed.sites, ['naukri', 'hirist', 'cutshort']);
  assert.equal(winParsed.perSiteLimit, 5);
  assert.equal(winParsed.limit, 15);
  assert.equal(winParsed.directOnly, true);
  assert.equal(winParsed.maxAgeHours, 24);
  assert.equal(winParsed.requireExactTimestamp, true);
  assert.equal(winParsed.port, 4317);
  assert.equal(winParsed.openBrowser, true);
  assert.equal(winParsed.pilotDir, resolve('/workspace/autoapply', 'private', 'pilot'));
  assert.equal(winParsed.profileDir, resolve('/workspace/autoapply', 'private', 'browser-profile'));

  const custom = parseApplyArgs([
    '--resume=/tmp/cv.pdf',
    '--execute',
    '--sites', 'naukri,instahyre',
    '--per-site-limit', '3',
    '--allow-external-redirects',
    '--max-age-hours', '0',
    '--query', 'senior sdet',
    '--location', 'bengaluru',
    '--low-memory',
    '--attach=auto',
    '--no-open',
    '--port', '4400',
  ], {}, { rootDir: '/workspace/autoapply' });
  assert.equal(custom.execute, true);
  assert.deepEqual(custom.sites, ['naukri', 'instahyre']);
  assert.equal(custom.perSiteLimit, 3);
  assert.equal(custom.limit, 6);
  assert.equal(custom.directOnly, false);
  assert.equal(custom.maxAgeHours, null);
  assert.equal(custom.requireExactTimestamp, false);
  assert.equal(custom.query, 'senior sdet');
  assert.equal(custom.location, 'bengaluru');
  assert.equal(custom.lowMemory, true);
  assert.equal(custom.attach, 'auto');
  assert.equal(custom.openBrowser, false);
  assert.equal(custom.port, 4400);

  assert.throws(() => parseApplyArgs([], {}), /Missing required --resume/);
  assert.throws(
    () => parseApplyArgs(['--resume', 'cv.pdf', '--dry-run', '--execute'], {}),
    /Choose either --dry-run or --execute/,
  );
  assert.throws(
    () => parseApplyArgs(['--resume', 'cv.pdf', '--sites', 'unknownportal'], {}),
    /Unsupported site/,
  );
});

test('runPreflightChecks validates Node >=26, Playwright resolution, and PDF magic header + SHA-256', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'apply-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdf = writeSyntheticPdf(dir, 'valid.pdf');
  const fakePdf = join(dir, 'not-pdf.pdf');
  writeFileSync(fakePdf, 'plain text not a pdf');
  const txtFile = join(dir, 'resume.txt');
  writeFileSync(txtFile, '%PDF-1.4 wrong extension');

  // Static source check: apply_launcher.mjs has zero static Playwright imports
  const launcherSrc = readFileSync(resolve('autoapply/apply_launcher.mjs'), 'utf8');
  assert.doesNotMatch(launcherSrc, /^\s*import\s+.*from\s+['"](?:playwright|\.\/browser_runtime\.mjs|\.\/session_browser\.mjs|\.\/cdp_bridge\.mjs|\.\/autonomous_pilot\.mjs)['"]/m);

  assert.throws(
    () => runPreflightChecks({ resumePath: pdf.path, nodeVersion: '22.14.0', resolvePlaywright: () => 'ok' }),
    /Node\.js >= 26 is required/,
  );
  assert.throws(
    () => runPreflightChecks({
      resumePath: pdf.path,
      nodeVersion: '26.14.0',
      resolvePlaywright: () => { throw new Error('ERR_MODULE_NOT_FOUND'); },
    }),
    /cd autoapply && npm ci/,
  );
  assert.throws(
    () => runPreflightChecks({ resumePath: fakePdf, nodeVersion: '26.14.0', resolvePlaywright: () => 'ok' }),
    /missing %PDF- header/,
  );
  assert.throws(
    () => runPreflightChecks({ resumePath: txtFile, nodeVersion: '26.14.0', resolvePlaywright: () => 'ok' }),
    /local \.pdf file/,
  );

  const ok = runPreflightChecks({ resumePath: pdf.path, nodeVersion: '26.14.0', resolvePlaywright: () => 'ok' });
  assert.equal(ok.ok, true);
  assert.equal(ok.resumeSha256, pdf.sha256);
  assert.equal(ok.resumeBytes, pdf.bytes.length);
});

test('acquireExecutorLock blocks live PID collisions, recovers stale locks, and releases safely', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'apply-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const lock1 = acquireExecutorLock(dir, { pid: 42001, probePid: (p) => p === 42001 });
  assert.ok(existsSync(lock1.lockPath));
  assertPrivateFilePermissions(lock1.lockPath);

  // Live PID blocks second executor
  assert.throws(
    () => acquireExecutorLock(dir, { pid: 42002, probePid: (p) => p === 42001 }),
    /Another AutoApply executor is already running \(PID 42001\)/,
  );

  // Non-owning PID cannot release lock
  assert.equal(releaseExecutorLock({ lockPath: lock1.lockPath, pid: 99999 }), false);
  assert.ok(existsSync(lock1.lockPath));

  // Stale PID (probePid returns false) is recovered cleanly
  const lock2 = acquireExecutorLock(dir, { pid: 42003, probePid: () => false });
  assert.equal(lock2.pid, 42003);
  assert.equal(JSON.parse(readFileSync(lock2.lockPath, 'utf8')).pid, 42003);

  // Owner releases cleanly
  assert.equal(releaseExecutorLock(lock2), true);
  assert.equal(existsSync(lock2.lockPath), false);
});

test('stageResumeAndEnsureLedger preserves existing history, bootstraps new skeleton, supports --profile-import, and advances batch on execute', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'apply-stage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pdf = writeSyntheticPdf(root, 'candidate-cv.pdf');

  // Create a sibling historical pilot dir to verify non-intrusive hint without auto-switching
  const legacyPilot = join(root, 'private', 'pilot-2026-12-03');
  mkdirSync(legacyPilot, { recursive: true });
  writeFileSync(join(legacyPilot, 'pilot-ledger.json'), JSON.stringify({ candidate: 'Legacy User', email: 'legacy@example.invalid' }));

  // 1. Brand-new default pilot dir -> skeleton + hint + needsProfileSetup
  const defaultPilot = join(root, 'private', 'pilot');
  const fresh = stageResumeAndEnsureLedger({
    pilotDir: defaultPilot,
    resumePath: pdf.path,
    rootDir: root,
  });
  assert.equal(fresh.created, true);
  assert.equal(fresh.needsProfileSetup, true);
  assert.equal(fresh.existingLedgerHint, join(legacyPilot, 'pilot-ledger.json'));
  assert.ok(existsSync(fresh.stagedResumePath));
  assertPrivateFilePermissions(fresh.stagedResumePath);
  assertPrivateFilePermissions(fresh.ledgerPath);

  // 2. Existing ledger with history + --profile-import + execute: true preserves all history & advances batch
  const existingPilot = join(root, 'private', 'existing-pilot');
  mkdirSync(existingPilot, { recursive: true });
  const existingLedgerPath = join(existingPilot, 'pilot-ledger.json');
  writeFileSync(existingLedgerPath, JSON.stringify({
    candidate: 'Alex Example',
    email: 'alex.example@example.invalid',
    candidate_facts: { city: 'Bengaluru', notice_days: 30 },
    saved_form_answers: [{ id: 'qa-1', question: 'Expected CTC?', values: ['30 LPA'] }],
    playwright_attempts: [{ id: 'att-hist-1', batch_id: 'old-b1', site: 'naukri', key: 'naukri:123456789012', status: 'submitted' }],
    reconciliations: [{ attempt_id: 'att-old', key: 'hirist:100', status_observed: 'submitted_observed' }],
    playwright_batch: { id: 'old-b1', limits: { naukri: 1 }, deferred: ['instahyre'], authorization: 'prior' },
  }, null, 2));

  const importFile = join(root, 'export.json');
  writeFileSync(importFile, JSON.stringify({
    schema_version: 1,
    candidate_facts: { current_ctc_lpa: 24, expected_ctc_lpa: 32 },
  }));

  const updated = stageResumeAndEnsureLedger({
    pilotDir: existingPilot,
    resumePath: pdf.path,
    profileImportPath: importFile,
    sites: ['naukri', 'hirist'],
    perSiteLimit: 4,
    execute: true,
    rootDir: root,
  });
  assert.equal(updated.created, false);
  assert.equal(updated.needsProfileSetup, false);
  assert.equal(updated.batchAdvanced, true);

  const ledgerAfter = JSON.parse(readFileSync(existingLedgerPath, 'utf8'));
  assert.equal(ledgerAfter.playwright_attempts.length, 1);
  assert.equal(ledgerAfter.reconciliations.length, 1);
  assert.equal(ledgerAfter.saved_form_answers.length, 1);
  assert.equal(ledgerAfter.candidate_facts.city, 'Bengaluru');
  assert.equal(ledgerAfter.candidate_facts.expected_ctc_lpa, 32);
  assert.equal(ledgerAfter.playwright_batch.limits.naukri, 4);
  assert.equal(ledgerAfter.playwright_batch.limits.hirist, 4);
  assert.equal(ledgerAfter.playwright_batch_history.length, 1);
  assert.equal(ledgerAfter.playwright_batch_history[0].id, 'old-b1');
});

test('openLoopbackInBrowser rejects non-loopback URLs and dispatches platform-specific commands', () => {
  assert.throws(() => openLoopbackInBrowser('https://example.com'), /non-loopback/);
  assert.throws(() => openLoopbackInBrowser('http://evil.example:4317'), /non-loopback/);

  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { on() {}, unref() {} };
  };

  openLoopbackInBrowser('http://127.0.0.1:4317', { platform: 'darwin', spawnFn: fakeSpawn });
  openLoopbackInBrowser('http://127.0.0.1:4317', { platform: 'win32', spawnFn: fakeSpawn });
  openLoopbackInBrowser('http://localhost:4317', { platform: 'linux', spawnFn: fakeSpawn });

  assert.equal(calls[0].cmd, 'open');
  assert.deepEqual(calls[0].args, ['http://127.0.0.1:4317/']);
  assert.equal(calls[1].cmd, 'cmd');
  assert.deepEqual(calls[1].args, ['/c', 'start', '', 'http://127.0.0.1:4317/']);
  assert.equal(calls[1].opts.windowsHide, true);
  assert.equal(calls[2].cmd, 'xdg-open');
});

test('privateProfile resolves relative to rootDir/package root and blocks escaping paths', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'apply-priv-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const resolved = privateProfile('private/browser-profile', { rootDir: root });
  assert.equal(resolved, resolve(root, 'private', 'browser-profile'));
  assert.ok(existsSync(resolved));

  assert.throws(
    () => privateProfile('/tmp/outside-private', { rootDir: root }),
    /must be under project private/,
  );
});

test('runOneCommandApply orchestrates Dashboard + runAutonomousBatch + auth_required login handover retry end-to-end on loopback', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'apply-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pilotDir = join(root, 'private', 'pilot');
  const pdf = writeSyntheticPdf(root, 'e2e-resume.pdf');

  let loggedIn = false;
  const freshIso = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const server = http.createServer((req, res) => {
    const host = req.headers['x-portal-host'] || 'localhost';
    const url = new URL(req.url, `https://${host}`);
    if (url.pathname === '/jobfeed') {
      if (!loggedIn) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<h1>Jobseeker login</h1><form><input type="email" /><input type="password" /><button>Login</button></form>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <article class="job-card">
          <a class="title" href="/j/sdet-lead-1689555">SDET Lead</a>
          <time datetime="${freshIso}">2 hours ago</time>
        </article>
      `);
      return;
    }
    if (url.pathname === '/myprofile') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<p>Alex Kumar Example</p><p>alex.example@example.invalid</p>');
      return;
    }
    if (url.pathname === '/j/sdet-lead-1689555') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<h1>SDET Lead</h1><time datetime="${freshIso}">2 hours ago</time><button>Apply</button>`);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    res.end('Not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(() => r())));
  const portalPort = server.address().port;

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await ctx.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const resp = await fetch(`http://127.0.0.1:${portalPort}${url.pathname}${url.search}`, {
      headers: { 'x-portal-host': url.hostname },
    });
    return route.fulfill({
      status: resp.status,
      contentType: resp.headers.get('content-type') || 'text/html; charset=utf-8',
      body: await resp.text(),
    });
  });

  const logs = [];
  let discoveredDashboardUrl = null;
  const options = parseApplyArgs([
    '--resume', pdf.path,
    '--pilot-dir', pilotDir,
    '--sites', 'hirist',
    '--per-site-limit', '1',
    '--name', 'Alex Example',
    '--email', 'alex.example@example.invalid',
    '--port', '0',
    '--no-open',
  ], {}, { rootDir: root });

  // Background watcher: resolves the login handover via the real Dashboard HTTP API once created
  let resolvedLoginHandover = false;
  const resolveLoginLoop = (async () => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !resolvedLoginHandover) {
      if (discoveredDashboardUrl) {
        const res = await fetch(`${discoveredDashboardUrl}/api/handovers`).catch(() => null);
        if (res?.ok) {
          const data = await res.json();
          const loginItem = (data.pending || []).find((h) => h.kind === 'login' && h.site === 'hirist');
          if (loginItem) {
            loggedIn = true;
            const resolveRes = await fetch(`${discoveredDashboardUrl}/api/handover/${encodeURIComponent(loginItem.token)}/resolve`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'resume', source: 'loopback_test' }),
            });
            assert.equal(resolveRes.status, 200);
            resolvedLoginHandover = true;
            return;
          }
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  })();

  const runOutcome = await runOneCommandApply(options, {
    resolvePlaywright: () => 'playwright-ok',
    openSessionFn: async () => ({ context: ctx, mode: 'loopback_test', close: async () => {} }),
    waitForExit: false,
    registerSignals: false,
    handoverTimeoutMs: 15000,
    log: (line) => {
      logs.push(line);
      const m = /AutoApply Dashboard:\s*(http:\/\/\S+)/.exec(line);
      if (m) discoveredDashboardUrl = m[1];
    },
    logErr: (line) => logs.push(`ERR: ${line}`),
  });
  await resolveLoginLoop;

  try {
    assert.equal(resolvedLoginHandover, true, 'Login handover should have been created and resolved via Dashboard API');
    assert.equal(runOutcome.result.status, 'batch_preflight_complete');
    assert.equal(runOutcome.result.execute, false);
    assert.equal(runOutcome.result.jobs_discovered, 1);
    assert.equal(runOutcome.result.jobs_ready, 1);

    // Verify Dashboard /api/state exposes run_status and /api/control pauses portal live
    const stateRes = await fetch(`${runOutcome.dashboardUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.run_status.active, false);
    assert.equal(state.run_status.phase, 'idle');

    const ctrlRes = await fetch(`${runOutcome.dashboardUrl}/api/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'pause_portal', payload: { site: 'hirist', reason: 'test_pause' } }),
    });
    assert.equal(ctrlRes.status, 201);

    // Ensure no raw email leaked to terminal logs
    assert.equal(logs.some((l) => l.includes('alex.example@example.invalid')), false);
  } finally {
    await runOutcome.shutdown();
  }

  // Executor lock cleanly released on shutdown
  assert.equal(existsSync(join(pilotDir, 'executor.lock')), false);
});
