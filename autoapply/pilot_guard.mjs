import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { normalizeQuestionKey, normalizeSavedAnswerValues } from './form_answers.mjs';
import {
  DEFAULT_NEGATIVE_CACHE_TTL_MS,
  DEFAULT_OPENROUTER_CACHE_LIMIT,
  computeFactKeysHash,
  computeOptionsSignature,
} from './openrouter_cache.mjs';

const hosts = {
  cutshort: ['cutshort.io', 'www.cutshort.io'],
  hirist: ['hirist.com', 'www.hirist.com', 'hirist.tech', 'www.hirist.tech'],
  instahyre: ['instahyre.com', 'www.instahyre.com'],
  naukri: ['naukri.com', 'www.naukri.com'],
  hiringcafe: ['hiring.cafe', 'www.hiring.cafe', 'hiringcafe.com', 'www.hiringcafe.com'],
  openingsfirst: ['openingsfirst.com', 'www.openingsfirst.com'],
  greenhouse: ['boards.greenhouse.io', 'job-boards.greenhouse.io'],
  lever: ['jobs.lever.co'],
  ashby: ['jobs.ashbyhq.com'],
  workday: ['myworkdayjobs.com', 'myworkdaysite.com', 'workday.com'],
};
const paths = {
  cutshort: /^\/job\/[A-Za-z0-9][A-Za-z0-9-]*-([A-Za-z0-9]+)\/?$/,
  hirist: /^\/j\/[A-Za-z0-9][A-Za-z0-9-]*-(\d+)\/?$/,
  instahyre: /^\/job-(\d+)(?:-[A-Za-z0-9-]+)?\/?$/,
  naukri: /^\/job-listings-[A-Za-z0-9][A-Za-z0-9-]*-(\d{12})\/?$/,
  hiringcafe: /^\/(?:job|viewjob)\/([A-Za-z0-9_-]+)\/?$/,
  openingsfirst: /^\/(?:jobs?|role|opening)\/([A-Za-z0-9_-]+)\/?$/i,
  greenhouse: /^\/([A-Za-z0-9_-]+)\/jobs\/(\d+)\/?$/,
  lever: /^\/([A-Za-z0-9_.-]+)\/([0-9a-f-]{8,})(?:\/apply)?\/?$/i,
  ashby: /^\/([A-Za-z0-9_.-]+)\/([0-9a-f-]{8,})(?:\/application)?\/?$/i,
  workday: /^\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?[^/]+\/job\/.+$/,
};
const CANONICAL_ORIGINS = {
  cutshort: 'https://cutshort.io',
  hirist: 'https://www.hirist.com',
  instahyre: 'https://www.instahyre.com',
  naukri: 'https://www.naukri.com',
  hiringcafe: 'https://hiring.cafe',
  openingsfirst: 'https://openingsfirst.com',
  lever: 'https://jobs.lever.co',
  ashby: 'https://jobs.ashbyhq.com',
};
export const TIER1_ATS_SITES = new Set(['greenhouse', 'lever', 'ashby', 'workday']);
export const TIER2_ATS_SITES = new Set([
  'icims', 'taleo', 'successfactors', 'smartrecruiters', 'bamboohr', 'workable',
]);
export const INDIAN_PORTAL_SITES = new Set(['naukri', 'cutshort', 'hirist', 'instahyre']);
export const AGGREGATOR_SITES = new Set(['hiringcafe', 'openingsfirst']);
export const ALL_SUPPORTED_SITES = [
  'naukri', 'cutshort', 'hirist', 'instahyre',
  'hiringcafe', 'openingsfirst',
  'greenhouse', 'lever', 'ashby', 'workday',
  'icims', 'taleo', 'successfactors', 'smartrecruiters', 'bamboohr', 'workable',
  'company_portal',
];
const ALL_SUPPORTED_SITES_SET = new Set(ALL_SUPPORTED_SITES);
const TIER2_HOST_RULES = [
  { site: 'icims', re: /(?:^|\.)icims\.com$/i },
  { site: 'taleo', re: /(?:^|\.)taleo\.net$/i },
  { site: 'successfactors', re: /(?:^|\.)successfactors\.(?:com|eu)$/i },
  { site: 'smartrecruiters', re: /(?:^|\.)smartrecruiters\.com$/i },
  { site: 'bamboohr', re: /(?:^|\.)bamboohr\.com$/i },
  { site: 'workable', re: /(?:^|\.)workable\.com$/i },
];
const statuses = new Set(['submit_intent', 'submitted', 'unconfirmed']);
const reconciliationStatuses = new Set(['not_applied_observed', 'submitted_observed', 'closed_observed']);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export const MAX_BATCH_SITE_LIMIT = 25;
const LOCK_RETRY_DELAYS_MS = [15, 18, 20, 20, 22, 25];
const LOCK_WAIT_SAB = new Int32Array(new SharedArrayBuffer(4));

function isFileLockStale(lockPath, staleMs = 30000) {
  try {
    const st = statSync(lockPath);
    return (Date.now() - st.mtimeMs) > staleMs;
  } catch {
    return false;
  }
}

export function acquireFileLock(lockPath, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  const resolvedLockPath = resolve(lockPath);
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let delayMs = 15;
  while (true) {
    try {
      const fd = openSync(resolvedLockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, created_at: Date.now() }));
      } catch {}
      return { fd, lockPath: resolvedLockPath };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (isFileLockStale(resolvedLockPath, staleMs)) {
        try {
          unlinkSync(resolvedLockPath);
          continue;
        } catch (unlinkErr) {
          if (unlinkErr?.code === 'ENOENT') continue;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw Error('Pilot ledger is locked; reconcile before continuing');
      }
      Atomics.wait(LOCK_WAIT_SAB, 0, 0, Math.min(delayMs, remaining));
      delayMs = Math.min(50, delayMs + 5);
    }
  }
}

export function releaseFileLock(handle) {
  if (!handle || typeof handle !== 'object') return;
  if (handle.fd !== undefined && handle.fd !== null) {
    try { closeSync(handle.fd); } catch {}
  }
  if (typeof handle.lockPath === 'string' && handle.lockPath) {
    try { unlinkSync(handle.lockPath); } catch {}
  }
}

export function isHostAllowedForSite(urlString, site, { directOnly = false, allowedHosts = null } = {}) {
  if (typeof urlString !== 'string' || !urlString.trim()) {
    return { allowed: false, host: null, reason: 'invalid_url' };
  }
  let parsed;
  try {
    parsed = new URL(urlString.trim());
  } catch {
    return { allowed: false, host: null, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, host: null, reason: 'invalid_url' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return { allowed: false, host: null, reason: 'invalid_url' };
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
    return { allowed: true, host, reason: 'loopback_allowed' };
  }
  const explicitList = Array.isArray(allowedHosts)
    ? allowedHosts.map(d => String(d ?? '').trim().toLowerCase().replace(/^\.+/, '')).filter(Boolean)
    : [];
  if (explicitList.length > 0) {
    const matched = explicitList.some(d => host === d || host.endsWith(`.${d}`));
    return { allowed: matched, host, reason: matched ? 'allowed_portal_host' : 'external_host_blocked' };
  }
  if (directOnly !== true) {
    return { allowed: true, host, reason: 'unrestricted' };
  }
  const siteKey = String(site ?? '').trim().toLowerCase();
  const allowed = isAllowedCanonicalHost(siteKey, host);
  return { allowed, host, reason: allowed ? 'allowed_portal_host' : 'external_host_blocked' };
}

function isAllowedCanonicalHost(site, hostname) {
  const lower = String(hostname ?? '').toLowerCase();
  if (site === 'workday') {
    return /^(?:[a-z0-9-]+\.)+(?:myworkdayjobs|myworkdaysite|workday)\.com$/i.test(lower);
  }
  if (site === 'greenhouse') {
    return hosts.greenhouse.includes(lower) || /^(?:[a-z0-9-]+\.)+greenhouse\.io$/i.test(lower);
  }
  if (site === 'lever') {
    return hosts.lever.includes(lower) || /^(?:[a-z0-9-]+\.)+lever\.co$/i.test(lower);
  }
  if (site === 'ashby') {
    return hosts.ashby.includes(lower) || /^(?:[a-z0-9-]+\.)+ashbyhq\.com$/i.test(lower);
  }
  return Boolean(hosts[site]?.includes(lower));
}

export function canonicalJob(site, rawUrl) {
  const url = new URL(rawUrl);
  const hostLower = url.hostname.toLowerCase();
  const hostOk = isAllowedCanonicalHost(site, hostLower);
  if (!Object.hasOwn(hosts, site) || url.protocol !== 'https:' ||
      !hostOk || url.username || url.password ||
      url.port) throw Error('Unsupported job destination');
  const match = paths[site].exec(url.pathname);
  if (!match) throw Error('Unsupported job posting path');
  let posting_id;
  if (site === 'workday') {
    const tenant = hostLower.split('.')[0];
    const lastSeg = url.pathname.replace(/\/apply\/?$/i, '').replace(/\/$/, '').split('/').pop();
    posting_id = `${tenant}:${lastSeg}`;
  } else if (site === 'greenhouse') {
    posting_id = `${match[1].toLowerCase()}:${match[2]}`;
  } else if (site === 'lever' || site === 'ashby') {
    posting_id = `${match[1].toLowerCase()}:${match[2].toLowerCase()}`;
  } else {
    posting_id = match[2] ? `${match[1]}:${match[2]}` : match[1];
  }
  let origin;
  if (site === 'greenhouse' || site === 'workday') {
    origin = `https://${hostLower}`;
  } else if (site === 'hirist' && hostLower.endsWith('hirist.tech')) {
    origin = 'https://www.hirist.tech';
  } else if ((site === 'lever' || site === 'ashby') && !hosts[site].includes(hostLower)) {
    origin = `https://${hostLower}`;
  } else {
    origin = CANONICAL_ORIGINS[site];
  }
  const cleanPath = site === 'greenhouse'
    ? `/${match[1].toLowerCase()}/jobs/${match[2]}`
    : url.pathname.replace(/\/$/, '');
  return {
    site, posting_id, key: `${site}:${posting_id}`,
    url: `${origin}${cleanPath}`,
  };
}

/**
 * Deterministic key & sanitized URL for Tier-2 assisted ATS or generic company portals.
 * Never accepted by claimPilotAttempt (which enforces strict live-submit allowlists).
 */
export function canonicalExternalKey(site, rawUrl, { allowLoopback = false } = {}) {
  const parsed = new URL(String(rawUrl ?? '').trim());
  const host = parsed.hostname.toLowerCase();
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.protocol === 'http:' && !(allowLoopback && isLoopback)) {
    throw Error('Non-loopback external job URL must use https:');
  }
  if (parsed.username || parsed.password) {
    throw Error('Credential-bearing URLs are not allowed');
  }
  const normalizedSite = String(site || 'company_portal').trim().toLowerCase();
  const cleanPath = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
  const cleanUrl = `${parsed.origin}${cleanPath}`;
  const idHash = digest(Buffer.from(`${host}${cleanPath}`)).slice(0, 12);
  return {
    site: normalizedSite,
    posting_id: `${host}:${idHash}`,
    key: `${normalizedSite}:${host}:${idHash}`,
    url: cleanUrl,
  };
}

/**
 * Auto-detect site, category, tier, and canonical identity for ANY supported job URL.
 */
