#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  formatApplyHelp,
  parseApplyArgs,
  runOneCommandApply,
} from './autoapply/apply_launcher.mjs';

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseApplyArgs(argv, env);
  if (options.help) {
    process.stdout.write(`${formatApplyHelp()}\n`);
    return { help: true };
  }
  return await runOneCommandApply(options);
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  main().catch((error) => {
    process.stderr.write(`Error: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
