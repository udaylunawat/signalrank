import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CANDIDATE_FACT_FIELDS,
  MAX_BATCH_SITE_LIMIT,
  PORTAL_ALLOWED_HOSTS,
  acquireFileLock, advancePilotBatch, appendSelectorDriftLog, canonicalJob, claimPilotAttempt, computePortalReadiness,
  demoteCrystallizedRule, exportPreferencesSnapshot, formatDateDdMmYyyy, getCrystallizationMetrics,
  hashProfileIdentity, importPreferencesSnapshot, isAttemptKeyBlocked,
  isHostAllowedForSite, isSharedProfileResumeCurrent, markAttemptUnconfirmed,
  matchCandidateIdentity, normalizeDateToIso, normalizeJobFilters,
  recordCrystallizationOutcome, recordReconciliation, recordSelectorDrift, recordSharedProfileResumeUpload,
  releaseFileLock, updateCandidatePreferences, updatePilotAttempt, updatePortalRateState,
  upsertAssistedAtsQueueItems, upsertCrystallizedRule, upsertSavedFormAnswer,
} from '../autoapply/pilot_guard.mjs';
import {
  assertPageJobSuitability,
  verifyPortalProfileIdentity,
} from '../autoapply/pilot_adapters/_shared.mjs';

const hirist = 'https://www.hirist.com/j/qa-lead-automation-1686002';
const distinct = 'https://www.hirist.com/j/sdet-automation-1686003';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nlocal synthetic resume\n');
  writeFileSync(resumePath, bytes);
  const ledger = {
    playwright_batch: { id: 'batch-1', limits: { hirist: 1, cutshort: 1, naukri: 1 }, deferred: ['instahyre'] },
    sites: { hirist: { job_url: hirist, submissions: 1, status: 'submitted_and_history_verified' } },
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger));
  const opts = { site: 'hirist', jobUrl: distinct, resumePath,
    resumeSha256: createHash('sha256').update(bytes).digest('hex'), batchId: 'batch-1' };
  return { dir, ledgerPath, ledger, opts };
}

test('canonical identities strip tracking and deduplicate changed slugs and www', () => {
  assert.equal(canonicalJob('hirist', `${hirist}?ref=feed#x`).url, hirist);
  assert.equal(canonicalJob('hirist', 'https://hirist.com/j/changed-1686002/').key, 'hirist:1686002');
  assert.equal(canonicalJob('cutshort', 'https://www.cutshort.io/job/SDET-3-GenAI-1zpKRqKQ?a=1').key, 'cutshort:1zpKRqKQ');
  assert.equal(canonicalJob('naukri', 'https://naukri.com/job-listings-test-role-271126010696').key, 'naukri:271126010696');
  assert.equal(
    canonicalJob('instahyre', 'https://instahyre.com/job-446412-python-engineer-at-nineleaps-2/?ref=test').url,
    'https://www.instahyre.com/job-446412-python-engineer-at-nineleaps-2',
  );
  assert.equal(canonicalJob('instahyre', 'https://www.instahyre.com/job-446412').key, 'instahyre:446412');
});

test('destinations and posting paths fail closed', () => {
  for (const [site, url] of [
    ['hirist', hirist.replace('www.hirist.com', 'hirist.com.evil.test')],
    ['hirist', hirist.replace('https:', 'http:')],
    ['hirist', hirist.replace('https://', 'https://user:pass@')],
    ['hirist', 'https://hirist.com:8443/j/qa-123'],
    ['hirist', 'https://hirist.com/applied-jobs'],
    ['cutshort', 'https://cutshort.io/profile/create-signal'],
    ['naukri', 'https://naukri.com/job-listings-role-123'],
    ['instahyre', 'https://instahyre.com/job-role-123'],
    ['__proto__', hirist],
  ]) assert.throws(() => canonicalJob(site, url));
});

test('claim persists submit intent and enforces one attempt per batch and site', t => {
  const f = fixture(t);
  const attempt = claimPilotAttempt(f.ledgerPath, f.opts);
  assert.equal(attempt.status, 'submit_intent');
  assert.deepEqual(JSON.parse(readFileSync(f.ledgerPath)).playwright_attempts, [attempt]);
  assert.throws(() => claimPilotAttempt(f.ledgerPath, f.opts), /already has an attempt/);
  assert.throws(() => claimPilotAttempt(f.ledgerPath, { ...f.opts, jobUrl: distinct.replace('1686003', '1686004') }), /limit reached/);
  assert.equal(existsSync(`${f.ledgerPath}.lock`), false);
});

test('prior computer-use application blocks the same job in a new batch', t => {
  const f = fixture(t);
  assert.throws(() => claimPilotAttempt(f.ledgerPath, { ...f.opts, jobUrl: hirist }), /already submitted/);
  assert.equal(JSON.parse(readFileSync(f.ledgerPath)).playwright_attempts, undefined);
});

test('missing batch, excessive limits, deferred sites and changed PDF block before intent', t => {
  const f = fixture(t);
  assert.throws(() => claimPilotAttempt(f.ledgerPath, { ...f.opts, batchId: 'not-authorized' }), /not authorized/);
  for (const batch of [undefined, { id: 'batch-1', limits: { hirist: 0 } }, { id: 'batch-1', limits: { hirist: 26 } },
    { id: 'batch-1', limits: { hirist: 1 }, deferred: ['hirist'] }]) {
    writeFileSync(f.ledgerPath, JSON.stringify({ ...f.ledger, playwright_batch: batch }));
    assert.throws(() => claimPilotAttempt(f.ledgerPath, f.opts), /not authorized/);
  }
  writeFileSync(f.ledgerPath, JSON.stringify(f.ledger));
  writeFileSync(f.opts.resumePath, '%PDF-1.4\nchanged\n');
  assert.throws(() => claimPilotAttempt(f.ledgerPath, f.opts), /hash mismatch/);
  assert.equal(JSON.parse(readFileSync(f.ledgerPath)).playwright_attempts, undefined);
});

test('existing lock and malformed or unknown ledger states block without deleting the lock', t => {
  const f = fixture(t);
  writeFileSync(`${f.ledgerPath}.lock`, 'another owner');
  assert.throws(() => claimPilotAttempt(f.ledgerPath, f.opts), /locked/);
  assert.equal(readFileSync(`${f.ledgerPath}.lock`, 'utf8'), 'another owner');
  rmSync(`${f.ledgerPath}.lock`);
  writeFileSync(f.ledgerPath, '{bad');
  assert.throws(() => claimPilotAttempt(f.ledgerPath, f.opts));
  assert.equal(existsSync(`${f.ledgerPath}.lock`), false);
  writeFileSync(f.ledgerPath, JSON.stringify({ ...f.ledger, playwright_attempts: [
    { id: 'unknown', batch_id: 'batch-1', site: 'hirist', key: 'hirist:1686003', status: 'maybe' },
  ] }));
  assert.throws(() => claimPilotAttempt(f.ledgerPath, f.opts), /unknown attempt state/);
});

test('outcomes bind real evidence immutably and repeated matching evidence is idempotent', t => {
  const f = fixture(t);
  const attempt = claimPilotAttempt(f.ledgerPath, f.opts);
  const evidencePath = join(f.dir, 'receipt.html');
  writeFileSync(evidencePath, '<p>synthetic confirmed receipt</p>');
  const outcome = updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'submitted', evidencePath });
  assert.equal(outcome.status, 'submitted');
  assert.deepEqual(updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'submitted', evidencePath }), outcome);
  assert.throws(() => updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath }), /immutable/);
  writeFileSync(evidencePath, '<p>changed</p>');
  assert.throws(() => updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'submitted', evidencePath }), /immutable/);
});

