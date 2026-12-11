import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  TIER2_ATS_SITES,
  canonicalExternalKey,
  canonicalJob,
  classifySiteAndUrl,
  getBlockedAttemptKeys,
} from '../../../../autoapply/pilot_guard.mjs';

const HOST_TO_SITE = [
  { match: /(?:^|\.)hirist\.(?:com|tech)$/i, site: 'hirist' },
  { match: /(?:^|\.)naukri\.com$/i, site: 'naukri' },
  { match: /(?:^|\.)cutshort\.io$/i, site: 'cutshort' },
  { match: /(?:^|\.)instahyre\.com$/i, site: 'instahyre' },
  { match: /(?:^|\.)greenhouse\.io$/i, site: 'greenhouse' },
  { match: /(?:^|\.)lever\.co$/i, site: 'lever' },
  { match: /(?:^|\.)ashbyhq\.com$/i, site: 'ashby' },
  { match: /(?:^|\.)(?:myworkdayjobs|myworkdaysite|workday)\.com$/i, site: 'workday' },
  { match: /(?:^|\.)(?:hiring\.cafe|hiringcafe\.com)$/i, site: 'hiringcafe' },
  { match: /(?:^|\.)openingsfirst\.com$/i, site: 'openingsfirst' },
  { match: /(?:^|\.)icims\.com$/i, site: 'icims' },
  { match: /(?:^|\.)taleo\.net$/i, site: 'taleo' },
  { match: /(?:^|\.)successfactors\.(?:com|eu)$/i, site: 'successfactors' },
  { match: /(?:^|\.)smartrecruiters\.com$/i, site: 'smartrecruiters' },
  { match: /(?:^|\.)bamboohr\.com$/i, site: 'bamboohr' },
  { match: /(?:^|\.)workable\.com$/i, site: 'workable' },
];

