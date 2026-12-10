import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getDedicatedBrowserMetaPath,
  getDedicatedProfileDir,
  getDedicatedChromeStatus,
  launchDedicatedChrome,
  readDedicatedBrowserMeta,
  resolveChromeExecutable,
  resolveEffectiveCdpUrl,
  stopDedicatedChrome,
} from '../autoapply/browser_config.mjs';
import { runCli } from '../.agents/skills/autoapply/bin/apply.mjs';

function makeTempPilotDir() {
  return mkdtempSync(join(tmpdir(), 'autoapply-browser-test-'));
}

test('resolveChromeExecutable respects AUTOAPPLY_CHROME_PATH and platform defaults', () => {
  const custom = resolveChromeExecutable({
    platform: 'linux',
    env: { AUTOAPPLY_CHROME_PATH: '/custom/chrome' },
    pathExists: p => p === '/custom/chrome',
  });
  assert.equal(custom, '/custom/chrome');

  const mac = resolveChromeExecutable({
    platform: 'darwin',
    env: {},
    pathExists: p => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  assert.equal(mac, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

  const linux = resolveChromeExecutable({
    platform: 'linux',
    env: {},
    pathExists: p => p === '/usr/bin/google-chrome-stable',
  });
  assert.equal(linux, '/usr/bin/google-chrome-stable');

  const win = resolveChromeExecutable({
    platform: 'win32',
    env: { PROGRAMFILES: 'C:\\Program Files' },
    pathExists: p => p.endsWith('chrome.exe'),
  });
  assert.ok(win && win.endsWith('chrome.exe'));

  const missing = resolveChromeExecutable({
    platform: 'linux',
    env: {},
    pathExists: () => false,
  });
  assert.equal(missing, null);
});

test('launchDedicatedChrome spawns detached Chrome, writes metadata, and reports one_time_setup_steps', async () => {
  const pilotDir = makeTempPilotDir();
  try {
    let spawnCall = null;
    let unrefCalled = false;
    let cdpCalls = 0;
    const result = await launchDedicatedChrome({
      pilotDir,
      port: 9333,
      executablePath: '/mock/chrome',
      spawnFn: (exe, args, opts) => {
        spawnCall = { exe, args, opts };
        return {
          pid: 42424,
          unref: () => { unrefCalled = true; },
        };
      },
      checkCdpFn: async () => {
        cdpCalls += 1;
        return cdpCalls === 1
          ? { reachable: false, mode: 'unreachable' }
          : { reachable: true, mode: 'cdp_http' };
      },
      probeSimplifyFn: async () => ({ installed: false, activeInCdp: false }),
      waitMs: 500,
    });

    assert.equal(result.status, 'launched');
    assert.equal(result.pid, 42424);
    assert.equal(result.port, 9333);
    assert.equal(result.approval_prompt_expected, false);
    assert.ok(Array.isArray(result.one_time_setup_steps) && result.one_time_setup_steps.length > 0);
    assert.equal(unrefCalled, true);
    assert.equal(spawnCall.exe, '/mock/chrome');
    assert.equal(spawnCall.opts.detached, true);
    assert.equal(spawnCall.opts.stdio, 'ignore');
    assert.ok(spawnCall.args.includes('--remote-debugging-port=9333'));
    assert.ok(spawnCall.args.includes(`--user-data-dir=${getDedicatedProfileDir(pilotDir)}`));

    const profileMode = statSync(getDedicatedProfileDir(pilotDir)).mode & 0o777;
    assert.equal(profileMode, 0o700);

    const metaPath = getDedicatedBrowserMetaPath(pilotDir);
    assert.equal(existsSync(metaPath), true);
    const metaMode = statSync(metaPath).mode & 0o777;
    assert.equal(metaMode, 0o600);
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    assert.equal(meta.pid, 42424);
    assert.equal(meta.port, 9333);
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('launchDedicatedChrome returns already_running without spawning when cdp_http is reachable', async () => {
  const pilotDir = makeTempPilotDir();
  try {
    let spawned = false;
    const result = await launchDedicatedChrome({
      pilotDir,
      port: 9222,
      spawnFn: () => { spawned = true; return { pid: 1 }; },
      checkCdpFn: async () => ({ reachable: true, mode: 'cdp_http' }),
      probeSimplifyFn: async () => ({ installed: true, activeInCdp: true }),
    });
    assert.equal(result.status, 'already_running');
    assert.equal(result.approval_prompt_expected, false);
    assert.equal(spawned, false);
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('launchDedicatedChrome throws when Chrome binary is missing', async () => {
  const pilotDir = makeTempPilotDir();
  try {
    await assert.rejects(
      () => launchDedicatedChrome({
        pilotDir,
        platform: 'linux',
        env: {},
        pathExists: () => false,
        checkCdpFn: async () => ({ reachable: false, mode: 'unreachable' }),
      }),
      /Chrome executable not found/,
    );
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('stopDedicatedChrome terminates alive PID and cleans up metadata', () => {
  const pilotDir = makeTempPilotDir();
  try {
    const profileDir = getDedicatedProfileDir(pilotDir);
    rmSync(profileDir, { recursive: true, force: true });
    // Create metadata via launchDedicatedChrome-compatible path
    const metaPath = getDedicatedBrowserMetaPath(pilotDir);
    rmSync(metaPath, { force: true });
    // Not running when no metadata exists
    assert.deepEqual(stopDedicatedChrome({ pilotDir }), { status: 'not_running', pid: null });

    // Write metadata and test stopping alive PID
    const calls = [];
    // Ensure directory exists
    launchDedicatedChrome({
      pilotDir,
      executablePath: '/mock/chrome',
      spawnFn: () => ({ pid: 55555, unref: () => {} }),
      checkCdpFn: async () => ({ reachable: true, mode: 'cdp_http' }),
      probeSimplifyFn: async () => ({ installed: true, activeInCdp: true }),
    }).then(() => {});
    // Write directly to be synchronous and deterministic
    writeFileSync(metaPath, JSON.stringify({ pid: 55555, port: 9222 }));
    const res = stopDedicatedChrome({
      pilotDir,
      isPidAliveFn: pid => pid === 55555,
      killFn: (pid, sig) => { calls.push({ pid, sig }); },
    });
    assert.deepEqual(res, { status: 'stopped', pid: 55555 });
    assert.deepEqual(calls, [{ pid: 55555, sig: 'SIGTERM' }]);
    assert.equal(existsSync(metaPath), false);
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('getDedicatedChromeStatus reports running, pid, cdp, simplify_copilot, and approval_prompt_expected', async () => {
  const pilotDir = makeTempPilotDir();
  try {
    const status = await getDedicatedChromeStatus({
      pilotDir,
      port: 9222,
      checkCdpFn: async () => ({ reachable: true, mode: 'chrome_136_ws_only' }),
      probeSimplifyFn: async () => ({ installed: false, activeInCdp: false }),
      isPidAliveFn: () => false,
    });
    assert.equal(status.running, true);
    assert.equal(status.pid, null);
    assert.equal(status.port, 9222);
    assert.equal(status.profile_dir, getDedicatedProfileDir(pilotDir));
    assert.equal(status.approval_prompt_expected, true);
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('apply.mjs browser start|status|stop delegates to injected deps', async () => {
  const pilotDir = makeTempPilotDir();
  const origWrite = process.stdout.write.bind(process.stdout);
  let output = '';
  process.stdout.write = chunk => { output += String(chunk); return true; };
  try {
    const deps = {
      launchDedicatedChrome: async ({ pilotDir: d, port }) => ({ status: 'launched', pilot_dir: d, port }),
      getDedicatedChromeStatus: async ({ pilotDir: d, port }) => ({ running: true, pilot_dir: d, port }),
      stopDedicatedChrome: ({ pilotDir: d }) => ({ status: 'stopped', pilot_dir: d, pid: 123 }),
      checkCdpReachable: async () => ({ reachable: true, mode: 'cdp_http' }),
      probeSimplify: async () => ({ installed: true, activeInCdp: true }),
    };

    output = '';
    assert.equal(await runCli(['browser', 'start', '--pilot-dir', pilotDir, '--port', '9444'], {}, deps), 0);
    assert.equal(JSON.parse(output).status, 'launched');
    assert.equal(JSON.parse(output).port, 9444);

    output = '';
    assert.equal(await runCli(['browser', 'status', '--pilot-dir', pilotDir, '--port', '9444'], {}, deps), 0);
    assert.equal(JSON.parse(output).running, true);

    output = '';
    assert.equal(await runCli(['browser', 'stop', '--pilot-dir', pilotDir], {}, deps), 0);
    assert.equal(JSON.parse(output).status, 'stopped');
  } finally {
    process.stdout.write = origWrite;
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('launchDedicatedChrome auto-falls back from 9222 (chrome_136_ws_only) to 9223 and persists port 9223', async () => {
  const pilotDir = makeTempPilotDir();
  try {
    let spawnCall = null;
    const probedUrls = [];
    const result = await launchDedicatedChrome({
      pilotDir,
      port: 9222,
      executablePath: '/mock/chrome',
      spawnFn: (exe, args, opts) => {
        spawnCall = { exe, args, opts };
        return { pid: 51515, unref: () => {} };
      },
      checkCdpFn: async url => {
        probedUrls.push(url);
        if (url === 'http://127.0.0.1:9222') {
          return { reachable: true, mode: 'chrome_136_ws_only' };
        }
        if (url === 'http://127.0.0.1:9223') {
          return probedUrls.filter(u => u === url).length === 1
            ? { reachable: false, mode: 'unreachable' }
            : { reachable: true, mode: 'cdp_http' };
        }
        return { reachable: false, mode: 'unreachable' };
      },
      probeSimplifyFn: async () => ({ installed: false, activeInCdp: false }),
      waitMs: 500,
    });

    assert.equal(result.status, 'launched');
    assert.equal(result.port, 9223);
    assert.equal(result.port_fallback_reason, 'port_9222_occupied_by_chrome_136_ws_only');
    assert.ok(spawnCall.args.includes('--remote-debugging-port=9223'));

    const meta = readDedicatedBrowserMeta(pilotDir);
    assert.equal(meta?.port, 9223);
    assert.equal(meta?.pid, 51515);
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('resolveEffectiveCdpUrl prioritizes explicit URL, then alive dedicated profile, then default', () => {
  const pilotDir = makeTempPilotDir();
  try {
    assert.deepEqual(
      resolveEffectiveCdpUrl({ pilotDir, explicitCdpUrl: 'http://127.0.0.1:9555' }),
      { cdpUrl: 'http://127.0.0.1:9555', source: 'explicit', managedPort: null },
    );

    assert.deepEqual(
      resolveEffectiveCdpUrl({ pilotDir }),
      { cdpUrl: 'ws://127.0.0.1:9222/devtools/browser', source: 'default', managedPort: null },
    );

    mkdirSync(getDedicatedProfileDir(pilotDir), { recursive: true });
    writeFileSync(
      getDedicatedBrowserMetaPath(pilotDir),
      JSON.stringify({ pid: 62626, port: 9223 }),
    );

    assert.deepEqual(
      resolveEffectiveCdpUrl({ pilotDir, isPidAliveFn: pid => pid === 62626 }),
      { cdpUrl: 'http://127.0.0.1:9223', source: 'dedicated_profile', managedPort: 9223, pid: 62626 },
    );

    assert.deepEqual(
      resolveEffectiveCdpUrl({ pilotDir, isPidAliveFn: () => false }),
      { cdpUrl: 'ws://127.0.0.1:9222/devtools/browser', source: 'default', managedPort: null },
    );
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});