test('uncertain outcomes cannot be retried or promoted through the update helper', t => {
  const f = fixture(t);
  const attempt = claimPilotAttempt(f.ledgerPath, f.opts);
  const evidencePath = join(f.dir, 'uncertain.txt');
  writeFileSync(evidencePath, 'synthetic timeout');
  updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
  assert.throws(() => claimPilotAttempt(f.ledgerPath, f.opts), /already has an attempt/);
  assert.throws(() => updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'submitted', evidencePath }), /immutable/);

  // Explicit reconciliation of not_applied_observed permits a single new retry in a new batch
  const recPath = join(f.dir, 'reconciliation.json');
  writeFileSync(recPath, JSON.stringify({ status_observed: 'not_applied_observed', attempt_id: attempt.id }));
  const current = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  current.reconciliations = [{
    attempt_id: attempt.id, key: attempt.key, status_observed: 'not_applied_observed', evidence_path: recPath,
  }];
  current.playwright_batch = { id: 'batch-2', limits: { hirist: 1 }, deferred: [] };
  writeFileSync(f.ledgerPath, JSON.stringify(current));
  const retried = claimPilotAttempt(f.ledgerPath, { ...f.opts, batchId: 'batch-2' });
  assert.equal(retried.status, 'submit_intent');
  assert.notEqual(retried.id, attempt.id);
});

test('instahyre claim succeeds when explicitly authorized and not deferred', t => {
  const f = fixture(t);
  writeFileSync(f.ledgerPath, JSON.stringify({
    playwright_batch: { id: 'batch-1', limits: { instahyre: 1 }, deferred: [] },
    sites: {},
  }));
  const attempt = claimPilotAttempt(f.ledgerPath, {
    ...f.opts,
    site: 'instahyre',
    jobUrl: 'https://instahyre.com/job-446412-python-engineer-at-nineleaps-2/',
  });
  assert.equal(attempt.site, 'instahyre');
  assert.equal(attempt.key, 'instahyre:446412');
  const evidencePath = join(f.dir, 'instahyre-receipt.json');
  writeFileSync(evidencePath, '{"status":"submitted"}');
  const updated = updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'submitted', evidencePath });
  assert.equal(updated.status, 'submitted');
});

test('shared-profile resume cache validates SHA-256 and account identity across runs', t => {
  const f = fixture(t);
  const shaA = f.opts.resumeSha256;
  const shaB = createHash('sha256').update(Buffer.from('%PDF-1.4\nupdated resume\n')).digest('hex');
  const acct1 = hashProfileIdentity('Asha.Test@example.invalid');
  const acct2 = hashProfileIdentity('Other.User@example.invalid');
  assert.equal(acct1, hashProfileIdentity('  asha.test@example.invalid '));

  assert.equal(isSharedProfileResumeCurrent(JSON.parse(readFileSync(f.ledgerPath, 'utf8')), 'naukri', shaA), false);

  const saved = recordSharedProfileResumeUpload(f.ledgerPath, 'naukri', {
    resumeSha256: shaA,
    fileName: 'resume.pdf',
    accountHash: acct1,
  });
  assert.equal(saved.uploaded_resume_sha256, shaA);
  assert.equal(saved.uploaded_resume_name, 'resume.pdf');
  assert.equal(saved.uploaded_resume_account_hash, acct1);

  const reloaded = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  assert.equal(isSharedProfileResumeCurrent(reloaded, 'naukri', shaA, { accountHash: acct1 }), true);
  assert.equal(isSharedProfileResumeCurrent(reloaded, 'naukri', shaA), true);
  assert.equal(isSharedProfileResumeCurrent(reloaded, 'naukri', shaB, { accountHash: acct1 }), false);
  assert.equal(isSharedProfileResumeCurrent(reloaded, 'naukri', shaA, { accountHash: acct2 }), false);
  assert.equal(isSharedProfileResumeCurrent(reloaded, 'naukri', 'bad-hash', { accountHash: acct1 }), false);
  assert.throws(
    () => recordSharedProfileResumeUpload(f.ledgerPath, 'naukri', { resumeSha256: 'bad' }),
    /Exact resume SHA-256 required/,
  );
});

test('advancePilotBatch archives prior batch and rejects duplicate batch IDs', t => {
  const f = fixture(t);
  const batch2 = advancePilotBatch(f.ledgerPath, {
    id: 'batch-2',
    limits: { cutshort: 1, hirist: 1, naukri: 1 },
    authorization: 'Synthetic unit test batch 2',
    now: '2026-12-03T10:00:00.000Z',
  });
  assert.equal(batch2.id, 'batch-2');
  assert.deepEqual(batch2.deferred, ['instahyre']);
  assert.equal(batch2.updated_at, '2026-12-03T10:00:00.000Z');

  const savedAfter2 = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  assert.equal(savedAfter2.playwright_batch.id, 'batch-2');
  assert.equal(savedAfter2.playwright_batch_history.length, 1);
  assert.equal(savedAfter2.playwright_batch_history[0].id, 'batch-1');

  assert.throws(
    () => advancePilotBatch(f.ledgerPath, {
      id: 'batch-2',
      limits: { cutshort: 1 },
      authorization: 'Duplicate active',
    }),
    /already active/,
  );
  assert.throws(
    () => advancePilotBatch(f.ledgerPath, {
      id: 'batch-1',
      limits: { cutshort: 1 },
      authorization: 'Duplicate history',
    }),
    /already exists in history/,
  );
  assert.equal(existsSync(`${f.ledgerPath}.lock`), false);
});

test('advancePilotBatch rejects invalid limits, unsupported sites, and missing authorization', t => {
  const f = fixture(t);
  for (const [opts, pattern] of [
    [{ id: '', limits: { cutshort: 1 }, authorization: 'ok' }, /Batch ID required/],
    [{ id: 'b2', limits: { cutshort: 1 }, authorization: '  ' }, /authorization required/],
    [{ id: 'b2', limits: {}, authorization: 'ok' }, /Valid batch limits/],
    [{ id: 'b2', limits: { unknown_site: 1 }, authorization: 'ok' }, /Unsupported site/],
    [{ id: 'b2', limits: { cutshort: -1 }, authorization: 'ok' }, /Invalid limit/],
    [{ id: 'b2', limits: { cutshort: 1.5 }, authorization: 'ok' }, /Invalid limit/],
    [{ id: 'b2', limits: { cutshort: 1 }, deferred: ['bad_site'], authorization: 'ok' }, /Invalid deferred/],
  ]) {
    assert.throws(() => advancePilotBatch(f.ledgerPath, opts), pattern);
  }
  assert.equal(JSON.parse(readFileSync(f.ledgerPath, 'utf8')).playwright_batch.id, 'batch-1');
});

