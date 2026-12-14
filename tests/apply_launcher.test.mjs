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
  probeLoopbackCdpUrl,
  releaseExecutorLock,
  runOneCommandApply,
  runPreflightChecks,
  stageResumeAndEnsureLedger,
} from '../autoapply/apply_launcher.mjs';
import { startDashboardServer } from '../autoapply/dashboard_server.mjs';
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
  assert.match(formatApplyHelp(), /--skip-onboarding/);
  assert.match(formatApplyHelp(), /--new-browser/);
  assert.match(formatApplyHelp(), /--managed-profile/);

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
  assert.equal(winParsed.attachMode, 'auto');
  assert.equal(winParsed.attach, 'auto');
  assert.equal(winParsed.port, 4317);
  assert.equal(winParsed.openBrowser, true);
  assert.equal(winParsed.skipOnboarding, false);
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
    '--skip-onboarding',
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
  assert.equal(custom.attachMode, 'auto');
  assert.equal(custom.attach, 'auto');
  assert.equal(custom.openBrowser, false);
  assert.equal(custom.skipOnboarding, true);
  assert.equal(custom.port, 4400);

  const strictAttach = parseApplyArgs(['--resume', 'cv.pdf', '--attach'], {}, { rootDir: '/workspace/autoapply' });
  assert.equal(strictAttach.attachMode, 'strict');
  assert.equal(strictAttach.attach, true);

  const strictCdp = parseApplyArgs(
    ['--resume', 'cv.pdf', '--cdp-url', 'ws://127.0.0.1:9228/devtools/browser'],
    {},
    { rootDir: '/workspace/autoapply' },
  );
  assert.equal(strictCdp.attachMode, 'strict');
  assert.equal(strictCdp.attach, true);
  assert.equal(strictCdp.cdpUrl, 'ws://127.0.0.1:9228/devtools/browser');

  const newBrowser = parseApplyArgs(['--resume', 'cv.pdf', '--new-browser'], {}, { rootDir: '/workspace/autoapply' });
  assert.equal(newBrowser.attachMode, 'none');
  assert.equal(newBrowser.attach, false);

  const managedProfile = parseApplyArgs(['--resume', 'cv.pdf', '--managed-profile'], {}, { rootDir: '/workspace/autoapply' });
  assert.equal(managedProfile.attachMode, 'none');
  assert.equal(managedProfile.attach, false);

  assert.throws(() => parseApplyArgs([], {}), /Missing required --resume/);
  assert.throws(
    () => parseApplyArgs(['--resume', 'cv.pdf', '--dry-run', '--execute'], {}),
    /Choose either --dry-run or --execute/,
  );
  assert.throws(
    () => parseApplyArgs(['--resume', 'cv.pdf', '--attach', '--new-browser'], {}),
    /Choose either --attach\/--cdp-url or --new-browser\/--managed-profile/,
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
    '--skip-onboarding',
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
    assert.equal(typeof state.run_status.low_memory_mode, 'boolean');
    assert.ok(logs.some((l) => l.startsWith('Readiness: ')));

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

test('runOneCommandApply readiness gate waits for onboarding_completed_at even after name+email alone, and skips wait when already ready', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'apply-readiness-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pdf = writeSyntheticPdf(root, 'gate-resume.pdf');

  // Case 1: Fresh ledger pauses in awaiting_onboarding even after saving candidate+email alone,
  // then unblocks once onboarding_completed: true is saved.
  const freshPilotDir = join(root, 'private', 'pilot-fresh');
  const freshLogs = [];
  let dashUrl = null;
  let sawAwaitingOnboarding = false;
  let sawBooleanLowMem = false;
  let batchCalledCount = 0;

  const freshOpts = parseApplyArgs([
    '--resume', pdf.path,
    '--pilot-dir', freshPilotDir,
    '--sites', 'naukri,cutshort',
    '--per-site-limit', '1',
    '--port', '0',
    '--no-open',
  ], {}, { rootDir: root });

  const onboardingDriver = (async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !dashUrl) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(dashUrl, 'Dashboard URL should be announced');

    // Wait until phase === 'awaiting_onboarding'
    while (Date.now() < deadline) {
      const st = await (await fetch(`${dashUrl}/api/state`)).json();
      if (st.run_status?.phase === 'awaiting_onboarding') {
        sawAwaitingOnboarding = true;
        sawBooleanLowMem = typeof st.run_status.low_memory_mode === 'boolean';
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(sawAwaitingOnboarding, true);
    assert.equal(sawBooleanLowMem, true);

    // Save ONLY candidate + email (NO onboarding_completed) -> must keep waiting!
    const partialRes = await fetch(`${dashUrl}/api/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ candidate: 'Alex Example', email: 'alex.gate@example.invalid' }),
    });
    assert.equal(partialRes.status, 200);
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(batchCalledCount, 0, 'Launcher must NOT unblock on candidate+email alone without onboarding_completed_at');

    // Confirm Onboarding Wizard -> must unblock cleanly
    const completeRes = await fetch(`${dashUrl}/api/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        candidate: 'Alex Example',
        email: 'alex.gate@example.invalid',
        onboarding_completed: true,
        candidateFacts: {
          current_ctc_lpa: '24',
          fixed_ctc_lpa: '20',
          variable_ctc_lpa: '4',
          expected_ctc_lpa: '32',
          notice_days: 30,
          city: 'Bengaluru',
          experience_years: '7',
        },
        cutshortPreferences: {
          employment_status: 'Employed',
          profile_accuracy_user_confirmed: true,
        },
      }),
    });
    assert.equal(completeRes.status, 200);
  })();

  const freshOutcome = await runOneCommandApply(freshOpts, {
    resolvePlaywright: () => 'ok',
    openSessionFn: async () => ({ context: { setDefaultTimeout() {}, pages: () => [] }, mode: 'mock', close: async () => {} }),
    runAutonomousBatchFn: async () => {
      batchCalledCount += 1;
      return { status: 'batch_preflight_complete', execute: false, jobs_discovered: 0, jobs_processed: 0, jobs_ready: 0, portal_statuses: {} };
    },
    waitForExit: false,
    registerSignals: false,
    profileWaitPollMs: 40,
    profileWaitTimeoutMs: 8000,
    log: (line) => {
      freshLogs.push(line);
      const m = /AutoApply Dashboard:\s*(http:\/\/\S+)/.exec(line);
      if (m) dashUrl = m[1];
    },
    logErr: (line) => freshLogs.push(`ERR: ${line}`),
  });
  await onboardingDriver;
  await freshOutcome.shutdown();

  assert.equal(batchCalledCount, 1);
  assert.ok(freshLogs.some((l) => /missing critical fields:/i.test(l)));
  assert.ok(freshLogs.some((l) => /Onboarding confirmed in ledger/i.test(l)));
  assert.ok(freshLogs.some((l) => l.startsWith('Readiness: ')));

  // Case 2: Already-ready ledger proceeds immediately without entering awaiting_onboarding
  const readyPilotDir = join(root, 'private', 'pilot-ready');
  mkdirSync(readyPilotDir, { recursive: true });
  writeFileSync(join(readyPilotDir, 'pilot-ledger.json'), JSON.stringify({
    candidate: 'Alex Ready',
    email: 'alex.ready@example.invalid',
    candidate_facts: {
      current_ctc_lpa: 24,
      fixed_ctc_lpa: 20,
      variable_ctc_lpa: 4,
      expected_ctc_lpa: 32,
      serving_notice: 'No',
      notice_days: 30,
      city: 'Bengaluru',
      experience_years: '7',
    },
    sites: {},
    playwright_attempts: [],
    reconciliations: [],
    saved_form_answers: [],
  }, null, 2));

  const readyLogs = [];
  let readyBatchCalls = 0;
  const readyOpts = parseApplyArgs([
    '--resume', pdf.path,
    '--pilot-dir', readyPilotDir,
    '--sites', 'naukri',
    '--per-site-limit', '1',
    '--port', '0',
    '--no-open',
  ], {}, { rootDir: root });

  const readyOutcome = await runOneCommandApply(readyOpts, {
    resolvePlaywright: () => 'ok',
    openSessionFn: async () => ({ context: { setDefaultTimeout() {}, pages: () => [] }, mode: 'mock', close: async () => {} }),
    runAutonomousBatchFn: async () => {
      readyBatchCalls += 1;
      return { status: 'batch_preflight_complete', execute: false, jobs_discovered: 0, jobs_processed: 0, jobs_ready: 0, portal_statuses: {} };
    },
    waitForExit: false,
    registerSignals: false,
    profileWaitTimeoutMs: 500,
    log: (line) => readyLogs.push(line),
    logErr: (line) => readyLogs.push(`ERR: ${line}`),
  });
  await readyOutcome.shutdown();

  assert.equal(readyBatchCalls, 1);
  assert.equal(readyLogs.some((l) => /First-run onboarding required/i.test(l)), false);
  assert.ok(readyLogs.some((l) => /Readiness:.*Naukri 75%/.test(l)));

  // Case 3: --skip-onboarding bypasses onboarding wait even on an empty ledger
  const skipPilotDir = join(root, 'private', 'pilot-skip');
  mkdirSync(skipPilotDir, { recursive: true });
  const skipLogs = [];
  let skipBatchCalls = 0;
  const skipOpts = parseApplyArgs([
    '--resume', pdf.path,
    '--pilot-dir', skipPilotDir,
    '--sites', 'naukri',
    '--per-site-limit', '1',
    '--port', '0',
    '--no-open',
    '--skip-onboarding',
  ], {}, { rootDir: root });

  const skipOutcome = await runOneCommandApply(skipOpts, {
    resolvePlaywright: () => 'ok',
    openSessionFn: async () => ({ context: { setDefaultTimeout() {}, pages: () => [] }, mode: 'mock', close: async () => {} }),
    runAutonomousBatchFn: async () => {
      skipBatchCalls += 1;
      return { status: 'batch_preflight_complete', execute: false, jobs_discovered: 0, jobs_processed: 0, jobs_ready: 0, portal_statuses: {} };
    },
    waitForExit: false,
    registerSignals: false,
    profileWaitTimeoutMs: 500,
    log: (line) => skipLogs.push(line),
    logErr: (line) => skipLogs.push(`ERR: ${line}`),
  });
  await skipOutcome.shutdown();

  assert.equal(skipBatchCalls, 1);
  assert.equal(skipLogs.some((l) => /First-run onboarding required/i.test(l)), false);
  assert.ok(skipLogs.some((l) => l.startsWith('Readiness: ')));
});

