#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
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
      // Forward value token for flags taking a separate argument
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

function needsSharedBrowser(testFiles) {
  if (process.env.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT) return false;
  if (process.env.AUTOAPPLY_DISABLE_SHARED_BROWSER === '1') return false;
  for (const file of testFiles) {
    const abs = resolve(REPO_ROOT, file);
    try {
      if (!statSync(abs).isFile()) return true;
      const src = readFileSync(abs, 'utf8');
      if (BROWSER_IMPORT_RE.test(src)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

async function launchSharedBrowserServer() {
  const [{ chromium }, { browserOptions }] = await Promise.all([
    import('../autoapply/browser_runtime.mjs'),
    import('../autoapply/browser_config.mjs'),
  ]);
  return chromium.launchServer({
    ...browserOptions({ headless: true }),
    host: '127.0.0.1',
  });
}

async function main() {
  const { flags, files, hasConcurrencyFlag } = parseArgs(process.argv.slice(2));
  const targetFiles = files.length > 0 ? files : discoverDefaultTestFiles();

  const cpuCount = typeof availableParallelism === 'function' ? availableParallelism() : 4;
  const optimalConcurrency = Math.min(Math.max(4, cpuCount), 10);

  let browserServer = null;
  const childEnv = { ...process.env };

  if (needsSharedBrowser(targetFiles)) {
    try {
      browserServer = await launchSharedBrowserServer();
      childEnv.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT = browserServer.wsEndpoint();
    } catch {
      // Graceful fallback: if Chromium cannot launch in a restricted environment,
      // proceed so non-browser tests still execute cleanly.
      browserServer = null;
    }
  }

  let shuttingDown = false;
  const cleanup = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (browserServer) {
      const srv = browserServer;
      browserServer = null;
      await srv.close().catch(() => null);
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
