import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  LOW_MEMORY_FREE_RAM_THRESHOLD_BYTES,
  LOW_MEMORY_RAM_THRESHOLD_BYTES,
  browserOptions,
  detectAvailableMemoryBytes,
  getLowMemoryChromiumArgs,
  parseDarwinVmStat,
  parseLinuxMeminfo,
  resolveLowMemoryMode,
} from '../autoapply/browser_config.mjs';
import { runAutonomousBatch } from '../autoapply/autonomous_pilot.mjs';
import { buildTestRunnerArgs, resolveTestConcurrency } from '../scripts/run_tests.mjs';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

test('resolveLowMemoryMode auto-enables at <= 8 GiB total or < 1.5 GiB free RAM and disables on spacious hosts', () => {
  assert.equal(LOW_MEMORY_RAM_THRESHOLD_BYTES, 8 * GIB);
  assert.equal(LOW_MEMORY_FREE_RAM_THRESHOLD_BYTES, Math.round(1.5 * GIB));

  const ram4 = resolveLowMemoryMode({ env: {}, totalMemBytes: 4 * GIB, freeMemBytes: 2 * GIB });
  assert.deepEqual(ram4, { enabled: true, reason: 'auto_ram', totalRamGb: 4, freeRamGb: 2 });

  const ram8 = resolveLowMemoryMode({ env: {}, totalMemBytes: 8 * GIB, freeMemBytes: 3 * GIB });
  assert.deepEqual(ram8, { enabled: true, reason: 'auto_ram', totalRamGb: 8, freeRamGb: 3 });

  // High total RAM (16 GiB) but critically low free RAM (~470 MiB) still auto-enables
  const lowFree = resolveLowMemoryMode({ env: {}, totalMemBytes: 16 * GIB, freeMemBytes: 470 * MIB });
  assert.equal(lowFree.enabled, true);
  assert.equal(lowFree.reason, 'auto_ram');
  assert.equal(lowFree.totalRamGb, 16);
  assert.ok(lowFree.freeRamGb < 0.5);

  const ram16 = resolveLowMemoryMode({ env: {}, totalMemBytes: 16 * GIB, freeMemBytes: 6 * GIB });
  assert.deepEqual(ram16, { enabled: false, reason: 'disabled', totalRamGb: 16, freeRamGb: 6 });
});

test('resolveLowMemoryMode respects precedence: explicit > env > hardware RAM', () => {
  for (const val of ['1', 'true', 'ON']) {
    const res = resolveLowMemoryMode({
      env: { AUTOAPPLY_LOW_MEMORY: val },
      totalMemBytes: 16 * GIB,
      freeMemBytes: 8 * GIB,
    });
    assert.deepEqual(res, { enabled: true, reason: 'env', totalRamGb: 16, freeRamGb: 8 });
  }

  for (const val of ['0', 'false', 'off']) {
    const res = resolveLowMemoryMode({
      env: { AUTOAPPLY_LOW_MEMORY: val },
      totalMemBytes: 8 * GIB,
      freeMemBytes: 470 * MIB,
    });
    assert.equal(res.enabled, false);
    assert.equal(res.reason, 'env');
    assert.equal(res.totalRamGb, 8);
  }

  // Explicit false overrides both env=1 and 4 GiB RAM
  const explicitOff = resolveLowMemoryMode({
    lowMemory: false,
    env: { AUTOAPPLY_LOW_MEMORY: '1' },
    totalMemBytes: 4 * GIB,
    freeMemBytes: 470 * MIB,
  });
  assert.equal(explicitOff.enabled, false);
  assert.equal(explicitOff.reason, 'explicit');
  assert.equal(explicitOff.totalRamGb, 4);

  // Explicit true overrides both env=0 and 32 GiB RAM
  const explicitOn = resolveLowMemoryMode({
    lowMemory: true,
    env: { AUTOAPPLY_LOW_MEMORY: '0' },
    totalMemBytes: 32 * GIB,
    freeMemBytes: 16 * GIB,
  });
  assert.deepEqual(explicitOn, { enabled: true, reason: 'explicit', totalRamGb: 32, freeRamGb: 16 });
});

