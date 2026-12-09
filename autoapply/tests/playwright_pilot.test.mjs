import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_CDP_URL,
  createBenchmarkFilename,
  createHandoverRequester,
  createStageCapture,
  dispatchPilotCommand,
  isPilotPortalUrl,
  parsePilotArgs,
  redactErrorText,
  redactForStdout,
  resolveEffectivePaceProfile,
  resolveHandoverAnswer,
  runPilot,
  shouldTakeScreenshot,
  validatePilotCommand,
} from '../scripts/playwright_pilot.mjs';
import { acquireExecutorLock, releaseExecutorLock } from '../autoapply/apply_launcher.mjs';
import {
  assertPrivateFilePermissions,
  parseWindowsIcaclsOutput,
} from '../autoapply/file_permissions.mjs';

test('parsePilotArgs parses CLI flags and derives capturesDir and ledgerPath from --pilot-dir', () => {
  const parsed = parsePilotArgs([
    '--pilot-dir',
    'private/candidate-a',
    '--profile-dir',
    'private/profile-a',
    '--cdp-url',
    'ws://127.0.0.1:9333/devtools/browser',
    '--allowed-hosts',
    'example.com, app.example.com',
  ], {});

  assert.equal(parsed.pilotDir, resolve('private/candidate-a'));
  assert.equal(parsed.capturesDir, resolve('private/candidate-a/playwright-pages'));
  assert.equal(parsed.ledgerPath, resolve('private/candidate-a/pilot-ledger.json'));
  assert.equal(parsed.profileDir, resolve('private/profile-a'));
  assert.equal(parsed.cdpUrl, 'ws://127.0.0.1:9333/devtools/browser');
  assert.equal(parsed.attachExisting, false);
  assert.deepEqual([...parsed.allowedHosts], ['example.com', 'app.example.com']);
});

test('parsePilotArgs derives pilotDir from --ledger when --pilot-dir is omitted', () => {
  const parsed = parsePilotArgs([
    '--ledger',
    'private/custom-run/custom-ledger.json',
    '--attach-existing',
  ], {});

  assert.equal(parsed.ledgerPath, resolve('private/custom-run/custom-ledger.json'));
  assert.equal(parsed.pilotDir, resolve('private/custom-run'));
  assert.equal(parsed.capturesDir, resolve('private/custom-run/playwright-pages'));
  assert.equal(parsed.profileDir, null);
  assert.equal(parsed.attachExisting, true);
  assert.equal(parsed.cdpUrl, DEFAULT_CDP_URL);
  assert.deepEqual([...parsed.allowedHosts], DEFAULT_ALLOWED_HOSTS);
});

test('parsePilotArgs supports environment variable fallbacks', () => {
  const parsed = parsePilotArgs([], {
    AUTOAPPLY_PILOT_DIR: 'private/env-pilot',
    AUTOAPPLY_LEDGER_PATH: 'private/env-pilot/env-ledger.json',
    AUTOAPPLY_PROFILE_DIR: 'private/env-profile',
    AUTOAPPLY_CDP_URL: 'ws://127.0.0.1:9444/devtools/browser',
    AUTOAPPLY_ALLOWED_HOSTS: 'naukri.com,hirist.com',
  });

  assert.equal(parsed.pilotDir, resolve('private/env-pilot'));
  assert.equal(parsed.ledgerPath, resolve('private/env-pilot/env-ledger.json'));
  assert.equal(parsed.profileDir, resolve('private/env-profile'));
  assert.equal(parsed.cdpUrl, 'ws://127.0.0.1:9444/devtools/browser');
  assert.deepEqual([...parsed.allowedHosts], ['naukri.com', 'hirist.com']);
});

test('parsePilotArgs fails fast when neither --pilot-dir nor --ledger is provided', () => {
  assert.throws(
    () => parsePilotArgs(['--profile-dir', 'private/profile-a'], {}),
    /Missing required --pilot-dir/
  );
});

test('parsePilotArgs fails fast when --profile-dir is missing without --attach-existing', () => {
  assert.throws(
    () => parsePilotArgs(['--pilot-dir', 'private/candidate-a'], {}),
    /Missing required --profile-dir/
  );
});