export function classifySiteAndUrl(rawUrl, { allowLoopback = false } = {}) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) throw Error('Job URL is required');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Error(`Invalid job URL: ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw Error('Credential-bearing URLs are not allowed');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.protocol === 'http:' && !(allowLoopback && isLoopback)) {
    throw Error(`Unsupported URL protocol for non-loopback host: ${parsed.protocol}`);
  }

  const cleanUrl = `${parsed.origin}${(parsed.pathname || '/').replace(/\/+$/, '') || '/'}`;
  const tryCanonical = (site, category, tier, autoSubmitAllowed) => {
    try {
      const c = canonicalJob(site, parsed.toString());
      return {
        site,
        category,
        tier,
        autoSubmitAllowed,
        canonicalKey: c.key,
        canonicalUrl: c.url,
        postingId: c.posting_id,
        host,
        url: c.url,
        portalType: category,
        reason: null,
      };
    } catch {
      const ext = canonicalExternalKey(site, parsed.toString(), { allowLoopback });
      return {
        site,
        category,
        tier: tier === 1 && TIER1_ATS_SITES.has(site) ? 2 : tier,
        autoSubmitAllowed: false,
        canonicalKey: ext.key,
        canonicalUrl: ext.url,
        postingId: ext.posting_id,
        host,
        url: cleanUrl,
        portalType: category,
        reason: 'non_canonical_posting_path',
      };
    }
  };

  if (/(?:^|\.)naukri\.com$/i.test(host)) return tryCanonical('naukri', 'indian_portal', 1, true);
  if (/(?:^|\.)cutshort\.io$/i.test(host)) return tryCanonical('cutshort', 'indian_portal', 1, true);
  if (/(?:^|\.)hirist\.(?:com|tech)$/i.test(host)) return tryCanonical('hirist', 'indian_portal', 1, true);
  if (/(?:^|\.)instahyre\.com$/i.test(host)) return tryCanonical('instahyre', 'indian_portal', 1, true);
  if (/(?:^|\.)(?:hiring\.cafe|hiringcafe\.com)$/i.test(host)) return tryCanonical('hiringcafe', 'aggregator', 1, false);
  if (/(?:^|\.)openingsfirst\.com$/i.test(host)) return tryCanonical('openingsfirst', 'aggregator', 1, false);
  if (/(?:^|\.)greenhouse\.io$/i.test(host)) return tryCanonical('greenhouse', 'tier1_ats', 1, true);
  if (/(?:^|\.)lever\.co$/i.test(host)) return tryCanonical('lever', 'tier1_ats', 1, true);
  if (/(?:^|\.)ashbyhq\.com$/i.test(host)) return tryCanonical('ashby', 'tier1_ats', 1, true);
  if (/(?:^|\.)(?:myworkdayjobs|myworkdaysite|workday)\.com$/i.test(host)) return tryCanonical('workday', 'tier1_ats', 1, true);

  for (const rule of TIER2_HOST_RULES) {
    if (rule.re.test(host)) {
      const ext = canonicalExternalKey(rule.site, parsed.toString(), { allowLoopback });
      return {
        site: rule.site,
        category: 'tier2_ats',
        tier: 2,
        autoSubmitAllowed: false,
        canonicalKey: ext.key,
        canonicalUrl: ext.url,
        postingId: ext.posting_id,
        host,
        url: ext.url,
        portalType: 'tier2_ats',
        reason: 'tier2_assisted_draft_only',
      };
    }
  }

  const ext = canonicalExternalKey('company_portal', parsed.toString(), { allowLoopback });
  return {
    site: 'company_portal',
    category: 'company_portal',
    tier: 2,
    autoSubmitAllowed: false,
    canonicalKey: ext.key,
    canonicalUrl: ext.url,
    postingId: ext.posting_id,
    host,
    url: ext.url,
    portalType: 'company_portal',
    reason: 'generic_company_portal_draft_only',
  };
}

const FILE_DIGEST_CACHE = new Map();
const MAX_FILE_DIGEST_CACHE = 256;
const PDF_MAGIC = Buffer.from('%PDF-');

function inspectLocalFileCached(rawPath) {
  const resolvedPath = resolve(rawPath);
  const st = statSync(resolvedPath, { bigint: true });
  if (!st.isFile()) return null;
  const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const cached = FILE_DIGEST_CACHE.get(resolvedPath);
  if (cached && cached.sig === sig) return cached;
  const bytes = readFileSync(resolvedPath);
  const entry = {
    sig,
    resolvedPath,
    size: Number(st.size),
    isPdf: bytes.length >= 5 && bytes.subarray(0, 5).equals(PDF_MAGIC),
    sha256: digest(bytes),
  };
  if (FILE_DIGEST_CACHE.size >= MAX_FILE_DIGEST_CACHE) {
    FILE_DIGEST_CACHE.delete(FILE_DIGEST_CACHE.keys().next().value);
  }
  FILE_DIGEST_CACHE.set(resolvedPath, entry);
  return entry;
}

function mutate(ledgerPath, operation, { durable = true } = {}) {
  const path = resolve(ledgerPath);
  const lockPath = `${path}.lock`;
  let lock;
  for (let attempt = 0; ; attempt += 1) {
    try {
      lock = openSync(lockPath, 'wx', 0o600);
      break;
    } catch (err) {
      if (err?.code === 'EEXIST' && attempt < LOCK_RETRY_DELAYS_MS.length) {
        Atomics.wait(LOCK_WAIT_SAB, 0, 0, LOCK_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw Error('Pilot ledger is locked; reconcile before continuing');
    }
  }
  try {
    const ledger = JSON.parse(readFileSync(path, 'utf8'));
    if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
      throw Error('Invalid pilot ledger');
    }
    const result = operation(ledger);
    const temporary = `${path}.${randomUUID()}.tmp`;
    const serialized = `${JSON.stringify(ledger, null, 2)}\n`;
    if (durable) {
      let fd;
      try {
        fd = openSync(temporary, 'wx', 0o600);
        writeFileSync(fd, serialized);
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(temporary, path);
      } finally {
        if (fd !== undefined) closeSync(fd);
        if (existsSync(temporary)) unlinkSync(temporary);
      }
    } else {
      try {
        writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, path);
      } finally {
        if (existsSync(temporary)) unlinkSync(temporary);
      }
    }
    return result;
  } finally {
    closeSync(lock);
    unlinkSync(lockPath);
  }
}

function attemptsOf(ledger) {
  if (ledger.playwright_attempts === undefined) ledger.playwright_attempts = [];
  if (!Array.isArray(ledger.playwright_attempts) ||
      ledger.playwright_attempts.some(attempt => !attempt ||
        typeof attempt.id !== 'string' || typeof attempt.batch_id !== 'string' ||
        !Object.hasOwn(hosts, attempt.site) || typeof attempt.key !== 'string' ||
        !statuses.has(attempt.status))) throw Error('Invalid or unknown attempt state');
  return ledger.playwright_attempts;
}

function hasValidEvidenceFile(rec) {
  if (typeof rec.evidence_path !== 'string' || !rec.evidence_path.trim()) return false;
  try {
    const info = inspectLocalFileCached(rec.evidence_path);
    if (!info) return false;
    if (typeof rec.evidence_sha256 === 'string' && rec.evidence_sha256) {
      if (info.sha256 !== rec.evidence_sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function getBlockedAttemptKeys(ledger) {
  const blocked = new Set();
  if (!ledger || typeof ledger !== 'object') return blocked;
  const attempts = attemptsOf(ledger);
  if (attempts.length === 0) return blocked;
  const reconciliations = Array.isArray(ledger.reconciliations) ? ledger.reconciliations : [];
  const recsByAttempt = new Map();
  for (const rec of reconciliations) {
    if (!rec || !rec.attempt_id) continue;
    let bucket = recsByAttempt.get(rec.attempt_id);
    if (!bucket) {
      bucket = [];
      recsByAttempt.set(rec.attempt_id, bucket);
    }
    bucket.push(rec);
  }

  const attemptsByKey = new Map();
  const addKey = (k, attempt) => {
    if (typeof k !== 'string' || !k) return;
    let bucket = attemptsByKey.get(k);
    if (!bucket) {
      bucket = [];
      attemptsByKey.set(k, bucket);
    }
    bucket.push(attempt);
  };
  for (const attempt of attempts) {
    addKey(attempt.key, attempt);
    if (attempt.source_key && attempt.source_key !== attempt.key) {
      addKey(attempt.source_key, attempt);
    }
  }

  for (const [key, priorAttempts] of attemptsByKey.entries()) {
    const canRetry = priorAttempts.every(attempt => {
      if (attempt.status !== 'unconfirmed') return false;
      const attemptRecs = recsByAttempt.get(attempt.id);
      if (!attemptRecs || attemptRecs.length === 0) return false;
      if (attemptRecs.some(rec =>
        rec.status_observed === 'submitted_observed' || rec.status_observed === 'closed_observed',
      )) {
        return false;
      }
      return attemptRecs.some(rec =>
        (rec.key === attempt.key || rec.key === key) &&
        rec.status_observed === 'not_applied_observed' &&
        hasValidEvidenceFile(rec),
      );
    });
    if (!canRetry) blocked.add(key);
  }
  return blocked;
}

export function isAttemptKeyBlocked(ledger, key) {
  if (typeof key !== 'string' || !key) return false;
  const attempts = attemptsOf(ledger);
  let priorAttempts = null;
  for (const attempt of attempts) {
    if (attempt.key === key || attempt.source_key === key) {
      if (!priorAttempts) priorAttempts = [];
      priorAttempts.push(attempt);
    }
  }
  if (!priorAttempts) return false;
  const reconciliations = Array.isArray(ledger.reconciliations) ? ledger.reconciliations : [];
  const canRetryAfterReconciliation = priorAttempts.every(attempt => {
    if (attempt.status !== 'unconfirmed') return false;
    let hasNotApplied = false;
    for (const rec of reconciliations) {
      if (!rec || rec.attempt_id !== attempt.id) continue;
      if (rec.status_observed === 'submitted_observed' || rec.status_observed === 'closed_observed') {
        return false;
      }
      if (!hasNotApplied &&
          (rec.key === attempt.key || rec.key === key) &&
          rec.status_observed === 'not_applied_observed' &&
          hasValidEvidenceFile(rec)) {
        hasNotApplied = true;
      }
    }
    return hasNotApplied;
  });
  return !canRetryAfterReconciliation;
}

export function claimPilotAttempt(ledgerPath, {
  site, jobUrl, resumePath, resumeSha256, batchId, sourceKey,
}) {
  const job = canonicalJob(site, jobUrl);
  const normalizedSourceKey = typeof sourceKey === 'string' && sourceKey.trim() ? sourceKey.trim() : undefined;
  if (typeof batchId !== 'string' || !batchId.trim()) throw Error('Batch ID required');
  if (typeof resumeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(resumeSha256)) {
    throw Error('Exact resume SHA-256 required');
  }
  const resume_path = resolve(resumePath);
  if (!/\.pdf$/i.test(resume_path)) {
    throw Error('Resume must be a local PDF file');
  }
  const resumeInfo = inspectLocalFileCached(resume_path);
  if (!resumeInfo) {
    throw Error('Resume must be a local PDF file');
  }
  if (!resumeInfo.isPdf || resumeInfo.sha256 !== resumeSha256) {
    throw Error('Resume content or hash mismatch');
  }
  return mutate(ledgerPath, ledger => {
    const batch = ledger.playwright_batch;
    const siteLimit = batch?.limits?.[site];
    if (
      !batch ||
      batch.id !== batchId ||
      !Number.isInteger(siteLimit) ||
      siteLimit < 1 ||
      siteLimit > MAX_BATCH_SITE_LIMIT ||
      batch.deferred?.includes(site)
    ) {
      throw Error('Application batch is not authorized');
    }
    const attempts = attemptsOf(ledger);
    if (isAttemptKeyBlocked(ledger, job.key) || (normalizedSourceKey && isAttemptKeyBlocked(ledger, normalizedSourceKey))) {
      throw Error('Posting already has an attempt; reconcile before retrying');
    }
    const prior = ledger.sites?.[site];
    if (prior?.job_url && canonicalJob(site, prior.job_url).key === job.key &&
        (prior.submissions > 0 || /submit|unconfirmed/i.test(prior.status ?? ''))) {
      throw Error('Posting was already submitted or has an uncertain outcome');
    }
    if (attempts.filter(attempt => attempt.batch_id === batchId && attempt.site === site).length >= siteLimit) {
      throw Error('Application limit reached for this site and batch');
    }
    const attempt = {
      id: randomUUID(), batch_id: batchId, site, key: job.key,
      ...(normalizedSourceKey ? { source_key: normalizedSourceKey } : {}),
      job_url: job.url, resume_path, resume_sha256: resumeSha256,
      status: 'submit_intent', created_at: new Date().toISOString(),
    };
    attempts.push(attempt);
    return { ...attempt };
  });
}

export function hashProfileIdentity(identity) {
  const normalized = String(identity ?? '').trim().toLowerCase();
  return normalized ? digest(Buffer.from(normalized)) : null;
}

export function isSharedProfileResumeCurrent(ledger, site, resumeSha256, { accountHash = null } = {}) {
  if (typeof resumeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(resumeSha256)) {
    return false;
  }
  const siteState = ledger?.sites?.[site];
  if (!siteState || siteState.uploaded_resume_sha256 !== resumeSha256) {
    return false;
  }
  if (accountHash && siteState.uploaded_resume_account_hash &&
      siteState.uploaded_resume_account_hash !== accountHash) {
    return false;
  }
  return true;
}

export function recordSharedProfileResumeUpload(ledgerPath, site, {
  resumeSha256, fileName = null, accountHash = null,
}) {
  if (typeof site !== 'string' || !site.trim()) throw Error('Site required');
  if (typeof resumeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(resumeSha256)) {
    throw Error('Exact resume SHA-256 required');
  }
  return mutate(ledgerPath, ledger => {
    if (!ledger.sites || typeof ledger.sites !== 'object') ledger.sites = {};
    const siteState = ledger.sites[site] && typeof ledger.sites[site] === 'object'
      ? ledger.sites[site]
      : (ledger.sites[site] = {});
    siteState.uploaded_resume_sha256 = resumeSha256;
    if (fileName) siteState.uploaded_resume_name = String(fileName);
    siteState.uploaded_resume_at = new Date().toISOString();
    if (accountHash) siteState.uploaded_resume_account_hash = String(accountHash);
    return { ...siteState };
  });
}

export function updatePilotAttempt(ledgerPath, attemptId, { status, evidencePath }) {
  if (!['submitted', 'unconfirmed'].includes(status)) throw Error('Unsupported outcome');
  const evidence_path = resolve(evidencePath);
  if (!statSync(evidence_path).isFile()) throw Error('Local evidence file required');
  const evidence_sha256 = digest(readFileSync(evidence_path));
  return mutate(ledgerPath, ledger => {
    const attempt = attemptsOf(ledger).find(item => item.id === attemptId);
    if (!attempt) throw Error('Unknown application attempt');
    if (attempt.status !== 'submit_intent') {
      if (attempt.status === status && attempt.evidence_path === evidence_path &&
          attempt.evidence_sha256 === evidence_sha256) return { ...attempt };
      throw Error('Application outcome is immutable; reconcile separately');
    }
    Object.assign(attempt, {
      status, evidence_path, evidence_sha256, updated_at: new Date().toISOString(),
    });
    return { ...attempt };
  });
}

export function advancePilotBatch(ledgerPath, {
  id, limits, deferred = ['instahyre'], authorization, now = new Date().toISOString(),
}) {
  if (typeof id !== 'string' || !id.trim()) throw Error('Batch ID required');
  if (typeof authorization !== 'string' || !authorization.trim()) {
    throw Error('Batch authorization required');
  }
  if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.keys(limits).length === 0) {
    throw Error('Valid batch limits required');
  }
  const normalizedLimits = {};
  for (const [site, limit] of Object.entries(limits)) {
    if (!Object.hasOwn(hosts, site)) throw Error(`Unsupported site in limits: ${site}`);
    if (!Number.isInteger(limit) || limit < 0 || limit > MAX_BATCH_SITE_LIMIT) {
      throw Error(`Invalid limit for ${site}; integer 0..${MAX_BATCH_SITE_LIMIT} required`);
    }
    normalizedLimits[site] = limit;
  }
  if (!Array.isArray(deferred) || deferred.some(site => typeof site !== 'string' || !Object.hasOwn(hosts, site))) {
    throw Error('Invalid deferred site list');
  }
  const normalizedDeferred = [...new Set(deferred)];

  return mutate(ledgerPath, ledger => {
    if (ledger.playwright_batch?.id === id) {
      throw Error(`Batch ID already active: ${id}`);
    }
    const history = Array.isArray(ledger.playwright_batch_history) ? ledger.playwright_batch_history : [];
    if (history.some(entry => entry && entry.id === id)) {
      throw Error(`Batch ID already exists in history: ${id}`);
    }
    if (ledger.playwright_batch !== undefined) {
      if (!Array.isArray(ledger.playwright_batch_history)) ledger.playwright_batch_history = [];
      ledger.playwright_batch_history.push(ledger.playwright_batch);
    }
    ledger.playwright_batch = {
      id,
      limits: normalizedLimits,
      deferred: normalizedDeferred,
      authorization,
      updated_at: now,
    };
    return {
      ...ledger.playwright_batch,
      limits: { ...ledger.playwright_batch.limits },
      deferred: [...ledger.playwright_batch.deferred],
    };
  });
}

export function markAttemptUnconfirmed(ledgerPath, attemptId, {
  evidencePath, note, now = new Date().toISOString(),
} = {}) {
  if (typeof attemptId !== 'string' || !attemptId.trim()) {
    throw Error('Attempt ID required');
  }
  if (typeof evidencePath !== 'string' || !evidencePath.trim()) {
    throw Error('Local evidence file required');
  }
  const evidence_path = resolve(evidencePath);
  if (!statSync(evidence_path).isFile()) {
    throw Error('Local evidence file required');
  }
  const evidence_sha256 = digest(readFileSync(evidence_path));
  return mutate(ledgerPath, ledger => {
    const attempt = attemptsOf(ledger).find(item => item.id === attemptId);
    if (!attempt) throw Error('Unknown application attempt');
    if (attempt.status === 'submitted') {
      throw Error('Cannot mark a submitted attempt as unconfirmed');
    }
    if (attempt.status === 'unconfirmed') {
      if (attempt.evidence_path === evidence_path && attempt.evidence_sha256 === evidence_sha256) {
        return { ...attempt };
      }
      throw Error('Application outcome is immutable; reconcile separately');
    }
    Object.assign(attempt, {
      status: 'unconfirmed',
      evidence_path,
      evidence_sha256,
      updated_at: now,
      ...(note ? { note: String(note) } : {}),
    });
    return { ...attempt };
  });
}

export function recordReconciliation(ledgerPath, {
  attemptId, key, statusObserved, evidencePath, note, now = new Date().toISOString(),
}) {
  if (!reconciliationStatuses.has(statusObserved)) {
    throw Error('Unsupported reconciliation status');
  }
  if (typeof attemptId !== 'string' || !attemptId.trim()) {
    throw Error('Attempt ID required');
  }
  const keyMatch = typeof key === 'string' ? /^([a-z]+):([A-Za-z0-9_.:-]+)$/.exec(key) : null;
  if (!keyMatch || !Object.hasOwn(hosts, keyMatch[1])) {
    throw Error('Invalid attempt key format; expected <site>:<id>');
  }
  if (typeof evidencePath !== 'string' || !evidencePath.trim()) {
    throw Error('Local evidence file required');
  }
  const evidence_path = resolve(evidencePath);
  if (!statSync(evidence_path).isFile()) {
    throw Error('Local evidence file required');
  }
  const evidence_sha256 = digest(readFileSync(evidence_path));

  return mutate(ledgerPath, ledger => {
    const attempt = attemptsOf(ledger).find(item => item.id === attemptId);
    if (!attempt) throw Error('Unknown application attempt');
    if (attempt.status === 'submitted') {
      throw Error('Cannot reconcile a submitted attempt');
    }
    if (attempt.key !== key) throw Error('Attempt key mismatch');
    if (!Array.isArray(ledger.reconciliations)) ledger.reconciliations = [];
    const conflicting = ledger.reconciliations.find(rec =>
      rec &&
      rec.attempt_id === attemptId &&
      rec.status_observed !== statusObserved,
    );
    if (conflicting) {
      throw Error('Conflicting reconciliation status for attempt');
    }
    const existing = ledger.reconciliations.find(rec =>
      rec &&
      rec.attempt_id === attemptId &&
      rec.key === key &&
      rec.status_observed === statusObserved &&
      rec.evidence_path === evidence_path &&
      (!rec.evidence_sha256 || rec.evidence_sha256 === evidence_sha256),
    );
    if (existing) return { ...existing };

    const entry = {
      attempt_id: attemptId,
      key,
      status_observed: statusObserved,
      reconciled_at: now,
      evidence_path,
      evidence_sha256,
      ...(note ? { note: String(note) } : {}),
    };
    ledger.reconciliations.push(entry);
    return { ...entry };
  });
}

const NUMERIC_OR_STRING_FACT_FIELDS = new Set([
  'current_ctc_lpa',
  'fixed_ctc_lpa',
  'variable_ctc_lpa',
  'expected_ctc_lpa',
  'notice_days',
  'experience_years',
  'relevant_experience_years',
]);
const ARRAY_FACT_FIELDS = new Set(['relocation_cities', 'preferred_locations']);
const CUTSHORT_PREF_FIELDS = [
  'current_city',
  'current_salary_lpa',
  'desired_salary_lpa',
  'notice_period_days',
  'notice_period_label',
  'employment_status',
  'notice_end_date',
  'college',
  'linkedin_url',
  'achievements',
  'intro_message',
];
const CUTSHORT_NUMERIC_FIELDS = new Set([
  'current_salary_lpa',
  'desired_salary_lpa',
  'notice_period_days',
]);
const FACT_TO_CUTSHORT_MAP = [
  ['city', 'current_city'],
  ['current_ctc_lpa', 'current_salary_lpa'],
  ['expected_ctc_lpa', 'desired_salary_lpa'],
  ['notice_days', 'notice_period_days'],
  ['notice_period_label', 'notice_period_label'],
  ['employment_status', 'employment_status'],
  ['notice_end_date', 'notice_end_date'],
  ['college', 'college'],
  ['linkedin_url', 'linkedin_url'],
];
export const ALLOWED_QA_SITES = new Set([
  'all', 'naukri', 'hirist', 'cutshort', 'instahyre',
  'hiringcafe', 'openingsfirst',
  'greenhouse', 'lever', 'ashby', 'workday',
  'icims', 'taleo', 'successfactors', 'smartrecruiters', 'bamboohr', 'workable',
  'company_portal', 'custom',
]);
const ALLOWED_QA_CONTROL_TYPES = new Set(['any', 'text', 'radio', 'checkbox', 'chip']);
const ALLOWED_OPENROUTER_PURPOSES = new Set(['facts', 'requirements']);
const ALLOWED_OPENROUTER_CONTROL_TYPES = new Set(['any', 'text', 'radio', 'checkbox', 'select', 'chip']);
const OPENROUTER_FACT_ID_RE = /^[_a-z][a-z0-9_]{0,63}$/i;
const MAX_CACHE_ALIASES = 12;

function appendDistinctAlias(entry, alias, baseQuestion = entry.question) {
  if (typeof alias !== 'string') return;
  const trimmed = alias.trim();
  if (!trimmed) return;
  const aliasNorm = normalizeQuestionKey(trimmed);
  if (!aliasNorm) return;
  const entryNorm = entry.normalized_question || normalizeQuestionKey(baseQuestion);
  if (aliasNorm === entryNorm) return;

  const existing = Array.isArray(entry.aliases) ? entry.aliases : [];
  if (existing.length >= MAX_CACHE_ALIASES) return;
  const existingNorms = new Set(existing.map(a => normalizeQuestionKey(a)).filter(Boolean));
  if (existingNorms.has(aliasNorm)) return;
  entry.aliases = [...existing, trimmed];
}

function enforceOpenRouterCacheLimit(ledger) {
  const list = Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [];
  if (list.length <= DEFAULT_OPENROUTER_CACHE_LIMIT) return;
  const pinned = list.filter(item => item && item.pinned === true);
  const unpinned = list.filter(item => item && item.pinned !== true);
  const allowedUnpinned = Math.max(0, DEFAULT_OPENROUTER_CACHE_LIMIT - pinned.length);
  if (unpinned.length <= allowedUnpinned) return;
  unpinned.sort((a, b) => {
    const aTs = String(a.last_used_at || a.updated_at || a.created_at || '');
    const bTs = String(b.last_used_at || b.updated_at || b.created_at || '');
    return bTs > aTs ? 1 : (bTs < aTs ? -1 : 0);
  });
  ledger.openrouter_fact_map_cache = [...pinned, ...unpinned.slice(0, allowedUnpinned)];
}

function normalizeNumericOrString(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
    return trimmed;
  }
  return null;
}

function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value.map(item => String(item ?? '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(',').map(item => item.trim()).filter(Boolean);
  }
  return null;
}

function normalizeSkillExperienceMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const normalized = {};
  for (const [rawSkill, rawExp] of Object.entries(value)) {
    const skill = String(rawSkill ?? '').trim();
    if (!skill) continue;
    const exp = normalizeNumericOrString(rawExp);
    if (exp !== null) normalized[skill] = exp;
  }
  return normalized;
}

function applyFactField(target, key, rawVal) {
  if (rawVal === undefined) return;
  if (rawVal === null || (typeof rawVal === 'string' && rawVal.trim() === '')) {
    delete target[key];
    return;
  }
  if (ARRAY_FACT_FIELDS.has(key)) {
    const arr = normalizeStringArray(rawVal);
    if (arr === null) delete target[key];
    else target[key] = arr;
    return;
  }
  if (key === 'skill_experience_years') {
    const map = normalizeSkillExperienceMap(rawVal);
    if (map === null) delete target[key];
    else target[key] = map;
    return;
  }
  if (NUMERIC_OR_STRING_FACT_FIELDS.has(key)) {
    const val = normalizeNumericOrString(rawVal);
    if (val === null) delete target[key];
    else target[key] = val;
    return;
  }
  if (typeof rawVal === 'string') {
    const trimmed = rawVal.trim();
    if (!trimmed) delete target[key];
    else target[key] = trimmed;
    return;
  }
  if (typeof rawVal === 'number') {
    if (Number.isFinite(rawVal)) target[key] = rawVal;
    else delete target[key];
    return;
  }
  if (typeof rawVal === 'boolean') {
    target[key] = rawVal;
    return;
  }
  if (Array.isArray(rawVal)) {
    target[key] = rawVal.map(v => (typeof v === 'string' ? v.trim() : v)).filter(v => v !== '' && v != null);
    return;
  }
  if (typeof rawVal === 'object') {
    target[key] = { ...rawVal };
  }
}

function applyCutshortField(cutshort, field, rawVal) {
  if (rawVal === undefined) return;
  if (rawVal === null || (typeof rawVal === 'string' && rawVal.trim() === '')) {
    delete cutshort[field];
    return;
  }
  if (CUTSHORT_NUMERIC_FIELDS.has(field)) {
    const val = normalizeNumericOrString(rawVal);
    if (val === null) delete cutshort[field];
    else cutshort[field] = val;
    return;
  }
  const trimmed = String(rawVal).trim();
  if (!trimmed) delete cutshort[field];
  else cutshort[field] = trimmed;
}

const ALLOWED_RATE_PROFILES = new Set(['conservative', 'balanced']);

const JOB_FILTER_ARRAY_KEYS = [
  'required_title_keywords',
  'preferred_locations',
];
const JOB_FILTER_BOOL_KEYS = [
  'allow_undisclosed_salary',
  'exclude_contract',
  'enforce_location_filter',
  'skip_past_interview_dates',
];
const JOB_FILTER_NON_NEG_NUM_KEYS = [
  'min_job_max_exp_years',
  'max_job_min_exp_years',
  'skip_immediate_only_if_notice_gt_days',
];

function parseOptionalNonNegNumber(val, fieldName) {
  if (val === undefined || val === null || val === '') return null;
  const parsed = Number(val);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw Error(`Invalid ${fieldName}; non-negative number required`);
  }
  return parsed;
}

function normalizeJobFilters(rawFilters, existingFilters = null) {
  if (!rawFilters || typeof rawFilters !== 'object' || Array.isArray(rawFilters)) {
    throw Error('Invalid jobFilters object');
  }
  const base = existingFilters && typeof existingFilters === 'object' && !Array.isArray(existingFilters)
    ? existingFilters
    : {};
  const merged = { ...base, ...rawFilters };
  const result = {
    excluded_companies: normalizeStringArray(merged.excluded_companies ?? []) ?? [],
    excluded_title_keywords: normalizeStringArray(merged.excluded_title_keywords ?? []) ?? [],
    min_salary_lpa: parseOptionalNonNegNumber(merged.min_salary_lpa, 'min_salary_lpa'),
  };

  for (const key of JOB_FILTER_ARRAY_KEYS) {
    if (Object.hasOwn(merged, key) && merged[key] !== undefined) {
      result[key] = normalizeStringArray(merged[key]) ?? [];
    }
  }
  for (const key of JOB_FILTER_BOOL_KEYS) {
    if (Object.hasOwn(merged, key) && merged[key] !== undefined) {
      if (typeof merged[key] !== 'boolean') {
        throw Error(`Invalid ${key}; boolean required`);
      }
      result[key] = merged[key];
    }
  }
  for (const key of JOB_FILTER_NON_NEG_NUM_KEYS) {
    if (Object.hasOwn(merged, key) && merged[key] !== undefined) {
      result[key] = parseOptionalNonNegNumber(merged[key], key);
    }
  }
  if (Object.hasOwn(merged, 'max_per_company_per_batch') && merged.max_per_company_per_batch !== undefined) {
    if (merged.max_per_company_per_batch === null || merged.max_per_company_per_batch === '') {
      result.max_per_company_per_batch = null;
    } else {
      const parsed = Number(merged.max_per_company_per_batch);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw Error('Invalid max_per_company_per_batch; positive integer required');
      }
      result.max_per_company_per_batch = parsed;
    }
  }

  return result;
}

function cloneJobFilters(filters) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) return null;
  const cloned = {
    excluded_companies: [...(filters.excluded_companies ?? [])],
    excluded_title_keywords: [...(filters.excluded_title_keywords ?? [])],
    min_salary_lpa: filters.min_salary_lpa ?? null,
  };
  for (const key of JOB_FILTER_ARRAY_KEYS) {
    if (Object.hasOwn(filters, key) && filters[key] !== undefined) {
      cloned[key] = Array.isArray(filters[key]) ? [...filters[key]] : [];
    }
  }
  for (const key of JOB_FILTER_BOOL_KEYS) {
    if (Object.hasOwn(filters, key) && filters[key] !== undefined) {
      cloned[key] = Boolean(filters[key]);
    }
  }
  for (const key of JOB_FILTER_NON_NEG_NUM_KEYS) {
    if (Object.hasOwn(filters, key) && filters[key] !== undefined) {
      cloned[key] = filters[key] ?? null;
    }
  }
  if (Object.hasOwn(filters, 'max_per_company_per_batch') && filters.max_per_company_per_batch !== undefined) {
    cloned.max_per_company_per_batch = filters.max_per_company_per_batch ?? null;
  }
  return cloned;
}

function applyPreferencesToLedger(ledger, {
  candidate,
  email,
  candidateFacts,
  cutshortPreferences,
  jobFilters,
  rateProfile,
  now,
}) {
  if (typeof candidate === 'string' && candidate.trim()) {
    ledger.candidate = candidate.trim();
  }
  if (typeof email === 'string' && email.trim()) {
    ledger.email = email.trim();
  }

  if (!ledger.candidate_facts || typeof ledger.candidate_facts !== 'object' || Array.isArray(ledger.candidate_facts)) {
    ledger.candidate_facts = {};
  }
  const hasFactsInput = candidateFacts && typeof candidateFacts === 'object' && !Array.isArray(candidateFacts);
  if (hasFactsInput) {
    for (const [key, rawVal] of Object.entries(candidateFacts)) {
      applyFactField(ledger.candidate_facts, key, rawVal);
    }
  }

  const hasCutshortInput = cutshortPreferences && typeof cutshortPreferences === 'object' && !Array.isArray(cutshortPreferences);
  const hasExistingCutshort = ledger.sites?.cutshort && typeof ledger.sites.cutshort === 'object' && !Array.isArray(ledger.sites.cutshort);
  if (hasCutshortInput || hasExistingCutshort) {
    if (!ledger.sites || typeof ledger.sites !== 'object' || Array.isArray(ledger.sites)) {
      ledger.sites = {};
    }
    if (!ledger.sites.cutshort || typeof ledger.sites.cutshort !== 'object' || Array.isArray(ledger.sites.cutshort)) {
      ledger.sites.cutshort = {};
    }
    const cutshort = ledger.sites.cutshort;

    for (const [factKey, cutshortKey] of FACT_TO_CUTSHORT_MAP) {
      const overriddenByCutshort = hasCutshortInput && Object.hasOwn(cutshortPreferences, cutshortKey) && cutshortPreferences[cutshortKey] !== undefined;
      if (overriddenByCutshort) continue;
      if (hasFactsInput && Object.hasOwn(candidateFacts, factKey) && candidateFacts[factKey] !== undefined) {
        applyCutshortField(cutshort, cutshortKey, ledger.candidate_facts[factKey] ?? null);
      } else if (cutshort[cutshortKey] === undefined && ledger.candidate_facts[factKey] !== undefined) {
        applyCutshortField(cutshort, cutshortKey, ledger.candidate_facts[factKey]);
      }
    }

    if (hasCutshortInput) {
      for (const field of CUTSHORT_PREF_FIELDS) {
        if (Object.hasOwn(cutshortPreferences, field)) {
          applyCutshortField(cutshort, field, cutshortPreferences[field]);
        }
      }
    }
  }

  if (jobFilters !== undefined) {
    if (jobFilters === null) {
      delete ledger.job_filters;
    } else {
      ledger.job_filters = normalizeJobFilters(jobFilters, ledger.job_filters);
    }
  }

  if (rateProfile !== undefined) {
    if (rateProfile === null || rateProfile === '') {
      delete ledger.rate_profile;
    } else if (typeof rateProfile === 'string' && ALLOWED_RATE_PROFILES.has(rateProfile)) {
      ledger.rate_profile = rateProfile;
    } else {
      throw Error(`Unsupported rateProfile: ${rateProfile}`);
    }
  }

  ledger.preferences_updated_at = now;
  return {
    candidate: ledger.candidate,
    email: ledger.email,
    candidate_facts: { ...ledger.candidate_facts },
    cutshort: ledger.sites?.cutshort ? { ...ledger.sites.cutshort } : null,
    job_filters: cloneJobFilters(ledger.job_filters),
    rate_profile: ledger.rate_profile ?? null,
  };
}

export function updateCandidatePreferences(ledgerPath, {
  candidate,
  email,
  candidateFacts,
  cutshortPreferences,
  jobFilters,
  rateProfile,
  now = new Date().toISOString(),
} = {}) {
  return mutate(ledgerPath, ledger => applyPreferencesToLedger(ledger, {
    candidate,
    email,
    candidateFacts,
    cutshortPreferences,
    jobFilters,
    rateProfile,
    now,
  }));
}

const CURRENT_CTC_QUESTION_RE = /\b(?:current|present|existing)\b.*\b(?:ctc|salary|package)\b|\bcctc\b/i;
const EXPECTED_CTC_QUESTION_RE = /\b(?:expected|desired|target)\b.*\b(?:ctc|salary|package)\b|\bectc\b/i;

function maybeBackfillCtcFact(ledger, question, values, scope) {
  if (scope === 'job_specific') return;
  const raw = String(values?.[0] ?? '').replace(/,/g, '').trim();
  if (!raw) return;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1 || num > 300) return;
  if (!ledger.candidate_facts || typeof ledger.candidate_facts !== 'object' || Array.isArray(ledger.candidate_facts)) {
    ledger.candidate_facts = {};
  }
  const isEmpty = v => v === null || v === undefined || v === '';
  if (CURRENT_CTC_QUESTION_RE.test(question) && isEmpty(ledger.candidate_facts.current_ctc_lpa)) {
    ledger.candidate_facts.current_ctc_lpa = num;
  } else if (EXPECTED_CTC_QUESTION_RE.test(question) && isEmpty(ledger.candidate_facts.expected_ctc_lpa)) {
    ledger.candidate_facts.expected_ctc_lpa = num;
  }
}

export function upsertSavedFormAnswer(ledgerPath, {
  id,
  question,
  answer,
  values,
  site = 'all',
  controlType = 'any',
  source = 'manual',
  scope = 'reusable',
  job_key = null,
  jobKey = null,
  now = new Date().toISOString(),
} = {}) {
  const trimmedQuestion = typeof question === 'string' ? question.trim() : '';
  if (!trimmedQuestion) throw Error('Question is required');
  const normalizedValues = normalizeSavedAnswerValues(answer, values);
  if (normalizedValues.length === 0) throw Error('Answer or values required');
  if (typeof site !== 'string' || !ALLOWED_QA_SITES.has(site)) {
    throw Error(`Unsupported site: ${site}`);
  }
  if (typeof controlType !== 'string' || !ALLOWED_QA_CONTROL_TYPES.has(controlType)) {
    throw Error(`Unsupported controlType: ${controlType}`);
  }

  const normalized_question = normalizeQuestionKey(trimmedQuestion);
  const normalizedSource = typeof source === 'string' && source.trim() ? source.trim() : 'manual';
  const normalizedScope = scope === 'job_specific' ? 'job_specific' : 'reusable';
  const rawJobKey = job_key ?? jobKey;
  const normalizedJobKey = typeof rawJobKey === 'string' && rawJobKey.trim() ? rawJobKey.trim() : null;

  return mutate(ledgerPath, ledger => {
    if (!Array.isArray(ledger.saved_form_answers)) ledger.saved_form_answers = [];
    const list = ledger.saved_form_answers;

    let existing = null;
    if (id !== undefined && id !== null && String(id).trim() !== '') {
      existing = list.find(item => item && item.id === id);
      if (!existing) throw Error(`Unknown saved form answer: ${id}`);
    } else {
      existing = list.find(item =>
        item &&
        item.site === site &&
        (normalizedScope === 'job_specific' ? item.scope === 'job_specific' && (item.job_key ?? null) === normalizedJobKey : item.scope !== 'job_specific') &&
        (normalized_question
          ? item.normalized_question === normalized_question
          : String(item.question ?? '').trim().toLowerCase() === trimmedQuestion.toLowerCase()),
      );
    }

    if (existing) {
      Object.assign(existing, {
        question: trimmedQuestion,
        normalized_question,
        answer: normalizedValues.join(', '),
        values: normalizedValues,
        site,
        control_type: controlType,
        source: normalizedSource,
        scope: normalizedScope,
        job_key: normalizedJobKey,
        use_count: Number.isFinite(existing.use_count) ? existing.use_count : 0,
        created_at: existing.created_at ?? now,
        updated_at: now,
        last_used_at: existing.last_used_at ?? null,
      });
      maybeBackfillCtcFact(ledger, trimmedQuestion, normalizedValues, normalizedScope);
      if (Array.isArray(ledger.pending_unknown_questions) && normalized_question) {
        ledger.pending_unknown_questions = ledger.pending_unknown_questions.filter(
          q => !q || q.normalized_question !== normalized_question,
        );
      }
      return { ...existing, values: [...existing.values] };
    }

    const entry = {
      id: randomUUID(),
      question: trimmedQuestion,
      normalized_question,
      answer: normalizedValues.join(', '),
      values: normalizedValues,
      site,
      control_type: controlType,
      source: normalizedSource,
      scope: normalizedScope,
      job_key: normalizedJobKey,
      use_count: 0,
      created_at: now,
      updated_at: now,
      last_used_at: null,
    };
    list.push(entry);
    maybeBackfillCtcFact(ledger, trimmedQuestion, normalizedValues, normalizedScope);
    if (Array.isArray(ledger.pending_unknown_questions) && normalized_question) {
      ledger.pending_unknown_questions = ledger.pending_unknown_questions.filter(
        q => !q || q.normalized_question !== normalized_question,
      );
    }
    return { ...entry, values: [...entry.values] };
  });
}

export function deleteSavedFormAnswer(ledgerPath, id) {
  if (typeof id !== 'string' || !id.trim()) {
    throw Error('Saved form answer ID required');
  }
  return mutate(ledgerPath, ledger => {
    const list = Array.isArray(ledger.saved_form_answers) ? ledger.saved_form_answers : [];
    const index = list.findIndex(item => item && item.id === id);
    if (index === -1) throw Error(`Unknown saved form answer: ${id}`);
    list.splice(index, 1);
    ledger.saved_form_answers = list;
    return { deleted: true, id };
  });
}

export function recordSavedFormAnswerUse(ledgerPath, id, { alias = null, now = new Date().toISOString() } = {}) {
  if (typeof id !== 'string' || !id.trim()) return null;
  return mutate(ledgerPath, ledger => {
    const list = Array.isArray(ledger.saved_form_answers) ? ledger.saved_form_answers : [];
    const entry = list.find(item => item && item.id === id);
    if (!entry) return null;
    entry.use_count = (Number.isFinite(entry.use_count) ? entry.use_count : 0) + 1;
    entry.last_used_at = now;
    appendDistinctAlias(entry, alias, entry.question);
    return {
      ...entry,
      values: Array.isArray(entry.values) ? [...entry.values] : [],
      ...(Array.isArray(entry.aliases) ? { aliases: [...entry.aliases] } : {}),
    };
  }, { durable: false });
}

export function recordSavedFormAnswerUsesBatch(ledgerPath, uses = [], { now = new Date().toISOString() } = {}) {
  if (!Array.isArray(uses) || uses.length === 0) return 0;
  return mutate(ledgerPath, ledger => {
    const list = Array.isArray(ledger.saved_form_answers) ? ledger.saved_form_answers : [];
    if (list.length === 0) return 0;
    const byId = new Map();
    for (const item of list) {
      if (item && item.id) byId.set(item.id, item);
    }
    let updated = 0;
    for (const u of uses) {
      if (!u || typeof u.id !== 'string' || !u.id.trim()) continue;
      const entry = byId.get(u.id);
      if (!entry) continue;
      entry.use_count = (Number.isFinite(entry.use_count) ? entry.use_count : 0) + 1;
      entry.last_used_at = u.now || now;
      if (u.alias) appendDistinctAlias(entry, u.alias, entry.question);
      updated += 1;
    }
    return updated;
  }, { durable: false });
}

/**
 * Inserts or updates an OpenRouter semantic mapping cache entry atomically under the ledger lock.
 */
export function upsertOpenRouterMapping(ledgerPath, {
  id,
  question,
  aliases,
  controlType,
  options,
  factId,
  factKeysHash,
  site,
  purpose,
  modelId,
  pinned,
  negativeTtlMs = DEFAULT_NEGATIVE_CACHE_TTL_MS,
  now = new Date().toISOString(),
} = {}) {
  const hasId = id !== undefined && id !== null && String(id).trim() !== '';
  const nowMs = Date.parse(now);

  return mutate(ledgerPath, ledger => {
    if (!Array.isArray(ledger.openrouter_fact_map_cache)) ledger.openrouter_fact_map_cache = [];
    const list = ledger.openrouter_fact_map_cache;

    let existing = null;
    if (hasId) {
      existing = list.find(item => item && item.id === id);
      if (!existing) throw Error(`Unknown OpenRouter mapping: ${id}`);
    }

    const resolvedQuestion = question !== undefined
      ? (typeof question === 'string' ? question.trim() : '')
      : (existing ? existing.question_sample : '');
    if (!resolvedQuestion) throw Error('Question is required');

    const resolvedSite = site !== undefined ? site : (existing ? existing.site : 'all');
    if (typeof resolvedSite !== 'string' || !ALLOWED_QA_SITES.has(resolvedSite)) {
      throw Error(`Unsupported site: ${resolvedSite}`);
    }

    const resolvedPurpose = purpose !== undefined ? purpose : (existing ? existing.purpose : 'facts');
    if (typeof resolvedPurpose !== 'string' || !ALLOWED_OPENROUTER_PURPOSES.has(resolvedPurpose)) {
      throw Error(`Unsupported purpose: ${resolvedPurpose}`);
    }

    const resolvedControlType = controlType !== undefined ? controlType : (existing ? existing.control_type : 'text');
    if (typeof resolvedControlType !== 'string' || !ALLOWED_OPENROUTER_CONTROL_TYPES.has(resolvedControlType)) {
      throw Error(`Unsupported controlType: ${resolvedControlType}`);
    }

    const resolvedFactId = factId !== undefined ? factId : (existing ? existing.fact_id : null);
    if (resolvedFactId !== null && (typeof resolvedFactId !== 'string' || !OPENROUTER_FACT_ID_RE.test(resolvedFactId))) {
      throw Error(`Invalid factId: ${resolvedFactId}`);
    }

    const normalized_question = normalizeQuestionKey(resolvedQuestion);
    const options_signature = options !== undefined
      ? computeOptionsSignature(options)
      : (existing ? (existing.options_signature ?? '') : '');

    if (!existing) {
      existing = list.find(item =>
        item &&
        item.purpose === resolvedPurpose &&
        item.site === resolvedSite &&
        item.normalized_question === normalized_question &&
        item.control_type === resolvedControlType &&
        (item.options_signature ?? '') === options_signature,
      );
    }

    if (existing && existing.pinned === true && pinned === undefined) {
      return structuredClone(existing);
    }

    const resolvedFactKeysHash = resolvedFactId === null
      ? (typeof factKeysHash === 'string' && factKeysHash
        ? factKeysHash
        : (existing && existing.fact_id === null && existing.fact_keys_hash
          ? existing.fact_keys_hash
          : computeFactKeysHash(ledger.candidate_facts || {})))
      : (typeof factKeysHash === 'string' && factKeysHash ? factKeysHash : null);

    const expires_at = resolvedFactId === null
      ? (existing && existing.fact_id === null && existing.expires_at && factId === undefined
        ? existing.expires_at
        : new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + negativeTtlMs).toISOString())
      : null;

    if (existing) {
      Object.assign(existing, {
        question_sample: resolvedQuestion,
        normalized_question,
        control_type: resolvedControlType,
        options_signature,
        fact_id: resolvedFactId,
        fact_keys_hash: resolvedFactKeysHash,
        site: resolvedSite,
        purpose: resolvedPurpose,
        model_id: modelId !== undefined ? (modelId ?? null) : (existing.model_id ?? null),
        pinned: pinned === undefined ? Boolean(existing.pinned) : Boolean(pinned),
        hit_count: Number.isFinite(existing.hit_count) ? existing.hit_count : 0,
        created_at: existing.created_at ?? now,
        updated_at: now,
        last_used_at: existing.last_used_at ?? null,
        expires_at,
      });
      if (Array.isArray(aliases)) {
        for (const a of aliases) appendDistinctAlias(existing, a, resolvedQuestion);
      }
      enforceOpenRouterCacheLimit(ledger);
      return structuredClone(existing);
    }

    const entry = {
      id: randomUUID(),
      question_sample: resolvedQuestion,
      normalized_question,
      aliases: [],
      control_type: resolvedControlType,
      options_signature,
      fact_id: resolvedFactId,
      fact_keys_hash: resolvedFactKeysHash,
      site: resolvedSite,
      purpose: resolvedPurpose,
      model_id: modelId ?? null,
      pinned: Boolean(pinned),
      hit_count: 0,
      created_at: now,
      updated_at: now,
      last_used_at: null,
      expires_at,
    };
    if (Array.isArray(aliases)) {
      for (const a of aliases) appendDistinctAlias(entry, a, resolvedQuestion);
    }
    list.push(entry);
    enforceOpenRouterCacheLimit(ledger);
    return structuredClone(entry);
  }, { durable: false });
}

/**
 * Records a cache hit for an OpenRouter mapping entry and optionally promotes a distinct alias.
 */
export function recordOpenRouterMappingHit(ledgerPath, id, { alias = null, now = new Date().toISOString() } = {}) {
  if (typeof id !== 'string' || !id.trim()) return null;
  return mutate(ledgerPath, ledger => {
    const list = Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [];
    const entry = list.find(item => item && item.id === id);
    if (!entry) return null;
    entry.hit_count = (Number.isFinite(entry.hit_count) ? entry.hit_count : 0) + 1;
    entry.last_used_at = now;
    appendDistinctAlias(entry, alias, entry.question_sample);
    return structuredClone(entry);
  }, { durable: false });
}

export function recordOpenRouterMappingHitsBatch(ledgerPath, hits = [], { now = new Date().toISOString() } = {}) {
  if (!Array.isArray(hits) || hits.length === 0) return 0;
  return mutate(ledgerPath, ledger => {
    const list = Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [];
    if (list.length === 0) return 0;
    const byId = new Map();
    for (const item of list) {
      if (item && item.id) byId.set(item.id, item);
    }
    let updated = 0;
    for (const h of hits) {
      if (!h || typeof h.id !== 'string' || !h.id.trim()) continue;
      const entry = byId.get(h.id);
      if (!entry) continue;
      entry.hit_count = (Number.isFinite(entry.hit_count) ? entry.hit_count : 0) + 1;
      entry.last_used_at = h.now || now;
      if (h.alias) appendDistinctAlias(entry, h.alias, entry.question_sample);
      updated += 1;
    }
    return updated;
  }, { durable: false });
}

/**
 * Deletes an OpenRouter semantic mapping entry by ID under the ledger lock.
 */
export function deleteOpenRouterMapping(ledgerPath, id) {
  if (typeof id !== 'string' || !id.trim()) {
    throw Error('OpenRouter mapping ID required');
  }
  return mutate(ledgerPath, ledger => {
    const list = Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [];
    const index = list.findIndex(item => item && item.id === id);
    if (index === -1) throw Error(`Unknown OpenRouter mapping: ${id}`);
    list.splice(index, 1);
    ledger.openrouter_fact_map_cache = list;
    return { deleted: true, id };
  }, { durable: false });
}

/**
 * Clears unpinned (or all) OpenRouter semantic mapping entries under the ledger lock.
 */
export function clearOpenRouterMappings(ledgerPath, { preservePinned = true } = {}) {
  return mutate(ledgerPath, ledger => {
    const list = Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [];
    const kept = preservePinned ? list.filter(item => item && item.pinned === true) : [];
    const cleared = list.length - kept.length;
    ledger.openrouter_fact_map_cache = kept;
    return { cleared, remaining: kept.length };
  }, { durable: false });
}

export function updatePortalRateState(ledgerPath, site, ratePatch, { now = new Date().toISOString() } = {}) {
  if (!Object.hasOwn(hosts, site) && !ALL_SUPPORTED_SITES_SET.has(site)) throw Error(`Unsupported site: ${site}`);
  if (!ratePatch || typeof ratePatch !== 'object' || Array.isArray(ratePatch)) {
    throw Error('Valid ratePatch object required');
  }
  return mutate(ledgerPath, ledger => {
    if (!ledger.portal_rate_state || typeof ledger.portal_rate_state !== 'object' || Array.isArray(ledger.portal_rate_state)) {
      ledger.portal_rate_state = {};
    }
    const existing = ledger.portal_rate_state[site] && typeof ledger.portal_rate_state[site] === 'object'
      ? ledger.portal_rate_state[site]
      : {};
    ledger.portal_rate_state[site] = {
      ...existing,
      ...ratePatch,
      updated_at: now,
    };
    return { ...ledger.portal_rate_state[site] };
  }, { durable: false });
}

const MAX_SELECTOR_DRIFT_ENTRIES = 50;

export function recordSelectorDrift(ledgerPath, {
  site,
  control,
  tierUsed = null,
  fallbackSelector = null,
  url = null,
  now = new Date().toISOString(),
} = {}) {
  if (!Object.hasOwn(hosts, site) && !ALL_SUPPORTED_SITES_SET.has(site)) throw Error(`Unsupported site: ${site}`);
  const trimmedControl = typeof control === 'string' ? control.trim() : '';
  if (!trimmedControl) throw Error('Control name required');

  return mutate(ledgerPath, ledger => {
    if (!Array.isArray(ledger.selector_drift)) ledger.selector_drift = [];
    const list = ledger.selector_drift;
    const normalizedTier = tierUsed ?? null;
    const normalizedSelector = fallbackSelector ? String(fallbackSelector) : null;
    const normalizedUrl = url ? String(url) : null;

    const existingIdx = list.findIndex(item =>
      item &&
      item.site === site &&
      item.control === trimmedControl &&
      (item.tier_used ?? null) === normalizedTier &&
      (item.fallback_selector ?? null) === normalizedSelector,
    );

    if (existingIdx !== -1) {
      const existing = list[existingIdx];
      existing.count = (Number.isFinite(existing.count) ? existing.count : 1) + 1;
      existing.last_seen_at = now;
      if (normalizedUrl) existing.url = normalizedUrl;
      list.splice(existingIdx, 1);
      list.push(existing);
      return { ...existing };
    }

    const entry = {
      site,
      control: trimmedControl,
      tier_used: normalizedTier,
      fallback_selector: normalizedSelector,
      url: normalizedUrl,
      count: 1,
      first_seen_at: now,
      last_seen_at: now,
    };
    list.push(entry);
    if (list.length > MAX_SELECTOR_DRIFT_ENTRIES) {
      ledger.selector_drift = list.slice(-MAX_SELECTOR_DRIFT_ENTRIES);
    }
    return { ...entry };
  }, { durable: false });
}

export function exportPreferencesSnapshot(ledger) {
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
    throw Error('Valid pilot ledger object required');
  }
  const rawCutshort = ledger.sites?.cutshort && typeof ledger.sites.cutshort === 'object'
    ? ledger.sites.cutshort
    : null;
  let cutshort_preferences = null;
  if (rawCutshort) {
    const sanitized = {};
    for (const field of CUTSHORT_PREF_FIELDS) {
      if (rawCutshort[field] !== undefined) {
        sanitized[field] = rawCutshort[field];
      }
    }
    if (Object.keys(sanitized).length > 0) {
      cutshort_preferences = sanitized;
    }
  }

  const saved_form_answers = Array.isArray(ledger.saved_form_answers)
    ? ledger.saved_form_answers
      .filter(item => item && typeof item === 'object' && typeof item.question === 'string')
      .map(item => ({
        question: item.question,
        normalized_question: item.normalized_question ?? normalizeQuestionKey(item.question),
        answer: item.answer,
        values: Array.isArray(item.values) ? [...item.values] : normalizeSavedAnswerValues(item.answer),
        site: item.site ?? 'all',
        control_type: item.control_type ?? 'any',
        source: item.source ?? 'manual',
        ...(Array.isArray(item.aliases) ? { aliases: [...item.aliases] } : {}),
      }))
    : [];

  return {
    version: 1,
    exported_at: new Date().toISOString(),
    candidate: typeof ledger.candidate === 'string' ? ledger.candidate : null,
    email: typeof ledger.email === 'string' ? ledger.email : null,
    candidate_facts: ledger.candidate_facts && typeof ledger.candidate_facts === 'object' && !Array.isArray(ledger.candidate_facts)
      ? structuredClone(ledger.candidate_facts)
      : {},
    cutshort_preferences,
    job_filters: cloneJobFilters(ledger.job_filters),
    rate_profile: ledger.rate_profile ?? null,
    saved_form_answers,
    openrouter_fact_map_cache: Array.isArray(ledger.openrouter_fact_map_cache)
      ? ledger.openrouter_fact_map_cache
        .filter(item =>
          item &&
          typeof item === 'object' &&
          typeof item.question_sample === 'string' &&
          typeof item.fact_id === 'string' &&
          OPENROUTER_FACT_ID_RE.test(item.fact_id),
        )
        .map(item => ({
          question_sample: item.question_sample,
          normalized_question: item.normalized_question ?? normalizeQuestionKey(item.question_sample),
          aliases: Array.isArray(item.aliases) ? [...item.aliases] : [],
          control_type: item.control_type ?? 'text',
          options_signature: typeof item.options_signature === 'string' ? item.options_signature : '',
          fact_id: item.fact_id,
          site: item.site ?? 'all',
          purpose: item.purpose ?? 'facts',
          pinned: Boolean(item.pinned),
        }))
      : [],
  };
}

export function importPreferencesSnapshot(ledgerPath, snapshot, { now = new Date().toISOString() } = {}) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw Error('Valid preferences snapshot required');
  }
  if (snapshot.version !== undefined && snapshot.version !== 1) {
    throw Error(`Unsupported snapshot version: ${snapshot.version}`);
  }

  return mutate(ledgerPath, ledger => {
    const prefSummary = applyPreferencesToLedger(ledger, {
      candidate: snapshot.candidate,
      email: snapshot.email,
      candidateFacts: snapshot.candidate_facts,
      cutshortPreferences: snapshot.cutshort_preferences ?? undefined,
      jobFilters: snapshot.job_filters !== undefined ? snapshot.job_filters : undefined,
      rateProfile: snapshot.rate_profile !== undefined ? snapshot.rate_profile : undefined,
      now,
    });

    let importedAnswers = 0;
    if (Array.isArray(snapshot.saved_form_answers)) {
      if (!Array.isArray(ledger.saved_form_answers)) ledger.saved_form_answers = [];
      const list = ledger.saved_form_answers;
      for (const rawEntry of snapshot.saved_form_answers) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const trimmedQuestion = typeof rawEntry.question === 'string' ? rawEntry.question.trim() : '';
        if (!trimmedQuestion) continue;
        const normalizedValues = normalizeSavedAnswerValues(rawEntry.answer, rawEntry.values);
        if (normalizedValues.length === 0) continue;
        const site = ALLOWED_QA_SITES.has(rawEntry.site) ? rawEntry.site : 'all';
        const controlType = ALLOWED_QA_CONTROL_TYPES.has(rawEntry.control_type) ? rawEntry.control_type : 'any';
        const source = typeof rawEntry.source === 'string' && rawEntry.source.trim() ? rawEntry.source.trim() : 'imported';
        const normalized_question = normalizeQuestionKey(trimmedQuestion);
        const aliases = Array.isArray(rawEntry.aliases)
          ? rawEntry.aliases.map(a => String(a ?? '').trim()).filter(Boolean)
          : undefined;

        const existing = list.find(item =>
          item &&
          item.site === site &&
          (normalized_question
            ? item.normalized_question === normalized_question
            : String(item.question ?? '').trim().toLowerCase() === trimmedQuestion.toLowerCase()),
        );
        if (existing) {
          Object.assign(existing, {
            question: trimmedQuestion,
            normalized_question,
            answer: normalizedValues.join(', '),
            values: normalizedValues,
            site,
            control_type: controlType,
            source,
            ...(aliases ? { aliases } : {}),
            updated_at: now,
          });
        } else {
          list.push({
            id: randomUUID(),
            question: trimmedQuestion,
            normalized_question,
            answer: normalizedValues.join(', '),
            values: normalizedValues,
            site,
            control_type: controlType,
            source,
            ...(aliases ? { aliases } : {}),
            use_count: 0,
            created_at: now,
            updated_at: now,
            last_used_at: null,
          });
        }
        importedAnswers += 1;
      }
    }

    let importedOpenRouterMappings = 0;
    if (Array.isArray(snapshot.openrouter_fact_map_cache)) {
      if (!Array.isArray(ledger.openrouter_fact_map_cache)) ledger.openrouter_fact_map_cache = [];
      const cacheList = ledger.openrouter_fact_map_cache;
      for (const rawEntry of snapshot.openrouter_fact_map_cache) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const trimmedQuestion = typeof rawEntry.question_sample === 'string' ? rawEntry.question_sample.trim() : '';
        if (!trimmedQuestion) continue;
        if (typeof rawEntry.fact_id !== 'string' || !OPENROUTER_FACT_ID_RE.test(rawEntry.fact_id)) continue;

        const site = ALLOWED_QA_SITES.has(rawEntry.site) ? rawEntry.site : 'all';
        const purpose = ALLOWED_OPENROUTER_PURPOSES.has(rawEntry.purpose) ? rawEntry.purpose : 'facts';
        const controlType = ALLOWED_OPENROUTER_CONTROL_TYPES.has(rawEntry.control_type) ? rawEntry.control_type : 'text';
        const normalized_question = normalizeQuestionKey(trimmedQuestion);
        const options_signature = typeof rawEntry.options_signature === 'string' ? rawEntry.options_signature : '';

        const existing = cacheList.find(item =>
          item &&
          item.purpose === purpose &&
          item.site === site &&
          item.normalized_question === normalized_question &&
          item.control_type === controlType &&
          (item.options_signature ?? '') === options_signature,
        );

        if (existing) {
          if (existing.pinned === true && rawEntry.pinned === undefined) {
            continue;
          }
          Object.assign(existing, {
            question_sample: trimmedQuestion,
            normalized_question,
            control_type: controlType,
            options_signature,
            fact_id: rawEntry.fact_id,
            fact_keys_hash: null,
            site,
            purpose,
            pinned: rawEntry.pinned === undefined ? Boolean(existing.pinned) : Boolean(rawEntry.pinned),
            expires_at: null,
            updated_at: now,
          });
          if (Array.isArray(rawEntry.aliases)) {
            for (const a of rawEntry.aliases) appendDistinctAlias(existing, a, trimmedQuestion);
          }
        } else {
          const entry = {
            id: randomUUID(),
            question_sample: trimmedQuestion,
            normalized_question,
            aliases: [],
            control_type: controlType,
            options_signature,
            fact_id: rawEntry.fact_id,
            fact_keys_hash: null,
            site,
            purpose,
            model_id: null,
            pinned: Boolean(rawEntry.pinned),
            hit_count: 0,
            created_at: now,
            updated_at: now,
            last_used_at: null,
            expires_at: null,
          };
          if (Array.isArray(rawEntry.aliases)) {
            for (const a of rawEntry.aliases) appendDistinctAlias(entry, a, trimmedQuestion);
          }
          cacheList.push(entry);
        }
        importedOpenRouterMappings += 1;
      }
      enforceOpenRouterCacheLimit(ledger);
    }

    return {
      ...prefSummary,
      imported_answers: importedAnswers,
      imported_openrouter_mappings: importedOpenRouterMappings,
    };
  });
}

const ASSISTED_ATS_STATUSES = new Set(['manual_apply_recommended', 'applied_manual', 'dismissed']);

function validateAssistedAtsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.href;
}

export function upsertAssistedAtsQueueItems(ledgerPath, items = [], { now = new Date().toISOString() } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  return mutate(ledgerPath, ledger => {
    if (!Array.isArray(ledger.assisted_ats_queue)) ledger.assisted_ats_queue = [];
    const addedOrUpdated = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const validUrl = validateAssistedAtsUrl(raw.apply_url);
      if (!validUrl) continue;
      const key = String(raw.key || validUrl).trim();
      const existing = ledger.assisted_ats_queue.find(entry => entry.key === key || entry.apply_url === validUrl);
      if (existing) {
        existing.title = raw.title || existing.title;
        existing.company = raw.company || existing.company;
        existing.ats = raw.ats || existing.ats;
        existing.location = raw.location || existing.location;
        existing.salary_lpa = raw.salary_lpa ?? existing.salary_lpa ?? null;
        existing.max_salary_lpa = raw.max_salary_lpa ?? existing.max_salary_lpa ?? null;
        if (raw.source_key) existing.source_key = String(raw.source_key);
        if (raw.source_site) existing.source_site = String(raw.source_site);
        if (raw.source_url) existing.source_url = String(raw.source_url);
        if (raw.portal_type) existing.portal_type = String(raw.portal_type);
        if (raw.simplify_summary && typeof raw.simplify_summary === 'object') {
          existing.simplify_summary = { ...raw.simplify_summary };
        }
        existing.updated_at = now;
        addedOrUpdated.push(existing);
      } else {
        const entry = {
          key,
          source: raw.source || raw.source_site || 'hiringcafe',
          source_job_id: raw.source_job_id ?? null,
          ...(raw.source_site ? { source_site: String(raw.source_site) } : {}),
          ...(raw.source_key ? { source_key: String(raw.source_key) } : {}),
          ...(raw.source_url ? { source_url: String(raw.source_url) } : {}),
          ...(raw.portal_type ? { portal_type: String(raw.portal_type) } : {}),
          ...(raw.simplify_summary && typeof raw.simplify_summary === 'object'
            ? { simplify_summary: { ...raw.simplify_summary } }
            : {}),
          ats: raw.ats || 'custom',
          title: raw.title || '',
          company: raw.company || '',
          location: raw.location || '',
          apply_url: validUrl,
          salary_lpa: raw.salary_lpa ?? null,
          max_salary_lpa: raw.max_salary_lpa ?? null,
          reason: raw.reason || 'tier2_account_wall_or_custom_ats',
          status: ASSISTED_ATS_STATUSES.has(raw.status) ? raw.status : 'manual_apply_recommended',
          created_at: now,
          updated_at: now,
        };
        ledger.assisted_ats_queue.push(entry);
        addedOrUpdated.push(entry);
      }
    }
    return addedOrUpdated;
  }, { durable: false });
}

export function updateAssistedAtsQueueStatus(ledgerPath, key, status, { now = new Date().toISOString() } = {}) {
  if (!ASSISTED_ATS_STATUSES.has(status)) {
    throw Error(`Unsupported assisted ATS queue status: ${status}`);
  }
  return mutate(ledgerPath, ledger => {
    if (!Array.isArray(ledger.assisted_ats_queue)) return null;
    const item = ledger.assisted_ats_queue.find(entry => entry.key === key);
    if (!item) return null;
    item.status = status;
    item.updated_at = now;
    return item;
  }, { durable: false });
}

const MAX_REDIRECT_LINEAGE_ENTRIES = 200;
const MAX_PENDING_UNKNOWN_QUESTIONS = 100;

function sanitizeUrlOriginPath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}

function sanitizeSimplifyTelemetry(simplify, autoapply) {
  const s = simplify && typeof simplify === 'object' ? simplify : null;
  const a = autoapply && typeof autoapply === 'object' ? autoapply : null;
  if (!s && !a) return null;
  const simplifyFilled = Number.isFinite(Number(s?.filledCount)) ? Number(s.filledCount) : 0;
  const autoapplyFilled = Number.isFinite(Number(a?.filledCount)) ? Number(a.filledCount) : 0;
  const residualCount = Number.isFinite(Number(a?.residualCount ?? s?.remainingCount))
    ? Number(a?.residualCount ?? s?.remainingCount)
    : 0;
  return {
    enabled: s?.enabled !== false,
    detected: Boolean(s?.detected),
    triggered: Boolean(s?.triggered),
    status: String(s?.status || (s?.detected ? 'detected' : 'absent')),
    simplify_filled: simplifyFilled,
    autoapply_filled: autoapplyFilled,
    residual_count: residualCount,
    elapsed_ms: Number.isFinite(Number(s?.elapsedMs)) ? Math.round(Number(s.elapsedMs)) : null,
  };
}

function accumulateSimplifyMetricsInLedger(ledger, site, telemetry, now) {
  if (!telemetry) return;
  if (!ledger.simplify_metrics || typeof ledger.simplify_metrics !== 'object' || Array.isArray(ledger.simplify_metrics)) {
    ledger.simplify_metrics = {
      runs: 0,
      simplify_detected_runs: 0,
      simplify_triggered_runs: 0,
      simplify_filled_fields: 0,
      autoapply_filled_fields: 0,
      residual_fields: 0,
      by_site: {},
      updated_at: now,
    };
  }
  const m = ledger.simplify_metrics;
  m.runs = (Number(m.runs) || 0) + 1;
  if (telemetry.detected) m.simplify_detected_runs = (Number(m.simplify_detected_runs) || 0) + 1;
  if (telemetry.triggered) m.simplify_triggered_runs = (Number(m.simplify_triggered_runs) || 0) + 1;
  m.simplify_filled_fields = (Number(m.simplify_filled_fields) || 0) + (telemetry.simplify_filled || 0);
  m.autoapply_filled_fields = (Number(m.autoapply_filled_fields) || 0) + (telemetry.autoapply_filled || 0);
  m.residual_fields = (Number(m.residual_fields) || 0) + (telemetry.residual_count || 0);
  m.updated_at = now;

  const siteKey = String(site || 'company_portal').trim().toLowerCase();
  if (!m.by_site || typeof m.by_site !== 'object') m.by_site = {};
  const bs = m.by_site[siteKey] || {
    runs: 0,
    simplify_detected_runs: 0,
    simplify_filled_fields: 0,
    autoapply_filled_fields: 0,
  };
  bs.runs += 1;
  if (telemetry.detected) bs.simplify_detected_runs += 1;
  bs.simplify_filled_fields += telemetry.simplify_filled || 0;
  bs.autoapply_filled_fields += telemetry.autoapply_filled || 0;
  m.by_site[siteKey] = bs;
}

/**
 * Atomically record PII-free Simplify-first vs AutoApply fill metrics in the ledger.
 */
export function recordSimplifyMetrics(ledgerPath, {
  site = 'company_portal',
  simplify = null,
  autoapply = null,
  now = new Date().toISOString(),
} = {}) {
  const telemetry = sanitizeSimplifyTelemetry(simplify, autoapply);
  if (!telemetry) return null;
  return mutate(ledgerPath, ledger => {
    accumulateSimplifyMetricsInLedger(ledger, site, telemetry, now);
    return structuredClone(ledger.simplify_metrics);
  }, { durable: false });
}

/**
 * Atomically record a portal -> external company portal redirect hop with full PII-free lineage.
 */
export function recordRedirectLineage(ledgerPath, {
  sourceSite,
  sourceKey,
  sourceUrl,
  targetSite,
  targetKey = null,
  targetUrl,
  portalType = 'company_portal',
  expectedTitle = '',
  company = '',
  status = 'routed',
  attemptId = null,
  simplify = null,
  autoapply = null,
  now = new Date().toISOString(),
} = {}) {
  if (!sourceSite || !targetUrl) throw Error('sourceSite and targetUrl are required for redirect lineage');
  const telemetry = sanitizeSimplifyTelemetry(simplify, autoapply);
  const safeSourceUrl = sanitizeUrlOriginPath(sourceUrl);
  const safeTargetUrl = sanitizeUrlOriginPath(targetUrl);

  return mutate(ledgerPath, ledger => {
    if (!Array.isArray(ledger.redirect_lineage)) ledger.redirect_lineage = [];
    const list = ledger.redirect_lineage;
    const entry = {
      id: randomUUID(),
      source_site: String(sourceSite).trim().toLowerCase(),
      source_key: sourceKey ? String(sourceKey).trim() : null,
      source_url: safeSourceUrl,
      target_site: String(targetSite || 'company_portal').trim().toLowerCase(),
      target_key: targetKey ? String(targetKey).trim() : null,
      target_url: safeTargetUrl,
      portal_type: String(portalType || 'company_portal'),
      title: String(expectedTitle || '').trim().slice(0, 160),
      company: String(company || '').trim().slice(0, 120),
      status: String(status || 'routed'),
      attempt_id: attemptId ?? null,
      ...(telemetry ? { simplify_summary: telemetry } : {}),
      recorded_at: now,
    };

    const existingIdx = list.findIndex(item =>
      item &&
      item.source_key &&
      entry.source_key &&
      item.source_key === entry.source_key &&
      item.target_url === entry.target_url,
    );
    if (existingIdx !== -1) {
      const merged = {
        ...list[existingIdx],
        ...entry,
        id: list[existingIdx].id,
        created_at: list[existingIdx].created_at ?? list[existingIdx].recorded_at ?? now,
        updated_at: now,
      };
      list.splice(existingIdx, 1);
      list.push(merged);
      if (telemetry) accumulateSimplifyMetricsInLedger(ledger, entry.target_site, telemetry, now);
      return structuredClone(merged);
    }

    entry.created_at = now;
    entry.updated_at = now;
    list.push(entry);
    if (list.length > MAX_REDIRECT_LINEAGE_ENTRIES) {
      ledger.redirect_lineage = list.slice(-MAX_REDIRECT_LINEAGE_ENTRIES);
    }
    if (telemetry) accumulateSimplifyMetricsInLedger(ledger, entry.target_site, telemetry, now);
    return structuredClone(entry);
  }, { durable: false });
}

/**
 * Record unknown form questions encountered during a run so the user can answer & crystallize them in 1 step.
 */
export function recordPendingUnknownQuestions(ledgerPath, questions = [], {
  site = 'all',
  jobKey = null,
  jobTitle = '',
  now = new Date().toISOString(),
} = {}) {
  if (!Array.isArray(questions) || questions.length === 0) return [];
  const normalizedSite = ALLOWED_QA_SITES.has(String(site || 'all').toLowerCase())
    ? String(site || 'all').toLowerCase()
    : 'all';

  return mutate(ledgerPath, ledger => {
    if (!Array.isArray(ledger.pending_unknown_questions)) ledger.pending_unknown_questions = [];
    const list = ledger.pending_unknown_questions;
    const saved = [];
    for (const raw of questions) {
      const qText = typeof raw === 'string' ? raw.trim() : String(raw?.question ?? raw?.questionText ?? raw?.label ?? '').trim();
      if (!qText) continue;
      const normKey = normalizeQuestionKey(qText);
      const qSite = ALLOWED_QA_SITES.has(String(raw?.site || normalizedSite).toLowerCase())
        ? String(raw?.site || normalizedSite).toLowerCase()
        : normalizedSite;
      const controlType = ALLOWED_QA_CONTROL_TYPES.has(String(raw?.controlType || raw?.control_type || 'text').toLowerCase())
        ? String(raw?.controlType || raw?.control_type || 'text').toLowerCase()
        : 'text';
      const options = Array.isArray(raw?.options)
        ? raw.options.map(o => String(o ?? '').trim()).filter(Boolean).slice(0, 20)
        : [];
      const existing = list.find(item => item && item.normalized_question === normKey && item.site === qSite);
      if (existing) {
        existing.seen_count = (Number(existing.seen_count) || 1) + 1;
        existing.last_seen_at = now;
        if (options.length > 0 && (!existing.options || existing.options.length === 0)) {
          existing.options = options;
        }
        if (jobKey) existing.job_key = jobKey;
        if (jobTitle) existing.job_title = String(jobTitle).slice(0, 140);
        saved.push({ ...existing });
      } else {
        const entry = {
          id: randomUUID(),
          question: qText.slice(0, 240),
          normalized_question: normKey,
          site: qSite,
          control_type: controlType,
          options,
          job_key: jobKey ?? null,
          job_title: String(jobTitle || '').slice(0, 140),
          seen_count: 1,
          first_seen_at: now,
          last_seen_at: now,
        };
        list.push(entry);
        saved.push({ ...entry });
      }
    }
    if (list.length > MAX_PENDING_UNKNOWN_QUESTIONS) {
      ledger.pending_unknown_questions = list.slice(-MAX_PENDING_UNKNOWN_QUESTIONS);
    }
    return saved;
  }, { durable: false });
}

/**
 * Atomically upsert multiple saved form answers in one lock acquisition and clear matching pending unknown questions.
 */
export function upsertSavedFormAnswersBatch(ledgerPath, entries = [], { now = new Date().toISOString() } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw Error('At least one Q&A entry is required');
  }
  const normalizedBatch = entries.map((raw) => {
    const trimmedQuestion = typeof raw?.question === 'string' ? raw.question.trim() : '';
    if (!trimmedQuestion) throw Error('Question is required for every batch Q&A entry');
    const normalizedValues = normalizeSavedAnswerValues(raw?.answer, raw?.values);
    if (normalizedValues.length === 0) throw Error(`Answer or values required for "${trimmedQuestion}"`);
    const site = String(raw?.site ?? 'all').trim().toLowerCase();
    if (!ALLOWED_QA_SITES.has(site)) throw Error(`Unsupported site: ${site}`);
    const rawControl = String(raw?.controlType ?? raw?.control_type ?? 'any').trim().toLowerCase();
    const controlType = rawControl === 'textarea' ? 'text' : (ALLOWED_QA_CONTROL_TYPES.has(rawControl) ? rawControl : 'any');
    const source = typeof raw?.source === 'string' && raw.source.trim() ? raw.source.trim() : 'batch_learn';
    const scope = raw?.scope === 'job_specific' ? 'job_specific' : 'reusable';
    const rawJobKey = raw?.job_key ?? raw?.jobKey ?? null;
    const jobKey = typeof rawJobKey === 'string' && rawJobKey.trim() ? rawJobKey.trim() : null;
    return {
      trimmedQuestion,
      normalized_question: normalizeQuestionKey(trimmedQuestion),
      normalizedValues,
      site,
      controlType,
      source,
      scope,
      jobKey,
    };
  });

  return mutate(ledgerPath, ledger => {
    if (!Array.isArray(ledger.saved_form_answers)) ledger.saved_form_answers = [];
    const list = ledger.saved_form_answers;
    const upserted = [];
    const resolvedNorms = new Set();

    for (const item of normalizedBatch) {
      resolvedNorms.add(item.normalized_question);
      const existing = list.find(e =>
        e &&
        e.site === item.site &&
        (item.scope === 'job_specific' ? e.scope === 'job_specific' && (e.job_key ?? null) === item.jobKey : e.scope !== 'job_specific') &&
        (item.normalized_question
          ? e.normalized_question === item.normalized_question
          : String(e.question ?? '').trim().toLowerCase() === item.trimmedQuestion.toLowerCase()),
      );
      if (existing) {
        Object.assign(existing, {
          question: item.trimmedQuestion,
          normalized_question: item.normalized_question,
          answer: item.normalizedValues.join(', '),
          values: item.normalizedValues,
          site: item.site,
          control_type: item.controlType,
          source: item.source,
          scope: item.scope,
          job_key: item.jobKey,
          updated_at: now,
        });
        maybeBackfillCtcFact(ledger, item.trimmedQuestion, item.normalizedValues, item.scope);
        upserted.push({ ...existing, values: [...existing.values] });
      } else {
        const created = {
          id: randomUUID(),
          question: item.trimmedQuestion,
          normalized_question: item.normalized_question,
          answer: item.normalizedValues.join(', '),
          values: item.normalizedValues,
          site: item.site,
          control_type: item.controlType,
          source: item.source,
          scope: item.scope,
          job_key: item.jobKey,
          use_count: 0,
          created_at: now,
          updated_at: now,
          last_used_at: null,
        };
        list.push(created);
        maybeBackfillCtcFact(ledger, item.trimmedQuestion, item.normalizedValues, item.scope);
        upserted.push({ ...created, values: [...created.values] });
      }
    }

    let clearedPending = 0;
    if (Array.isArray(ledger.pending_unknown_questions)) {
      const before = ledger.pending_unknown_questions.length;
      ledger.pending_unknown_questions = ledger.pending_unknown_questions.filter(
        q => !q || !resolvedNorms.has(q.normalized_question),
      );
      clearedPending = before - ledger.pending_unknown_questions.length;
    }

    return { saved: upserted, count: upserted.length, cleared_pending: clearedPending };
  });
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

function createEmptyCrystallizationMetrics() {
  return {
    tier1_count: 0,
    tier2_count: 0,
    tier3_count: 0,
    total_fields: 0,
    llm_calls: 0,
    estimated_cost_usd: 0,
    promotion_count: 0,
    demotion_count: 0,
    readback_attempts: 0,
    readback_failures: 0,
    user_overrides: 0,
    shadow_agreements: 0,
    shadow_divergences: 0,
    by_site: {},
    updated_at: null,
  };
}

function ensureCrystallizationMetrics(ledger) {
  const base = createEmptyCrystallizationMetrics();
  if (!ledger.crystallization_metrics || typeof ledger.crystallization_metrics !== 'object' || Array.isArray(ledger.crystallization_metrics)) {
    ledger.crystallization_metrics = base;
  } else {
    ledger.crystallization_metrics = {
      ...base,
      ...ledger.crystallization_metrics,
      by_site: ledger.crystallization_metrics.by_site && typeof ledger.crystallization_metrics.by_site === 'object'
        ? ledger.crystallization_metrics.by_site
        : {},
    };
  }
  return ledger.crystallization_metrics;
}

function computeDerivedCrystallizationMetrics(raw) {
  const m = { ...createEmptyCrystallizationMetrics(), ...(raw || {}) };
  const total = m.total_fields || 0;
  const readbackAttempts = m.readback_attempts || 0;
  return {
    tier1_count: m.tier1_count,
    tier2_count: m.tier2_count,
    tier3_count: m.tier3_count,
    total_fields: total,
    tier1_share: total > 0 ? Number((m.tier1_count / total).toFixed(4)) : 0,
    tier2_share: total > 0 ? Number((m.tier2_count / total).toFixed(4)) : 0,
    tier3_share: total > 0 ? Number((m.tier3_count / total).toFixed(4)) : 0,
    llm_calls: m.llm_calls,
    estimated_cost_usd: m.estimated_cost_usd,
    promotion_count: m.promotion_count,
    demotion_count: m.demotion_count,
    readback_attempts: readbackAttempts,
    readback_failures: m.readback_failures,
    readback_integrity_rate: readbackAttempts > 0
      ? Number(((readbackAttempts - m.readback_failures) / readbackAttempts).toFixed(4))
      : 1,
    user_overrides: m.user_overrides,
    shadow_agreements: m.shadow_agreements,
    shadow_divergences: m.shadow_divergences,
    by_site: structuredClone(m.by_site || {}),
    updated_at: m.updated_at,
  };
}

export function upsertCrystallizedRule(ledgerPath, rule = {}, { now = new Date().toISOString() } = {}) {
  return mutate(ledgerPath, (ledger) => {
    if (!Array.isArray(ledger.crystallized_rules)) ledger.crystallized_rules = [];
    const list = ledger.crystallized_rules;

    let existing = rule.id ? list.find((item) => item && item.id === rule.id) : null;
    const normalized_question = rule.normalized_question
      || (rule.question_sample || rule.question ? normalizeQuestionKey(rule.question_sample || rule.question) : '')
      || existing?.normalized_question
      || '';
    const options_signature = rule.options_signature ?? existing?.options_signature ?? '';
    const site = rule.site ?? existing?.site ?? 'all';
    const purpose = rule.purpose ?? existing?.purpose ?? 'option_select';
    const control_type = rule.control_type ?? existing?.control_type ?? 'select';

    if (!existing) {
      existing = list.find((item) =>
        item
        && item.normalized_question === normalized_question
        && (item.options_signature ?? '') === options_signature
        && (item.site || 'all') === site
        && (item.control_type || 'select') === control_type);
    }

    const sanitized = {
      id: existing?.id || rule.id || randomUUID(),
      question_sample: rule.question_sample || rule.question || existing?.question_sample || normalized_question,
      normalized_question,
      aliases: Array.isArray(rule.aliases) ? [...new Set(rule.aliases)] : (existing?.aliases || []),
      control_type,
      options_signature,
      site,
      purpose,
      fact_id: rule.fact_id ?? existing?.fact_id ?? null,
      selected_option: rule.selected_option ?? existing?.selected_option ?? null,
      grounded_fact_keys: Array.isArray(rule.grounded_fact_keys) ? [...rule.grounded_fact_keys] : (existing?.grounded_fact_keys || []),
      grounded_fact_hash: rule.grounded_fact_hash ?? existing?.grounded_fact_hash ?? '',
      question_entities: Array.isArray(rule.question_entities)
        ? [...new Set(rule.question_entities)]
        : (Array.isArray(existing?.question_entities) ? [...existing.question_entities] : []),
      execution_tier: rule.execution_tier ?? existing?.execution_tier ?? 'type1',
      hit_count: Number.isFinite(rule.hit_count) ? rule.hit_count : (existing?.hit_count ?? 1),
      conflict_count: Number.isFinite(rule.conflict_count) ? rule.conflict_count : (existing?.conflict_count ?? 0),
      user_override_count: Number.isFinite(rule.user_override_count) ? rule.user_override_count : (existing?.user_override_count ?? 0),
      shadow_agreements: Number.isFinite(rule.shadow_agreements) ? rule.shadow_agreements : (existing?.shadow_agreements ?? 0),
      shadow_divergences: Number.isFinite(rule.shadow_divergences) ? rule.shadow_divergences : (existing?.shadow_divergences ?? 0),
      demoted_at: rule.demoted_at !== undefined ? rule.demoted_at : (existing?.demoted_at ?? null),
      pinned: rule.pinned !== undefined ? Boolean(rule.pinned) : Boolean(existing?.pinned),
      source: existing?.source || rule.source || 'crystallized_openrouter',
      updated_at: now,
    };

    if (existing) {
      Object.assign(existing, sanitized);
    } else {
      list.push(sanitized);
    }
    if (list.length > 500) {
      list.sort((a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0));
      ledger.crystallized_rules = list.slice(0, 500);
    }
    return structuredClone(sanitized);
  });
}

export function demoteCrystallizedRule(ledgerPath, ruleId, {
  reason = 'readback_failure',
  isUserOverride = false,
  now = new Date().toISOString(),
} = {}) {
  if (typeof ruleId !== 'string' || !ruleId.trim()) return null;
  return mutate(ledgerPath, (ledger) => {
    const list = Array.isArray(ledger.crystallized_rules) ? ledger.crystallized_rules : [];
    const rule = list.find((item) => item && item.id === ruleId);
    if (!rule) return null;

    rule.execution_tier = 'type2';
    rule.demoted_at = now;
    rule.demote_reason = String(reason || 'readback_failure');
    rule.conflict_count = (Number(rule.conflict_count) || 0) + 1;
    if (isUserOverride) {
      rule.user_override_count = (Number(rule.user_override_count) || 0) + 1;
    }
    rule.updated_at = now;

    const metrics = ensureCrystallizationMetrics(ledger);
    metrics.demotion_count += 1;
    if (isUserOverride) metrics.user_overrides += 1;
    metrics.updated_at = now;

    return structuredClone(rule);
  });
}

export function recordCrystallizationOutcome(ledgerPath, {
  ruleId = null,
  site = null,
  tier = null,
  agreed = undefined,
  overridden = false,
  readbackFailed = undefined,
  llmCalls = 0,
  estimatedCostUsd = 0,
  promoted = false,
  demoted = false,
  now = new Date().toISOString(),
} = {}) {
  return mutate(ledgerPath, (ledger) => {
    const metrics = ensureCrystallizationMetrics(ledger);
    if (tier === 'type1') {
      metrics.tier1_count += 1;
      metrics.total_fields += 1;
    } else if (tier === 'type2') {
      metrics.tier2_count += 1;
      metrics.total_fields += 1;
    } else if (tier === 'type3') {
      metrics.tier3_count += 1;
      metrics.total_fields += 1;
    }

    if (Number.isFinite(llmCalls) && llmCalls > 0) metrics.llm_calls += llmCalls;
    if (Number.isFinite(estimatedCostUsd) && estimatedCostUsd > 0) {
      metrics.estimated_cost_usd = Number((metrics.estimated_cost_usd + estimatedCostUsd).toFixed(6));
    }
    if (promoted) metrics.promotion_count += 1;
    if (demoted) metrics.demotion_count += 1;
    if (readbackFailed !== undefined) {
      metrics.readback_attempts += 1;
      if (readbackFailed) metrics.readback_failures += 1;
    }
    if (overridden) metrics.user_overrides += 1;
    if (agreed === true) metrics.shadow_agreements += 1;
    if (agreed === false) metrics.shadow_divergences += 1;

    if (typeof site === 'string' && site.trim() && Object.hasOwn(hosts, site.trim().toLowerCase())) {
      const siteKey = site.trim().toLowerCase();
      const current = metrics.by_site[siteKey] || {
        tier1_count: 0,
        tier2_count: 0,
        tier3_count: 0,
        llm_calls: 0,
        estimated_cost_usd: 0,
      };
      if (tier === 'type1') current.tier1_count += 1;
      if (tier === 'type2') current.tier2_count += 1;
      if (tier === 'type3') current.tier3_count += 1;
      if (Number.isFinite(llmCalls) && llmCalls > 0) current.llm_calls += llmCalls;
      if (Number.isFinite(estimatedCostUsd) && estimatedCostUsd > 0) {
        current.estimated_cost_usd = Number((current.estimated_cost_usd + estimatedCostUsd).toFixed(6));
      }
      metrics.by_site[siteKey] = current;
    }

    if (typeof ruleId === 'string' && ruleId.trim() && agreed !== undefined) {
      const list = Array.isArray(ledger.crystallized_rules) ? ledger.crystallized_rules : [];
      const rule = list.find((item) => item && item.id === ruleId);
      if (rule) {
        if (agreed === true) rule.shadow_agreements = (Number(rule.shadow_agreements) || 0) + 1;
        if (agreed === false) rule.shadow_divergences = (Number(rule.shadow_divergences) || 0) + 1;
        rule.updated_at = now;
      }
    }

    metrics.updated_at = now;
    return computeDerivedCrystallizationMetrics(metrics);
  });
}

export function getCrystallizationMetrics(ledgerPath) {
  try {
    const ledger = JSON.parse(readFileSync(resolve(ledgerPath), 'utf8'));
    return computeDerivedCrystallizationMetrics(ledger?.crystallization_metrics);
  } catch {
    return computeDerivedCrystallizationMetrics(null);
  }
}

export function normalizeDateToIso(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (iso) {
    const y = Number(iso[1]), m = Number(iso[2]), d = Number(iso[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return null;
  }
  const dmy = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/.exec(s);
  if (dmy) {
    const d = Number(dmy[1]), m = Number(dmy[2]), y = Number(dmy[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return null;
  }
  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) return null;
  const dt = new Date(parsed);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

const DEFAULT_READINESS_SITES = Object.freeze(['naukri', 'cutshort', 'hirist', 'instahyre', 'ats']);

function _hasFactValue(val) {
  if (val === null || val === undefined) return false;
  if (typeof val === 'number') return Number.isFinite(val);
  if (typeof val === 'boolean') return true;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.some(item => _hasFactValue(item));
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return false;
}

function _isAffirmative(val) {
  if (val === true) return true;
  if (typeof val !== 'string') return false;
  return /^(?:yes|y|true|1)$/i.test(val.trim());
}

export function computePortalReadiness(ledger, sites = DEFAULT_READINESS_SITES) {
  const safeLedger = ledger && typeof ledger === 'object' && !Array.isArray(ledger) ? ledger : {};
  const facts = safeLedger.candidate_facts && typeof safeLedger.candidate_facts === 'object' && !Array.isArray(safeLedger.candidate_facts)
    ? safeLedger.candidate_facts
    : {};
  const cutshort = safeLedger.sites?.cutshort && typeof safeLedger.sites.cutshort === 'object' && !Array.isArray(safeLedger.sites.cutshort)
    ? safeLedger.sites.cutshort
    : {};

  const siteList = Array.isArray(sites) && sites.length > 0
    ? [...new Set(sites.map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean))]
    : [...DEFAULT_READINESS_SITES];

  const servingNotice = _isAffirmative(facts.serving_notice);
  const willingRelocate = _isAffirmative(facts.willing_to_relocate);
  const hasNoticeEndDate = Boolean(
    normalizeDateToIso(facts.notice_end_date) || normalizeDateToIso(cutshort.notice_end_date),
  );
  const hasNoticeDaysOrLabel =
    _hasFactValue(facts.notice_days) ||
    _hasFactValue(facts.notice_period_label) ||
    _hasFactValue(cutshort.notice_period_days) ||
    _hasFactValue(cutshort.notice_period_label);

  const checkFact = key => {
    switch (key) {
      case 'candidate': return _hasFactValue(safeLedger.candidate);
      case 'email': return _hasFactValue(safeLedger.email);
      case 'current_ctc_lpa': return _hasFactValue(facts.current_ctc_lpa) || _hasFactValue(cutshort.current_salary_lpa);
      case 'fixed_ctc_lpa': return _hasFactValue(facts.fixed_ctc_lpa);
      case 'expected_ctc_lpa': return _hasFactValue(facts.expected_ctc_lpa) || _hasFactValue(cutshort.desired_salary_lpa);
      case 'notice_end_date': return hasNoticeEndDate;
      case 'notice_days': return hasNoticeDaysOrLabel;
      case 'city': return _hasFactValue(facts.city) || _hasFactValue(cutshort.current_city);
      case 'experience_years': return _hasFactValue(facts.experience_years) || _hasFactValue(facts.total_experience_years);
      case 'employment_status': return _hasFactValue(facts.employment_status) || _hasFactValue(cutshort.employment_status);
      case 'cutshort.profile_accuracy_user_confirmed': return cutshort.profile_accuracy_user_confirmed === true;
      case 'phone': return _hasFactValue(facts.phone) || _hasFactValue(facts.mobile);
      case 'linkedin_url': return _hasFactValue(facts.linkedin_url) || _hasFactValue(cutshort.linkedin_url);
      case 'current_company': return _hasFactValue(facts.current_company) || _hasFactValue(facts.current_employer);
      case 'current_title': return _hasFactValue(facts.current_title) || _hasFactValue(facts.current_role);
      case 'preferred_locations': return _hasFactValue(facts.preferred_locations);
      case 'willing_to_relocate': return _hasFactValue(facts.willing_to_relocate);
      case 'relocation_cities': return _hasFactValue(facts.relocation_cities);
      case 'work_mode': return _hasFactValue(facts.work_mode);
      case 'skill_experience_years': return _hasFactValue(facts.skill_experience_years);
      case 'highest_degree': return _hasFactValue(facts.highest_degree);
      case 'work_authorization': return _hasFactValue(facts.work_authorization);
      case 'requires_sponsorship': return _hasFactValue(facts.requires_sponsorship);
      default: return _hasFactValue(facts[key]);
    }
  };

  const baseCritical = [
    'candidate', 'email', 'current_ctc_lpa', 'fixed_ctc_lpa', 'expected_ctc_lpa',
    servingNotice ? 'notice_end_date' : 'notice_days', 'city', 'experience_years',
  ];
  const baseRecommended = [
    'phone', 'current_company', 'current_title', 'preferred_locations', 'willing_to_relocate',
    ...(willingRelocate ? ['relocation_cities'] : []),
    'work_mode', 'skill_experience_years', 'linkedin_url', 'highest_degree', 'work_authorization', 'requires_sponsorship',
  ];

  const portals = {};
  const missingCriticalSet = new Set();
  const missingRecommendedSet = new Set();
  let sumScores = 0;

  for (const site of siteList) {
    const extraCritical = [];
    if (site === 'cutshort') {
      extraCritical.push('cutshort.profile_accuracy_user_confirmed', 'employment_status');
    } else if (site === 'ats' || site === 'greenhouse' || site === 'lever' || site === 'ashby' || site === 'workday') {
      extraCritical.push('phone', 'linkedin_url');
    }
    const criticalKeys = [...new Set([...baseCritical, ...extraCritical])];
    const criticalSet = new Set(criticalKeys);
    const recommendedKeys = baseRecommended.filter(k => !criticalSet.has(k));
    const missing_critical = criticalKeys.filter(k => !checkFact(k));
    const missing_recommended = recommendedKeys.filter(k => !checkFact(k));
    for (const k of missing_critical) missingCriticalSet.add(k);
    for (const k of missing_recommended) missingRecommendedSet.add(k);
    const critRatio = criticalKeys.length > 0 ? (criticalKeys.length - missing_critical.length) / criticalKeys.length : 1;
    const recRatio = recommendedKeys.length > 0 ? (recommendedKeys.length - missing_recommended.length) / recommendedKeys.length : 1;
    const score_pct = Math.round((critRatio * 0.75 + recRatio * 0.25) * 100);
    sumScores += score_pct;
    portals[site] = { score_pct, ready: missing_critical.length === 0, missing_critical, missing_recommended };
  }

  const missing_critical_all = [...missingCriticalSet];
  const missing_recommended_all = [...missingRecommendedSet].filter(k => !missingCriticalSet.has(k));
  const overall_pct = siteList.length > 0 ? Math.round(sumScores / siteList.length) : 100;
  return {
    overall_pct,
    onboarding_completed: _hasFactValue(facts.onboarding_completed_at),
    is_ready_for_run: missing_critical_all.length === 0,
    portals,
    missing_critical_all,
    missing_recommended_all,
  };
}
