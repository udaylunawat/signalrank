import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

const hosts = {
  cutshort: ['cutshort.io', 'www.cutshort.io'],
  hirist: ['hirist.com', 'www.hirist.com'],
  instahyre: ['instahyre.com', 'www.instahyre.com'],
  naukri: ['naukri.com', 'www.naukri.com'],
};
const paths = {
  cutshort: /^\/job\/[A-Za-z0-9][A-Za-z0-9-]*-([A-Za-z0-9]+)\/?$/,
  hirist: /^\/j\/[A-Za-z0-9][A-Za-z0-9-]*-(\d+)\/?$/,
  instahyre: /^\/job-(\d+)(?:-[A-Za-z0-9-]+)?\/?$/,
  naukri: /^\/job-listings-[A-Za-z0-9][A-Za-z0-9-]*-(\d{12})\/?$/,
};
const statuses = new Set(['submit_intent', 'submitted', 'unconfirmed']);
const reconciliationStatuses = new Set(['not_applied_observed', 'submitted_observed', 'closed_observed']);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function canonicalJob(site, rawUrl) {
  const url = new URL(rawUrl);
  if (!Object.hasOwn(hosts, site) || url.protocol !== 'https:' ||
      !hosts[site].includes(url.hostname) || url.username || url.password ||
      url.port) throw Error('Unsupported job destination');
  const match = paths[site].exec(url.pathname);
  if (!match) throw Error('Unsupported job posting path');
  const posting_id = match[1];
  return {
    site, posting_id, key: `${site}:${posting_id}`,
    url: `https://${site === 'cutshort' ? 'cutshort.io' : `www.${site}.com`}${url.pathname.replace(/\/$/, '')}`,
  };
}

function mutate(ledgerPath, operation) {
  const path = resolve(ledgerPath);
  const lockPath = `${path}.lock`;
  let lock;
  try { lock = openSync(lockPath, 'wx', 0o600); }
  catch { throw Error('Pilot ledger is locked; reconcile before continuing'); }
  try {
    const ledger = JSON.parse(readFileSync(path, 'utf8'));
    if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
      throw Error('Invalid pilot ledger');
    }
    const result = operation(ledger);
    const temporary = `${path}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      writeFileSync(fd, `${JSON.stringify(ledger, null, 2)}\n`);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporary, path);
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (existsSync(temporary)) unlinkSync(temporary);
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

export function isAttemptKeyBlocked(ledger, key) {
  const attempts = attemptsOf(ledger);
  const priorAttempts = attempts.filter(attempt => attempt.key === key);
  if (priorAttempts.length === 0) return false;
  const reconciliations = Array.isArray(ledger.reconciliations) ? ledger.reconciliations : [];
  const canRetryAfterReconciliation = priorAttempts.every(attempt =>
    attempt.status === 'unconfirmed' &&
    reconciliations.some(rec =>
      rec &&
      rec.attempt_id === attempt.id &&
      rec.key === key &&
      rec.status_observed === 'not_applied_observed' &&
      typeof rec.evidence_path === 'string' &&
      existsSync(resolve(rec.evidence_path)),
    ),
  );
  return !canRetryAfterReconciliation;
}

export function claimPilotAttempt(ledgerPath, {
  site, jobUrl, resumePath, resumeSha256, batchId,
}) {
  const job = canonicalJob(site, jobUrl);
  if (typeof batchId !== 'string' || !batchId.trim()) throw Error('Batch ID required');
  if (typeof resumeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(resumeSha256)) {
    throw Error('Exact resume SHA-256 required');
  }
  const resume_path = resolve(resumePath);
  if (!statSync(resume_path).isFile() || !/\.pdf$/i.test(resume_path)) {
    throw Error('Resume must be a local PDF file');
  }
  const bytes = readFileSync(resume_path);
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) || digest(bytes) !== resumeSha256) {
    throw Error('Resume content or hash mismatch');
  }
  return mutate(ledgerPath, ledger => {
    const batch = ledger.playwright_batch;
    if (!batch || batch.id !== batchId || batch.limits?.[site] !== 1 ||
        batch.deferred?.includes(site)) throw Error('Application batch is not authorized');
    const attempts = attemptsOf(ledger);
    if (isAttemptKeyBlocked(ledger, job.key)) {
      throw Error('Posting already has an attempt; reconcile before retrying');
    }
    const prior = ledger.sites?.[site];
    if (prior?.job_url && canonicalJob(site, prior.job_url).key === job.key &&
        (prior.submissions > 0 || /submit|unconfirmed/i.test(prior.status ?? ''))) {
      throw Error('Posting was already submitted or has an uncertain outcome');
    }
    if (attempts.filter(attempt => attempt.batch_id === batchId && attempt.site === site).length >= 1) {
      throw Error('Application limit reached for this site and batch');
    }
    const attempt = {
      id: randomUUID(), batch_id: batchId, site, key: job.key,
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
    if (!Number.isInteger(limit) || limit < 0) {
      throw Error(`Invalid limit for ${site}; non-negative integer required`);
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

export function recordReconciliation(ledgerPath, {
  attemptId, key, statusObserved, evidencePath, note, now = new Date().toISOString(),
}) {
  if (!reconciliationStatuses.has(statusObserved)) {
    throw Error('Unsupported reconciliation status');
  }
  if (typeof attemptId !== 'string' || !attemptId.trim()) {
    throw Error('Attempt ID required');
  }
  const keyMatch = typeof key === 'string' ? /^([a-z]+):([A-Za-z0-9_-]+)$/.exec(key) : null;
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

  return mutate(ledgerPath, ledger => {
    const attempt = attemptsOf(ledger).find(item => item.id === attemptId);
    if (!attempt) throw Error('Unknown application attempt');
    if (attempt.key !== key) throw Error('Attempt key mismatch');
    if (!Array.isArray(ledger.reconciliations)) ledger.reconciliations = [];
    const existing = ledger.reconciliations.find(rec =>
      rec &&
      rec.attempt_id === attemptId &&
      rec.key === key &&
      rec.status_observed === statusObserved &&
      rec.evidence_path === evidence_path,
    );
    if (existing) return { ...existing };

    const entry = {
      attempt_id: attemptId,
      key,
      status_observed: statusObserved,
      reconciled_at: now,
      evidence_path,
      ...(note ? { note: String(note) } : {}),
    };
    ledger.reconciliations.push(entry);
    return { ...entry };
  });
}