test('createHandoverRequester generates UUID tokens without calling Math.random', async () => {
  const originalRandom = Math.random;
  let randomCalled = false;
  Math.random = () => {
    randomCalled = true;
    return 0.123456;
  };

  try {
    const announced = [];
    let resolver = null;
    const requestHandover = createHandoverRequester(5000, {
      announce: (msg) => announced.push(msg),
      setHandoverResolver: (fn) => { resolver = fn; },
      getHandoverResolver: () => resolver,
    });

    const pending = requestHandover({ site: 'naukri', question: 'Expected CTC?' });
    assert.equal(announced.length, 1);
    assert.equal(announced[0].status, 'handover_required');
    assert.match(announced[0].token, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(randomCalled, false);

    resolver({ op: 'answer', value: '25 LPA' });
    const reply = await pending;
    assert.deepEqual(reply, { op: 'answer', value: '25 LPA' });
  } finally {
    Math.random = originalRandom;
  }
});

test('createBenchmarkFilename produces strictly monotonic, deterministically ordered filenames with identical nowMs', () => {
  const nowMs = 1700000000000;
  const f1 = createBenchmarkFilename({ site: 'naukri', seq: 1, nowMs });
  const f2 = createBenchmarkFilename({ site: 'naukri', seq: 2, nowMs });
  const f3 = createBenchmarkFilename({ site: 'naukri', seq: 3, batchId: 'batch/01 @am', nowMs });

  assert.equal(f1, 'benchmark-naukri-0001-1700000000000.json');
  assert.equal(f2, 'benchmark-naukri-0002-1700000000000.json');
  assert.equal(f3, 'benchmark-naukri-batch_01__am-0003-1700000000000.json');
  assert.ok(f1 < f2);
  assert.match(f1, /^benchmark-naukri-.*\.json$/);
  assert.match(f2, /^benchmark-naukri-.*\.json$/);
  assert.match(f3, /^benchmark-naukri-.*\.json$/);
  assert.match(f1, /^benchmark-.*\.json$/);
});

test('playwright_pilot.mjs contains no candidate-specific identifiers', () => {
  const source = readFileSync(resolve('scripts/playwright_pilot.mjs'), 'utf8');
  assert.doesNotMatch(source, /nikita/i);
  assert.doesNotMatch(source, /pilot-2026-12-03/);
});

test('parsePilotArgs parses --capture-mode, --pace-profile, and --trim-trackers with env fallbacks and defaults', () => {
  const defaults = parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing'], {});
  assert.equal(defaults.captureMode, 'balanced');
  assert.equal(defaults.paceProfile, 'balanced');
  assert.equal(defaults.trimTrackers, false);

  const cli = parsePilotArgs([
    '--pilot-dir', 'private/p1',
    '--attach-existing',
    '--capture-mode', 'minimal',
    '--pace-profile', 'conservative',
    '--trim-trackers',
  ], {});
  assert.equal(cli.captureMode, 'minimal');
  assert.equal(cli.paceProfile, 'conservative');
  assert.equal(cli.trimTrackers, true);

  const envParsed = parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing'], {
    AUTOAPPLY_CAPTURE_MODE: 'full',
    AUTOAPPLY_PACE_PROFILE: 'fast_test',
    AUTOAPPLY_TRIM_TRACKERS: '1',
  });
  assert.equal(envParsed.captureMode, 'full');
  assert.equal(envParsed.paceProfile, 'fast_test');
  assert.equal(envParsed.trimTrackers, true);

  assert.throws(
    () => parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing', '--capture-mode', 'invalid'], {}),
    /Invalid --capture-mode/
  );
  assert.throws(
    () => parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing', '--pace-profile', 'turbo'], {}),
    /Invalid --pace-profile/
  );
});

