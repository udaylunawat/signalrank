#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertLoopbackHost, startDashboardServer } from '../autoapply/dashboard_server.mjs';

function readFlagValue(argv, index, flagName) {
  const arg = argv[index];
  if (arg.startsWith(`${flagName}=`)) {
    return { value: arg.slice(flagName.length + 1), consumed: 0 };
  }
  if (index + 1 >= argv.length || !argv[index + 1]) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return { value: argv[index + 1], consumed: 1 };
}

export function parseDashboardArgs(argv = process.argv.slice(2), env = process.env) {
  let cliPilotDir = '';
  let cliLedgerPath = '';
  let cliHost = '';
  let cliPort = '';
  let cliCdpUrl = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--pilot-dir' || arg.startsWith('--pilot-dir=')) {
      const { value, consumed } = readFlagValue(argv, i, '--pilot-dir');
      cliPilotDir = value;
      i += consumed;
    } else if (arg === '--ledger' || arg.startsWith('--ledger=')) {
      const { value, consumed } = readFlagValue(argv, i, '--ledger');
      cliLedgerPath = value;
      i += consumed;
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const { value, consumed } = readFlagValue(argv, i, '--host');
      cliHost = value;
      i += consumed;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const { value, consumed } = readFlagValue(argv, i, '--port');
      cliPort = value;
      i += consumed;
    } else if (arg === '--cdp-url' || arg.startsWith('--cdp-url=')) {
      const { value, consumed } = readFlagValue(argv, i, '--cdp-url');
      cliCdpUrl = value;
      i += consumed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const rawPilotDir = (cliPilotDir || env.AUTOAPPLY_PILOT_DIR || '').trim();
  const rawLedgerPath = (cliLedgerPath || env.AUTOAPPLY_LEDGER_PATH || '').trim();
  if (!rawPilotDir && !rawLedgerPath) {
    throw new Error(
      'Missing required --pilot-dir (or AUTOAPPLY_PILOT_DIR) or --ledger (or AUTOAPPLY_LEDGER_PATH).'
    );
  }

  const ledgerPath = rawLedgerPath
    ? resolve(rawLedgerPath)
    : resolve(rawPilotDir, 'pilot-ledger.json');
  const pilotDir = rawPilotDir
    ? resolve(rawPilotDir)
    : dirname(ledgerPath);

  const host = assertLoopbackHost((cliHost || env.AUTOAPPLY_DASHBOARD_HOST || '127.0.0.1').trim());
  const rawPort = (cliPort || env.AUTOAPPLY_DASHBOARD_PORT || '4317').trim();
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${rawPort}`);
  }

  const cdpUrl = (cliCdpUrl || env.AUTOAPPLY_CDP_URL || '').trim() || null;

  return { pilotDir, ledgerPath, host, port, cdpUrl };
}

async function main() {
  const config = parseDashboardArgs(process.argv.slice(2), process.env);
  const { url, close } = await startDashboardServer(config);
  process.stdout.write(`${JSON.stringify({
    status: 'dashboard_ready',
    url,
    pilot_dir: config.pilotDir,
    ledger_path: config.ledgerPath,
  })}\n`);

  const shutdown = async () => {
    await close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
