import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { canonicalJob, isAttemptKeyBlocked, isSharedProfileResumeCurrent } from '../pilot_guard.mjs';

export const normalize = text => String(text ?? '').replace(/\s+/g, ' ').trim();

export function reviewedResume(command) {
  if (typeof command?.resumePath !== 'string' || !command.resumePath.trim()) {
    throw Error('Reviewed local PDF path required');
  }
  const path = resolve(command.resumePath);
  if (!statSync(path).isFile() || !/\.pdf$/i.test(path)) {
    throw Error('Reviewed local PDF required');
  }
  const buffer = readFileSync(path);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  if (!buffer.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
      sha256 !== command.resumeSha256) {
    throw Error('Reviewed resume hash mismatch');
  }
  return { path, buffer, sha256 };
}

export function validatePilotRun(ledgerPath, site, command) {
  if (typeof command?.expectedTitle !== 'string' || !command.expectedTitle.trim() ||
      (command.execute !== undefined && typeof command.execute !== 'boolean')) {
    throw Error('Exact expected title and explicit boolean execution mode required');
  }
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  if (typeof ledger.candidate !== 'string' || !ledger.candidate.trim() ||
      typeof ledger.email !== 'string' || !ledger.email.trim()) {
    throw Error('Verified candidate identity is required in the pilot ledger');
  }
  const job = canonicalJob(site, command.jobUrl);
  const prior = ledger.sites?.[site];
  if (prior?.job_url && canonicalJob(site, prior.job_url).key === job.key &&
      (prior.submissions > 0 || /submit|unconfirmed/i.test(prior.status ?? ''))) {
    throw Error(`The prior ${site} application must not be repeated`);
  }
  if (command.execute === true) {
    const batch = ledger.playwright_batch;
    if (!batch || batch.id !== command.batchId || batch.limits?.[site] !== 1 ||
        batch.deferred?.includes(site)) {
      throw Error(`${site} batch is not authorized`);
    }
    const attempts = ledger.playwright_attempts ?? [];
    if (!Array.isArray(attempts) || isAttemptKeyBlocked(ledger, job.key) ||
        attempts.some(item => item.batch_id === command.batchId && item.site === site)) {
      throw Error(`${site} application was already attempted or the batch limit was consumed`);
    }
  }
  return { ledger, job };
}

export async function verifyExpectedHeading(page, expectedTitle, { timeout = 30000 } = {}) {
  const heading = page.getByRole('heading', { name: expectedTitle, exact: true, level: 1 });
  await heading.waitFor({ state: 'visible', timeout });
  if (await heading.count() !== 1) throw Error('Ambiguous posting title');
}

export function writeAdapterEvidence(ledgerPath, site, attempt, evidence) {
  const path = join(dirname(resolve(ledgerPath)), `${site}-${attempt.id}-${evidence.status}-evidence.json`);
  writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return path;
}

export function shouldReuseSharedProfileResume(ledger, site, resumeSha256, command = {}, { accountHash = null } = {}) {
  if (command?.forceResumeUpload === true || command?.reuseSharedProfileResume === false) {
    return false;
  }
  return isSharedProfileResumeCurrent(ledger, site, resumeSha256, { accountHash });
}
