import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { initPilotWorkspace, runCli } from '../.agents/skills/autoapply/bin/apply.mjs';
import {
  computeSafeConcurrency,
  createConcurrencyLimiter,
  groupAndDedupeByFreshness,
  parsePostedAgeDays,
  runAutonomousBatch,
} from '../autoapply/autonomous_pilot.mjs';
import { findSavedFormAnswer } from '../autoapply/form_answers.mjs';

function makeTempPilot(t, prefix = 'autoapply-lowmem-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureStdout(t) {
  let stdout = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    return origWrite(chunk, ...rest);
  };
  t.after(() => {
    process.stdout.write = origWrite;
  });
  return () => stdout;
}

function parseCliJson(raw) {
  const idx = raw.indexOf('{\n  "');
  const slice = idx >= 0 ? raw.slice(idx) : raw;
  const endIdx = slice.lastIndexOf('\n}');
  return JSON.parse(endIdx >= 0 ? slice.slice(0, endIdx + 2) : slice);
}

test('computeSafeConcurrency enforces sequential=true and maxConcurrentPages=1 for 8GB RAM and --low-memory', () => {
  const res8gb = computeSafeConcurrency({ totalMemBytes: 8 * 1024 ** 3 });
  assert.equal(res8gb.maxConcurrentPages, 1);
  assert.equal(res8gb.sequential, true);
  assert.equal(res8gb.profile, 'low_memory_8gb');

  const res16gbForced = computeSafeConcurrency({ totalMemBytes: 16 * 1024 ** 3, lowMemory: true });
  assert.equal(res16gbForced.maxConcurrentPages, 1);
  assert.equal(res16gbForced.sequential, true);
  assert.equal(res16gbForced.profile, 'low_memory_8gb');
});

test('createConcurrencyLimiter(1) strictly serializes 5 concurrent async jobs so peak in-flight <= 1', async () => {
  const limit = createConcurrencyLimiter(1);
  let active = 0;
  let peakActive = 0;
  const order = [];

  await Promise.all(
    [1, 2, 3, 4, 5].map(id =>
      limit(async () => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        order.push(`start:${id}`);
        await new Promise(r => setTimeout(r, 10));
        order.push(`end:${id}`);
        active -= 1;
        return id;
      }),
    ),
  );

  assert.equal(peakActive, 1);
  assert.equal(order.length, 10);
});

test('parsePostedAgeDays classifies freshness windows and treats missing/unparseable text as unknown', () => {
  assert.equal(parsePostedAgeDays('Just now').window, '24h');
  assert.equal(parsePostedAgeDays('6 hours ago').window, '24h');
  assert.equal(parsePostedAgeDays('2 days ago').window, '3d');
  assert.equal(parsePostedAgeDays('6 days ago').window, '7d');
  assert.equal(parsePostedAgeDays('12 days ago').window, '15d');
  assert.equal(parsePostedAgeDays('25 days ago').window, '>15d');
  assert.equal(parsePostedAgeDays('').window, 'unknown');
  assert.equal(parsePostedAgeDays('Recently').window, 'unknown');
});

test('groupAndDedupeByFreshness orders 24h -> 3d -> 7d -> 15d -> unknown and dedupes across portals', () => {
  const jobs = [
    { key: 'naukri:101', site: 'naukri', company: 'Acme', title: 'QA Lead', posted_at_raw: 'Recently' },
    { key: 'hirist:201', site: 'hirist', company: 'Beta', title: 'SDET', posted_at_raw: '12 days ago' },
    { key: 'naukri:102', site: 'naukri', company: 'Gamma', title: 'QA Engineer', posted_at_raw: '6 days ago' },
    { key: 'hirist:202', site: 'hirist', company: 'Delta', title: 'Automation QA', posted_at_raw: '2 days ago' },
    { key: 'naukri:103', site: 'naukri', company: 'Epsilon', title: 'Staff SDET', posted_at_raw: 'Just now' },
    // Duplicate across portals (same company + title)
    { key: 'hirist:203', site: 'hirist', company: 'Epsilon', title: 'Staff SDET', posted_at_raw: '6 hours ago' },
    // Too old (>15d) -> excluded
    { key: 'naukri:104', site: 'naukri', company: 'OldCo', title: 'QA', posted_at_raw: '25 days ago' },
  ];

  const res = groupAndDedupeByFreshness(jobs);
  assert.equal(res.duplicates_removed, 1);
  assert.deepEqual(res.counts, { '24h': 1, '3d': 1, '7d': 1, '15d': 1, unknown: 1 });
  assert.deepEqual(
    res.ordered.map(j => j.key),
    ['naukri:103', 'hirist:202', 'naukri:102', 'hirist:201', 'naukri:101'],
  );
});

