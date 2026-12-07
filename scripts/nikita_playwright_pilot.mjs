import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parsePilotArgs, runPilot } from './playwright_pilot.mjs';

function hasFlag(argv, name) {
  return argv.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

export function buildCompatArgv(rawArgv = process.argv.slice(2), env = process.env) {
  const effectiveArgv = [...rawArgv];
  if (
    !hasFlag(rawArgv, '--pilot-dir')
    && !hasFlag(rawArgv, '--ledger')
    && !env.AUTOAPPLY_PILOT_DIR
    && !env.AUTOAPPLY_LEDGER_PATH
  ) {
    effectiveArgv.push('--pilot-dir', 'private/pilot-2026-12-03');
  }
  if (
    !hasFlag(rawArgv, '--profile-dir')
    && !hasFlag(rawArgv, '--attach-existing')
    && !env.AUTOAPPLY_PROFILE_DIR
  ) {
    effectiveArgv.push('--profile-dir', 'private/nikita-playwright-profile');
  }
  return effectiveArgv;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  try {
    const config = parsePilotArgs(buildCompatArgv(process.argv.slice(2), process.env), process.env);
    await runPilot(config);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