test('recordReconciliation validates evidence, key/attempt match, status, and idempotency', t => {
  const f = fixture(t);
  const attempt = claimPilotAttempt(f.ledgerPath, f.opts);
  const unconfirmedPath = join(f.dir, 'unconfirmed.json');
  writeFileSync(unconfirmedPath, '{"status":"unconfirmed"}');
  updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath: unconfirmedPath });

  const recEvidence = join(f.dir, 'reconcile-evidence.json');
  writeFileSync(recEvidence, '{"observed":"not_applied"}');

  assert.throws(
    () => recordReconciliation(f.ledgerPath, {
      attemptId: attempt.id,
      key: attempt.key,
      statusObserved: 'invalid_status',
      evidencePath: recEvidence,
    }),
    /Unsupported reconciliation status/,
  );
  assert.throws(
    () => recordReconciliation(f.ledgerPath, {
      attemptId: attempt.id,
      key: 'bad-key-format',
      statusObserved: 'not_applied_observed',
      evidencePath: recEvidence,
    }),
    /Invalid attempt key format/,
  );
  assert.throws(
    () => recordReconciliation(f.ledgerPath, {
      attemptId: attempt.id,
      key: attempt.key,
      statusObserved: 'not_applied_observed',
      evidencePath: join(f.dir, 'missing-file.json'),
    }),
    /ENOENT|Local evidence file required/,
  );
  assert.throws(
    () => recordReconciliation(f.ledgerPath, {
      attemptId: attempt.id,
      key: attempt.key,
      statusObserved: 'not_applied_observed',
      evidencePath: f.dir,
    }),
    /Local evidence file required/,
  );
  assert.throws(
    () => recordReconciliation(f.ledgerPath, {
      attemptId: '00000000-0000-4000-8000-000000000000',
      key: attempt.key,
      statusObserved: 'not_applied_observed',
      evidencePath: recEvidence,
    }),
    /Unknown application attempt/,
  );
  assert.throws(
    () => recordReconciliation(f.ledgerPath, {
      attemptId: attempt.id,
      key: 'hirist:9999999',
      statusObserved: 'not_applied_observed',
      evidencePath: recEvidence,
    }),
    /Attempt key mismatch/,
  );

  const first = recordReconciliation(f.ledgerPath, {
    attemptId: attempt.id,
    key: attempt.key,
    statusObserved: 'not_applied_observed',
    evidencePath: recEvidence,
    note: 'Verified absent in applied list',
    now: '2026-12-03T11:00:00.000Z',
  });
  assert.equal(first.attempt_id, attempt.id);
  assert.equal(first.evidence_path, resolve(recEvidence));
  assert.equal(first.note, 'Verified absent in applied list');

  const second = recordReconciliation(f.ledgerPath, {
    attemptId: attempt.id,
    key: attempt.key,
    statusObserved: 'not_applied_observed',
    evidencePath: recEvidence,
    now: '2026-12-03T12:00:00.000Z',
  });
  assert.deepEqual(second, first);
  const ledgerAfter = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.reconciliations.length, 1);

  advancePilotBatch(f.ledgerPath, {
    id: 'batch-2',
    limits: { hirist: 1 },
    authorization: 'Retry after reconciliation',
  });
  const retried = claimPilotAttempt(f.ledgerPath, { ...f.opts, batchId: 'batch-2' });
  assert.notEqual(retried.id, attempt.id);
});

test('pilot_ledger CLI supports status, advance-batch, reconcile, and env fallback', t => {
  const f = fixture(t);
  const cliPath = resolve('scripts/pilot_ledger.mjs');
  const attempt = claimPilotAttempt(f.ledgerPath, f.opts);
  const unconfirmedEvidence = join(f.dir, 'cli-unconfirmed.json');
  writeFileSync(unconfirmedEvidence, '{"status":"unconfirmed"}');
  updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath: unconfirmedEvidence });

  const statusOut = execFileSync(process.execPath, [cliPath, 'status', '--ledger', f.ledgerPath], {
    encoding: 'utf8',
  });
  const statusJson = JSON.parse(statusOut);
  assert.equal(statusJson.ledger_path, resolve(f.ledgerPath));
  assert.equal(statusJson.playwright_batch.id, 'batch-1');
  assert.equal(statusJson.per_site_counts.hirist.total, 1);
  assert.equal(statusJson.per_site_counts.hirist.unconfirmed, 1);
  assert.equal(statusJson.reconciled_count, 0);
  assert.deepEqual(statusJson.blocked_keys, [attempt.key]);
  assert.equal(statusJson.total_attempts, 1);

  const recEvidence = join(f.dir, 'cli-reconcile.json');
  writeFileSync(recEvidence, '{"observed":"not_applied"}');
  const recOut = execFileSync(process.execPath, [
    cliPath, 'reconcile',
    '--attempt-id', attempt.id,
    '--key', attempt.key,
    '--status-observed', 'not_applied_observed',
    '--evidence-path', recEvidence,
    '--note', 'CLI reconciliation test',
  ], {
    encoding: 'utf8',
    env: { ...process.env, AUTOAPPLY_LEDGER_PATH: f.ledgerPath },
  });
  const recJson = JSON.parse(recOut);
  assert.equal(recJson.attempt_id, attempt.id);
  assert.equal(recJson.status_observed, 'not_applied_observed');

  const batchOut = execFileSync(process.execPath, [
    cliPath, 'advance-batch',
    '--ledger', f.ledgerPath,
    '--id', 'batch-cli-2',
    '--limits', 'cutshort=1,hirist=1,naukri=1',
    '--deferred', 'instahyre',
    '--authorization', 'CLI batch advance test',
  ], { encoding: 'utf8' });
  const batchJson = JSON.parse(batchOut);
  assert.equal(batchJson.id, 'batch-cli-2');
  assert.deepEqual(batchJson.limits, { cutshort: 1, hirist: 1, naukri: 1 });

  const afterStatus = JSON.parse(execFileSync(process.execPath, [cliPath, 'status'], {
    encoding: 'utf8',
    env: { ...process.env, AUTOAPPLY_LEDGER_PATH: f.ledgerPath },
  }));
  assert.equal(afterStatus.reconciled_count, 1);
  assert.deepEqual(afterStatus.blocked_keys, []);

  const missingLedger = spawnSync(process.execPath, [cliPath, 'status'], {
    encoding: 'utf8',
    env: { ...process.env, AUTOAPPLY_LEDGER_PATH: '' },
  });
  assert.notEqual(missingLedger.status, 0);
  assert.match(missingLedger.stderr, /Usage:/);
});

test('multi-job batch limits allow up to MAX_BATCH_SITE_LIMIT and reject above it', t => {
  const f = fixture(t);
  assert.equal(MAX_BATCH_SITE_LIMIT, 25);

  const batchMulti = advancePilotBatch(f.ledgerPath, {
    id: 'batch-multi',
    limits: { hirist: 3, naukri: 25 },
    authorization: 'Multi-job batch test',
  });
  assert.equal(batchMulti.limits.hirist, 3);
  assert.equal(batchMulti.limits.naukri, 25);

  assert.throws(
    () => advancePilotBatch(f.ledgerPath, {
      id: 'batch-too-high',
      limits: { hirist: 26 },
      authorization: 'Exceeds max',
    }),
    /Invalid limit/,
  );

  const a1 = claimPilotAttempt(f.ledgerPath, { ...f.opts, batchId: 'batch-multi', jobUrl: 'https://www.hirist.com/j/role-1-100001' });
  const a2 = claimPilotAttempt(f.ledgerPath, { ...f.opts, batchId: 'batch-multi', jobUrl: 'https://www.hirist.com/j/role-2-100002' });
  const a3 = claimPilotAttempt(f.ledgerPath, { ...f.opts, batchId: 'batch-multi', jobUrl: 'https://www.hirist.com/j/role-3-100003' });
  assert.equal(a1.status, 'submit_intent');
  assert.equal(a2.status, 'submit_intent');
  assert.equal(a3.status, 'submit_intent');

  assert.throws(
    () => claimPilotAttempt(f.ledgerPath, { ...f.opts, batchId: 'batch-multi', jobUrl: 'https://www.hirist.com/j/role-4-100004' }),
    /limit reached/,
  );
});