test('apply.mjs go --low-memory --qa-mode post_session, learn pending --interactive, and --resume-paused-qa', async t => {
  const pilotDir = makeTempPilot(t);
  const initRes = initPilotWorkspace({ pilotDir });
  mkdirSync(join(pilotDir, 'resumes'), { recursive: true });
  writeFileSync(join(pilotDir, 'resumes', 'resume.pdf'), '%PDF-1.4\n%synthetic\n');
  const ledger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  ledger.candidate_facts = {
    ...(ledger.candidate_facts || {}),
    current_salary_lpa: 12,
    desired_salary_lpa: 18,
    notice_days: 30,
    excluded_required_skills: ['appium'],
    exclude_f2f_interviews: true,
  };
  writeFileSync(initRes.ledger_path, JSON.stringify(ledger, null, 2));

  const jobsPath = join(pilotDir, 'jobs.jsonl');
  const targets = [
    { key: 'hirist:900001', site: 'hirist', url: 'https://www.hirist.com/j/900001', title: 'Mobile QA', company: 'AppCo' },
    { key: 'hirist:900002', site: 'hirist', url: 'https://www.hirist.com/j/900002', title: 'F2F QA', company: 'FaceCo' },
    { key: 'naukri:900000000003', site: 'naukri', url: 'https://www.naukri.com/job-listings-900000000003', title: 'FinTech SDET', company: 'PayCo' },
    { key: 'naukri:900000000004', site: 'naukri', url: 'https://www.naukri.com/job-listings-900000000004', title: 'API SDET', company: 'CloudCo' },
    { key: 'hirist:900005', site: 'hirist', url: 'https://www.hirist.com/j/900005', title: 'Platform QA', company: 'DataCo' },
  ];
  writeFileSync(jobsPath, targets.map(j => JSON.stringify({ ...j, status: 'queued' })).join('\n') + '\n');

  let activeInFlight = 0;
  let peakInFlight = 0;
  const executedKeys = [];

  const mockOpenBrowserContext = async () => ({
    context: {
      pages: () => [],
      newPage: async () => ({ close: async () => {}, isClosed: () => false }),
      close: async () => {},
    },
    close: async () => {},
  });

  const mockExecuteUnifiedTarget = async ({ command, requestHandover, ledger: runLedger }) => {
    const jobUrl = String(command?.jobUrl || '');
    const targetKey = jobUrl.includes('900001')
      ? 'hirist:900001'
      : jobUrl.includes('900002')
        ? 'hirist:900002'
        : jobUrl.includes('900000000003')
          ? 'naukri:900000000003'
          : jobUrl.includes('900000000004')
            ? 'naukri:900000000004'
            : 'hirist:900005';
    activeInFlight += 1;
    peakInFlight = Math.max(peakInFlight, activeInFlight);
    executedKeys.push(targetKey);
    try {
      await new Promise(r => setTimeout(r, 8));
      if (targetKey === 'hirist:900001') {
        const err = new Error('Job skipped by suitability filter: missing_required_skill:appium');
        err.code = 'SUITABILITY_FILTERED';
        err.filterReason = 'missing_required_skill:appium';
        throw err;
      }
      if (targetKey === 'hirist:900002') {
        const err = new Error('Job skipped by suitability filter: f2f_interview_excluded');
        err.code = 'SUITABILITY_FILTERED';
        err.filterReason = 'f2f_interview_excluded';
        throw err;
      }
      if (targetKey === 'naukri:900000000003') {
        const currentSaved = runLedger?.saved_form_answers
          || JSON.parse(readFileSync(initRes.ledger_path, 'utf8')).saved_form_answers
          || [];
        const saved = findSavedFormAnswer(
          currentSaved,
          'Are you comfortable with fintech domain?',
          { site: 'naukri', controlType: 'radio' },
        );
        if (!saved) {
          await requestHandover({
            kind: 'unknown_question',
            question: 'Are you comfortable with fintech domain?',
            controlType: 'radio',
            options: ['Yes', 'No'],
            jobKey: targetKey,
          });
        }
        return { outcome: 'submitted', status: 'submitted', key: targetKey };
      }
      return { outcome: 'submitted', status: 'submitted', key: targetKey };
    } finally {
      activeInFlight -= 1;
    }
  };

  const getStdout1 = captureStdout(t);
  const exitCode1 = await runCli(
    [
      'go',
      '--execute',
      '--batch', '5',
      '--limit', '5',
      '--low-memory',
      '--qa-mode', 'post_session',
      '--pilot-dir', pilotDir,
    ],
    process.env,
    {
      openBrowserContext: mockOpenBrowserContext,
      executeUnifiedTarget: mockExecuteUnifiedTarget,
    },
  );
  assert.ok(exitCode1 === 0 || exitCode1 === 1);
  const summary1 = parseCliJson(getStdout1());
  assert.equal(peakInFlight, 1);
  assert.equal(summary1.paused_qa_count, 1);
  assert.equal(summary1.post_session_questions.length, 1);
  assert.equal(summary1.post_session_questions[0].question, 'Are you comfortable with fintech domain?');

  const jobsAfter1 = readFileSync(jobsPath, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  const byKey1 = Object.fromEntries(jobsAfter1.map(j => [j.key, j]));
  assert.equal(byKey1['hirist:900001'].status, 'filtered_out');
  assert.equal(byKey1['hirist:900002'].status, 'filtered_out');
  assert.equal(byKey1['naukri:900000000003'].status, 'paused_qa');
  assert.equal(byKey1['naukri:900000000004'].status, 'submitted');
  assert.equal(byKey1['hirist:900005'].status, 'submitted');

  // Post-session step: add a numeric CTC question too so we verify candidate_facts backfill
  const ledgerMid = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  ledgerMid.pending_unknown_questions = [
    ...(ledgerMid.pending_unknown_questions || []),
    ...(summary1.post_session_questions || []),
    { site: 'naukri', question: 'Expected CTC in LPA?', control_type: 'text' },
  ];
  writeFileSync(initRes.ledger_path, JSON.stringify(ledgerMid, null, 2));

  const getStdout2 = captureStdout(t);
  const exitCode2 = await runCli(
    ['learn', 'pending', '--interactive', '--pilot-dir', pilotDir],
    process.env,
    {
      promptAnswer: async (q) => {
        if (/fintech/i.test(q.question)) {
          return { answer: 'Yes', scope: 'reusable' };
        }
        return { answer: '20', scope: 'reusable' };
      },
    },
  );
  assert.equal(exitCode2, 0);
  const learnRes = parseCliJson(getStdout2());
  assert.equal(learnRes.status, 'interactive_learned');
  assert.ok(learnRes.answered >= 2);

  const ledgerAfterLearn = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  assert.ok(ledgerAfterLearn.saved_form_answers.length >= 2);
  assert.equal(ledgerAfterLearn.candidate_facts.expected_ctc_lpa ?? ledgerAfterLearn.candidate_facts.desired_salary_lpa, 20);

  // Resume step: ONLY Target 3 (paused_qa) runs
  executedKeys.length = 0;
  const getStdout3 = captureStdout(t);
  const exitCode3 = await runCli(
    [
      'go',
      '--execute',
      '--batch', '5',
      '--resume-paused-qa',
      '--low-memory',
      '--pilot-dir', pilotDir,
    ],
    process.env,
    {
      openBrowserContext: mockOpenBrowserContext,
      executeUnifiedTarget: mockExecuteUnifiedTarget,
    },
  );
  assert.equal(exitCode3, 0);
  parseCliJson(getStdout3());
  assert.deepEqual(executedKeys, ['naukri:900000000003']);

  const jobsAfter3 = readFileSync(jobsPath, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  const byKey3 = Object.fromEntries(jobsAfter3.map(j => [j.key, j]));
  assert.equal(byKey3['naukri:900000000003'].status, 'submitted');
});

test('127.0.0.1 Playwright loopback sequential batch keeps open pages <= 1 under lowMemory: true', async t => {
  const sharedBrowser = await import('./_shared_browser.mjs').catch(() => null);
  if (!sharedBrowser?.acquireTestBrowser) {
    t.skip('Playwright/_shared_browser.mjs unavailable in this environment');
    return;
  }

  let hiristServer;
  let naukriServer;
  try {
    hiristServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Hirist Loopback</h1></body></html>');
    });
    naukriServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Naukri Loopback</h1></body></html>');
    });
    await new Promise(r => hiristServer.listen(0, '127.0.0.1', r));
    await new Promise(r => naukriServer.listen(0, '127.0.0.1', r));
    const hiristPort = hiristServer.address().port;
    const naukriPort = naukriServer.address().port;

    const browser = await sharedBrowser.acquireTestBrowser();
    let context = null;
    try {
      context = await browser.newContext();
      let openPages = 0;
      let peakOpenPages = 0;
      const origNewPage = context.newPage.bind(context);
      context.newPage = async (...args) => {
        const page = await origNewPage(...args);
        openPages += 1;
        peakOpenPages = Math.max(peakOpenPages, openPages);
        page.once('close', () => {
          openPages = Math.max(0, openPages - 1);
        });
        return page;
      };

      const pilotDir = makeTempPilot(t, 'autoapply-loopback-lowmem-');
      const initRes = initPilotWorkspace({ pilotDir });
      const visited = [];

      const makeStubAdapter = (siteName) => async () => ({
        run: async ({ page, command }) => {
          const own = !page;
          const activePage = page ?? await context.newPage();
          try {
            await activePage.goto(command.jobUrl, { waitUntil: 'domcontentloaded' });
            visited.push({ site: siteName, url: activePage.url(), openPages });
            return { status: 'ready', job: { key: command.sourceKey || command.jobUrl, site: siteName } };
          } finally {
            if (own) await activePage.close().catch(() => {});
          }
        },
      });

      const res = await runAutonomousBatch({
        context,
        ledgerPath: initRes.ledger_path,
        capture: async (p, stage) => ({ stage, url: p.url() }),
        adapterLoaders: {
          hirist: makeStubAdapter('hirist'),
          naukri: makeStubAdapter('naukri'),
        },
        command: {
          sites: ['hirist', 'naukri'],
          lowMemory: true,
          execute: false,
          limit: 2,
          allowLoopbackTargets: true,
          targets: [
            { key: 'hirist:700001', site: 'hirist', url: `http://127.0.0.1:${hiristPort}/j/700001`, expectedTitle: 'QA 1' },
            { key: 'naukri:700002', site: 'naukri', url: `http://127.0.0.1:${naukriPort}/job-listings-700002`, expectedTitle: 'QA 2' },
          ],
        },
      });

      assert.equal(visited.length, 2, 'Both hirist and naukri targets should execute');
      assert.ok(peakOpenPages <= 1, `Expected peakOpenPages <= 1 under lowMemory:true, got ${peakOpenPages}`);
      assert.equal(res.summary?.attempted ?? 2, 2);
    } finally {
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
    }
  } finally {
    hiristServer?.close();
    naukriServer?.close();
  }
});