test('shouldTakeScreenshot and createStageCapture skip unnecessary PNGs in balanced and minimal modes', async (t) => {
  assert.equal(shouldTakeScreenshot('balanced', 'profile-verified'), false);
  assert.equal(shouldTakeScreenshot('balanced', 'job-preflight'), false);
  assert.equal(shouldTakeScreenshot('balanced', 'resume-uploaded'), false);
  assert.equal(shouldTakeScreenshot('balanced', 'history'), false);
  assert.equal(shouldTakeScreenshot('balanced', 'confirm'), true);
  assert.equal(shouldTakeScreenshot('balanced', 'submit-confirmed'), true);
  assert.equal(shouldTakeScreenshot('balanced', 'human-gate'), true);
  assert.equal(shouldTakeScreenshot('minimal', 'submit-confirmed'), false);
  assert.equal(shouldTakeScreenshot('minimal', 'error-state'), true);
  assert.equal(shouldTakeScreenshot('full', 'profile-verified'), true);

  const capturesDir = mkdtempSync(join(tmpdir(), 'pilot-cap-'));
  t.after(() => rmSync(capturesDir, { recursive: true, force: true }));

  const screenshotCalls = [];
  const fakePage = {
    url: () => 'https://www.hirist.com/j/sdet-12345',
    isClosed: () => false,
    locator: () => ({ count: async () => 0 }),
    content: async () => '<html><body><h1>SDET</h1></body></html>',
    screenshot: async (opts) => {
      screenshotCalls.push(opts);
      return Buffer.from('fake-png');
    },
  };

  const balancedCapture = createStageCapture({
    capturesDir,
    isAllowedPortal: () => true,
    captureMode: 'balanced',
    extractFormFn: async () => ({ fields: [] }),
  });

  const r1 = await balancedCapture(fakePage, 'profile-verified');
  const r2 = await balancedCapture(fakePage, 'job-preflight');
  const r3 = await balancedCapture(fakePage, 'submit-confirmed');
  await balancedCapture.flush();

  assert.equal(r1.screenshot_taken, false);
  assert.equal(r2.screenshot_taken, false);
  assert.equal(r3.screenshot_taken, true);
  assert.equal(screenshotCalls.length, 1);
  assert.equal(screenshotCalls[0].fullPage, false);

  const files = readdirSync(capturesDir);
  assert.equal(files.filter((f) => f.endsWith('.json')).length, 3);
  assert.equal(files.filter((f) => f.endsWith('.png')).length, 1);
});

test('createHandoverRequester + resolveHandoverAnswer support concurrent Map<token> handovers', async () => {
  const handoverResolvers = new Map();
  const announced = [];
  const requestHandover = createHandoverRequester(5000, {
    announce: (msg) => announced.push(msg),
    handoverResolvers,
  });

  const p1 = requestHandover({ site: 'hirist', question: 'Expected CTC?' });
  const p2 = requestHandover({ site: 'naukri', question: 'Notice period?' });

  assert.equal(announced.length, 2);
  assert.equal(handoverResolvers.size, 2);
  const token1 = announced[0].token;
  const token2 = announced[1].token;
  assert.notEqual(token1, token2);

  // Omitted token must NOT guess when multiple handovers are pending.
  assert.equal(resolveHandoverAnswer(handoverResolvers, { op: 'answer', value: 'ambiguous' }), false);

  // Resolve out of order by token.
  assert.equal(resolveHandoverAnswer(handoverResolvers, { op: 'answer', token: token2, value: '30 days' }), true);
  assert.deepEqual(await p2, { op: 'answer', token: token2, value: '30 days' });
  assert.equal(handoverResolvers.size, 1);

  // Now size === 1, omitted token fallback works.
  assert.equal(resolveHandoverAnswer(handoverResolvers, { op: 'answer', value: '25 LPA' }), true);
  assert.deepEqual(await p1, { op: 'answer', value: '25 LPA' });
  assert.equal(handoverResolvers.size, 0);
});