test('updatePortalRateState, recordSelectorDrift, and preferences snapshot export/import', t => {
  const f = fixture(t);
  upsertSavedFormAnswer(f.ledgerPath, {
    question: 'Current CTC',
    answer: '22 LPA',
    site: 'all',
    controlType: 'text',
  });
  updateCandidatePreferences(f.ledgerPath, {
    candidate: 'Synthetic User',
    email: 'synthetic@example.invalid',
    candidateFacts: { city: 'Bengaluru', current_ctc_lpa: 22 },
    cutshortPreferences: { intro_message: 'Hello' },
    jobFilters: {
      excluded_companies: ['Acme Corp'],
      excluded_title_keywords: ['Intern'],
      min_salary_lpa: 18,
    },
    rateProfile: 'conservative',
  });

  const rateState = updatePortalRateState(f.ledgerPath, 'naukri', {
    state: 'backing_off',
    currentGapMs: 3000,
    consecutive429s: 1,
  }, { now: '2026-12-05T10:00:00.000Z' });
  assert.equal(rateState.state, 'backing_off');
  assert.equal(rateState.currentGapMs, 3000);

  // Selector drift deduplicates and caps at 50
  for (let i = 0; i < 55; i += 1) {
    recordSelectorDrift(f.ledgerPath, {
      site: 'hirist',
      control: `btn-${i % 52}`,
      tierUsed: 'fallback',
      fallbackSelector: `.btn-${i}`,
      url: 'https://www.hirist.com/j/test-1',
    });
  }
  const ledgerAfterDrift = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  assert.equal(ledgerAfterDrift.selector_drift.length, 50);

  // Export sanitized snapshot (no attempts, no reconciliations, no resume hashes)
  const snapshot = exportPreferencesSnapshot(ledgerAfterDrift);
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.candidate, 'Synthetic User');
  assert.equal(snapshot.rate_profile, 'conservative');
  assert.deepEqual(snapshot.job_filters, {
    excluded_companies: ['Acme Corp'],
    excluded_title_keywords: ['Intern'],
    min_salary_lpa: 18,
  });
  assert.equal(snapshot.saved_form_answers.length, 1);
  assert.equal(snapshot.playwright_attempts, undefined);
  assert.equal(snapshot.reconciliations, undefined);
  assert.equal(snapshot.sites, undefined);
  assert.equal(snapshot.cutshort_preferences.uploaded_resume_sha256, undefined);

  // Import into a fresh ledger with existing attempts preserved
  const f2 = fixture(t);
  const existingAttempt = claimPilotAttempt(f2.ledgerPath, f2.opts);
  const imported = importPreferencesSnapshot(f2.ledgerPath, snapshot);
  assert.equal(imported.candidate, 'Synthetic User');
  assert.equal(imported.rate_profile, 'conservative');
  assert.equal(imported.imported_answers, 1);
  const ledger2 = JSON.parse(readFileSync(f2.ledgerPath, 'utf8'));
  assert.equal(ledger2.playwright_attempts.length, 1);
  assert.equal(ledger2.playwright_attempts[0].id, existingAttempt.id);
  assert.equal(ledger2.saved_form_answers.length, 1);
});

test('P0-4: contradictory reconciliations, submitted reconciliation, and tampered evidence stay blocked', t => {
  const f = fixture(t);
  const attempt = claimPilotAttempt(f.ledgerPath, f.opts);
  const unconfirmedEvidence = join(f.dir, 'unconfirmed.json');
  writeFileSync(unconfirmedEvidence, '{"status":"unconfirmed"}');
  updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath: unconfirmedEvidence });

  const recEvidence = join(f.dir, 'rec1.json');
  writeFileSync(recEvidence, '{"observed":"submitted"}');
  const rec1 = recordReconciliation(f.ledgerPath, {
    attemptId: attempt.id,
    key: attempt.key,
    statusObserved: 'submitted_observed',
    evidencePath: recEvidence,
  });
  assert.equal(rec1.evidence_sha256, createHash('sha256').update('{"observed":"submitted"}').digest('hex'));

  // Conflicting status_observed must throw
  const recEvidence2 = join(f.dir, 'rec2.json');
  writeFileSync(recEvidence2, '{"observed":"not_applied"}');
  assert.throws(
    () => recordReconciliation(f.ledgerPath, {
      attemptId: attempt.id,
      key: attempt.key,
      statusObserved: 'not_applied_observed',
      evidencePath: recEvidence2,
    }),
    /Conflicting reconciliation status for attempt/,
  );

  // Even if someone manually injected a not_applied_observed alongside submitted_observed, isAttemptKeyBlocked stays true
  const rawLedger = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  rawLedger.reconciliations.push({
    attempt_id: attempt.id,
    key: attempt.key,
    status_observed: 'not_applied_observed',
    evidence_path: recEvidence2,
    evidence_sha256: createHash('sha256').update('{"observed":"not_applied"}').digest('hex'),
  });
  assert.equal(isAttemptKeyBlocked(rawLedger, attempt.key), true);

  // Tampered evidence_sha256 or directory evidence_path blocks retry
  const onlyNotAppliedLedger = {
    ...rawLedger,
    reconciliations: [{
      attempt_id: attempt.id,
      key: attempt.key,
      status_observed: 'not_applied_observed',
      evidence_path: recEvidence2,
      evidence_sha256: createHash('sha256').update('{"observed":"not_applied"}').digest('hex'),
    }],
  };
  assert.equal(isAttemptKeyBlocked(onlyNotAppliedLedger, attempt.key), false);
  writeFileSync(recEvidence2, '{"observed":"tampered"}');
  assert.equal(isAttemptKeyBlocked(onlyNotAppliedLedger, attempt.key), true);

  const dirEvidenceLedger = {
    ...rawLedger,
    reconciliations: [{
      attempt_id: attempt.id,
      key: attempt.key,
      status_observed: 'not_applied_observed',
      evidence_path: f.dir,
    }],
  };
  assert.equal(isAttemptKeyBlocked(dirEvidenceLedger, attempt.key), true);

  // Reconciling a submitted attempt must be rejected
  const f2 = fixture(t);
  const subAttempt = claimPilotAttempt(f2.ledgerPath, f2.opts);
  const subEvidence = join(f2.dir, 'sub.json');
  writeFileSync(subEvidence, '{"status":"submitted"}');
  updatePilotAttempt(f2.ledgerPath, subAttempt.id, { status: 'submitted', evidencePath: subEvidence });
  assert.throws(
    () => recordReconciliation(f2.ledgerPath, {
      attemptId: subAttempt.id,
      key: subAttempt.key,
      statusObserved: 'not_applied_observed',
      evidencePath: subEvidence,
    }),
    /Cannot reconcile a submitted attempt/,
  );
});

