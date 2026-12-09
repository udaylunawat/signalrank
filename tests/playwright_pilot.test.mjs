import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ATS_ALLOWED_HOSTS,
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_CDP_URL,
  createBenchmarkFilename,
  createHandoverRequester,
  createStageCapture,
  isHostAllowedInSet,
  parsePilotArgs,
  redactErrorText,
  redactForStdout,
  resolveEffectivePaceProfile,
  resolveHandoverAnswer,
  shouldTakeScreenshot,
  validatePilotCommand,
} from '../scripts/playwright_pilot.mjs';
import { buildCompatArgv } from '../scripts/nikita_playwright_pilot.mjs';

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

test('nikita_playwright_pilot.mjs compat shim injects defaults only when absent', () => {
  const defaultArgv = buildCompatArgv([], {});
  const parsedDefault = parsePilotArgs(defaultArgv, {});
  assert.equal(parsedDefault.pilotDir, resolve('private/pilot-2026-12-03'));
  assert.equal(parsedDefault.profileDir, resolve('private/nikita-playwright-profile'));

  const overrideArgv = buildCompatArgv(['--pilot-dir', 'private/other', '--attach-existing'], {});
  const parsedOverride = parsePilotArgs(overrideArgv, {});
  assert.equal(parsedOverride.pilotDir, resolve('private/other'));
  assert.equal(parsedOverride.attachExisting, true);
  assert.equal(parsedOverride.profileDir, null);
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

  const mode = statSync(join(capturesDir, pngFile)).mode & 0o777;
  assert.equal(mode, 0o600);

  const metadata = JSON.parse(readFileSync(join(capturesDir, jsonFile), 'utf8'));
  assert.equal(metadata.url, 'https://www.hirist.com/j/sdet-12345');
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

test('parsePilotArgs handles Simplify-first defaults, --no-simplify, external redirects, and opt-in Workday account creation', () => {
  const defaults = parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing'], {});
  assert.equal(defaults.simplifyFirst, true);
  assert.equal(defaults.allowExternalRedirect, false);
  assert.equal(defaults.allowAccountCreation, false);
  assert.ok(DEFAULT_ALLOWED_HOSTS.includes('hirist.tech'));
  assert.ok(DEFAULT_ALLOWED_HOSTS.includes('www.hirist.tech'));

  const atsDefaults = parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing', '--enable-ats'], {});
  assert.equal(atsDefaults.simplifyFirst, true);
  assert.equal(atsDefaults.allowExternalRedirect, true);
  assert.equal(atsDefaults.allowAccountCreation, false);
  assert.ok(ATS_ALLOWED_HOSTS.includes('*.myworkdayjobs.com'));
  assert.ok(ATS_ALLOWED_HOSTS.includes('openingsfirst.com'));

  const overrides = parsePilotArgs([
    '--pilot-dir', 'private/p1',
    '--attach-existing',
    '--enable-ats',
    '--no-simplify',
    '--no-external-redirect',
    '--allow-account-creation',
  ], {});
  assert.equal(overrides.simplifyFirst, false);
  assert.equal(overrides.allowExternalRedirect, false);
  assert.equal(overrides.allowAccountCreation, true);

  const envNoSimplify = parsePilotArgs(['--pilot-dir', 'private/p1', '--attach-existing'], {
    AUTOAPPLY_SIMPLIFY_FIRST: 'false',
    AUTOAPPLY_ALLOW_EXTERNAL_REDIRECT: 'true',
  });
  assert.equal(envNoSimplify.simplifyFirst, false);
  assert.equal(envNoSimplify.allowExternalRedirect, true);
});

test('isHostAllowedInSet supports exact and wildcard ATS hosts safely without matching lookalike domains', () => {
  const allowed = new Set(['www.hirist.tech', '*.myworkdayjobs.com', '*.icims.com', '*.greenhouse.io']);
  assert.equal(isHostAllowedInSet('www.hirist.tech', allowed), true);
  assert.equal(isHostAllowedInSet('acme.wd5.myworkdayjobs.com', allowed), true);
  assert.equal(isHostAllowedInSet('careers-acme.icims.com', allowed), true);
  assert.equal(isHostAllowedInSet('job-boards.greenhouse.io', allowed), true);
  assert.equal(isHostAllowedInSet('myworkdayjobs.com.evil.test', allowed), false);
  assert.equal(isHostAllowedInSet('noticims.com', allowed), false);
  assert.equal(isHostAllowedInSet('evil.test', new Set(['*'])), false);
});

test('validatePilotCommand gates Tier-2 ATS, OpeningsFirst, and company_portal behind --enable-ats', () => {
  const isAllowedPortal = () => true;
  for (const site of ['openingsfirst', 'icims', 'taleo', 'successfactors', 'smartrecruiters', 'bamboohr', 'workable', 'company_portal']) {
    assert.throws(
      () => validatePilotCommand({ op: 'run', site }, { enableAts: false, isAllowedPortal }),
      /ATS \/ HiringCafe operations require --enable-ats/
    );
    assert.doesNotThrow(() => validatePilotCommand({ op: 'run', site }, { enableAts: true, isAllowedPortal }));
  }
});
