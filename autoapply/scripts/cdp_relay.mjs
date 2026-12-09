import { join, resolve } from 'node:path';
import { startPersistentCdpRelay } from '../autoapply/cdp_relay.mjs';

function parseArgs(argv = process.argv.slice(2)) {
  let upstreamUrl = 'ws://127.0.0.1:9222/devtools/browser';
  let port = 9228;
  let pilotDir = null;
  let connectTimeoutMs = 180000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--upstream' && argv[i + 1]) {
      upstreamUrl = argv[++i];
    } else if (arg.startsWith('--upstream=')) {
      upstreamUrl = arg.slice('--upstream='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else if (arg === '--pilot-dir' && argv[i + 1]) {
      pilotDir = resolve(argv[++i]);
    } else if (arg.startsWith('--pilot-dir=')) {
      pilotDir = resolve(arg.slice('--pilot-dir='.length));
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      connectTimeoutMs = Number(argv[++i]);
    } else if (arg.startsWith('--timeout-ms=')) {
      connectTimeoutMs = Number(arg.slice('--timeout-ms='.length));
    }
  }

  return { upstreamUrl, port, pilotDir, connectTimeoutMs };
}

async function main() {
  const { upstreamUrl, port, pilotDir, connectTimeoutMs } = parseArgs();
  const statePath = pilotDir ? join(pilotDir, 'cdp-relay.json') : null;

  const relay = await startPersistentCdpRelay({
    upstreamUrl,
    port,
    connectTimeoutMs,
    statePath,
    onUpstreamClose: () => {
      process.exit(0);
    },
  });

  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});

  process.stdout.write(
    `${JSON.stringify({ status: 'ready', wsEndpoint: relay.wsEndpoint, pid: process.pid })}\n`,
  );

  const shutdown = async () => {
    await relay.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (process.platform === 'win32') {
    process.on('SIGBREAK', shutdown);
  }
}

main().catch((err) => {
  process.stderr.write(`${err?.message || String(err)}\n`);
  process.exit(1);
});