test('P0-5: canonicalJob normalizes case for ATS orgs/ids and rejects Greenhouse subpaths', () => {
  const gh1 = canonicalJob('greenhouse', 'https://boards.greenhouse.io/AcmeCorp/jobs/123456/');
  const gh2 = canonicalJob('greenhouse', 'https://boards.greenhouse.io/acmecorp/jobs/123456');
  assert.equal(gh1.key, 'greenhouse:acmecorp:123456');
  assert.equal(gh1.url, 'https://boards.greenhouse.io/acmecorp/jobs/123456');
  assert.equal(gh1.key, gh2.key);
  assert.throws(() => canonicalJob('greenhouse', 'https://boards.greenhouse.io/AcmeCorp/jobs/123456/confirmation'));
  assert.throws(() => canonicalJob('greenhouse', 'https://boards.greenhouse.io/AcmeCorp/jobs/123456/apply'));

  const lv1 = canonicalJob('lever', 'https://jobs.lever.co/AcmeOrg/ABCDEF12-3456-7890-ABCD-EF1234567890/apply');
  const lv2 = canonicalJob('lever', 'https://jobs.lever.co/acmeorg/abcdef12-3456-7890-abcd-ef1234567890');
  assert.equal(lv1.key, lv2.key);
  assert.equal(lv1.key, 'lever:acmeorg:abcdef12-3456-7890-abcd-ef1234567890');

  const ash1 = canonicalJob('ashby', 'https://jobs.ashbyhq.com/AcmeOrg/ABCDEF12-3456-7890-ABCD-EF1234567890/application');
  const ash2 = canonicalJob('ashby', 'https://jobs.ashbyhq.com/acmeorg/abcdef12-3456-7890-abcd-ef1234567890');
  assert.equal(ash1.key, ash2.key);
  assert.equal(ash1.key, 'ashby:acmeorg:abcdef12-3456-7890-abcd-ef1234567890');

  // cutshort and hiringcafe remain case-sensitive
  assert.equal(canonicalJob('cutshort', 'https://cutshort.io/job/Role-AbCdEf12').key, 'cutshort:AbCdEf12');
  assert.equal(canonicalJob('hiringcafe', 'https://hiring.cafe/viewjob/AbCdEf_12').key, 'hiringcafe:AbCdEf_12');
});

test('P1-5: claimPilotAttempt and isAttemptKeyBlocked deduplicate by source_key', t => {
  const f = fixture(t);
  advancePilotBatch(f.ledgerPath, {
    id: 'batch-ats',
    limits: { greenhouse: 3, hiringcafe: 3 },
    authorization: 'Synthetic dual-key dedup test',
  });
  const attempt = claimPilotAttempt(f.ledgerPath, {
    ...f.opts,
    site: 'greenhouse',
    jobUrl: 'https://boards.greenhouse.io/acmecorp/jobs/555111',
    batchId: 'batch-ats',
    sourceKey: 'hiringcafe:hcJobAbc123',
  });
  assert.equal(attempt.source_key, 'hiringcafe:hcJobAbc123');

  const ledger = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  assert.equal(isAttemptKeyBlocked(ledger, 'hiringcafe:hcJobAbc123'), true);
  assert.equal(isAttemptKeyBlocked(ledger, 'greenhouse:acmecorp:555111'), true);

  // Claiming a different ATS URL with the same sourceKey must block
  assert.throws(
    () => claimPilotAttempt(f.ledgerPath, {
      ...f.opts,
      site: 'greenhouse',
      jobUrl: 'https://boards.greenhouse.io/acmecorp/jobs/555222',
      batchId: 'batch-ats',
      sourceKey: 'hiringcafe:hcJobAbc123',
    }),
    /already has an attempt/,
  );

  // Claiming the sourceKey directly as the primary key must also block
  assert.throws(
    () => claimPilotAttempt(f.ledgerPath, {
      ...f.opts,
      site: 'hiringcafe',
      jobUrl: 'https://hiring.cafe/viewjob/hcJobAbc123',
      batchId: 'batch-ats',
    }),
    /already has an attempt/,
  );
});

test('P1-21: normalizeJobFilters & exportPreferencesSnapshot preserve and merge extended suitability keys', t => {
  const f = fixture(t);
  updateCandidatePreferences(f.ledgerPath, {
    jobFilters: {
      excluded_companies: ['Acme'],
      excluded_title_keywords: ['Intern'],
      required_title_keywords: ['SDET', 'QA'],
      min_salary_lpa: 20,
      allow_undisclosed_salary: true,
      exclude_contract: true,
      min_job_max_exp_years: 4,
      max_job_min_exp_years: 8,
      enforce_location_filter: true,
      preferred_locations: ['Bengaluru', 'Remote'],
      max_per_company_per_batch: 2,
      skip_immediate_only_if_notice_gt_days: 30,
      skip_past_interview_dates: true,
    },
  });

  // Dashboard partial update with only the 3 basic keys must NOT wipe the 10 extended keys
  const updated = updateCandidatePreferences(f.ledgerPath, {
    jobFilters: {
      excluded_companies: ['Acme', 'Beta'],
      excluded_title_keywords: ['Intern'],
      min_salary_lpa: 22,
    },
  });
  assert.deepEqual(updated.job_filters.excluded_companies, ['Acme', 'Beta']);
  assert.equal(updated.job_filters.min_salary_lpa, 22);
  assert.deepEqual(updated.job_filters.required_title_keywords, ['SDET', 'QA']);
  assert.equal(updated.job_filters.allow_undisclosed_salary, true);
  assert.equal(updated.job_filters.exclude_contract, true);
  assert.equal(updated.job_filters.min_job_max_exp_years, 4);
  assert.equal(updated.job_filters.max_job_min_exp_years, 8);
  assert.equal(updated.job_filters.enforce_location_filter, true);
  assert.deepEqual(updated.job_filters.preferred_locations, ['Bengaluru', 'Remote']);
  assert.equal(updated.job_filters.max_per_company_per_batch, 2);
  assert.equal(updated.job_filters.skip_immediate_only_if_notice_gt_days, 30);
  assert.equal(updated.job_filters.skip_past_interview_dates, true);

  // Snapshot export preserves all 13 keys
  const savedLedger = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  const snap = exportPreferencesSnapshot(savedLedger);
  assert.deepEqual(snap.job_filters, updated.job_filters);

  // Invalid extended values are rejected
  assert.throws(
    () => updateCandidatePreferences(f.ledgerPath, { jobFilters: { exclude_contract: 'yes' } }),
    /boolean required/,
  );
  assert.throws(
    () => updateCandidatePreferences(f.ledgerPath, { jobFilters: { max_per_company_per_batch: 0 } }),
    /positive integer required/,
  );
});

test('P1-24: markAttemptUnconfirmed and CLI mark-unconfirmed recover crashed submit_intent attempts', t => {
  const f = fixture(t);
  const attempt = claimPilotAttempt(f.ledgerPath, f.opts);
  assert.equal(attempt.status, 'submit_intent');

  const crashEvidence = join(f.dir, 'crash.json');
  writeFileSync(crashEvidence, '{"reason":"process_crashed_before_submit"}');
  const recovered = markAttemptUnconfirmed(f.ledgerPath, attempt.id, {
    evidencePath: crashEvidence,
    note: 'Recovered crashed submit_intent',
  });
  assert.equal(recovered.status, 'unconfirmed');
  assert.equal(recovered.note, 'Recovered crashed submit_intent');

  // Now reconciliation + retry works cleanly
  const recEvidence = join(f.dir, 'rec.json');
  writeFileSync(recEvidence, '{"observed":"not_applied"}');
  recordReconciliation(f.ledgerPath, {
    attemptId: attempt.id,
    key: attempt.key,
    statusObserved: 'not_applied_observed',
    evidencePath: recEvidence,
  });
  advancePilotBatch(f.ledgerPath, {
    id: 'batch-recover',
    limits: { hirist: 1 },
    authorization: 'Retry after crash recovery',
  });
  const retried = claimPilotAttempt(f.ledgerPath, { ...f.opts, batchId: 'batch-recover' });
  assert.equal(retried.status, 'submit_intent');

  // CLI mark-unconfirmed works too
  const cliPath = resolve('scripts/pilot_ledger.mjs');
  const cliOut = execFileSync(process.execPath, [
    cliPath, 'mark-unconfirmed',
    '--ledger', f.ledgerPath,
    '--attempt-id', retried.id,
    '--evidence-path', crashEvidence,
    '--note', 'CLI crash recovery',
  ], { encoding: 'utf8' });
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.status, 'unconfirmed');
  assert.equal(cliJson.id, retried.id);
});