test('Dashboard 4-Step Guided Onboarding Wizard walks through LWD, CTC sum helper, Cutshort consent, Readiness Meter, and Confirm & Start', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'apply-wizard-ui-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = join(root, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: '',
    email: '',
    candidate_facts: {},
    sites: {},
    playwright_attempts: [],
    reconciliations: [],
    saved_form_answers: [],
  }, null, 2));

  const dash = await startDashboardServer({
    pilotDir: root,
    ledgerPath,
    host: '127.0.0.1',
    port: 0,
  });
  t.after(() => dash.close());

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();

  await page.goto(dash.url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#onboardingWizard', { state: 'visible', timeout: 8000 });

  // Step 1: Identity & Links
  await page.fill('#wizCandidate', 'Alex Wizard');
  await page.fill('#wizEmail', 'alex.wizard@example.invalid');
  await page.fill('#wizPhone', '+91 9876543210');
  await page.fill('#wizCurrentTitle', 'Senior SDET');
  await page.fill('#wizCurrentCompany', 'Acme Labs');
  await page.fill('#wizLinkedin', 'https://linkedin.com/in/alex-wizard');
  await page.click('#wizNextBtn');

  // Step 2: Compensation & Notice/LWD
  await page.waitForSelector('#wizPane2.active', { state: 'visible' });
  await page.fill('#wizCurrentCtc', '25');
  await page.fill('#wizFixedCtc', '20');
  await page.fill('#wizVariableCtc', '3');
  const warnHint = await page.textContent('#wizCtcSumHint');
  assert.match(warnHint, /differs from Current Total 25 LPA/);

  await page.fill('#wizVariableCtc', '5');
  const okHint = await page.textContent('#wizCtcSumHint');
  assert.match(okHint, /Fixed \+ Variable = 25 LPA/);
  await page.fill('#wizExpectedCtc', '32');

  // Serving Notice -> Yes highlights LWD and calculates remaining days
  await page.selectOption('#wizServingNotice', 'Yes');
  const futureDate = new Date(Date.now() + 20 * 86400000);
  const futureIso = futureDate.toISOString().slice(0, 10);
  const expectedDdMmYyyy = `${futureIso.slice(8, 10)}-${futureIso.slice(5, 7)}-${futureIso.slice(0, 4)}`;
  await page.fill('#wizLastWorkingDay', futureIso);
  const lwdHint = await page.textContent('#wizLwdRemainingHint');
  assert.match(lwdHint, /\d+ days remaining until LWD/);
  await page.click('#wizNextBtn');

  // Step 3: Location & Work Auth
  await page.waitForSelector('#wizPane3.active', { state: 'visible' });
  await page.fill('#wizCity', 'Bengaluru');
  await page.fill('#wizCountry', 'India');
  await page.fill('#wizPreferredLocations', 'Bengaluru, Remote');
  await page.click('#wizNextBtn');

  // Step 4: Experience, Cutshort Accuracy & Readiness Meter
  await page.waitForSelector('#wizPane4.active', { state: 'visible' });
  await page.fill('#wizTotalExp', '7');
  await page.fill('#wizEmploymentStatus', 'Serving Notice');
  await page.check('#wizCutshortAccuracyConfirmed');

  const meterText = await page.textContent('#portalReadinessMeter');
  assert.match(meterText, /Naukri/);
  assert.match(meterText, /Cutshort/);
  assert.match(meterText, /ATS/);
  const overallText = await page.textContent('#portalReadinessOverallPill');
  assert.match(overallText, /100% Ready/);

  // Confirm & Start persists onboarding_completed_at + normalized LWD + Cutshort consent
  await page.click('#wizConfirmStartBtn');
  await page.waitForFunction(() => {
    const el = document.getElementById('onboardingWizard');
    return el && getComputedStyle(el).display === 'none';
  }, { timeout: 5000 });

  const saved = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(saved.candidate, 'Alex Wizard');
  assert.equal(saved.email, 'alex.wizard@example.invalid');
  assert.equal(saved.candidate_facts.phone, '+91 9876543210');
  assert.equal(saved.candidate_facts.current_title, 'Senior SDET');
  assert.equal(saved.candidate_facts.notice_end_date, futureIso);
  assert.equal(saved.sites.cutshort.notice_end_date, expectedDdMmYyyy);
  assert.equal(saved.sites.cutshort.profile_accuracy_user_confirmed, true);
  assert.ok(saved.candidate_facts.onboarding_completed_at, 'onboarding_completed_at should be stamped');
});

