import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalJob, claimPilotAttempt, hashProfileIdentity,
  isSharedProfileResumeCurrent, recordSharedProfileResumeUpload, updatePilotAttempt,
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
  for (const batch of [undefined, { id: 'batch-1', limits: { hirist: 2 } },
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