test('P1-30: upsertAssistedAtsQueueItems rejects non-http(s) and credentialed URLs', t => {
  const f = fixture(t);
  const stored = upsertAssistedAtsQueueItems(f.ledgerPath, [
    { key: 'bad-js', apply_url: 'javascript:alert(1)', title: 'XSS' },
    { key: 'bad-file', apply_url: 'file:///etc/passwd', title: 'Local' },
    { key: 'bad-cred', apply_url: 'https://user:pass@jobs.example.invalid/apply', title: 'Creds' },
    { key: 'bad-url', apply_url: 'not a url', title: 'Malformed' },
    { key: 'good-https', apply_url: 'https://jobs.example.invalid/role/123', title: 'Valid HTTPS' },
    { key: 'good-http', apply_url: 'http://127.0.0.1:8080/apply', title: 'Valid Loopback HTTP' },
  ]);
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.map(item => item.key), ['good-https', 'good-http']);
  const ledger = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  assert.equal(ledger.assisted_ats_queue.length, 2);
});

test('matchCandidateIdentity & verifyPortalProfileIdentity handle middle names, case-insensitive email, and reject partial substrings without leaking PII', () => {
  // Middle-name variants ("First Last" <-> "First Middle Last" / "First M. Last")
  const m1 = matchCandidateIdentity({
    observedText: 'Profile: Alex Kumar Example | Contact: ALEX.EXAMPLE@Example.COM',
    expectedName: 'Alex Example',
    expectedEmail: 'alex.example@example.com',
  });
  assert.equal(m1.matched, true);
  assert.equal(m1.nameMatched, true);
  assert.equal(m1.emailMatched, true);
  assert.equal(m1.reason, 'matched');

  const m2 = matchCandidateIdentity({
    observedText: 'Candidate: Alex K. Example (alex.example@example.com)',
    expectedName: 'Alex Example',
    expectedEmail: 'alex.example@example.com',
  });
  assert.equal(m2.matched, true);

  // Portal displays "First Last" while ledger has "First Middle Last"
  const m3 = matchCandidateIdentity({
    observedText: 'Welcome back, Alex Example · alex.example@example.com',
    expectedName: 'Alex Kumar Example',
    expectedEmail: 'alex.example@example.com',
  });
  assert.equal(m3.matched, true);

  // Partial substring rejection ("Al" must NOT match "Alex", "notalex@..." must NOT match "alex@...")
  const partialName = matchCandidateIdentity({
    observedText: 'Profile: Alexander Example · alex.example@example.com',
    expectedName: 'Al Example',
    expectedEmail: 'alex.example@example.com',
  });
  assert.equal(partialName.matched, false);
  assert.equal(partialName.nameMatched, false);
  assert.equal(partialName.reason, 'name_mismatch');
  assert.ok(!partialName.reason.includes('alex'));

  const spoofedEmail = matchCandidateIdentity({
    observedText: 'Profile: Alex Example · notalex.example@example.com',
    expectedName: 'Alex Example',
    expectedEmail: 'alex.example@example.com',
  });
  assert.equal(spoofedEmail.matched, false);
  assert.equal(spoofedEmail.emailMatched, false);
  assert.equal(spoofedEmail.reason, 'email_mismatch');
  assert.ok(!spoofedEmail.reason.includes('example.com'));

  // Tokens inside email address must NOT satisfy nameMatched for a different person!
  const emailOnlyNameSpoof = matchCandidateIdentity({
    observedText: 'Jordan Sample alex.example@example.invalid',
    expectedName: 'Alex Example',
    expectedEmail: 'alex.example@example.invalid',
  });
  assert.equal(emailOnlyNameSpoof.matched, false);
  assert.equal(emailOnlyNameSpoof.nameMatched, false);
  assert.equal(emailOnlyNameSpoof.emailMatched, true);
  assert.equal(emailOnlyNameSpoof.reason, 'name_mismatch');

  // requireEmail: false allows name-only checks (e.g. post-apply cards / name input)
  const nameOnly = matchCandidateIdentity({
    observedText: 'Alex Kumar Example',
    expectedName: 'Alex Example',
    requireEmail: false,
  });
  assert.equal(nameOnly.matched, true);

  // verifyPortalProfileIdentity throws PII-free error on mismatch
  const ledger = { candidate: 'Alex Example', email: 'alex.example@example.com' };
  const verified = verifyPortalProfileIdentity({
    observedText: 'Alex Kumar Example · ALEX.EXAMPLE@EXAMPLE.COM',
    ledger,
    site: 'naukri',
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.mixedProfile, false);

  assert.throws(
    () =>
      verifyPortalProfileIdentity({
        observedText: 'Different Person · other@example.invalid',
        ledger,
        site: 'hirist',
      }),
    err => {
      assert.match(err.message, /Hirist profile identity mismatch/);
      assert.ok(!err.message.toLowerCase().includes('alex'));
      assert.ok(!err.message.toLowerCase().includes('example.com'));
      return true;
    },
  );
});

test('isHostAllowedForSite & PORTAL_ALLOWED_HOSTS block external ATS hosts under directOnly while allowing native portals & loopback', () => {
  assert.deepEqual(PORTAL_ALLOWED_HOSTS.naukri, ['naukri.com']);
  assert.deepEqual(PORTAL_ALLOWED_HOSTS.hirist, ['hirist.com', 'hirist.tech']);

  // Loopback always allowed even under directOnly
  for (const url of [
    'http://127.0.0.1:41234/job/1',
    'http://localhost:8080/apply',
    'http://[::1]:3000/fixture',
  ]) {
    const verdict = isHostAllowedForSite(url, 'naukri', { directOnly: true });
    assert.equal(verdict.allowed, true);
    assert.equal(verdict.reason, 'loopback_allowed');
  }

  // Native portal hosts & subdomains allowed
  assert.equal(isHostAllowedForSite('https://www.naukri.com/job-listings-123', 'naukri', { directOnly: true }).allowed, true);
  assert.equal(isHostAllowedForSite('https://www.hirist.tech/j/role-123', 'hirist', { directOnly: true }).allowed, true);
  assert.equal(isHostAllowedForSite('https://www.instahyre.com/job-123', 'instahyre', { directOnly: true }).allowed, true);
  assert.equal(isHostAllowedForSite('https://cutshort.io/job/role-1', 'cutshort', { directOnly: true }).allowed, true);

  // External ATS / employer redirect hosts blocked under directOnly
  for (const externalUrl of [
    'https://jobs.disneycareers.com/job/bengaluru/staff-engineer/123',
    'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Role',
    'https://boards.greenhouse.io/stripe/jobs/12345',
    'https://jobs.lever.co/example/abc-123',
    'https://jobs.ashbyhq.com/openai/abc',
    'https://notnaukri.com/job-listings-123',
  ]) {
    const verdict = isHostAllowedForSite(externalUrl, 'naukri', { directOnly: true });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.reason, 'external_host_blocked');
  }
});