test('runOneCommandApply defaults to attachMode=auto (prefers existing CDP Chrome, falls back cleanly, and respects --new-browser / --managed-profile / strict --attach)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'apply-attach-default-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pdf = writeSyntheticPdf(root, 'resume.pdf');

  // 1. Default attachMode: 'auto' attaches to existing Chrome when CDP probe finds a loopback URL
  const attachPilotDir = join(root, 'private', 'pilot-attach-ok');
  mkdirSync(attachPilotDir, { recursive: true });
  const attachLogs = [];
  let bridgeTarget = null;
  let managedCalls = 0;
  let handshakeMarked = false;
  let bridgeClosed = false;
  let browserClosed = false;

  const attachOpts = parseApplyArgs([
    '--resume', pdf.path,
    '--pilot-dir', attachPilotDir,
    '--sites', 'naukri',
    '--per-site-limit', '1',
    '--port', '0',
    '--no-open',
    '--skip-onboarding',
  ], {}, { rootDir: root });
  assert.equal(attachOpts.attachMode, 'auto');

  const attachOutcome = await runOneCommandApply(attachOpts, {
    resolvePlaywright: () => 'ok',
    probeLoopbackCdpUrlFn: async () => 'ws://127.0.0.1:9222/devtools/browser/existing-1',
    openApprovedCdpBridgeFn: async (ws) => {
      bridgeTarget = ws;
      return {
        wsEndpoint: 'ws://127.0.0.1:59999/devtools/browser/proxy-1',
        markHandshakeComplete: () => { handshakeMarked = true; },
        close: async () => { bridgeClosed = true; },
      };
    },
    connectOverCdpFn: async () => ({
      contexts: () => [{ setDefaultTimeout() {}, pages: () => [] }],
      close: async () => { browserClosed = true; },
    }),
    openManagedSessionFn: async () => {
      managedCalls += 1;
      return { context: { setDefaultTimeout() {}, pages: () => [] }, mode: 'managed', close: async () => {} };
    },
    runAutonomousBatchFn: async () => ({
      status: 'batch_preflight_complete', execute: false, jobs_discovered: 0, jobs_processed: 0, jobs_ready: 0, portal_statuses: {},
    }),
    waitForExit: false,
    registerSignals: false,
    log: (line) => attachLogs.push(line),
    logErr: (line) => attachLogs.push(`ERR: ${line}`),
  });
  await attachOutcome.shutdown();

  assert.equal(bridgeTarget, 'ws://127.0.0.1:9222/devtools/browser/existing-1');
  assert.equal(handshakeMarked, true);
  assert.equal(managedCalls, 0);
  assert.equal(browserClosed, true);
  assert.equal(bridgeClosed, true);
  assert.ok(
    attachLogs.some((l) => l.includes('Attached to existing Chrome window (ws://127.0.0.1:9222/devtools/browser/existing-1)')),
  );

  // 2. Default attachMode: 'auto' falls back to managed persistent profile when probe returns null
  const fallbackPilotDir = join(root, 'private', 'pilot-attach-fallback');
  mkdirSync(fallbackPilotDir, { recursive: true });
  const fallbackLogs = [];
  let fallbackManagedCalls = 0;
  let fallbackBridgeCalls = 0;

  const fallbackOpts = parseApplyArgs([
    '--resume', pdf.path,
    '--pilot-dir', fallbackPilotDir,
    '--sites', 'naukri',
    '--per-site-limit', '1',
    '--port', '0',
    '--no-open',
    '--skip-onboarding',
  ], {}, { rootDir: root });

  const fallbackOutcome = await runOneCommandApply(fallbackOpts, {
    resolvePlaywright: () => 'ok',
    probeLoopbackCdpUrlFn: async () => null,
    openApprovedCdpBridgeFn: async () => {
      fallbackBridgeCalls += 1;
      throw new Error('should not call bridge when auto probe returns null');
    },
    openManagedSessionFn: async () => {
      fallbackManagedCalls += 1;
      return { context: { setDefaultTimeout() {}, pages: () => [] }, mode: 'managed', close: async () => {} };
    },
    runAutonomousBatchFn: async () => ({
      status: 'batch_preflight_complete', execute: false, jobs_discovered: 0, jobs_processed: 0, jobs_ready: 0, portal_statuses: {},
    }),
    waitForExit: false,
    registerSignals: false,
    log: (line) => fallbackLogs.push(line),
    logErr: (line) => fallbackLogs.push(`ERR: ${line}`),
  });
  await fallbackOutcome.shutdown();

  assert.equal(fallbackBridgeCalls, 0);
  assert.equal(fallbackManagedCalls, 1);
  assert.ok(
    fallbackLogs.some((l) => l.includes('No existing Chrome CDP detected on 9222/9228') && l.includes('chrome://inspect/#remote-debugging')),
  );

  // 3. --new-browser / --managed-profile skips CDP probing completely and launches managed profile directly
  const managedPilotDir = join(root, 'private', 'pilot-new-browser');
  mkdirSync(managedPilotDir, { recursive: true });
  const managedLogs = [];
  let probeCalls = 0;
  let directManagedCalls = 0;

  const managedOpts = parseApplyArgs([
    '--resume', pdf.path,
    '--pilot-dir', managedPilotDir,
    '--sites', 'naukri',
    '--per-site-limit', '1',
    '--port', '0',
    '--no-open',
    '--skip-onboarding',
    '--new-browser',
  ], {}, { rootDir: root });
  assert.equal(managedOpts.attachMode, 'none');

  const managedOutcome = await runOneCommandApply(managedOpts, {
    resolvePlaywright: () => 'ok',
    probeLoopbackCdpUrlFn: async () => {
      probeCalls += 1;
      return 'ws://127.0.0.1:9222/devtools/browser/should-not-probe';
    },
    openManagedSessionFn: async () => {
      directManagedCalls += 1;
      return { context: { setDefaultTimeout() {}, pages: () => [] }, mode: 'managed', close: async () => {} };
    },
    runAutonomousBatchFn: async () => ({
      status: 'batch_preflight_complete', execute: false, jobs_discovered: 0, jobs_processed: 0, jobs_ready: 0, portal_statuses: {},
    }),
    waitForExit: false,
    registerSignals: false,
    log: (line) => managedLogs.push(line),
    logErr: (line) => managedLogs.push(`ERR: ${line}`),
  });
  await managedOutcome.shutdown();

  assert.equal(probeCalls, 0);
  assert.equal(directManagedCalls, 1);
  assert.equal(managedLogs.some((l) => /No existing Chrome CDP detected/.test(l)), false);

  // 4. Strict --attach fails cleanly instead of falling back when CDP connection fails
  const strictPilotDir = join(root, 'private', 'pilot-strict-attach');
  mkdirSync(strictPilotDir, { recursive: true });
  let strictManagedCalls = 0;
  const strictOpts = parseApplyArgs([
    '--resume', pdf.path,
    '--pilot-dir', strictPilotDir,
    '--sites', 'naukri',
    '--per-site-limit', '1',
    '--port', '0',
    '--no-open',
    '--skip-onboarding',
    '--attach',
  ], {}, { rootDir: root });
  assert.equal(strictOpts.attachMode, 'strict');

  await assert.rejects(
    () => runOneCommandApply(strictOpts, {
      resolvePlaywright: () => 'ok',
      probeLoopbackCdpUrlFn: async () => null,
      openApprovedCdpBridgeFn: async () => {
        throw new Error('CDP port 9222 unreachable');
      },
      openManagedSessionFn: async () => {
        strictManagedCalls += 1;
        return { context: { setDefaultTimeout() {}, pages: () => [] }, mode: 'managed', close: async () => {} };
      },
      waitForExit: false,
      registerSignals: false,
      log: () => {},
      logErr: () => {},
    }),
    /CDP port 9222 unreachable/,
  );
  assert.equal(strictManagedCalls, 0);
});