test('validatePilotCommand rejects ATS/HiringCafe sites when enableAts is false and validates portal URLs', () => {
  const allowed = new Set(['www.hirist.com', 'boards.greenhouse.io']);
  const isAllowedPortal = (url) => {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' && allowed.has(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  };

  for (const site of ['hiringcafe', 'greenhouse', 'lever', 'ashby', 'workday']) {
    assert.throws(
      () => validatePilotCommand({ op: 'run', site }, { enableAts: false, isAllowedPortal }),
      /ATS \/ HiringCafe operations require --enable-ats/
    );
    assert.throws(
      () => validatePilotCommand({ op: 'discover', site }, { enableAts: false, isAllowedPortal }),
      /ATS \/ HiringCafe operations require --enable-ats/
    );
    assert.throws(
      () => validatePilotCommand({ op: 'autonomous', sites: ['hirist', site] }, { enableAts: false, isAllowedPortal }),
      /ATS \/ HiringCafe operations require --enable-ats/
    );
  }

  // Allowed when enableAts is true and host is allowed.
  assert.doesNotThrow(() => validatePilotCommand(
    { op: 'run', site: 'greenhouse', searchUrl: 'https://BOARDS.GREENHOUSE.IO/acme' },
    { enableAts: true, isAllowedPortal }
  ));

  // Reject disallowed URLs in discover, autonomous.searchUrls, and reconcile_auto.jobUrl.
  assert.throws(
    () => validatePilotCommand({ op: 'discover', site: 'hirist', searchUrl: 'https://evil.example/jobs' }, { enableAts: false, isAllowedPortal }),
    /URL not in allowed portals/
  );
  assert.throws(
    () => validatePilotCommand(
      { op: 'autonomous', sites: ['hirist'], searchUrls: { hirist: 'https://evil.example/search' } },
      { enableAts: false, isAllowedPortal }
    ),
    /URL not in allowed portals/
  );
  assert.throws(
    () => validatePilotCommand(
      { op: 'reconcile_auto', site: 'hirist', jobUrl: 'https://evil.example/job/1' },
      { enableAts: false, isAllowedPortal }
    ),
    /URL not in allowed portals/
  );
});

test('createStageCapture in full mode writes 0o600 PNGs via buffer and strips query/fragment from metadata.url', async (t) => {
  const capturesDir = mkdtempSync(join(tmpdir(), 'pilot-cap-full-'));
  t.after(() => rmSync(capturesDir, { recursive: true, force: true }));

  const screenshotCalls = [];
  const fakePage = {
    url: () => 'https://www.hirist.com/j/sdet-12345?token=secret123&email=test@example.com#section',
    isClosed: () => false,
    locator: () => ({ count: async () => 0 }),
    content: async () => '<html><body><h1>SDET</h1></body></html>',
    screenshot: async (opts) => {
      screenshotCalls.push(opts);
      return Buffer.from('fake-full-png');
    },
  };

  const fullCapture = createStageCapture({
    capturesDir,
    isAllowedPortal: () => true,
    captureMode: 'full',
    extractFormFn: async () => ({ fields: [] }),
  });

  const result = await fullCapture(fakePage, 'job-preflight');
  await fullCapture.flush();

  assert.equal(result.url, 'https://www.hirist.com/j/sdet-12345');
  assert.equal(result.screenshot_taken, true);
  assert.equal(screenshotCalls.length, 1);
  assert.equal(screenshotCalls[0].fullPage, true);
  assert.equal('path' in screenshotCalls[0], false);

  const files = readdirSync(capturesDir);
  const pngFile = files.find((f) => f.endsWith('.png'));
  const jsonFile = files.find((f) => f.endsWith('.json'));
  assert.ok(pngFile);
  assert.ok(jsonFile);

  assertPrivateFilePermissions(join(capturesDir, pngFile));

  const metadata = JSON.parse(readFileSync(join(capturesDir, jsonFile), 'utf8'));
  assert.equal(metadata.url, 'https://www.hirist.com/j/sdet-12345');
});

test('assertPrivateFilePermissions verifies Windows icacls private ACLs and rejects Everyone/Users grants', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'win-acl-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const samplePath = join(dir, 'sample.png');
  // Create file via existing capture path helper or plain write
  const fakePrivateIcacls = [
    'C:\\Users\\alice\\AppData\\Local\\Temp\\pilot\\sample.png NT AUTHORITY\\SYSTEM:(I)(F)',
    '                                                          BUILTIN\\Administrators:(I)(F)',
    '                                                          DESKTOP-WIN\\alice:(I)(F)',
    '',
    'Successfully processed 1 files; Failed processing 0 files',
  ].join('\r\n');
  const fakeBroadIcacls = [
    'C:\\Shared\\sample.png BUILTIN\\Users:(I)(RX)',
    '                       DESKTOP-WIN\\alice:(I)(F)',
    '                       Everyone:(R)',
    '',
    'Successfully processed 1 files; Failed processing 0 files',
  ].join('\r\n');

  const parsedPrivate = parseWindowsIcaclsOutput(fakePrivateIcacls, { currentUser: 'alice' });
  assert.equal(parsedPrivate.isPrivate, true);
  assert.equal(parsedPrivate.broadAllows.length, 0);
  assert.equal(parsedPrivate.hasCurrentUserGrant, true);

  const parsedBroad = parseWindowsIcaclsOutput(fakeBroadIcacls, { currentUser: 'alice' });
  assert.equal(parsedBroad.isPrivate, false);
  assert.equal(parsedBroad.broadAllows.length, 2);

  // Exercise assertPrivateFilePermissions Windows branch with mocked icacls
  const existingFile = resolve('package.json');
  const ok = assertPrivateFilePermissions(existingFile, {
    platform: 'win32',
    currentUser: 'alice',
    execFileSyncFn: () => fakePrivateIcacls,
  });
  assert.equal(ok.platform, 'win32');
  assert.equal(ok.acl.isPrivate, true);

  assert.throws(
    () =>
      assertPrivateFilePermissions(existingFile, {
        platform: 'win32',
        currentUser: 'alice',
        execFileSyncFn: () => fakeBroadIcacls,
      }),
    /broad Windows ACL access/
  );
  assert.equal(typeof samplePath, 'string');
});

