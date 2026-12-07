#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  advancePilotBatch,
  isAttemptKeyBlocked,
  markAttemptUnconfirmed,
  recordReconciliation,
} from '../autoapply/pilot_guard.mjs';

const USAGE = `Usage:
  pilot_ledger.mjs status [--ledger <path>]
  pilot_ledger.mjs advance-batch [--ledger <path>] --id <batchId> --limits <site=n,...> [--deferred <site,...>] --authorization "<reason>"
  pilot_ledger.mjs mark-unconfirmed [--ledger <path>] --attempt-id <uuid> --evidence-path <file> [--note "<text>"]
  pilot_ledger.mjs reconcile [--ledger <path>] --attempt-id <uuid> --key <site:id> --status-observed <status> --evidence-path <file> [--note "<text>"]

Environment:
  AUTOAPPLY_LEDGER_PATH  Default ledger path when --ledger is omitted.`;

function parseFlags(args, allowedFlags) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-h' || token === '--help') {
      flags.help = 'true';
      continue;
    }
    if (!token.startsWith('--')) {
      throw Error(`Unexpected positional argument: ${token}`);
    }
    const eqIdx = token.indexOf('=');
    let key;
    let value;
    if (eqIdx !== -1) {
      key = token.slice(2, eqIdx);
      value = token.slice(eqIdx + 1);
    } else {
      key = token.slice(2);
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) {
        throw Error(`Missing value for --${key}`);
      }
      value = args[i + 1];
      i += 1;
    }
    if (!allowedFlags.has(key)) {
      throw Error(`Unknown flag: --${key}`);
    }
    flags[key] = value;
  }
  return flags;
}

function resolveLedgerPath(flags, env = process.env) {
  const raw = flags.ledger ?? env.AUTOAPPLY_LEDGER_PATH;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw Error('Ledger path required via --ledger <path> or AUTOAPPLY_LEDGER_PATH');
  }
  return resolve(raw);
}

function requireFlag(flags, name) {
  const value = flags[name];
  if (typeof value !== 'string' || !value.trim()) {
    throw Error(`Missing required flag: --${name}`);
  }
  return value;
}

function parseLimits(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw Error('Missing required flag: --limits');
  }
  const limits = {};
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw Error(`Invalid empty entry in --limits: ${raw}`);
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0 || eqIdx === trimmed.length - 1) {
      throw Error(`Invalid limit specification "${trimmed}"; expected <site>=<non-negative integer>`);
    }
    const site = trimmed.slice(0, eqIdx).trim();
    const countRaw = trimmed.slice(eqIdx + 1).trim();
    if (!/^\d+$/.test(countRaw)) {
      throw Error(`Invalid limit count for ${site}: ${countRaw}`);
    }
    limits[site] = Number.parseInt(countRaw, 10);
  }
  return limits;
}

function parseDeferred(raw) {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed.split(',').map(item => item.trim()).filter(Boolean);
}

export function readLedgerStatus(ledgerPath) {
  const resolvedPath = resolve(ledgerPath);
  const ledger = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
    throw Error('Invalid pilot ledger');
  }
  const attempts = Array.isArray(ledger.playwright_attempts) ? ledger.playwright_attempts : [];
  const perSiteCounts = {};
  const seenKeys = new Set();
  for (const attempt of attempts) {
    if (!attempt || typeof attempt !== 'object') continue;
    const site = attempt.site || 'unknown';
    if (!perSiteCounts[site]) {
      perSiteCounts[site] = { total: 0, submitted: 0, unconfirmed: 0, submit_intent: 0 };
    }
    perSiteCounts[site].total += 1;
    if (attempt.status === 'submitted' || attempt.status === 'unconfirmed' || attempt.status === 'submit_intent') {
      perSiteCounts[site][attempt.status] += 1;
    }
    if (typeof attempt.key === 'string' && attempt.key) {
      seenKeys.add(attempt.key);
    }
  }
  const blockedKeys = [...seenKeys]
    .filter(key => isAttemptKeyBlocked(ledger, key))
    .sort();
  return {
    ledger_path: resolvedPath,
    playwright_batch: ledger.playwright_batch ?? null,
    per_site_counts: perSiteCounts,
    reconciled_count: Array.isArray(ledger.reconciliations) ? ledger.reconciliations.length : 0,
    blocked_keys: blockedKeys,
    total_attempts: attempts.length,
  };
}

export function runCli(argv, env = process.env) {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help') {
    process.stdout.write(`${USAGE}\n`);
    return command ? 0 : 1;
  }

  if (command === 'status') {
    const flags = parseFlags(rest, new Set(['ledger']));
    if (flags.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const ledgerPath = resolveLedgerPath(flags, env);
    const summary = readLedgerStatus(ledgerPath);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  if (command === 'advance-batch') {
    const flags = parseFlags(rest, new Set(['ledger', 'id', 'limits', 'deferred', 'authorization']));
    if (flags.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const ledgerPath = resolveLedgerPath(flags, env);
    const id = requireFlag(flags, 'id');
    const limits = parseLimits(requireFlag(flags, 'limits'));
    const deferred = parseDeferred(flags.deferred);
    const authorization = requireFlag(flags, 'authorization');
    const batch = advancePilotBatch(ledgerPath, {
      id,
      limits,
      ...(deferred !== undefined ? { deferred } : {}),
      authorization,
    });
    process.stdout.write(`${JSON.stringify(batch, null, 2)}\n`);
    return 0;
  }

  if (command === 'mark-unconfirmed') {
    const flags = parseFlags(rest, new Set([
      'ledger', 'attempt-id', 'evidence-path', 'note',
    ]));
    if (flags.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const ledgerPath = resolveLedgerPath(flags, env);
    const attemptId = requireFlag(flags, 'attempt-id');
    const evidencePath = requireFlag(flags, 'evidence-path');
    const attempt = markAttemptUnconfirmed(ledgerPath, attemptId, {
      evidencePath,
      note: flags.note,
    });
    process.stdout.write(`${JSON.stringify(attempt, null, 2)}\n`);
    return 0;
  }

  if (command === 'reconcile') {
    const flags = parseFlags(rest, new Set([
      'ledger', 'attempt-id', 'key', 'status-observed', 'evidence-path', 'note',
    ]));
    if (flags.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const ledgerPath = resolveLedgerPath(flags, env);
    const attemptId = requireFlag(flags, 'attempt-id');
    const key = requireFlag(flags, 'key');
    const statusObserved = requireFlag(flags, 'status-observed');
    const evidencePath = requireFlag(flags, 'evidence-path');
    const entry = recordReconciliation(ledgerPath, {
      attemptId,
      key,
      statusObserved,
      evidencePath,
      note: flags.note,
    });
    process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`);
    return 0;
  }

  throw Error(`Unknown command: ${command}`);
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n\n${USAGE}\n`);
    process.exitCode = 1;
  }
}
