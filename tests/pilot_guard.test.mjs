import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const execFileAsync = promisify(execFile);
import {
  MAX_BATCH_SITE_LIMIT,
  advancePilotBatch, canonicalJob, claimPilotAttempt, exportPreferencesSnapshot,
  hashProfileIdentity, importPreferencesSnapshot, isAttemptKeyBlocked,
  isSharedProfileResumeCurrent, markAttemptUnconfirmed,
  recordReconciliation, recordSelectorDrift, recordSharedProfileResumeUpload,
  updateCandidatePreferences, updatePilotAttempt, updatePortalRateState,
  upsertAssistedAtsQueueItems, upsertSavedFormAnswer,
} from '../autoapply/pilot_guard.mjs';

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

describe('pilot guard suite', { concurrency: 6 }, () => {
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

test('apply.mjs reconcile CLI supports status, advance-batch, record, and env fallback', async t => {
  const f = fixture(t);
  const cliPath = resolve('.agents/skills/autoapply/bin/apply.mjs');
  const attempt = claimPilotAttempt(f.ledgerPath, f.opts);
  const unconfirmedEvidence = join(f.dir, 'cli-unconfirmed.json');
  writeFileSync(unconfirmedEvidence, '{"status":"unconfirmed"}');
  updatePilotAttempt(f.ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath: unconfirmedEvidence });

  const [{ stdout: statusOut }, missingLedger] = await Promise.all([
    execFileAsync(process.execPath, [cliPath, 'reconcile', 'status', '--ledger', f.ledgerPath], { encoding: 'utf8' }),
    execFileAsync(process.execPath, [cliPath, 'reconcile', 'status'], {
      encoding: 'utf8',
      env: { ...process.env, AUTOAPPLY_PILOT_DIR: '', AUTOAPPLY_LEDGER_PATH: '' },
    }).then(() => ({ status: 0, stderr: '' }), err => ({ status: err.code ?? 1, stderr: err.stderr ?? '' })),
  ]);
  const statusJson = JSON.parse(statusOut);
  assert.equal(statusJson.ledger_path, resolve(f.ledgerPath));
  assert.equal(statusJson.playwright_batch.id, 'batch-1');
  assert.equal(statusJson.per_site_counts.hirist.total, 1);
  assert.equal(statusJson.per_site_counts.hirist.unconfirmed, 1);
  assert.equal(statusJson.reconciled_count, 0);
  assert.deepEqual(statusJson.blocked_keys, [attempt.key]);
  assert.equal(statusJson.total_attempts, 1);
  assert.notEqual(missingLedger.status, 0);

  const recEvidence = join(f.dir, 'cli-reconcile.json');
  writeFileSync(recEvidence, '{"observed":"not_applied"}');
  const { stdout: recOut } = await execFileAsync(process.execPath, [
    cliPath, 'reconcile', 'record',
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
  assert.equal(recJson.reconciliation.attempt_id, attempt.id);
  assert.equal(recJson.reconciliation.status_observed, 'not_applied_observed');

  const { stdout: batchOut } = await execFileAsync(process.execPath, [
    cliPath, 'reconcile', 'advance-batch',
    '--ledger', f.ledgerPath,
    '--id', 'batch-cli-2',
    '--limits', 'cutshort=1,hirist=1,naukri=1',
    '--deferred', 'instahyre',
    '--authorization', 'CLI batch advance test',
  ], { encoding: 'utf8' });
  const batchJson = JSON.parse(batchOut);
  assert.equal(batchJson.playwright_batch.id, 'batch-cli-2');
  assert.deepEqual(batchJson.playwright_batch.limits, { cutshort: 1, hirist: 1, naukri: 1 });

  const { stdout: afterStatusOut } = await execFileAsync(process.execPath, [cliPath, 'reconcile', 'status'], {
    encoding: 'utf8',
    env: { ...process.env, AUTOAPPLY_LEDGER_PATH: f.ledgerPath },
  });
  const afterStatus = JSON.parse(afterStatusOut);
  assert.equal(afterStatus.reconciled_count, 1);
  assert.deepEqual(afterStatus.blocked_keys, []);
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

test('P1-24: markAttemptUnconfirmed and CLI mark-unconfirmed recover crashed submit_intent attempts', async t => {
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
  const cliPath = resolve('.agents/skills/autoapply/bin/apply.mjs');
  const { stdout: cliOut } = await execFileAsync(process.execPath, [
    cliPath, 'reconcile', 'mark-unconfirmed',
    '--ledger', f.ledgerPath,
    '--attempt-id', retried.id,
    '--evidence-path', crashEvidence,
    '--note', 'CLI crash recovery',
  ], { encoding: 'utf8' });
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.attempt.status, 'unconfirmed');
  assert.equal(cliJson.attempt.id, retried.id);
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
});