test('redactForStdout redacts value_preview in filledFields/filled_fields and redactErrorText strips PII/queries', () => {
  const redacted = redactForStdout({
    status: 'handover_required',
    filledFields: [{ label: 'Email', value_preview: 'alice@example.com' }],
    nested: { filled_fields: [{ label: 'Phone', value_preview: '+91 9876543210' }] },
  });
  assert.equal(redacted.filledFields[0].value_preview, '[redacted]');
  assert.equal(redacted.nested.filled_fields[0].value_preview, '[redacted]');

  const safeErr = redactErrorText(
    'Failed at https://www.hirist.com/apply?token=supersecret for alice@example.com phone +91 98765 43210 (port 9222)'
  );
  assert.doesNotMatch(safeErr, /supersecret/);
  assert.doesNotMatch(safeErr, /alice@example\.com/);
  assert.doesNotMatch(safeErr, /98765/);
  assert.match(safeErr, /\[redacted-query\]/);
  assert.match(safeErr, /\[redacted-email\]/);
  assert.match(safeErr, /\[redacted-phone\]/);
  assert.match(safeErr, /9222/);
});

test('parsePilotArgs tracks paceProfileExplicit and resolveEffectivePaceProfile honors ledger.rate_profile', () => {
  const implicit = parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing'], {});
  assert.equal(implicit.paceProfile, 'balanced');
  assert.equal(implicit.paceProfileExplicit, false);
  assert.equal(
    resolveEffectivePaceProfile({
      paceProfile: implicit.paceProfile,
      paceProfileExplicit: implicit.paceProfileExplicit,
      ledgerRateProfile: 'conservative',
    }),
    'conservative'
  );

  const explicitCli = parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing', '--pace-profile', 'fast_test'], {});
  assert.equal(explicitCli.paceProfile, 'fast_test');
  assert.equal(explicitCli.paceProfileExplicit, true);
  assert.equal(
    resolveEffectivePaceProfile({
      paceProfile: explicitCli.paceProfile,
      paceProfileExplicit: explicitCli.paceProfileExplicit,
      ledgerRateProfile: 'conservative',
    }),
    'fast_test'
  );

  const explicitEnv = parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing'], {
    AUTOAPPLY_PACE_PROFILE: 'balanced',
  });
  assert.equal(explicitEnv.paceProfileExplicit, true);
  assert.equal(
    resolveEffectivePaceProfile({
      paceProfile: explicitEnv.paceProfile,
      paceProfileExplicit: explicitEnv.paceProfileExplicit,
      ledgerRateProfile: 'conservative',
    }),
    'balanced'
  );
});