test('getLowMemoryChromiumArgs returns safe flags and never disables Chromium sandbox', () => {
  const args = getLowMemoryChromiumArgs();
  assert.ok(args.includes('--renderer-process-limit=2'));
  assert.ok(args.includes('--disable-background-networking'));
  assert.ok(args.includes('--disable-dev-shm-usage'));
  assert.ok(args.includes('--disable-extensions-http-throttling'));
  assert.equal(args.some((flag) => /no-sandbox|disable-setuid-sandbox/i.test(flag)), false);

  const optsOn = browserOptions({
    headless: true,
    platform: 'linux',
    env: {},
    pathExists: () => false,
    lowMemory: true,
  });
  assert.equal(optsOn.chromiumSandbox, true);
  assert.deepEqual(optsOn.args, args);

  const optsOff = browserOptions({
    headless: true,
    platform: 'linux',
    env: {},
    pathExists: () => false,
    lowMemory: false,
  });
  assert.equal(optsOff.chromiumSandbox, true);
  assert.equal(optsOff.args, undefined);
});

test('runAutonomousBatch enforces sequential single-tab execution and tracker trimming in low-memory mode', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'autoapply-lowmem-'));
  const ledgerPath = join(workDir, 'ledger.json');
  writeFileSync(
    ledgerPath,
    JSON.stringify({
      candidate_facts: { target_role: 'Backend Engineer', city: 'Bengaluru' },
      playwright_attempts: [],
      sites: {},
    }),
  );

  try {
    let openPages = 0;
    let maxConcurrentPages = 0;
    let routeCalls = 0;

    const fakeContext = {
      async newPage() {
        openPages += 1;
        maxConcurrentPages = Math.max(maxConcurrentPages, openPages);
        let closed = false;
        return {
          setDefaultTimeout() {},
          async route() {
            routeCalls += 1;
          },
          async goto() {
            await new Promise((r) => setTimeout(r, 10));
          },
          locator() {
            return {
              first() {
                return {
                  async waitFor() {
                    return null;
                  },
                };
              },
            };
          },
          async evaluate() {
            return [];
          },
          async close() {
            if (!closed) {
              closed = true;
              openPages -= 1;
            }
          },
        };
      },
    };

    // Case 1: Explicit lowMemory=true overrides parallelPortals=true and trimTrackers=false
    const resExplicit = await runAutonomousBatch({
      context: fakeContext,
      ledgerPath,
      command: {
        execute: false,
        sites: ['hirist', 'cutshort'],
        limit: 2,
        parallelPortals: true,
        trimTrackers: false,
        lowMemory: true,
        totalMemBytes: 16 * GIB,
      },
    });

    assert.equal(resExplicit.parallel_portals, false);
    assert.equal(resExplicit.trim_trackers, true);
    assert.equal(resExplicit.low_memory_mode.enabled, true);
    assert.equal(resExplicit.low_memory_mode.reason, 'explicit');
    assert.equal(resExplicit.low_memory_mode.totalRamGb, 16);
    assert.equal(maxConcurrentPages, 1);
    assert.equal(routeCalls, 2);

    // Case 2: Hardware auto-detection (8 GiB laptop) activates low-memory mode automatically
    maxConcurrentPages = 0;
    routeCalls = 0;
    const resAuto = await runAutonomousBatch({
      context: fakeContext,
      ledgerPath,
      command: {
        execute: false,
        sites: ['hirist', 'cutshort'],
        limit: 2,
        parallelPortals: true,
        trimTrackers: false,
        lowMemoryEnv: {},
        totalMemBytes: 8 * GIB,
      },
    });

    assert.equal(resAuto.parallel_portals, false);
    assert.equal(resAuto.trim_trackers, true);
    assert.equal(resAuto.low_memory_mode.enabled, true);
    assert.equal(resAuto.low_memory_mode.reason, 'auto_ram');
    assert.equal(resAuto.low_memory_mode.totalRamGb, 8);
    assert.equal(maxConcurrentPages, 1);
    assert.equal(routeCalls, 2);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('dashboard_ui.html includes Low Memory (1-tab) toggle, deviceMemory auto-detection, and single named tab reuse', () => {
  const htmlPath = resolve('autoapply/dashboard_ui.html');
  const html = readFileSync(htmlPath, 'utf8');
  assert.match(html, /id="lowMemoryToggle"/);
  assert.match(html, /Low Memory \(1-tab\)/);
  assert.match(html, /autoapply_job_tab/);
  assert.match(html, /navigator\.deviceMemory/);
  assert.match(html, /autoapply_low_memory_mode/);
});

test('scripts/run_tests.mjs selects concurrency=1 on Windows or low RAM/free RAM and 2 on spacious hosts', () => {
  assert.equal(
    resolveTestConcurrency({ platform: 'win32', env: {}, totalMemBytes: 16 * GIB, freeMemBytes: 8 * GIB }),
    1,
  );
  assert.equal(
    resolveTestConcurrency({ platform: 'darwin', env: {}, totalMemBytes: 8 * GIB, freeMemBytes: 3 * GIB }),
    1,
  );
  assert.equal(
    resolveTestConcurrency({ platform: 'linux', env: {}, totalMemBytes: 16 * GIB, freeMemBytes: 470 * MIB }),
    1,
  );
  assert.equal(
    resolveTestConcurrency({ platform: 'darwin', env: { AUTOAPPLY_LOW_MEMORY: '1' }, totalMemBytes: 32 * GIB, freeMemBytes: 16 * GIB }),
    1,
  );
  assert.equal(
    resolveTestConcurrency({ platform: 'darwin', env: {}, totalMemBytes: 16 * GIB, freeMemBytes: 6 * GIB }),
    2,
  );
  assert.equal(
    resolveTestConcurrency({ platform: 'win32', env: { AUTOAPPLY_TEST_CONCURRENCY: '3' }, totalMemBytes: 8 * GIB, freeMemBytes: 470 * MIB }),
    3,
  );

  const argsWin = buildTestRunnerArgs(['tests/browser_config.test.mjs'], {
    platform: 'win32',
    env: {},
    totalMemBytes: 16 * GIB,
    freeMemBytes: 8 * GIB,
  });
  assert.deepEqual(argsWin, ['--test', '--test-concurrency=1', 'tests/browser_config.test.mjs']);

  const argsExplicit = buildTestRunnerArgs(['--test-concurrency=4', 'tests/low_memory_mode.test.mjs'], {
    platform: 'win32',
    env: {},
    totalMemBytes: 8 * GIB,
    freeMemBytes: 470 * MIB,
  });
  assert.deepEqual(argsExplicit, ['--test', '--test-concurrency=4', 'tests/low_memory_mode.test.mjs']);
});

test('detectAvailableMemoryBytes parses macOS vm_stat, Linux /proc/meminfo MemAvailable, and Windows freemem', () => {
  const sampleVmStat = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               19000.',
    'Pages active:                            350000.',
    'Pages inactive:                          260000.',
    'Pages speculative:                         5000.',
    'Pages throttled:                              0.',
    'Pages wired down:                        180000.',
    'Pages purgeable:                          16000.',
  ].join('\n');
  const expectedDarwin = (19000 + 260000 + 5000 + 16000) * 16384; // 300,000 * 16 KiB = ~4.58 GiB
  assert.equal(parseDarwinVmStat(sampleVmStat), expectedDarwin);
  assert.equal(
    detectAvailableMemoryBytes({
      platform: 'darwin',
      execVmStat: () => sampleVmStat,
      getFreemem: () => 300 * MIB,
      getTotalmem: () => 16 * GIB,
    }),
    expectedDarwin,
  );
  // macOS vm_stat failure falls back to totalmem() instead of misleadingly tiny os.freemem()
  assert.equal(
    detectAvailableMemoryBytes({
      platform: 'darwin',
      execVmStat: () => {
        throw new Error('vm_stat unavailable');
      },
      getFreemem: () => 300 * MIB,
      getTotalmem: () => 16 * GIB,
    }),
    16 * GIB,
  );

  const sampleMeminfo = [
    'MemTotal:       16384000 kB',
    'MemFree:          320000 kB',
    'MemAvailable:    6291456 kB',
    'Buffers:          412000 kB',
  ].join('\n');
  assert.equal(parseLinuxMeminfo(sampleMeminfo), 6291456 * 1024);
  assert.equal(
    detectAvailableMemoryBytes({
      platform: 'linux',
      readMeminfo: () => sampleMeminfo,
      getFreemem: () => 320 * MIB,
    }),
    6291456 * 1024,
  );
  assert.equal(
    detectAvailableMemoryBytes({
      platform: 'linux',
      readMeminfo: () => {
        throw new Error('ENOENT');
      },
      getFreemem: () => 2 * GIB,
    }),
    2 * GIB,
  );

  // Windows uses freemem() (GlobalMemoryStatusEx.ullAvailPhys) so 470 MiB low-RAM trigger works
  assert.equal(
    detectAvailableMemoryBytes({
      platform: 'win32',
      getFreemem: () => 470 * MIB,
      getTotalmem: () => 16 * GIB,
    }),
    470 * MIB,
  );
});