test('parseApplyArgs defaults fastReconcile=true and supports --strict-reconcile', () => {
  const def = parseApplyArgs(['--resume', '/tmp/cv.pdf'], {}, { rootDir: '/workspace/autoapply' });
  assert.equal(def.fastReconcile, true);

  const strict = parseApplyArgs(['--resume', '/tmp/cv.pdf', '--strict-reconcile'], {}, { rootDir: '/workspace/autoapply' });
  assert.equal(strict.fastReconcile, false);
  assert.match(formatApplyHelp(), /--strict-reconcile/);
});


test('parseApplyArgs supports --enable-ats, --ats-mode, --simplify, --targets-file, and ATS/OpeningsFirst sites', () => {
  const defaults = parseApplyArgs(['--resume', 'resume.pdf'], {});
  assert.equal(defaults.enableAts, false);
  assert.equal(defaults.atsMode, 'draft');
  assert.equal(defaults.simplifyMode, 'auto');
  assert.equal(defaults.targetsFile, null);

  const configured = parseApplyArgs([
    '--resume', 'resume.pdf',
    '--sites', 'hiringcafe,openingsfirst,greenhouse,lever,ashby,workday',
    '--enable-ats',
    '--ats-mode=submit',
    '--simplify=prefer',
    '--targets-file', 'targets.jsonl',
  ], {});
  assert.deepEqual(configured.sites, ['hiringcafe', 'openingsfirst', 'greenhouse', 'lever', 'ashby', 'workday']);
  assert.equal(configured.enableAts, true);
  assert.equal(configured.atsMode, 'submit');
  assert.equal(configured.simplifyMode, 'prefer');
  assert.ok(configured.targetsFile.endsWith('targets.jsonl'));

  const spaceFlags = parseApplyArgs([
    '--resume', 'resume.pdf',
    '--ats-mode', 'draft',
    '--simplify', 'off',
    '--targets-file=custom.json',
  ], {});
  assert.equal(spaceFlags.atsMode, 'draft');
  assert.equal(spaceFlags.simplifyMode, 'off');
  assert.ok(spaceFlags.targetsFile.endsWith('custom.json'));

  assert.throws(
    () => parseApplyArgs(['--resume', 'resume.pdf', '--ats-mode=yolo'], {}),
    /Invalid --ats-mode/i,
  );
  assert.throws(
    () => parseApplyArgs(['--resume', 'resume.pdf', '--simplify=always'], {}),
    /Invalid --simplify/i,
  );
});