test('dispatchPilotCommand reuses selected existing page with 0 context.newPage calls across discover, run, inspect, and reconcile_auto', async () => {
  const gotoLog = [];
  const makeFakePage = (initialUrl, heading) => {
    let currentUrl = initialUrl;
    return {
      url: () => currentUrl,
      title: async () => `${heading} Title`,
      goto: async (u) => {
        gotoLog.push({ page: heading, url: u });
        currentUrl = u;
      },
      locator: (sel) => ({
        first: () => ({ waitFor: async () => null }),
        allInnerTexts: async () => (sel === 'h1' ? [heading] : ['Apply']),
      }),
      evaluate: async () => `${heading} body snippet`,
      close: async () => {},
    };
  };

  const page0 = makeFakePage('https://www.naukri.com/jobs-in-india', 'Page Zero');
  const page1 = makeFakePage('https://www.naukri.com/mnjuser/profile', 'Page One');
  let newPageCalls = 0;
  const fakeContext = {
    pages: () => [page0, page1],
    newPage: async () => {
      newPageCalls += 1;
      throw new Error('context.newPage should not be called when reusing an existing tab');
    },
  };

  const announced = [];
  let discoverArgs = null;
  let runArgs = null;
  let reconcileArgs = null;
  const runtime = {
    context: fakeContext,
    ledgerPath: '/tmp/fake-ledger.json',
    pilotDir: null,
    capture: async () => null,
    portal: (url) => {
      try {
        const u = new URL(url);
        return u.protocol === 'https:' && ['www.naukri.com', 'naukri.com'].includes(u.hostname);
      } catch {
        return false;
      }
    },
    announce: (msg) => announced.push(msg),
    discoverPortalJobsFn: async (args) => {
      discoverArgs = args;
      return { site: args.site, jobs: [] };
    },
    loadAdapterFn: async () => ({
      run: async (args) => {
        runArgs = args;
        return { status: 'ready' };
      },
    }),
    reconcileFn: async (args) => {
      reconcileArgs = args;
      return { status_observed: 'not_applied_observed' };
    },
  };

  await dispatchPilotCommand({
    op: 'discover',
    page: 1,
    site: 'naukri',
    searchUrl: 'https://www.naukri.com/sdet-jobs',
    directOnly: true,
    maxAgeHours: 24,
    requireExactTimestamp: true,
  }, runtime);
  assert.equal(discoverArgs.page, page1);
  assert.equal(discoverArgs.directOnly, true);
  assert.equal(discoverArgs.maxAgeHours, 24);
  assert.equal(discoverArgs.requireExactTimestamp, true);

  await dispatchPilotCommand({
    op: 'run',
    page: 1,
    site: 'naukri',
    jobUrl: 'https://www.naukri.com/job-listings-sdet-123456789012',
    directOnly: true,
  }, runtime);
  assert.equal(runArgs.page, page1);

  await dispatchPilotCommand({
    op: 'inspect',
    page: 0,
    url: 'https://www.naukri.com/job-listings-sdet-123456789012',
  }, runtime);
  assert.deepEqual(gotoLog, [{ page: 'Page Zero', url: 'https://www.naukri.com/job-listings-sdet-123456789012' }]);
  assert.equal(announced[announced.length - 1].url, 'https://www.naukri.com/job-listings-sdet-123456789012');

  await dispatchPilotCommand({
    op: 'reconcile_auto',
    page: 0,
    site: 'naukri',
    attemptId: 'att-1',
    jobUrl: 'https://www.naukri.com/job-listings-sdet-123456789012',
  }, runtime);
  assert.equal(reconcileArgs.page, page0);
  assert.equal(newPageCalls, 0);
});

