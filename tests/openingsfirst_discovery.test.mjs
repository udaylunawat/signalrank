import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { runAutonomousBatch } from '../autoapply/autonomous_pilot.mjs';

import {
  buildOpeningsFirstSearchUrl,
  discoverOpeningsFirstJobs,
  loadExternalTargetsFile,
} from '../autoapply/pilot_adapters/openingsfirst.mjs';
import { isHostAllowedForSite } from '../autoapply/pilot_guard.mjs';

let sharedBrowser;
test.before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
test.after(async () => {
  await sharedBrowser?.close();
});

function makeTempEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'openingsfirst-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate_facts: { target_role: 'Staff Engineer' },
    attempts: [],
    assisted_ats_queue: [],
  }, null, 2));
  return { dir, ledgerPath };
}

async function startLoopback(t, handler) {
  const server = http.createServer((req, res) => {
    const result = handler(req);
    res.writeHead(result.status ?? 200, { 'Content-Type': result.contentType ?? 'text/html; charset=utf-8' });
    res.end(result.body ?? '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

test('buildOpeningsFirstSearchUrl encodes query, location, remoteOnly, and page', () => {
  const url = buildOpeningsFirstSearchUrl({
    query: 'Staff QA',
    location: 'Remote',
    remoteOnly: true,
    page: 2,
  });
  const parsed = new URL(url);
  assert.equal(parsed.hostname, 'openingsfirst.com');
  assert.equal(parsed.searchParams.get('q'), 'Staff QA');
  assert.equal(parsed.searchParams.get('location'), 'Remote');
  assert.equal(parsed.searchParams.get('remote'), 'true');
  assert.equal(parsed.searchParams.get('page'), '2');
});

test('discoverOpeningsFirstJobs extracts public listings, classifies ATS destinations, and deduplicates cross-source', async t => {
  const env = makeTempEnv(t);
  writeFileSync(env.ledgerPath, JSON.stringify({
    playwright_attempts: [
      { id: 'att-0', batch_id: 'b1', site: 'greenhouse', key: 'greenhouse:acme:101', status: 'submitted' },
    ],
    assisted_ats_queue: [],
  }, null, 2));

  const baseUrl = await startLoopback(t, () => ({
    body: `
      <div data-job-id="of-1">
        <h3>Duplicate GH</h3>
        <span class="company">Acme</span>
        <a href="https://boards.greenhouse.io/acme/jobs/101">Apply</a>
      </div>
      <div data-job-id="of-2">
        <h3>Senior Lever</h3>
        <span class="company">Beta</span>
        <a href="https://jobs.lever.co/beta/20202020-2020-2020-2020-202020202020">Apply</a>
      </div>
      <div data-job-id="of-3">
        <h3>Staff Workday</h3>
        <span class="company">Gamma</span>
        <a href="https://gamma.wd5.myworkdayjobs.com/en-US/Careers/job/Staff-QA_JR303">Apply</a>
      </div>
      <div data-job-id="of-4">
        <h3>Custom ATS</h3>
        <span class="company">Delta</span>
        <a class="apply" href="https://careers.delta.example.com/jobs/404">Apply</a>
      </div>
    `,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();

  const report = await discoverOpeningsFirstJobs({
    page,
    ledgerPath: env.ledgerPath,
    searchUrl: baseUrl,
    enableAts: true,
    enabledAtsSites: ['greenhouse', 'lever', 'ashby', 'workday'],
    promoteWorkdayToAutomated: true,
    allowLoopback: true,
  });

  assert.equal(report.status, 'ok');
  assert.equal(report.skippedSeen, 1);
  assert.equal(report.tier1Jobs.length, 2);
  assert.deepEqual(report.tier1Jobs.map(j => j.ats), ['lever', 'workday']);
  assert.equal(report.assistedQueue.length, 1);
  assert.equal(report.assistedQueue[0].ats, 'custom');
});

test('discoverOpeningsFirstJobs emits auth_required handover on member gate without bypassing', async t => {
  const baseUrl = await startLoopback(t, () => ({
    body: `
      <div data-testid="member-gate">
        <h2>Sign in to view Day-0 openings</h2>
        <p>Member-only access required.</p>
      </div>
    `,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();

  const report = await discoverOpeningsFirstJobs({
    page,
    searchUrl: baseUrl,
    allowLoopback: true,
  });

  assert.equal(report.status, 'auth_required');
  assert.equal(report.handover.reason, 'openingsfirst_member_gate');
  assert.equal(report.tier1Jobs.length, 0);
});

test('loadExternalTargetsFile parses JSONL, filters invalid URLs, and deduplicates against ledger', t => {
  const env = makeTempEnv(t);
  const jsonlPath = join(env.dir, 'targets.jsonl');
  writeFileSync(jsonlPath, [
    JSON.stringify({ id: 't1', title: 'Ashby Role', company: 'CoA', url: 'https://jobs.ashbyhq.com/coa/11111111-2222-3333-4444-555555555555' }),
    JSON.stringify({ id: 't2', title: 'Bad Creds', company: 'CoB', url: 'https://user:pass@jobs.lever.co/cob/222' }),
    JSON.stringify({ id: 't3', title: 'Workday Role', company: 'CoC', url: 'https://coc.wd1.myworkdayjobs.com/en-US/Jobs/job/Eng_JR9' }),
  ].join('\n'));

  const result = loadExternalTargetsFile(jsonlPath, {
    ledgerPath: env.ledgerPath,
    enableAts: true,
    enabledAtsSites: ['ashby', 'workday'],
    promoteWorkdayToAutomated: true,
  });

  assert.equal(result.status, 'ok');
  assert.equal(result.totalRead, 3);
  assert.equal(result.skippedFiltered, 1);
  assert.equal(result.tier1Jobs.length, 2);
  assert.deepEqual(result.tier1Jobs.map(j => j.ats), ['ashby', 'workday']);
});

test('isHostAllowedForSite allows openingsfirst and ATS directOnly hosts while blocking unrelated redirects', () => {
  assert.equal(isHostAllowedForSite('https://openingsfirst.com/jobs', 'openingsfirst', { directOnly: true }).allowed, true);
  assert.equal(isHostAllowedForSite('https://boards.greenhouse.io/acme/jobs/1', 'greenhouse', { directOnly: true }).allowed, true);
  assert.equal(isHostAllowedForSite('https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/1', 'workday', { directOnly: true }).allowed, true);
  assert.equal(isHostAllowedForSite('https://evil.example.com/phish', 'workday', { directOnly: true }).allowed, false);
});

test('runAutonomousBatch supports sites:[openingsfirst] and .jsonl targetsFile with simplifyMode forwarding', async t => {
  const env = makeTempEnv(t);
  const ofBaseUrl = await startLoopback(t, () => ({
    body: `
      <div data-job-id="of-batch-1">
        <h3>Custom Batch Role</h3>
        <span class="company">Delta</span>
        <a class="apply" href="https://careers.delta.example.com/jobs/999">Apply</a>
      </div>
    `,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());

  const ofBatch = await runAutonomousBatch({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      execute: false,
      sites: ['openingsfirst'],
      searchUrls: { openingsfirst: ofBaseUrl },
      allowLoopback: true,
      maxPages: 1,
      simplifyMode: 'prefer',
      limit: 2,
    },
  });
  assert.equal(ofBatch.assisted_ats_queue.length, 1);
  assert.equal(ofBatch.assisted_ats_queue[0].status, 'manual_apply_recommended');
  assert.equal(ofBatch.simplify_detected, false);
  assert.equal(ofBatch.simplify_assisted_count, 0);

  const jsonlPath = join(env.dir, 'batch-targets.jsonl');
  writeFileSync(jsonlPath, JSON.stringify({
    id: 'tf-1',
    title: 'Custom TargetsFile Role',
    company: 'Echo',
    url: 'https://careers.echo.example.com/jobs/888',
  }) + '\n');

  const tfBatch = await runAutonomousBatch({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      execute: false,
      targetsFile: jsonlPath,
      simplifyMode: 'off',
      limit: 2,
    },
  });
  assert.equal(tfBatch.discovery.some(d => d.site === 'targets_file'), true);
  assert.equal(tfBatch.assisted_ats_queue.length, 1);
});

test('Audit #19: openingsfirst loadExternalTargetsFile skips jobs already in playwright_attempts (source_key) and sites', async t => {
  const env = makeTempEnv(t);
  writeFileSync(env.ledgerPath, JSON.stringify({
    candidate: 'Test Candidate',
    email: 'test.candidate@example.test',
    playwright_attempts: [
      {
        id: 'att-1',
        batch_id: 'b1',
        site: 'greenhouse',
        key: 'greenhouse:acme:1001',
        source_key: 'openingsfirst:of-att-1',
        status: 'submitted',
      },
    ],
    sites: {
      lever: {
        job_url: 'https://jobs.lever.co/beta/20202020-2020-2020-2020-202020202020',
        submissions: 1,
        status: 'submitted',
      },
    },
    assisted_ats_queue: [],
  }, null, 2));

  const jsonlPath = join(env.dir, 'dedup.jsonl');
  writeFileSync(jsonlPath, [
    JSON.stringify({ id: 'of-att-1', title: 'Role A', company: 'Acme', url: 'https://boards.greenhouse.io/acme/jobs/9999' }),
    JSON.stringify({ id: 'of-site-2', title: 'Role B', company: 'Beta', url: 'https://jobs.lever.co/beta/20202020-2020-2020-2020-202020202020' }),
    JSON.stringify({ id: 'of-fresh-3', title: 'Role C', company: 'Gamma', url: 'https://boards.greenhouse.io/gamma/jobs/3003' }),
  ].join('\n') + '\n');

  const res = loadExternalTargetsFile(jsonlPath, { ledgerPath: env.ledgerPath });
  assert.equal(res.skippedSeen, 2);
  assert.equal(res.tier1Jobs.length, 1);
  assert.equal(res.tier1Jobs[0].key, 'greenhouse:gamma:3003');
});