test('normalizeJobFilters preserves max_age_hours, require_exact_timestamp, direct_only and assertPageJobSuitability enforces them', async t => {
  const f = fixture(t);
  const normalized = normalizeJobFilters({
    max_age_hours: 24,
    require_exact_timestamp: true,
    direct_only: true,
  });
  assert.equal(normalized.max_age_hours, 24);
  assert.equal(normalized.require_exact_timestamp, true);
  assert.equal(normalized.direct_only, true);

  assert.throws(() => normalizeJobFilters({ max_age_hours: 0 }), /positive finite number/);
  assert.throws(() => normalizeJobFilters({ max_age_hours: -5 }), /positive finite number/);
  assert.throws(() => normalizeJobFilters({ require_exact_timestamp: 'yes' }), /boolean required/);
  assert.throws(() => normalizeJobFilters({ direct_only: 1 }), /boolean required/);

  // Persisted & exported through updateCandidatePreferences
  const updated = updateCandidatePreferences(f.ledgerPath, {
    jobFilters: { max_age_hours: 24, require_exact_timestamp: true, direct_only: true },
  });
  assert.equal(updated.job_filters.max_age_hours, 24);
  assert.equal(updated.job_filters.require_exact_timestamp, true);
  assert.equal(updated.job_filters.direct_only, true);

  // assertPageJobSuitability blocks external ATS host when direct_only is true
  const externalPage = {
    url: () => 'https://jobs.disneycareers.com/job/sdet/999',
    evaluate: async () => {
      throw Error('should not evaluate after host block');
    },
  };
  await assert.rejects(
    () =>
      assertPageJobSuitability(externalPage, {
        site: 'naukri',
        expectedTitle: 'Senior SDET',
        ledger: { job_filters: { direct_only: true } },
      }),
    /direct-only host guard \(external_host_blocked\)/,
  );

  // assertPageJobSuitability fails closed when require_exact_timestamp is true and page lacks timestamp
  const noTsPage = {
    url: () => 'https://www.naukri.com/job-listings-sdet-123',
    evaluate: async () => ({
      site: 'naukri',
      title: 'Senior SDET',
      company: 'Acme',
      location: 'Bengaluru',
      headerWindow: 'Senior SDET Posted 1 day ago',
      salaryWindow: 'Senior SDET 30 LPA',
      postedAt: null,
    }),
  };
  await assert.rejects(
    () =>
      assertPageJobSuitability(noTsPage, {
        site: 'naukri',
        expectedTitle: 'Senior SDET',
        ledger: { job_filters: { max_age_hours: 24, require_exact_timestamp: true } },
      }),
    /timestamp_unavailable/,
  );
});

test('normalizeDateToIso & formatDateDdMmYyyy handle ISO/DMY dates and reject invalid calendar dates', () => {
  assert.equal(normalizeDateToIso('2026-12-31'), '2026-12-31');
  assert.equal(normalizeDateToIso('31-12-2026'), '2026-12-31');
  assert.equal(normalizeDateToIso('05/03/2026'), '2026-03-05');
  assert.equal(normalizeDateToIso('2024-02-29'), '2024-02-29'); // leap year
  assert.equal(normalizeDateToIso('2026-02-29'), null); // non-leap year
  assert.equal(normalizeDateToIso('31-04-2026'), null); // April has 30 days
  assert.equal(normalizeDateToIso('not-a-date'), null);
  assert.equal(normalizeDateToIso(''), null);

  assert.equal(formatDateDdMmYyyy('2026-12-31'), '31-12-2026');
  assert.equal(formatDateDdMmYyyy('31-12-2026'), '31-12-2026');
  assert.equal(formatDateDdMmYyyy('2026-02-30'), null);
});

test('updateCandidatePreferences normalizes LWD across candidate_facts & cutshort, stamps onboarding_completed_at, and round-trips snapshot', t => {
  const f = fixture(t);
  for (const key of [
    'phone', 'country', 'current_title', 'target_role', 'github_url', 'portfolio_url',
    'highest_degree', 'graduation_year', 'holding_offer', 'offer_ctc_lpa',
    'min_negotiable_notice_days', 'bgv_consent', 'onboarding_completed_at',
  ]) {
    assert.ok(CANDIDATE_FACT_FIELDS.includes(key), `Missing ${key} in CANDIDATE_FACT_FIELDS`);
  }

  const stamp = '2026-12-09T06:00:00.000Z';
  const updated = updateCandidatePreferences(f.ledgerPath, {
    candidate: 'Alex Example',
    email: 'alex@example.invalid',
    candidateFacts: {
      phone: '+91-9876543210',
      country: 'India',
      current_company: 'Acme Labs',
      current_title: 'Staff SDET',
      target_role: 'Lead SDET',
      github_url: 'https://github.com/alex-example',
      portfolio_url: 'https://alex.example.invalid',
      highest_degree: 'B.Tech Computer Science',
      graduation_year: 2018,
      current_ctc_lpa: 28,
      fixed_ctc_lpa: 24,
      variable_ctc_lpa: 4,
      expected_ctc_lpa: 36,
      holding_offer: 'Yes',
      offer_ctc_lpa: 33,
      serving_notice: 'Yes',
      notice_end_date: '31-12-2026',
      min_negotiable_notice_days: 15,
      bgv_consent: true,
      city: 'Bengaluru',
      experience_years: 8,
      employment_status: 'Serving Notice',
      linkedin_url: 'https://linkedin.com/in/alex-example',
    },
    cutshortPreferences: {
      profile_accuracy_user_confirmed: true,
      intro_message: 'Synthetic intro',
    },
    onboarding_completed: true,
    now: stamp,
  });

  // candidate_facts keeps ISO YYYY-MM-DD while sites.cutshort formats DD-MM-YYYY!
  assert.equal(updated.candidate_facts.notice_end_date, '2026-12-31');
  assert.equal(updated.cutshort.notice_end_date, '31-12-2026');
  assert.equal(updated.cutshort.profile_accuracy_user_confirmed, true);
  assert.equal(updated.candidate_facts.onboarding_completed_at, stamp);
  assert.equal(updated.candidate_facts.offer_ctc_lpa, 33);
  assert.equal(updated.candidate_facts.graduation_year, 2018);

  // Export & import snapshot round-trip into a fresh ledger
  const savedLedger = JSON.parse(readFileSync(f.ledgerPath, 'utf8'));
  const snapshot = exportPreferencesSnapshot(savedLedger);
  assert.equal(snapshot.candidate_facts.notice_end_date, '2026-12-31');
  assert.equal(snapshot.candidate_facts.github_url, 'https://github.com/alex-example');
  assert.equal(snapshot.candidate_facts.bgv_consent, true);
  assert.equal(snapshot.cutshort_preferences.profile_accuracy_user_confirmed, true);
  assert.equal(snapshot.cutshort_preferences.notice_end_date, '31-12-2026');
  assert.equal(snapshot.playwright_attempts, undefined);

  const f2 = fixture(t);
  const imported = importPreferencesSnapshot(f2.ledgerPath, snapshot);
  assert.equal(imported.candidate_facts.notice_end_date, '2026-12-31');
  assert.equal(imported.candidate_facts.current_title, 'Staff SDET');
  assert.equal(imported.cutshort.profile_accuracy_user_confirmed, true);
  assert.equal(imported.cutshort.notice_end_date, '31-12-2026');
});