test('dispatchPilotCommand fails fast with no_cdp_page_selected when no page exists unless newTab is true, and validatePilotCommand enforces directOnly', async () => {
  let newPageCalls = 0;
  let closedTemp = false;
  const emptyContext = {
    pages: () => [],
    newPage: async () => {
      newPageCalls += 1;
      let currentUrl = 'about:blank';
      return {
        url: () => currentUrl,
        title: async () => 'Temp Tab',
        goto: async (u) => { currentUrl = u; },
        locator: () => ({
          first: () => ({ waitFor: async () => null }),
          allInnerTexts: async () => ['Temp Heading'],
        }),
        evaluate: async () => 'Temp body',
        close: async () => { closedTemp = true; },
      };
    },
  };

  let discoverReceivedPage = 'unset';
  const runtime = {
    context: emptyContext,
    ledgerPath: '/tmp/fake-ledger.json',
    pilotDir: null,
    capture: async () => null,
    portal: () => true,
    announce: () => {},
    discoverPortalJobsFn: async (args) => {
      discoverReceivedPage = args.page;
      return { site: args.site, jobs: [] };
    },
    loadAdapterFn: async () => ({ run: async () => ({ status: 'ready' }) }),
    reconcileFn: async () => ({ status_observed: 'not_applied_observed' }),
  };

  for (const cmd of [
    { op: 'discover', site: 'naukri' },
    { op: 'run', site: 'naukri', jobUrl: 'https://www.naukri.com/job-listings-sdet-123456789012' },
    { op: 'inspect', url: 'https://www.naukri.com/jobs-in-india' },
    { op: 'reconcile_auto', site: 'naukri', attemptId: 'att-1', jobUrl: 'https://www.naukri.com/job-listings-sdet-123456789012' },
  ]) {
    await assert.rejects(() => dispatchPilotCommand(cmd, runtime), /no_cdp_page_selected/);
  }
  assert.equal(newPageCalls, 0);

  // Explicit newTab: true opts in cleanly
  await dispatchPilotCommand({ op: 'discover', site: 'naukri', newTab: true }, runtime);
  assert.equal(discoverReceivedPage, null);

  await dispatchPilotCommand({ op: 'inspect', url: 'https://www.naukri.com/jobs-in-india', newTab: true }, runtime);
  assert.equal(newPageCalls, 1);
  assert.equal(closedTemp, true);

  // directOnly rejects external ATS URLs even if isAllowedPortal permits them
  assert.throws(
    () => validatePilotCommand(
      { op: 'run', site: 'naukri', jobUrl: 'https://jobs.disneycareers.com/job/123', directOnly: true },
      { enableAts: true, isAllowedPortal: () => true },
    ),
    /directOnly/i,
  );
  assert.doesNotThrow(() => validatePilotCommand(
    { op: 'run', site: 'naukri', jobUrl: 'https://www.naukri.com/job-listings-sdet-123456789012', directOnly: true },
    { enableAts: false, isAllowedPortal: () => true },
  ));
});

test('isPilotPortalUrl allows Workday tenant subdomains only when enableAts is true', () => {
  const allowedHosts = new Set(['www.hirist.com']);
  assert.equal(
    isPilotPortalUrl('https://acme.wd5.myworkdayjobs.com/en-US/careers', { allowedHosts, enableAts: false }),
    false,
  );
  assert.equal(
    isPilotPortalUrl('https://acme.wd5.myworkdayjobs.com/en-US/careers', { allowedHosts, enableAts: true }),
    true,
  );
  assert.equal(
    isPilotPortalUrl('https://acme.myworkdaysite.com/recruiting/acme/jobs', { allowedHosts, enableAts: true }),
    true,
  );
  assert.equal(
    isPilotPortalUrl('https://evil.example.invalid/myworkdayjobs.com', { allowedHosts, enableAts: true }),
    false,
  );
});

test('runPilot rejects a live executor.lock before opening a browser session', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const lock = acquireExecutorLock(dir, {
    ledgerPath,
    pid: 51001,
    probePid: (p) => p === 51001,
  });
  try {
    await assert.rejects(
      () => runPilot({
        pilotDir: dir,
        capturesDir: join(dir, 'captures'),
        ledgerPath,
        profileDir: join(dir, 'profile'),
        attachExisting: true,
        cdpUrl: 'ws://127.0.0.1:9222/devtools/browser',
        allowedHosts: DEFAULT_ALLOWED_HOSTS,
        pid: 51002,
        probePid: (p) => p === 51001,
      }),
      /executor\.lock|another autoapply executor/i,
    );
  } finally {
    releaseExecutorLock(lock);
  }
});
