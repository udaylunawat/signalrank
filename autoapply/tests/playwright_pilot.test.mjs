import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_CDP_URL,
  createBenchmarkFilename,
  createHandoverRequester,
  parsePilotArgs,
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