export function inferSiteFromUrl(rawUrl, { allowGeneric = true, allowLoopback = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new Error(`Invalid job URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credential-bearing URLs are not allowed');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
  if (parsed.protocol === 'http:' && !(allowLoopback && isLoopback)) {
    throw new Error(`Unsupported URL protocol for non-loopback host: ${parsed.protocol}`);
  }
  for (const rule of HOST_TO_SITE) {
    if (rule.match.test(host)) return rule.site;
  }
  if (allowGeneric) return 'company_portal';
  throw new Error(`Unable to infer supported portal site from host: ${host}`);
}

export function classifyQueueUrl(rawUrl, { allowLoopback = false } = {}) {
  return classifySiteAndUrl(rawUrl, { allowLoopback });
}

export function normalizeQueueItem(input, { now = new Date().toISOString(), allowLoopback = false } = {}) {
  const url = String(input?.url ?? input?.jobUrl ?? '').trim();
  if (!url) throw new Error('Queue item requires url');
  const classified = classifySiteAndUrl(url, { allowLoopback });
  const explicitSite = String(input?.site ?? '').trim().toLowerCase();
  const site = explicitSite || classified.site;

  let canonical;
  if (site === 'company_portal' || site === 'custom' || TIER2_ATS_SITES.has(site)) {
    canonical = canonicalExternalKey(site, url, { allowLoopback });
  } else {
    try {
      canonical = canonicalJob(site, url);
    } catch (err) {
      if (explicitSite && explicitSite !== 'company_portal') {
        throw err;
      }
      canonical = canonicalExternalKey(site, url, { allowLoopback });
    }
  }

  const score = Number.isFinite(Number(input?.score)) ? Number(input.score) : 0;
  return {
    key: canonical.key,
    site,
    portal_type: String(input?.portal_type ?? input?.portalType ?? classified.portalType ?? 'indian_portal'),
    tier: Number.isInteger(input?.tier) ? input.tier : classified.tier,
    auto_submit_allowed: input?.auto_submit_allowed !== undefined
      ? Boolean(input.auto_submit_allowed)
      : Boolean(classified.autoSubmitAllowed),
    url: canonical.url,
    title: String(input?.title ?? input?.expectedTitle ?? '').trim(),
    company: String(input?.company ?? '').trim(),
    score,
    source: String(input?.source ?? 'manual').trim(),
    ...(input?.source_site ? { source_site: String(input.source_site) } : {}),
    ...(input?.source_key ? { source_key: String(input.source_key) } : {}),
    ...(input?.source_url ? { source_url: String(input.source_url) } : {}),
    ...(input?.redirected_to_url ? { redirected_to_url: String(input.redirected_to_url) } : {}),
    ...(input?.redirected_to_site ? { redirected_to_site: String(input.redirected_to_site) } : {}),
    ...(input?.external_redirect ? { external_redirect: true } : {}),
    resume_tag: String(input?.resume_tag ?? input?.resumeTag ?? 'default').trim(),
    status: String(input?.status ?? 'queued').trim(),
    added_at: String(input?.added_at ?? now),
    updated_at: String(input?.updated_at ?? now),
    ...(input?.note ? { note: String(input.note) } : {}),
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

export function appendQueueItems(queuePath, rawItems, {
  ledger = null,
  now = new Date().toISOString(),
  allowLoopback = false,
  requeueFailed = false,
} = {}) {
  const existing = readQueue(queuePath);
  const byKey = new Map(existing.map(item => [item.key, item]));
  const blockedKeys = ledger ? getBlockedAttemptKeys(ledger) : null;
  const added = [];
  const skipped = [];
  const requeued = [];

  for (const raw of rawItems) {
    const item = normalizeQueueItem(raw, { now, allowLoopback });
    if (blockedKeys && (blockedKeys.has(item.key) || (item.source_key && blockedKeys.has(item.source_key)))) {
      skipped.push({ key: item.key, reason: 'already_blocked_in_ledger' });
      continue;
    }
    if (byKey.has(item.key)) {
      const prev = byKey.get(item.key);
      if (requeueFailed && prev.status === 'failed') {
        prev.status = 'queued';
        prev.updated_at = now;
        prev.note = 'requeued_on_discover';
        requeued.push(prev);
      } else {
        skipped.push({ key: item.key, reason: 'duplicate_in_queue' });
      }
      continue;
    }
    byKey.set(item.key, item);
    existing.push(item);
    added.push(item);
  }

  writeQueueAtomic(queuePath, existing);
  return { added, skipped, requeued, total: existing.length };
}

export function requeueNonBlockedFailed(queuePath, {
  ledger = null,
  site = null,
  olderThanMs = 0,
  nowMs = Date.now(),
} = {}) {
  const items = readQueue(queuePath);
  const blockedKeys = ledger ? getBlockedAttemptKeys(ledger) : null;
  const nowIso = new Date(nowMs).toISOString();
  let requeued = 0;
  let skipped_blocked = 0;
  const keys = [];

  for (const item of items) {
    if (item.status !== 'failed') continue;
    if (site && item.site !== site) continue;
    if (blockedKeys && (blockedKeys.has(item.key) || (item.source_key && blockedKeys.has(item.source_key)))) {
      skipped_blocked += 1;
      continue;
    }
    if (olderThanMs > 0) {
      const updatedMs = item.updated_at ? Date.parse(item.updated_at) : 0;
      if (!Number.isFinite(updatedMs) || (nowMs - updatedMs) < olderThanMs) {
        continue;
      }
    }
    item.status = 'queued';
    item.updated_at = nowIso;
    item.note = 'requeued_non_blocked_failed';
    requeued += 1;
    keys.push(item.key);
  }

  if (requeued > 0) {
    writeQueueAtomic(queuePath, items);
  }
  return { requeued, skipped_blocked, keys };
}

export function updateQueueItemStatus(queuePath, key, status, {
  note = null,
  extra = null,
  now = new Date().toISOString(),
} = {}) {
  const items = readQueue(queuePath);
  let updated = null;
  for (const item of items) {
    if (item.key === key) {
      item.status = status;
      item.updated_at = now;
      if (note !== null && note !== undefined) item.note = String(note);
      if (extra && typeof extra === 'object') {
        for (const [k, v] of Object.entries(extra)) {
          if (v !== undefined) item[k] = v;
        }
      }
      updated = item;
      break;
    }
  }
  if (!updated) throw new Error(`Queue item not found for key: ${key}`);
  writeQueueAtomic(queuePath, items);
  return updated;
}

/**
 * Record a Naukri/portal -> external company portal redirect hop on the source queue item
 * so full lineage and Simplify vs AutoApply metrics stay visible in jobs.jsonl without dropping the job.
 */
export function recordQueueRedirectHop(queuePath, sourceKey, {
  targetUrl,
  targetSite,
  targetKey = null,
  portalType = 'company_portal',
  status = 'preflight_ready',
  simplifyFilled = null,
  autoapplyFilled = null,
  note = null,
  now = new Date().toISOString(),
} = {}) {
  return updateQueueItemStatus(queuePath, sourceKey, status, {
    note: note ?? `redirected_to:${targetSite || 'company_portal'}`,
    extra: {
      redirected_to_url: targetUrl ? String(targetUrl) : undefined,
      redirected_to_site: targetSite ? String(targetSite) : undefined,
      redirected_to_key: targetKey ? String(targetKey) : undefined,
      redirected_portal_type: portalType ? String(portalType) : undefined,
      ...(simplifyFilled != null ? { simplify_filled: Number(simplifyFilled) || 0 } : {}),
      ...(autoapplyFilled != null ? { autoapply_filled: Number(autoapplyFilled) || 0 } : {}),
    },
    now,
  });
}

export function summarizeQueue(queuePath) {
  const items = readQueue(queuePath);
  const bySite = {};
  const byStatus = {};
  for (const item of items) {
    const s = String(item.site || 'unknown');
    const st = String(item.status || 'queued');
    bySite[s] = (bySite[s] || 0) + 1;
    byStatus[st] = (byStatus[st] || 0) + 1;
  }
  return {
    total: items.length,
    queued: byStatus.queued || 0,
    paused_qa: byStatus.paused_qa || 0,
    filtered_out: byStatus.filtered_out || 0,
    by_site: bySite,
    by_status: byStatus,
  };
}

export function pickNextJobs(queuePath, { site = null, limit = 5, ledger = null, includePreflightReady = false, includePausedQa = false } = {}) {
  const items = readQueue(queuePath);
  const targetSite = site ? String(site).trim().toLowerCase() : null;
  const blockedKeys = ledger ? getBlockedAttemptKeys(ledger) : null;
  const eligible = items.filter(item => {
    const isEligibleStatus =
      item.status === 'queued' ||
      (includePreflightReady && item.status === 'preflight_ready') ||
      (includePausedQa && item.status === 'paused_qa');
    if (!isEligibleStatus) return false;
    if (targetSite && item.site !== targetSite) return false;
    if (blockedKeys && (blockedKeys.has(item.key) || (item.source_key && blockedKeys.has(item.source_key)))) {
      return false;
    }
    return true;
  });
  eligible.sort((a, b) => {
    const scoreDiff = (Number(b.score) || 0) - (Number(a.score) || 0);
    if (scoreDiff !== 0) return scoreDiff;
    const aAt = String(a.added_at || '');
    const bAt = String(b.added_at || '');
    return aAt < bAt ? -1 : (aAt > bAt ? 1 : 0);
  });
  return eligible.slice(0, Math.max(0, limit));
}