test('computePortalReadiness enforces conditional LWD vs notice_days, Cutshort consent, and ATS contact requirements', () => {
  // 1. Bare ledger with only candidate + email is NOT ready
  const bare = computePortalReadiness({ candidate: 'Alex', email: 'alex@example.invalid', candidate_facts: {} });
  assert.equal(bare.is_ready_for_run, false);
  assert.equal(bare.onboarding_completed, false);
  assert.ok(bare.portals.naukri.missing_critical.includes('current_ctc_lpa'));
  assert.ok(bare.portals.naukri.missing_critical.includes('notice_days'));
  assert.ok(bare.portals.cutshort.missing_critical.includes('cutshort.profile_accuracy_user_confirmed'));
  assert.ok(bare.portals.cutshort.missing_critical.includes('employment_status'));
  assert.ok(bare.portals.ats.missing_critical.includes('phone'));
  assert.ok(bare.portals.ats.missing_critical.includes('linkedin_url'));

  // 2. Conditional rule: serving_notice === 'Yes' requires notice_end_date (LWD) instead of notice_days
  const servingNoLwd = computePortalReadiness({
    candidate: 'Alex',
    email: 'alex@example.invalid',
    candidate_facts: {
      current_ctc_lpa: 28,
      fixed_ctc_lpa: 24,
      expected_ctc_lpa: 36,
      serving_notice: 'Yes',
      city: 'Bengaluru',
      experience_years: 8,
      willing_to_relocate: 'Yes',
    },
  }, ['naukri']);
  assert.equal(servingNoLwd.portals.naukri.ready, false);
  assert.deepEqual(servingNoLwd.portals.naukri.missing_critical, ['notice_end_date']);
  assert.ok(servingNoLwd.portals.naukri.missing_recommended.includes('relocation_cities'));

  // 3. Complete ledger across all 5 portals hits 100% readiness
  const full = computePortalReadiness({
    candidate: 'Alex Example',
    email: 'alex@example.invalid',
    candidate_facts: {
      current_ctc_lpa: 28,
      fixed_ctc_lpa: 24,
      expected_ctc_lpa: 36,
      serving_notice: 'Yes',
      notice_end_date: '2026-12-31',
      city: 'Bengaluru',
      experience_years: 8,
      employment_status: 'Serving Notice',
      phone: '+91-9876543210',
      linkedin_url: 'https://linkedin.com/in/alex',
      current_company: 'Acme Labs',
      current_title: 'Staff SDET',
      preferred_locations: ['Bengaluru', 'Remote'],
      willing_to_relocate: 'No',
      work_mode: 'Hybrid',
      skill_experience_years: { playwright: 4 },
      highest_degree: 'B.Tech',
      work_authorization: 'India Citizen',
      requires_sponsorship: 'No',
      onboarding_completed_at: '2026-12-09T06:00:00.000Z',
    },
    sites: { cutshort: { profile_accuracy_user_confirmed: true } },
  });
  assert.equal(full.overall_pct, 100);
  assert.equal(full.onboarding_completed, true);
  assert.equal(full.is_ready_for_run, true);
  assert.deepEqual(full.missing_critical_all, []);
  assert.deepEqual(full.missing_recommended_all, []);
  for (const site of ['naukri', 'cutshort', 'hirist', 'instahyre', 'ats']) {
    assert.equal(full.portals[site].ready, true);
    assert.equal(full.portals[site].score_pct, 100);
  }
});


test('M1 & Fix #1/#14: acquireFileLock stale recovery, partial upsertCrystallizedRule preservation, demoteCrystallizedRule, metrics, and drift log', (t) => {
  const { dir, ledgerPath } = fixture(t);

  // Stale lock recovery by dead PID
  const lockPath = join(dir, 'stale.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, created_at: Date.now() }));
  const handle = acquireFileLock(lockPath, { timeoutMs: 200, staleMs: 15000 });
  assert.ok(handle.fd >= 0);
  releaseFileLock(handle);
  assert.equal(existsSync(lockPath), false);

  // Stale lock recovery by mtime
  writeFileSync(lockPath, 'unparsed');
  const oldTime = new Date(Date.now() - 20000);
  utimesSync(lockPath, oldTime, oldTime);
  const handle2 = acquireFileLock(lockPath, { timeoutMs: 200, staleMs: 5000 });
  releaseFileLock(handle2);

  // Partial update by id preserves options_signature, site, purpose, control_type, question_entities
  const created = upsertCrystallizedRule(ledgerPath, {
    id: 'rule-1',
    question_sample: 'Are you open to relocating to Pune?',
    options_signature: 'sig-yes-no',
    site: 'greenhouse',
    purpose: 'option_select',
    control_type: 'radio',
    selected_option: 'Yes',
    grounded_fact_keys: ['city'],
    grounded_fact_hash: 'hash-1',
    question_entities: ['city:pune'],
  });
  assert.equal(created.execution_tier, 'type1');

  const updated = upsertCrystallizedRule(ledgerPath, {
    id: 'rule-1',
    hit_count: 4,
  });
  assert.equal(updated.options_signature, 'sig-yes-no');
  assert.equal(updated.site, 'greenhouse');
  assert.equal(updated.control_type, 'radio');
  assert.deepEqual(updated.question_entities, ['city:pune']);
  assert.equal(updated.hit_count, 4);

  // Demotion circuit breaker
  const demoted = demoteCrystallizedRule(ledgerPath, 'rule-1', { reason: 'user_edit', isUserOverride: true });
  assert.equal(demoted.execution_tier, 'type2');
  assert.ok(demoted.demoted_at);
  assert.equal(demoted.conflict_count, 1);
  assert.equal(demoted.user_override_count, 1);

  // Metrics tracking
  recordCrystallizationOutcome(ledgerPath, { site: 'greenhouse', tier: 'type1', readbackFailed: false, agreed: true });
  recordCrystallizationOutcome(ledgerPath, { site: 'greenhouse', tier: 'type2', llmCalls: 1, estimatedCostUsd: 0.002, readbackFailed: true });
  const metrics = getCrystallizationMetrics(ledgerPath);
  assert.equal(metrics.tier1_count, 1);
  assert.equal(metrics.tier2_count, 1);
  assert.equal(metrics.tier1_share, 0.5);
  assert.equal(metrics.llm_calls, 1);
  assert.equal(metrics.readback_integrity_rate, 0.5);
  assert.equal(metrics.demotion_count, 1);
  assert.equal(metrics.user_overrides, 1);
  assert.equal(metrics.shadow_agreements, 1);

  // Selector drift log capped at 200
  for (let i = 0; i < 205; i += 1) {
    appendSelectorDriftLog(ledgerPath, {
      site: 'greenhouse',
      control_type: 'select',
      control_key: `ctrl-${i}`,
      reason: 'readback_failure',
      url: 'https://boards.greenhouse.io/acme/jobs/123?token=secret',
    });
  }
  const ledgerAfter = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.selector_drift_log.length, 200);
  assert.equal(ledgerAfter.selector_drift_log[0].control_key, 'ctrl-5');
  assert.equal(ledgerAfter.selector_drift_log[199].url_host, 'boards.greenhouse.io');
});


test('appendSelectorDriftLog accepts camelCase aliases from self_heal.mjs (controlType, fieldSignature, host, fixturePath)', (t) => {
  const { ledgerPath } = fixture(t);
  const saved = appendSelectorDriftLog(ledgerPath, {
    site: 'greenhouse',
    host: 'boards.greenhouse.io',
    controlType: 'combobox',
    fieldSignature: 'location_typeahead_v2',
    reason: 'readback_mismatch',
    fixturePath: 'fixtures/drift_greenhouse_1.html',
  });
  assert.equal(saved.control_type, 'combobox');
  assert.equal(saved.control_key, 'location_typeahead_v2');
  assert.equal(saved.url_host, 'boards.greenhouse.io');
  assert.equal(saved.fixture_path, 'fixtures/drift_greenhouse_1.html');
});
