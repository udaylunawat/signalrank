import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { normalizeQuestionKey, normalizeSavedAnswerValues } from './form_answers.mjs';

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
const ALLOWED_QA_SITES = new Set(['all', 'naukri', 'hirist', 'cutshort', 'instahyre']);
const ALLOWED_QA_CONTROL_TYPES = new Set(['any', 'text', 'radio', 'checkbox', 'chip']);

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

export function updateCandidatePreferences(ledgerPath, {
  candidate,
  email,
  candidateFacts,
  cutshortPreferences,
  now = new Date().toISOString(),
} = {}) {
  return mutate(ledgerPath, ledger => {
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

    ledger.preferences_updated_at = now;
    return {
      candidate: ledger.candidate,
      email: ledger.email,
      candidate_facts: { ...ledger.candidate_facts },
      cutshort: ledger.sites?.cutshort ? { ...ledger.sites.cutshort } : null,
    };
  });
}

export function upsertSavedFormAnswer(ledgerPath, {
  id,
  question,
  answer,
  values,
  site = 'all',
  controlType = 'any',
  source = 'manual',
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
        use_count: Number.isFinite(existing.use_count) ? existing.use_count : 0,
        created_at: existing.created_at ?? now,
        updated_at: now,
        last_used_at: existing.last_used_at ?? null,
      });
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
      use_count: 0,
      created_at: now,
      updated_at: now,
      last_used_at: null,
    };
    list.push(entry);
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

export function recordSavedFormAnswerUse(ledgerPath, id, { now = new Date().toISOString() } = {}) {
  if (typeof id !== 'string' || !id.trim()) return null;
  return mutate(ledgerPath, ledger => {
    const list = Array.isArray(ledger.saved_form_answers) ? ledger.saved_form_answers : [];
    const entry = list.find(item => item && item.id === id);
    if (!entry) return null;
    entry.use_count = (Number.isFinite(entry.use_count) ? entry.use_count : 0) + 1;
    entry.last_used_at = now;
    return { ...entry, values: Array.isArray(entry.values) ? [...entry.values] : [] };
  });
}
