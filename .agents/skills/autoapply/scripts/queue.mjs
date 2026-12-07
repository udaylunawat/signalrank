import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { canonicalJob, isAttemptKeyBlocked } from '../../../../autoapply/pilot_guard.mjs';

const HOST_TO_SITE = [
  { match: /(?:^|\.)hirist\.com$/i, site: 'hirist' },
  { match: /(?:^|\.)naukri\.com$/i, site: 'naukri' },
  { match: /(?:^|\.)cutshort\.io$/i, site: 'cutshort' },
  { match: /(?:^|\.)instahyre\.com$/i, site: 'instahyre' },
  { match: /(?:^|\.)greenhouse\.io$/i, site: 'greenhouse' },
  { match: /(?:^|\.)lever\.co$/i, site: 'lever' },
  { match: /(?:^|\.)ashbyhq\.com$/i, site: 'ashby' },
  { match: /(?:^|\.)myworkdayjobs\.com$/i, site: 'workday' },
  { match: /(?:^|\.)hiring\.cafe$/i, site: 'hiringcafe' },
];

export function inferSiteFromUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new Error(`Invalid job URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  for (const rule of HOST_TO_SITE) {
    if (rule.match.test(host)) return rule.site;
  }
  throw new Error(`Unable to infer supported portal site from host: ${host}`);
}

export function normalizeQueueItem(input, { now = new Date().toISOString() } = {}) {
  const url = String(input?.url ?? input?.jobUrl ?? '').trim();
  if (!url) throw new Error('Queue item requires url');
  const site = String(input?.site ?? '').trim().toLowerCase() || inferSiteFromUrl(url);
  const canonical = canonicalJob(site, url);
  const score = Number.isFinite(Number(input?.score)) ? Number(input.score) : 0;
  return {
    key: canonical.key,
    site,
    url: canonical.url,
    title: String(input?.title ?? input?.expectedTitle ?? '').trim(),
    company: String(input?.company ?? '').trim(),
    score,
    source: String(input?.source ?? 'manual').trim(),
    resume_tag: String(input?.resume_tag ?? input?.resumeTag ?? 'default').trim(),
    status: String(input?.status ?? 'queued').trim(),
    added_at: String(input?.added_at ?? now),
    updated_at: String(input?.updated_at ?? now),
    note: input?.note ? String(input.note) : undefined,
  };
}

export function readQueue(queuePath) {
  const abs = resolve(queuePath);
  if (!existsSync(abs)) return [];
  const raw = readFileSync(abs, 'utf8');
  const items = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    items.push(JSON.parse(trimmed));
  }
  return items;
}

export function writeQueueAtomic(queuePath, items) {
  const abs = resolve(queuePath);
  mkdirSync(dirname(abs), { recursive: true });
  const payload = items.map(item => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
  const tmp = `${abs}.${process.pid}.tmp`;
  writeFileSync(tmp, payload, { mode: 0o600 });
  renameSync(tmp, abs);
  return abs;
}

export function appendQueueItems(queuePath, rawItems, { ledger = null, now = new Date().toISOString() } = {}) {
  const existing = readQueue(queuePath);
  const byKey = new Map(existing.map(item => [item.key, item]));
  const added = [];
  const skipped = [];

  for (const raw of rawItems) {
    const item = normalizeQueueItem(raw, { now });
    if (ledger && isAttemptKeyBlocked(ledger, item.key)) {
      skipped.push({ key: item.key, reason: 'already_blocked_in_ledger' });
      continue;
    }
    if (byKey.has(item.key)) {
      skipped.push({ key: item.key, reason: 'duplicate_in_queue' });
      continue;
    }
    byKey.set(item.key, item);
    existing.push(item);
    added.push(item);
  }

  writeQueueAtomic(queuePath, existing);
  return { added, skipped, total: existing.length };
}

export function updateQueueItemStatus(queuePath, key, status, { note = null, now = new Date().toISOString() } = {}) {
  const items = readQueue(queuePath);
  let updated = null;
  for (const item of items) {
    if (item.key === key) {
      item.status = status;
      item.updated_at = now;
      if (note !== null && note !== undefined) item.note = String(note);
      updated = item;
      break;
    }
  }
  if (!updated) throw new Error(`Queue item not found for key: ${key}`);
  writeQueueAtomic(queuePath, items);
  return updated;
}

export function pickNextJobs(queuePath, { site = null, limit = 5, ledger = null } = {}) {
  const items = readQueue(queuePath);
  const targetSite = site ? String(site).trim().toLowerCase() : null;
  const eligible = items.filter(item => {
    if (item.status !== 'queued') return false;
    if (targetSite && item.site !== targetSite) return false;
    if (ledger && isAttemptKeyBlocked(ledger, item.key)) return false;
    return true;
  });
  eligible.sort((a, b) => {
    const scoreDiff = (Number(b.score) || 0) - (Number(a.score) || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return String(a.added_at || '').localeCompare(String(b.added_at || ''));
  });
  return eligible.slice(0, Math.max(0, limit));
}
