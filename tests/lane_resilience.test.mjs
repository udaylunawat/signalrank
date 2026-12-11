import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendQueueItems,
  readQueue,
  requeueNonBlockedFailed,
  writeQueueAtomic,
} from '../.agents/skills/autoapply/scripts/queue.mjs';
import { runCli } from '../.agents/skills/autoapply/bin/apply.mjs';

function makeTempPilotDir(prefix = 'autoapply-resilience-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'batches'), { recursive: true });
  mkdirSync(join(dir, 'resumes'), { recursive: true });
  const resumePath = join(dir, 'resumes', 'resume.pdf');
  writeFileSync(resumePath, '%PDF-1.4\n% Synthetic Candidate Resume\n');
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Synthetic Candidate',
    email: 'synthetic@example.invalid',
    batch_id: '5',
    resume_path: resumePath,
    playwright_attempts: [],
    saved_form_answers: [],
  }, null, 2));
  return { dir, ledgerPath, queuePath: join(dir, 'jobs.jsonl'), resumePath };
}

test('requeueNonBlockedFailed requeues non-blocked failed items, respects site and olderThanMs, and never requeues blocked ledger keys', () => {
  const { dir, queuePath } = makeTempPilotDir();
  try {
    const nowMs = Date.parse('2026-12-11T12:00:00.000Z');
    const oldIso = new Date(nowMs - 60_000).toISOString();
    const freshIso = new Date(nowMs - 1_000).toISOString();

    writeQueueAtomic(queuePath, [
      { key: 'naukri:101', site: 'naukri', url: 'https://www.naukri.com/job-listings-101', title: 'QA 101', status: 'failed', updated_at: oldIso },
      { key: 'naukri:102', site: 'naukri', url: 'https://www.naukri.com/job-listings-102', title: 'QA 102', status: 'failed', updated_at: freshIso },
      { key: 'hirist:201', site: 'hirist', url: 'https://www.hirist.tech/j/qa-201', title: 'QA 201', status: 'failed', updated_at: oldIso },
      { key: 'naukri:103', site: 'naukri', url: 'https://www.naukri.com/job-listings-103', title: 'QA 103', status: 'failed', updated_at: oldIso },
      { key: 'naukri:104', site: 'naukri', url: 'https://www.naukri.com/job-listings-104', title: 'QA 104', status: 'failed', updated_at: oldIso },
      { key: 'naukri:105', site: 'naukri', url: 'https://www.naukri.com/job-listings-105', title: 'QA 105', status: 'failed', updated_at: oldIso },
    ]);

    const ledger = {
      playwright_attempts: [
        { id: 'a1', batch_id: '5', site: 'naukri', key: 'naukri:103', status: 'submitted' },
        { id: 'a2', batch_id: '5', site: 'naukri', key: 'naukri:104', status: 'unconfirmed' },
        { id: 'a3', batch_id: '5', site: 'naukri', key: 'naukri:105', status: 'submit_intent' },
      ],
    };

    const res = requeueNonBlockedFailed(queuePath, {
      ledger,
      site: 'naukri',
      olderThanMs: 10_000,
      nowMs,
    });

    assert.equal(res.requeued, 1);
    assert.equal(res.skipped_blocked, 3);
    assert.deepEqual(res.keys, ['naukri:101']);

    const items = Object.fromEntries(readQueue(queuePath).map(i => [i.key, i]));
    assert.equal(items['naukri:101'].status, 'queued');
    assert.equal(items['naukri:102'].status, 'failed'); // too fresh
    assert.equal(items['hirist:201'].status, 'failed'); // different site
    assert.equal(items['naukri:103'].status, 'failed'); // submitted in ledger
    assert.equal(items['naukri:104'].status, 'failed'); // unconfirmed in ledger
    assert.equal(items['naukri:105'].status, 'failed'); // submit_intent in ledger
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appendQueueItems with requeueFailed: true revives non-blocked failed keys while protecting blocked keys', () => {
  const { dir, queuePath } = makeTempPilotDir();
  try {
    writeQueueAtomic(queuePath, [
      { key: 'naukri:100000000301', site: 'naukri', url: 'https://www.naukri.com/job-listings-qa-100000000301', title: 'QA 301', status: 'failed', updated_at: '2026-12-11T10:00:00.000Z' },
      { key: 'naukri:100000000302', site: 'naukri', url: 'https://www.naukri.com/job-listings-qa-100000000302', title: 'QA 302', status: 'failed', updated_at: '2026-12-11T10:00:00.000Z' },
    ]);

    const ledger = {
      playwright_attempts: [
        { id: 'a4', batch_id: '5', site: 'naukri', key: 'naukri:100000000302', status: 'submitted' },
      ],
    };

    const res = appendQueueItems(queuePath, [
      { key: 'naukri:100000000301', site: 'naukri', url: 'https://www.naukri.com/job-listings-qa-100000000301', title: 'QA 301' },
      { key: 'naukri:100000000302', site: 'naukri', url: 'https://www.naukri.com/job-listings-qa-100000000302', title: 'QA 302' },
    ], { ledger, requeueFailed: true });

    assert.equal(res.requeued.length, 1);
    assert.equal(res.requeued[0].key, 'naukri:100000000301');
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].reason, 'already_blocked_in_ledger');

    const items = Object.fromEntries(readQueue(queuePath).map(i => [i.key, i]));
    assert.equal(items['naukri:100000000301'].status, 'queued');
    assert.equal(items['naukri:100000000302'].status, 'failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apply.mjs go --requeue-failed executes revived items and pauses remaining native Naukri items on 403009 while running external_redirect Naukri and hirist', async () => {
  const { dir, queuePath } = makeTempPilotDir();
  try {
    writeQueueAtomic(queuePath, [
      { key: 'naukri:401', site: 'naukri', url: 'https://www.naukri.com/job-listings-401', title: 'Naukri Native 1', status: 'failed', external_redirect: false, updated_at: '2026-12-11T10:00:00.000Z' },
      { key: 'naukri:402', site: 'naukri', url: 'https://www.naukri.com/job-listings-402', title: 'Naukri Native 2', status: 'queued', external_redirect: false, updated_at: '2026-12-11T10:00:00.000Z' },
      { key: 'naukri:403', site: 'naukri', url: 'https://www.naukri.com/job-listings-403', title: 'Naukri External', status: 'queued', external_redirect: true, updated_at: '2026-12-11T10:00:00.000Z' },
      { key: 'hirist:404', site: 'hirist', url: 'https://www.hirist.tech/j/qa-404', title: 'Hirist Job', status: 'queued', external_redirect: false, updated_at: '2026-12-11T10:00:00.000Z' },
    ]);

    const executedKeys = [];
    const fakeSession = {
      mode: 'synthetic',
      context: { pages: () => [] },
      close: async () => {},
    };

    const code = await runCli([
      'go',
      '--pilot-dir', dir,
      '--execute',
      '--batch', '5',
      '--requeue-failed',
      '--sequential',
      '--limit', '10',
    ], process.env, {
      openBrowserContext: async () => fakeSession,
      executeUnifiedTarget: async ({ command }) => {
        executedKeys.push(command.sourceKey);
        if (command.sourceKey === 'naukri:401') {
          throw new Error('Naukri API error 403009: daily application limit reached');
        }
        return { status: 'submitted', outcome: 'submitted', key: command.sourceKey };
      },
    });

    assert.equal(code, 1); // 401 errored with 403009
    assert.ok(executedKeys.includes('naukri:401'), 'revived failed item 401 should execute');
    assert.ok(!executedKeys.includes('naukri:402'), 'native naukri 402 should be auto-paused without clicking Apply');
    assert.ok(executedKeys.includes('naukri:403'), 'external_redirect naukri 403 should still execute');
    assert.ok(executedKeys.includes('hirist:404'), 'sibling hirist 404 should still execute');

    const items = Object.fromEntries(readQueue(queuePath).map(i => [i.key, i]));
    assert.equal(items['naukri:401'].status, 'paused_daily_limit');
    assert.equal(items['naukri:402'].status, 'paused_daily_limit');
    assert.equal(items['naukri:403'].status, 'submitted');
    assert.equal(items['hirist:404'].status, 'submitted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apply.mjs go --discover records human_gates_needed[] for Cloudflare and conflicting_accounts while healthy sibling portal runs cleanly', async () => {
  const { dir } = makeTempPilotDir();
  try {
    const fakeSession = {
      mode: 'synthetic',
      context: { pages: () => [] },
      close: async () => {},
    };

    const origWrite = process.stdout.write.bind(process.stdout);
    let capturedStdout = '';
    process.stdout.write = (chunk, ...rest) => {
      capturedStdout += String(chunk);
      return true;
    };

    let code;
    try {
      code = await runCli([
        'go',
        '--pilot-dir', dir,
        '--discover', 'cutshort,instahyre,hirist',
        '--execute',
        '--batch', '5',
        '--limit', '5',
      ], process.env, {
        openBrowserContext: async () => fakeSession,
        discoverPortalJobs: async ({ site }) => {
          if (site === 'cutshort') {
            return { jobs: [], diagnostic: 'no_api_or_dom_jobs', final_url: 'https://cutshort.io/jobs' };
          }
          if (site === 'instahyre') {
            return { jobs: [], diagnostic: 'conflicting_accounts', final_url: 'https://www.instahyre.com/conflicting_accounts/' };
          }
          return {
            jobs: [{ jobUrl: 'https://www.hirist.tech/j/qa-501', site: 'hirist', title: 'QA Engineer' }],
          };
        },
        executeUnifiedTarget: async ({ command }) => ({
          status: 'submitted',
          outcome: 'submitted',
          key: command.sourceKey,
        }),
      });
    } finally {
      process.stdout.write = origWrite;
    }

    assert.equal(code, 0);
    const parsed = JSON.parse(capturedStdout);
    assert.equal(parsed.results.length, 1);
    assert.equal(parsed.results[0].site, 'hirist');
    assert.equal(parsed.results[0].ok, true);
    assert.equal(parsed.human_gates_needed.length, 2);
    const bySite = Object.fromEntries(parsed.human_gates_needed.map(g => [g.site, g]));
    assert.equal(bySite.cutshort.reason, 'no_api_or_dom_jobs');
    assert.equal(bySite.instahyre.reason, 'conflicting_accounts');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
