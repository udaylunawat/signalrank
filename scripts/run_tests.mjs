#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TESTS_DIR = join(REPO_ROOT, 'tests');

const BROWSER_IMPORT_RE = /(?:_shared_browser|browser_runtime|from\s+['"]playwright['"]|snapshot_dom|harness2_runner|loopback_probe)/;

function discoverDefaultTestFiles() {
  // Longest-Processing-Time-first (LPT) ordering by file size starts the heaviest
  // browser integration suites at t=0 so no single heavy file creates a tail wait.
  return readdirSync(TESTS_DIR)
    .filter(name => name.endsWith('.test.mjs'))
    .map(name => {
      const rel = join('tests', name);
      let size = 0;
      try { size = statSync(join(TESTS_DIR, name)).size; } catch {}
      return { rel, size };
    })
    .sort((a, b) => (b.size - a.size) || a.rel.localeCompare(b.rel))
    .map(entry => entry.rel);
}

function parseArgs(argv) {
  const flags = [];
  const files = [];
  let hasConcurrencyFlag = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--test-concurrency' || token.startsWith('--test-concurrency=')) {
      hasConcurrencyFlag = true;
    }
    if (token.startsWith('-')) {
      flags.push(token);
      if (
        (token === '--test-concurrency' || token === '--test-name-pattern' ||
          token === '--test-reporter' || token === '--test-reporter-destination' ||
          token === '--test-shard' || token === '--test-timeout') &&
        i + 1 < argv.length &&
        !argv[i + 1].startsWith('-')
      ) {
        flags.push(argv[++i]);
      }
      continue;
    }
    files.push(token);
  }
  return { flags, files, hasConcurrencyFlag };
}

function countBrowserTestFiles(testFiles) {
  if (process.env.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINTS || process.env.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT) {
    return 0;
  }
  if (process.env.AUTOAPPLY_DISABLE_SHARED_BROWSER === '1') return 0;
  let count = 0;
  for (const file of testFiles) {
    const abs = resolve(REPO_ROOT, file);
    try {
      if (!statSync(abs).isFile()) {
        count += 1;
        continue;
      }
      const src = readFileSync(abs, 'utf8');
      if (BROWSER_IMPORT_RE.test(src)) count += 1;
    } catch {
      count += 1;
    }
  }
  return count;
}

async function launchBrowserServerPool(poolSize) {
  if (poolSize <= 0) return [];
  const [{ chromium }, { browserOptions }] = await Promise.all([
    import('../autoapply/browser_runtime.mjs'),
    import('../autoapply/browser_config.mjs'),
  ]);
  const launchOpts = {
    ...browserOptions({ headless: true }),
    host: '127.0.0.1',
  };
  const settled = await Promise.allSettled(
    Array.from({ length: poolSize }, () => chromium.launchServer(launchOpts)),
  );
  return settled
    .filter(item => item.status === 'fulfilled' && item.value)
    .map(item => item.value);
}

async function main() {
  const { flags, files, hasConcurrencyFlag } = parseArgs(process.argv.slice(2));
  const targetFiles = files.length > 0 ? files : discoverDefaultTestFiles();

  const cpuCount = typeof availableParallelism === 'function' ? availableParallelism() : 4;
  const maxPoolSize = Math.min(8, Math.max(4, cpuCount - 2));
  const browserFiles = countBrowserTestFiles(targetFiles);
  const poolSize = Math.min(browserFiles, maxPoolSize);
  const optimalConcurrency = Math.min(Math.max(4, maxPoolSize), 8);

  let browserServers = [];
  let poolDir = null;
  const childEnv = { ...process.env };
  // Never inherit live OpenRouter credentials into automated loopback tests.
  delete childEnv.OPENROUTER_API_KEY;

  if (poolSize > 0) {
    try {
      browserServers = await launchBrowserServerPool(poolSize);
      if (browserServers.length > 0) {
        const endpoints = browserServers.map(srv => srv.wsEndpoint());
        poolDir = mkdtempSync(join(tmpdir(), 'autoapply-browser-pool-'));
        childEnv.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINTS = endpoints.join(',');
        childEnv.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT = endpoints[0];
        childEnv.AUTOAPPLY_TEST_BROWSER_POOL_DIR = poolDir;
      }
    } catch {
      // Graceful fallback: if Chromium cannot launch in a restricted environment,
      // proceed so non-browser tests still execute cleanly.
      browserServers = [];
    }
  }

  let shuttingDown = false;
  const cleanup = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (browserServers.length > 0) {
      const servers = browserServers;
      browserServers = [];
      await Promise.allSettled(servers.map(srv => srv.close().catch(() => null)));
    }
    if (poolDir) {
      const dirToRemove = poolDir;
      poolDir = null;
      try { rmSync(dirToRemove, { recursive: true, force: true }); } catch {}
    }
  };

  const nodeArgs = ['--test'];
  if (!hasConcurrencyFlag) {
    nodeArgs.push(`--test-concurrency=${optimalConcurrency}`);
  }
  nodeArgs.push(...flags, ...targetFiles);

  let exitCode = 1;
  try {
    const child = spawn(process.execPath, nodeArgs, {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: 'inherit',
    });

    const onSignal = signal => {
      try { child.kill(signal); } catch {}
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    exitCode = await new Promise((resolveExit, rejectExit) => {
      child.once('error', rejectExit);
      child.once('exit', (code, signal) => {
        if (signal) resolveExit(128);
        else resolveExit(code ?? 1);
      });
    });

    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  } finally {
    await cleanup();
  }

  process.exit(exitCode);
}

main().catch(err => {
  process.stderr.write(`Test runner error: ${err?.stack ?? err}\n`);
  process.exit(1);
});
