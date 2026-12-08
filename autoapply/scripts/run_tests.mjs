import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { detectAvailableMemoryBytes, resolveLowMemoryMode } from '../autoapply/browser_config.mjs';

export function resolveTestConcurrency({
  platform = process.platform,
  env = process.env,
  totalMemBytes,
  freeMemBytes,
} = {}) {
  const explicit = Number.parseInt(String(env?.AUTOAPPLY_TEST_CONCURRENCY ?? ''), 10);
  if (Number.isInteger(explicit) && explicit >= 1) {
    return explicit;
  }
  const lowMem = resolveLowMemoryMode({
    env,
    ...(totalMemBytes !== undefined ? { totalMemBytes } : {}),
    ...(freeMemBytes !== undefined ? { freeMemBytes } : {}),
  });
  if (platform === 'win32' || lowMem.enabled) {
    return 1;
  }
  return 2;
}

export function discoverTestFiles(testsDir = resolve(fileURLToPath(new URL('../tests', import.meta.url)))) {
  return readdirSync(testsDir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => join(testsDir, name));
}

export function buildTestRunnerArgs(
  argv = process.argv.slice(2),
  { platform = process.platform, env = process.env, totalMemBytes, freeMemBytes, testsDir } = {},
) {
  const hasExplicitConcurrency = argv.some(
    (arg) => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='),
  );
  const concurrency = resolveTestConcurrency({ platform, env, totalMemBytes, freeMemBytes });
  const positionalFiles = argv.filter((arg) => !arg.startsWith('-'));
  const targetFiles = positionalFiles.length > 0 ? [] : discoverTestFiles(testsDir);
  return [
    '--test',
    ...(hasExplicitConcurrency ? [] : [`--test-concurrency=${concurrency}`]),
    ...argv,
    ...targetFiles,
  ];
}

function isDirectMain() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectMain()) {
  const totalBytes = totalmem();
  const freeBytes = detectAvailableMemoryBytes();
  const args = buildTestRunnerArgs(process.argv.slice(2), {
    totalMemBytes: totalBytes,
    freeMemBytes: freeBytes,
  });
  const child = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    env: process.env,
  });
  if (child.error) {
    console.error(child.error);
    process.exit(1);
  }
  process.exit(child.status ?? 1);
}