test('parseApplyArgs requires --enable-ats for ATS/OpeningsFirst sites and defaults sites=[] with --targets-file', () => {
  for (const site of ['greenhouse', 'lever', 'ashby', 'workday', 'openingsfirst']) {
    assert.throws(
      () => parseApplyArgs(['--resume', 'resume.pdf', '--sites', site], {}),
      /requires --enable-ats/i,
    );
  }

  const targetsOnly = parseApplyArgs([
    '--resume', 'resume.pdf',
    '--targets-file', 'targets.jsonl',
  ], {});
  assert.deepEqual(targetsOnly.sites, []);
  assert.ok(targetsOnly.targetsFile.endsWith('targets.jsonl'));
});

test('probeLoopbackCdpUrl handles Chrome 136+ 404, rejects non-CDP 404s, and prefers confirmed 200 OK ports', async () => {
  const cdp404 = await probeLoopbackCdpUrl('http://127.0.0.1:9222', {
    fetchFn: async () => ({
      ok: false,
      status: 404,
      headers: new Headers({ 'content-type': 'text/html', 'content-length': '0' }),
      text: async () => '',
    }),
  });
  assert.equal(cdp404, 'ws://127.0.0.1:9222/devtools/browser');

  for (const nonCdpResp of [
    { ok: false, status: 404, headers: new Headers({ server: 'nginx' }), text: async () => '' },
    { ok: false, status: 404, headers: new Headers({ 'x-powered-by': 'Express' }), text: async () => '' },
    { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '' },
    { ok: false, status: 404, headers: new Headers({ 'content-type': 'text/html' }), text: async () => '<html>Not Found</html>' },
    { ok: false, status: 500, headers: new Headers(), text: async () => '' },
  ]) {
    const res = await probeLoopbackCdpUrl('http://127.0.0.1:9222', {
      fetchFn: async () => nonCdpResp,
    });
    assert.equal(res, null);
  }

  const prioritized = await probeLoopbackCdpUrl('http://127.0.0.1:9222', {
    fetchFn: async (url) => {
      if (url.includes(':9222/')) {
        return {
          ok: false,
          status: 404,
          headers: new Headers({ 'content-type': 'text/html', 'content-length': '0' }),
          text: async () => '',
        };
      }
      if (url.includes(':9228/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9228/devtools/browser/confirmed-1' }),
        };
      }
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(prioritized, 'ws://127.0.0.1:9228/devtools/browser/confirmed-1');

  const cdpRefused = await probeLoopbackCdpUrl('http://127.0.0.1:9222', {
    fetchFn: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(cdpRefused, null);
});

test('parseApplyArgs supports --persistent-cdp, --no-persistent-cdp, and --stop-cdp-relay without --resume', () => {
  const defaultOpts = parseApplyArgs(['--resume', '/tmp/resume.pdf']);
  assert.equal(defaultOpts.persistentCdp, true);
  assert.equal(defaultOpts.stopCdpRelay, false);

  const noPersistOpts = parseApplyArgs(['--resume', '/tmp/resume.pdf', '--no-persistent-cdp']);
  assert.equal(noPersistOpts.persistentCdp, false);

  const stopOpts = parseApplyArgs(['--stop-cdp-relay']);
  assert.equal(stopOpts.stopCdpRelay, true);
  assert.equal(stopOpts.resumePath, '');
});

test('runOneCommandApply handles --stop-cdp-relay and reuses ensurePersistentCdpRelayFn when attaching', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'apply-persist-cdp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pilotDir = join(root, 'private', 'pilot');
  mkdirSync(pilotDir, { recursive: true });

  const stopLogs = [];
  const stopRes = await runOneCommandApply(
    parseApplyArgs(['--stop-cdp-relay', '--pilot-dir', pilotDir], {}, { rootDir: root }),
    {
      stopPersistentCdpRelayFn: async () => ({ stopped: true, pid: 12345 }),
      log: (line) => stopLogs.push(line),
    },
  );
  assert.equal(stopRes.stopped, true);
  assert.equal(stopRes.pid, 12345);
  assert.equal(stopRes.exitCode, 0);
  assert.ok(stopLogs.some((l) => l.includes('Stopped persistent Chrome CDP relay')));

  const pdf = writeSyntheticPdf(root, 'resume.pdf');
  const attachLogs = [];
  let bridgeTarget = null;
  const opts = parseApplyArgs(
    [
      '--resume',
      pdf.path,
      '--pilot-dir',
      pilotDir,
      '--sites',
      'naukri',
      '--per-site-limit',
      '1',
      '--port',
      '0',
      '--no-open',
      '--skip-onboarding',
    ],
    {},
    { rootDir: root },
  );

  const outcome = await runOneCommandApply(opts, {
    resolvePlaywright: () => 'ok',
    probeLoopbackCdpUrlFn: async () => 'ws://127.0.0.1:9222/devtools/browser',
    probePersistentCdpRelayFn: async () => null,
    ensurePersistentCdpRelayFn: async () => ({
      wsEndpoint: 'ws://127.0.0.1:9228/devtools/browser',
      reused: false,
      spawned: true,
    }),
    openApprovedCdpBridgeFn: async (ws) => {
      bridgeTarget = ws;
      return {
        wsEndpoint: 'ws://127.0.0.1:59998/devtools/browser/proxy-relay',
        markHandshakeComplete: () => {},
        close: async () => {},
      };
    },
    connectOverCdpFn: async () => ({
      contexts: () => [{ setDefaultTimeout() {}, pages: () => [] }],
      close: async () => {},
    }),
    runAutonomousBatchFn: async () => ({
      status: 'batch_preflight_complete',
      execute: false,
      jobs_discovered: 0,
      jobs_processed: 0,
      jobs_ready: 0,
      portal_statuses: {},
    }),
    waitForExit: false,
    registerSignals: false,
    log: (line) => attachLogs.push(line),
  });
  await outcome.shutdown();

  assert.equal(bridgeTarget, 'ws://127.0.0.1:9228/devtools/browser');
  assert.ok(attachLogs.some((l) => l.includes('Started persistent Chrome CDP relay')));
});

test('parseApplyArgs defaults allowAccountCreation to false and parses --allow-account-creation', () => {
  const def = parseApplyArgs(['--resume', '/tmp/resume.pdf']);
  assert.equal(def.allowAccountCreation, false);

  const enabled = parseApplyArgs(['--resume', '/tmp/resume.pdf', '--allow-account-creation']);
  assert.equal(enabled.allowAccountCreation, true);
});

test('parseApplyArgs & runOneCommandApply support --export-passwords-csv without --resume', async () => {
  const parsed = parseApplyArgs(['--export-passwords-csv', '/tmp/exported-creds.csv']);
  assert.equal(parsed.exportPasswordsCsv, resolve('/tmp/exported-creds.csv'));

  const logs = [];
  let exportedPath = null;
  const res = await runOneCommandApply(parsed, {
    log: (line) => logs.push(line),
    createCredentialVaultFn: () => ({
      backend: 'memory',
      exportChromeCsv: async (outPath) => {
        exportedPath = outPath;
        return { count: 2, path: outPath };
      },
    }),
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.exported, true);
  assert.equal(res.count, 2);
  assert.equal(exportedPath, resolve('/tmp/exported-creds.csv'));
  assert.ok(logs.some((l) => l.includes('chrome://password-manager/settings')));
});

test('Dashboard onControl rejects auto_reconcile while runInFlight is true and discover_hiringcafe does not mutate options.enableAts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'apply-control-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pdf = writeSyntheticPdf(root, 'ctrl-resume.pdf').path;
  const pilotDir = join(root, 'private', 'pilot');
  const logs = [];
  const recordedCommands = [];
  let reconcileCalls = 0;
  let releaseRun = null;

  const parsed = parseApplyArgs([
    '--resume', pdf,
    '--pilot-dir', pilotDir,
    '--profile-dir', join(root, 'private', 'profile'),
    '--port', '0',
    '--no-open',
    '--skip-onboarding',
    '--name', 'Alex Example',
    '--email', 'alex.example@example.invalid',
  ], {}, { rootDir: root });
  parsed.waitOnly = true;

  const outcome = await runOneCommandApply(parsed, {
    resolvePlaywright: () => 'playwright-ok',
    waitForExit: false,
    registerSignals: false,
    openSessionFn: async () => ({
      context: { pages: () => [] },
      close: async () => {},
    }),
    runAutonomousBatchFn: async ({ command }) => {
      recordedCommands.push({ sites: command.sites, enableAts: command.enableAts });
      if (command.sites.includes('hirist')) {
        await new Promise((r) => { releaseRun = r; });
      }
      return { status: 'batch_preflight_complete', execute: false, sites: {} };
    },
    autoReconcileFn: async () => {
      reconcileCalls += 1;
      return { reconciled: true };
    },
    log: (l) => logs.push(l),
    logErr: (l) => logs.push(`ERR:${l}`),
  });

  try {
    // 1. discover_hiringcafe enables ATS only for that run, leaving subsequent run_batch with enableAts=false
    await fetch(`${outcome.dashboardUrl}/api/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'discover_hiringcafe', payload: {} }),
    });
    await new Promise((r) => setTimeout(r, 80));

    // 2. Start a dry_run on hirist and hold it in flight, then send auto_reconcile
    await fetch(`${outcome.dashboardUrl}/api/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'dry_run', payload: { sites: ['hirist'] } }),
    });
    await new Promise((r) => setTimeout(r, 50));
    await fetch(`${outcome.dashboardUrl}/api/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'auto_reconcile',
        payload: { attemptId: 'att-1', site: 'hirist', jobUrl: 'https://www.hirist.com/j/1' },
      }),
    });
    await new Promise((r) => setTimeout(r, 50));
    releaseRun?.();
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(reconcileCalls, 0);
    assert.ok(logs.some((l) => l.includes('Cannot auto_reconcile while a batch run is in progress')));
    assert.deepEqual(recordedCommands[0], { sites: ['hiringcafe'], enableAts: true });
    assert.deepEqual(recordedCommands[1], { sites: ['hirist'], enableAts: false });
  } finally {
    releaseRun?.();
    await outcome.shutdown();
  }
});

test('runOneCommandApply never stops on CAPTCHA: skips immediately, queues for manual review, and continues', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'autoapply-captcha-skip-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const resumePath = writeSyntheticPdf(tmpDir).path;
  const pilotDir = join(tmpDir, 'pilot');
  const logs = [];
  let handoverReply = null;

  const outcome = await runOneCommandApply({
    resumePath,
    pilotDir,
    profileDir: join(tmpDir, 'profile'),
    sites: ['greenhouse'],
    perSiteLimit: 2,
    limit: 2,
    execute: false,
    directOnly: true,
    port: 0,
    noOpen: true,
    skipOnboarding: true,
    lowMemory: false,
  }, {
    waitForExit: false,
    handoverTimeoutMs: 15000,
    openSessionFn: async () => ({
      context: { pages: () => [] },
      close: async () => {},
    }),
    runAutonomousBatchFn: async ({ requestHandover }) => {
      handoverReply = await requestHandover({
        kind: 'captcha',
        site: 'greenhouse',
        jobUrl: 'https://job-boards.greenhouse.io/example/jobs/123',
        reason: 'CAPTCHA widget detected',
      });
      return { status: 'batch_preflight_complete', execute: false, sites: {} };
    },
    log: (l) => logs.push(l),
    logErr: (l) => logs.push(`ERR:${l}`),
  });

  try {
    assert.deepEqual(handoverReply, { op: 'answer', abort: true, reason: 'captcha_skipped' });
    assert.ok(logs.some((l) => l.includes('[Skipped CAPTCHA]') && l.includes('continuing with other applications')));
    const ledger = JSON.parse(readFileSync(join(pilotDir, 'pilot-ledger.json'), 'utf8'));
    assert.ok(
      (ledger.assisted_ats_queue || []).some(
        (item) => item.apply_url === 'https://job-boards.greenhouse.io/example/jobs/123' && item.reason === 'captcha_skipped',
      ),
    );
  } finally {
    await outcome.shutdown();
  }
});

