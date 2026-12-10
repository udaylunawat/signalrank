import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeHttpServerFast } from './_shared_browser.mjs';

const execFileAsync = promisify(execFile);
import { findSavedFormAnswer } from '../autoapply/form_answers.mjs';
import { canonicalJob, recordSelectorDrift, updatePortalRateState } from '../autoapply/pilot_guard.mjs';
import { checkCdpReachable, initPilotWorkspace, runCli, runDoctor } from '../.agents/skills/autoapply/bin/apply.mjs';
import { appendQueueItems, classifyQueueUrl, inferSiteFromUrl, pickNextJobs, readQueue, recordQueueRedirectHop, updateQueueItemStatus } from '../.agents/skills/autoapply/scripts/queue.mjs';
import { sanitizeHtmlForFixture, scanFilesForPii, scanTextForPii } from '../.agents/skills/autoapply/scripts/sanitizer.mjs';
import { captureUrlToSanitizedFixture } from '../.agents/skills/autoapply/scripts/snapshot_dom.mjs';
import { DEFAULT_OVERRIDES_PATH } from '../.agents/skills/autoapply/scripts/selector_runtime.mjs';
import { runEvolution } from '../evolve/harness2_runner.mjs';
import { createEvolutionPr } from '../evolve/create_pr.mjs';
import { parseExperienceMarkdown } from '../evolve/schema.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('autoapply skill & harness2 suite', { concurrency: 3 }, () => {
test('init, queue decoupling, deduplication, learn answer, and doctor work cleanly', async t => {
  const dir = makeTempDir(t, 'skill-cli-');
  const resumeSrc = join(dir, 'source-resume.pdf');
  writeFileSync(resumeSrc, Buffer.from('%PDF-1.4\nsynthetic test resume\n'));

  const pilotDir = join(dir, 'pilot');
  const initRes = initPilotWorkspace({ pilotDir, resumeSource: resumeSrc });
  assert.equal(initRes.status, 'initialized');
  assert.equal(initRes.created_ledger, true);
  assert.match(initRes.resume_sha256, /^[a-f0-9]{64}$/);
  assert.ok(existsSync(initRes.queue_path));

  // Decoupled jobs.jsonl queue: site auto-inference, dedupe, score priority
  const ledger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  const added = appendQueueItems(initRes.queue_path, [
    { url: 'https://www.hirist.com/j/staff-sdet-100001?utm_source=signalrank', title: 'Staff SDET', score: 85, source: 'signalrank' },
    { url: 'https://www.hirist.com/j/staff-sdet-100001', title: 'Duplicate SDET', score: 99 },
    { url: 'https://boards.greenhouse.io/exampleco/jobs/4000001', title: 'QA Lead', score: 94, source: 'signalrank' },
  ], { ledger });
  assert.equal(added.added.length, 2);
  assert.equal(added.skipped.length, 1);
  assert.equal(added.skipped[0].reason, 'duplicate_in_queue');

  const nextJobs = pickNextJobs(initRes.queue_path, { limit: 2, ledger });
  assert.equal(nextJobs[0].site, 'greenhouse');
  assert.equal(nextJobs[0].score, 94);
  assert.equal(nextJobs[1].site, 'hirist');

  // Online Q&A learning via CLI persists into pilot-ledger.json and resolves deterministically
  const learnExit = await runCli([
    'learn', 'answer',
    '--pilot-dir', pilotDir,
    '--site', 'naukri',
    '--question', 'Are you willing to relocate to Bengaluru?',
    '--answer', 'Yes',
    '--control', 'radio',
  ]);
  assert.equal(learnExit, 0);

  const updatedLedger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  const found = findSavedFormAnswer(
    updatedLedger.saved_form_answers,
    'Are you willing to relocate to Bengaluru?',
    { site: 'naukri', controlType: 'radio' },
  );
  assert.ok(found);
  assert.deepEqual(found.values, ['Yes']);

  const doctor = await runDoctor({
    pilotDir,
    ledgerPath: initRes.ledger_path,
    queuePath: initRes.queue_path,
    cdpUrl: 'ws://127.0.0.1:1/devtools/browser',
  });
  assert.equal(doctor.status, 'ok');
  assert.equal(doctor.queue_queued, 2);
  assert.equal(doctor.saved_form_answers_count, 1);
  assert.equal(doctor.cdp.reachable, false);
});

test('sanitizer strips PII, secrets, scripts, and hidden tokens while scanFilesForPii gates private paths', t => {
  const dir = makeTempDir(t, 'sanitizer-');
  const dirtyHtml = `<!doctype html>
    <html><body>
      <script>window.__TOKEN__ = "sk-or-v1-abcdefghijklmnopqrstuvwxyz123456";</script>
      <p>Candidate: Priya Real (priya.real@corp.org, +91 98765 43210)</p>
      <input type="hidden" name="csrf" value="super-secret-csrf-token" />
      <button onclick="track()">Apply Now</button>
    </body></html>`;

  const cleanHtml = sanitizeHtmlForFixture(dirtyHtml, { sensitiveStrings: ['Priya Real'] });
  assert.doesNotMatch(cleanHtml, /<script/i);
  assert.doesNotMatch(cleanHtml, /onclick=/i);
  assert.doesNotMatch(cleanHtml, /priya\.real@corp\.org/i);
  assert.doesNotMatch(cleanHtml, /98765/);
  assert.doesNotMatch(cleanHtml, /super-secret-csrf-token/);
  assert.match(cleanHtml, /alex\.example@example\.invalid/);
  assert.equal(scanTextForPii(cleanHtml).length, 0);

  // Confirm scanner catches leaks and private/ paths
  const leakFile = join(dir, 'leak.txt');
  writeFileSync(leakFile, 'Contact real.person@gmail.com with key sk-or-v1-1234567890abcdef123456');
  const leakScan = scanFilesForPii([leakFile], { repoRoot: dir });
  assert.equal(leakScan.clean, false);
  assert.ok(leakScan.findings.some(f => f.kind === 'non_synthetic_email'));
  assert.ok(leakScan.findings.some(f => f.kind === 'openrouter_key'));

  const privScan = scanFilesForPii(['private/pilot-ledger.json'], { repoRoot: REPO_ROOT });
  assert.equal(privScan.clean, false);
  assert.equal(privScan.findings[0].kind, 'forbidden_private_path');
});

test('snapshot_dom captures compact ARIA snapshot and PII-scrubbed loopback fixture', async t => {
  const dir = makeTempDir(t, 'snapshot-');
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <script>console.log("strip me")</script>
      <h1>Staff Engineer</h1>
      <p>Signed in as real.user@realdomain.com (+91-98111-22233)</p>
      <button type="button" data-testid="apply-btn">Apply Instantly</button>
    </body></html>`);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => closeHttpServerFast(server));

  const outDir = join(dir, 'captured-case');
  const result = await captureUrlToSanitizedFixture({
    url: `http://127.0.0.1:${server.address().port}/job/1`,
    site: 'hirist',
    controlName: 'apply_button',
    outDir,
  });

  assert.equal(result.status, 'captured');
  assert.equal(result.manifest.synthetic, true);
  assert.ok(result.controls_count >= 1);
  assert.ok(existsSync(join(outDir, 'aria_snapshot.yaml')));
  assert.ok(existsSync(join(outDir, 'controls.json')));

  const scan = scanFilesForPii([
    join(outDir, 'page.html'),
    join(outDir, 'aria_snapshot.yaml'),
    join(outDir, 'controls.json'),
    join(outDir, 'fixture.json'),
  ], { repoRoot: dir });
  assert.equal(scan.clean, true, `Unexpected PII findings: ${JSON.stringify(scan.findings)}`);
});

test('Harness² offline Propose-Probe-Compose evolves drifted/failing loopback fixtures, updates EXPERIENCE.md, and passes Draft PR gates', async t => {
  const dir = makeTempDir(t, 'harness2-evolve-');
  const tmpOverrides = join(dir, 'selector_overrides.json');
  const tmpExp = join(dir, 'EXPERIENCE.md');
  const tmpRuns = join(dir, 'runs');

  copyFileSync(DEFAULT_OVERRIDES_PATH, tmpOverrides);
  copyFileSync(join(REPO_ROOT, '.agents/skills/autoapply/EXPERIENCE.md'), tmpExp);

  // Pass 1: Evolve from baseline (hirist drifts at Tier 2, greenhouse fails -> both promoted to Tier 0)
  const report = await runEvolution({
    fixturesDir: join(REPO_ROOT, 'evolve/fixtures'),
    overridesPath: tmpOverrides,
    experiencePath: tmpExp,
    runsDir: tmpRuns,
    k: 3,
    apply: true,
  });

  assert.equal(report.status, 'evolved_and_applied');
  assert.equal(report.baseline.total_fixtures, 2);
  assert.equal(report.baseline.passed_count, 1);
  assert.equal(report.baseline.drift_count, 1);
  assert.equal(report.baseline.failed_count, 1);
  assert.ok(report.winner);
  assert.equal(report.winner.probe.passed_count, 2);
  assert.equal(report.winner.probe.tier0_count, 2);
  assert.equal(report.winner.probe.drift_count, 0);
  assert.equal(report.winner.probe.false_submits, 0);
  assert.equal(report.winner.probe.pii_clean, true);
  assert.equal(report.experience_update?.appended, true);
  assert.equal(report.experience_update?.entry?.id, 'EXP-005');

  const updatedEntries = parseExperienceMarkdown(readFileSync(tmpExp, 'utf8'));
  assert.equal(updatedEntries.length, 5);

  // Pass 2: Re-running after evolution reports already_optimal and does not duplicate EXPERIENCE.md
  const secondRun = await runEvolution({
    fixturesDir: join(REPO_ROOT, 'evolve/fixtures'),
    overridesPath: tmpOverrides,
    experiencePath: tmpExp,
    runsDir: tmpRuns,
    k: 3,
    apply: true,
  });
  assert.equal(secondRun.status, 'already_optimal');
  assert.equal(secondRun.baseline.passed_count, 2);
  assert.equal(secondRun.baseline.tier0_count, 2);
  assert.equal(parseExperienceMarkdown(readFileSync(tmpExp, 'utf8')).length, 5);

  // Draft PR dry-run gate verification
  const prPreview = await createEvolutionPr({
    repoRoot: REPO_ROOT,
    slug: 'hirist-greenhouse-tier0',
    reportPath: report.report_path,
    fixturesDir: join(REPO_ROOT, 'evolve/fixtures'),
    overridesPath: tmpOverrides,
    dryRun: true,
    skipTests: true,
  });
  assert.equal(prPreview.dry_run, true);
  assert.equal(prPreview.gates_passed, true, `PR gates failed: ${JSON.stringify(prPreview.gates)} ${JSON.stringify(prPreview.pii_scan)}`);
  assert.equal(prPreview.gates.loopback_probe_passed, true);
  assert.equal(prPreview.gates.pii_clean, true);
  assert.match(prPreview.body, /Contrastive Propose–Probe–Compose Delta/);
  assert.match(prPreview.body, /EXP-005/);
});

test('Python harness2_bridge.py exports sanitized Harness² task bundle cleanly', async () => {
  const { stdout } = await execFileAsync('python3', ['evolve/harness2_bridge.py', 'export-tasks'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
  const bundle = JSON.parse(stdout);
  assert.equal(bundle.framework, 'google-research/harness2');
  assert.equal(bundle.tasks.length, 2);
  assert.ok(bundle.tasks.some(task => task.task_id === 'hirist-apply-drift'));
  assert.ok(bundle.tasks.some(task => task.task_id === 'greenhouse-custom-cta'));
});

test('queue.mjs auto-detects all 17 site types (incl. hirist.tech, openingsfirst, Tier-2 ATS, generic company_portal) and tracks redirect hops', t => {
  const dir = makeTempDir(t, 'queue-all-sites-');
  const queuePath = join(dir, 'jobs.jsonl');

  const cases = [
    ['https://www.naukri.com/job-listings-sdet-123456789012', 'naukri', 1, true],
    ['https://www.hirist.tech/j/staff-qa-200001', 'hirist', 1, true],
    ['https://cutshort.io/job/Staff-SDET-ab12cd34', 'cutshort', 1, true],
    ['https://www.instahyre.com/job-445566', 'instahyre', 1, true],
    ['https://hiringcafe.com/job/hc-100', 'hiringcafe', 1, false],
    ['https://openingsfirst.com/jobs/of-99', 'openingsfirst', 1, false],
    ['https://boards.greenhouse.io/acme/jobs/123456', 'greenhouse', 1, true],
    ['https://jobs.lever.co/acme/12345678-1234-1234-1234-1234567890ab', 'lever', 1, true],
    ['https://jobs.ashbyhq.com/acme/12345678-1234-1234-1234-1234567890ab', 'ashby', 1, true],
    ['https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Staff-QA_R123', 'workday', 1, true],
    ['https://careers-acme.icims.com/jobs/1001/job', 'icims', 2, false],
    ['https://acme.taleo.net/careersection/jobdetail.ftl?job=1', 'taleo', 2, false],
    ['https://careers.successfactors.com/sfcareer/jobreq?jobId=1', 'successfactors', 2, false],
    ['https://jobs.smartrecruiters.com/Acme/74399912345', 'smartrecruiters', 2, false],
    ['https://acme.bamboohr.com/careers/42', 'bamboohr', 2, false],
    ['https://apply.workable.com/acme/j/ABC12345/', 'workable', 2, false],
    ['https://careers.custom-example.test/roles/staff-qa', 'company_portal', 2, false],
  ];

  for (const [url, expectedSite, expectedTier, expectedAutoSubmit] of cases) {
    assert.equal(inferSiteFromUrl(url), expectedSite);
    const cls = classifyQueueUrl(url);
    assert.equal(cls.site, expectedSite);
    assert.equal(cls.tier, expectedTier);
    assert.equal(cls.autoSubmitAllowed, expectedAutoSubmit);
  }

  const added = appendQueueItems(queuePath, [
    { url: 'https://www.naukri.com/job-listings-sdet-123456789012', title: 'SDET', score: 95 },
    { url: 'https://careers.custom-example.test/roles/staff-qa', title: 'Staff QA', score: 88 },
  ]);
  assert.equal(added.added.length, 2);

  const hopped = recordQueueRedirectHop(queuePath, 'naukri:123456789012', {
    targetUrl: 'https://boards.greenhouse.io/acme/jobs/123456',
    targetSite: 'greenhouse',
    targetKey: 'greenhouse:acme:123456',
    portalType: 'tier1_ats',
    status: 'preflight_ready',
    simplifyFilled: 6,
    autoapplyFilled: 2,
  });
  assert.equal(hopped.redirected_to_site, 'greenhouse');
  assert.equal(hopped.simplify_filled, 6);
  assert.equal(hopped.autoapply_filled, 2);
  assert.equal(readQueue(queuePath).find(i => i.key === 'naukri:123456789012').redirected_to_site, 'greenhouse');
});

test('apply.mjs go, discover, learn batch/pending, mark-unconfirmed, and doctor Simplify readiness work end-to-end', async t => {
  const dir = makeTempDir(t, 'skill-cli-go-');
  const resumeSrc = join(dir, 'resume.pdf');
  writeFileSync(resumeSrc, Buffer.from('%PDF-1.4\nsynthetic resume\n'));
  const pilotDir = join(dir, 'pilot');
  const initRes = initPilotWorkspace({ pilotDir, resumeSource: resumeSrc });

  // 1. discover bug fix: handles { jobs: [...] } object returned by discoverPortalJobs
  const discoverExit = await runCli(
    ['discover', '--pilot-dir', pilotDir, '--site', 'naukri', '--include-external-redirects'],
    {},
    {
      openBrowserContext: async () => ({ context: {}, close: async () => {}, mode: 'mock' }),
      discoverPortalJobs: async (opts) => {
        assert.equal(opts.nativeOnly, false);
        return {
          site: 'naukri',
          jobs: [{
            site: 'naukri',
            url: 'https://www.naukri.com/job-listings-lead-qa-123456789012',
            expectedTitle: 'Lead QA',
            external_redirect: true,
          }],
        };
      },
    },
  );
  assert.equal(discoverExit, 0);
  const queuedAfterDiscover = readQueue(initRes.queue_path);
  assert.equal(queuedAfterDiscover.length, 1);
  assert.equal(queuedAfterDiscover[0].external_redirect, true);

  // 2. apply.mjs go: chains queued Naukri external redirect, records hop + Simplify metrics + unknown questions
  const goExit = await runCli(
    ['go', '--pilot-dir', pilotDir, '--limit', '1'],
    {},
    {
      openBrowserContext: async (_flags, opts) => {
        assert.equal(opts.autoAttach, true);
        return { context: {}, bridge: null, close: async () => {}, mode: 'cdp_attach' };
      },
      executeUnifiedTarget: async ({ command, onQueueHop }) => {
        assert.equal(command.simplifyFirst, true);
        assert.equal(command.allowExternalRedirect, true);
        assert.equal(command.execute, false);
        onQueueHop?.({
          sourceKey: 'naukri:123456789012',
          targetUrl: 'https://careers-acme.icims.com/jobs/123/job',
          targetSite: 'icims',
          targetKey: 'icims:careers-acme.icims.com:abc',
          portalType: 'tier2_ats',
          status: 'assisted_queue',
          simplifyFilled: 4,
          autoapplyFilled: 2,
        });
        return {
          status: 'assisted_queue',
          chained_external_portal: true,
          target_site: 'icims',
          simplify: { detected: true, triggered: true, filledCount: 4 },
          autoapply: { filledCount: 2, unknownQuestions: [{ question: 'Preferred shift?', controlType: 'radio', options: ['Day', 'Night'] }] },
        };
      },
    },
  );
  assert.equal(goExit, 0);
  const queueAfterGo = readQueue(initRes.queue_path);
  assert.equal(queueAfterGo[0].redirected_to_site, 'icims');
  assert.equal(queueAfterGo[0].simplify_filled, 4);

  // 3. apply.mjs go refuses --execute without --batch; apply.mjs run requires --enable-ats for direct ATS targets
  await assert.rejects(
    () => runCli(['go', '--pilot-dir', pilotDir, '--execute']),
    /requires explicit --batch/,
  );
  await assert.rejects(
    () => runCli(['run', '--pilot-dir', pilotDir, '--url', 'https://boards.greenhouse.io/acme/jobs/123456', '--title', 'Staff QA']),
    /requires --enable-ats/,
  );

  // 3b. Multi-label ATS subdomains & Tier-2/company_portal telemetry in pilot_guard
  assert.equal(
    canonicalJob('greenhouse', 'https://job-boards.eu.greenhouse.io/acme/jobs/123456').key,
    'greenhouse:acme:123456',
  );
  assert.throws(() => canonicalJob('greenhouse', 'https://evilgreenhouse.io/acme/jobs/123456'));
  assert.throws(() => canonicalJob('greenhouse', 'https://greenhouse.io.evil.test/acme/jobs/123456'));
  const tier2Rate = updatePortalRateState(initRes.ledger_path, 'icims', { state: 'closed', currentGapMs: 1500 });
  assert.equal(tier2Rate.state, 'closed');
  const genericDrift = recordSelectorDrift(initRes.ledger_path, {
    site: 'company_portal',
    control: 'submit_button',
    tierUsed: 1,
    fallbackSelector: 'button[type="submit"]',
  });
  assert.equal(genericDrift.site, 'company_portal');

  // 4. learn batch crystallizes multiple answers atomically
  const batchExit = await runCli([
    'learn', 'batch',
    '--pilot-dir', pilotDir,
    '--answers', JSON.stringify([
      { site: 'icims', question: 'Preferred shift?', answer: 'Day', controlType: 'radio' },
      { site: 'company_portal', question: 'Expected joining date?', answer: '30 days', controlType: 'text' },
    ]),
  ]);
  assert.equal(batchExit, 0);
  const ledgerAfterBatch = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  assert.equal(ledgerAfterBatch.saved_form_answers.length, 2);

  // 5. doctor reports Simplify Copilot readiness + supported sites + queue summary
  const doc = await runDoctor({
    pilotDir,
    ledgerPath: initRes.ledger_path,
    queuePath: initRes.queue_path,
    cdpUrl: 'ws://127.0.0.1:1/devtools/browser',
    probeSimplify: async () => ({ installed: true, activeInCdp: true, cdpReachable: true, extensionId: 'simplify-synth' }),
  });
  assert.equal(doc.simplify_copilot.activeInCdp, true);
  assert.equal(doc.supported_sites.length, 17);
  assert.equal(doc.ready_for_go, true);
});

test('checkCdpReachable detects Chrome 136+ WS-only loopback listener (404 on /json/version) and rejects non-loopback', async t => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end();
  });
  await new Promise(resolveListen => srv.listen(0, '127.0.0.1', resolveListen));
  t.after(() => closeHttpServerFast(srv));
  const { port } = srv.address();

  const wsOnly = await checkCdpReachable(`ws://127.0.0.1:${port}/devtools/browser`);
  assert.equal(wsOnly.reachable, true);
  assert.equal(wsOnly.mode, 'chrome_136_ws_only');
  assert.equal(wsOnly.approval_prompt_expected, true);
  assert.equal(wsOnly.ws_url, `ws://127.0.0.1:${port}/devtools/browser`);

  const remoteBlocked = await checkCdpReachable('ws://example.invalid:9222/devtools/browser');
  assert.equal(remoteBlocked.reachable, false);
});

test('go --discover opens Chrome CDP once, discovers sites into queue, and executes targets in same session', async t => {
  const dir = makeTempDir(t, 'autoapply-go-discover-');
  const pilotDir = join(dir, 'pilot');
  const initRes = initPilotWorkspace({ pilotDir });
  writeFileSync(join(pilotDir, 'resumes', 'resume.pdf'), '%PDF-1.4\n%synthetic\n%%EOF\n');

  let openCalls = 0;
  let closeCalls = 0;
  const discoveredSites = [];
  const executedUrls = [];
  const fakeSession = {
    context: { newPage: async () => ({ goto: async () => {}, locator: () => ({ first: () => ({ innerText: async () => 'Role' }) }), close: async () => {} }) },
    bridge: null,
    close: async () => { closeCalls += 1; },
  };

  const exit = await runCli(
    ['go', '--pilot-dir', pilotDir, '--discover', 'naukri,hirist', '--query', 'ml engineer', '--limit', '2'],
    {},
    {
      openBrowserContext: async () => {
        openCalls += 1;
        return fakeSession;
      },
      discoverPortalJobs: async ({ site }) => {
        discoveredSites.push(site);
        if (site === 'naukri') {
          return { jobs: [{ jobUrl: 'https://www.naukri.com/job-listings-ml-engineer-123456789012', site: 'naukri', title: 'ML Engineer', company: 'SynthCorp' }] };
        }
        return { jobs: [{ jobUrl: 'https://www.hirist.tech/j/ml-engineer-123456', site: 'hirist', title: 'AI Engineer', company: 'SynthLab' }] };
      },
      executeUnifiedTarget: async ({ command }) => {
        executedUrls.push(command.jobUrl);
        return { status: 'preflight_ready', simplify_filled: 0, autoapply_filled: 1 };
      },
    },
  );
  assert.equal(exit, 0);
  assert.equal(openCalls, 1);
  assert.equal(closeCalls, 1);
  assert.deepEqual(discoveredSites, ['naukri', 'hirist']);
  assert.equal(executedUrls.length, 2);
});

test('reconcile advance-batch accepts both site:n and site=n in --limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoapply-limits-'));
  const pilotDir = join(dir, 'pilot');
  const initRes = initPilotWorkspace({ pilotDir });

  const exit = await runCli([
    'reconcile', 'advance-batch',
    '--pilot-dir', pilotDir,
    '--id', 'batch-synth-2',
    '--limits', 'naukri:10,hirist=5',
    '--authorization', 'synthetic-test-auth',
  ]);
  assert.equal(exit, 0);
  const ledger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  assert.equal(ledger.playwright_batch.id, 'batch-synth-2');
  assert.equal(ledger.playwright_batch.limits.naukri, 10);
  assert.equal(ledger.playwright_batch.limits.hirist, 5);

  await assert.rejects(
    () => runCli([
      'reconcile', 'advance-batch',
      '--pilot-dir', pilotDir,
      '--id', 'batch-synth-3',
      '--limits', 'naukri:abc',
      '--authorization', 'synthetic-test-auth',
    ]),
    /Invalid --limits entry/,
  );
});

test('reconcile mark-unconfirmed auto-creates recovery evidence when --evidence-path is omitted', async t => {
  const dir = makeTempDir(t, 'autoapply-mark-unconfirmed-');
  const pilotDir = join(dir, 'pilot');
  const initRes = initPilotWorkspace({ pilotDir });

  const ledger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  const attemptId = '11111111-2222-3333-4444-555555555555';
  ledger.playwright_attempts.push({
    id: attemptId,
    batch_id: 'pilot-batch-001',
    key: 'naukri:12345',
    site: 'naukri',
    status: 'submit_intent',
    created_at: new Date().toISOString(),
  });
  writeFileSync(initRes.ledger_path, `${JSON.stringify(ledger, null, 2)}\n`);

  const exit = await runCli([
    'reconcile', 'mark-unconfirmed',
    '--pilot-dir', pilotDir,
    '--attempt-id', attemptId,
    '--note', 'synthetic recovery check',
  ]);
  assert.equal(exit, 0);

  const recoveryPath = join(pilotDir, 'captures', 'recover-11111111-222.json');
  const recovery = JSON.parse(readFileSync(recoveryPath, 'utf8'));
  assert.equal(recovery.attempt_id, attemptId);
  assert.equal(recovery.source, 'cli_mark_unconfirmed');
  const updatedLedger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  const updatedAttempt = updatedLedger.playwright_attempts.find(a => a.id === attemptId);
  assert.equal(updatedAttempt.status, 'unconfirmed');
});

test('pickNextJobs includePreflightReady includes preflight_ready only when enabled and still respects blocked ledger keys', t => {
  const dir = makeTempDir(t, 'aa-queue-preflight-');
  const queuePath = join(dir, 'jobs.jsonl');
  appendQueueItems(queuePath, [
    { url: 'https://www.naukri.com/job-listings-test-111111111111', site: 'naukri', title: 'SDET 1', score: 90 },
    { url: 'https://www.naukri.com/job-listings-test-222222222222', site: 'naukri', title: 'SDET 2', score: 80 },
    { url: 'https://www.naukri.com/job-listings-test-333333333333', site: 'naukri', title: 'SDET 3', score: 70 },
  ]);
  updateQueueItemStatus(queuePath, 'naukri:111111111111', 'preflight_ready');
  updateQueueItemStatus(queuePath, 'naukri:222222222222', 'preflight_ready');

  const ledger = {
    playwright_attempts: [
      { id: 'att-blocked', batch_id: 'b1', site: 'naukri', key: 'naukri:222222222222', status: 'submitted' },
    ],
  };

  const defaultPicked = pickNextJobs(queuePath, { limit: 5, ledger });
  assert.deepEqual(defaultPicked.map(j => j.key), ['naukri:333333333333']);

  const executePicked = pickNextJobs(queuePath, { limit: 5, ledger, includePreflightReady: true });
  assert.deepEqual(executePicked.map(j => j.key), ['naukri:111111111111', 'naukri:333333333333']);
});

test('apply.mjs go passes --queries and --locations arrays to discoverPortalJobs', async t => {
  const pilotDir = makeTempDir(t, 'aa-go-queries-');
  const initRes = initPilotWorkspace({ pilotDir });
  writeFileSync(join(pilotDir, 'resumes', 'resume.pdf'), '%PDF-1.4\n%synthetic\n%%EOF\n');
  const ledger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  ledger.candidate = 'Synthetic Candidate';
  ledger.email = 'synthetic@example.test';
  writeFileSync(initRes.ledger_path, `${JSON.stringify(ledger, null, 2)}\n`);

  const discoverCalls = [];
  const exit = await runCli([
    'go',
    '--pilot-dir', pilotDir,
    '--discover', 'naukri',
    '--queries', 'sdet,lead sdet,playwright',
    '--locations', 'bengaluru,pune,remote',
    '--limit', '2',
  ], {}, {
    openBrowserContext: async () => ({ context: { pages: () => [] }, close: async () => {} }),
    discoverPortalJobs: async (opts) => {
      discoverCalls.push(opts);
      return { jobs: [] };
    },
  });
  assert.equal(exit, 0);
  assert.equal(discoverCalls.length, 1);
  assert.deepEqual(discoverCalls[0].queries, ['sdet', 'lead sdet', 'playwright']);
  assert.deepEqual(discoverCalls[0].locations, ['bengaluru', 'pune', 'remote']);
});

test('apply.mjs go executes multi-site targets in parallel per-portal lanes with campaign flags and stderr progress', async t => {
  const pilotDir = makeTempDir(t, 'aa-go-parallel-');
  const initRes = initPilotWorkspace({ pilotDir });
  writeFileSync(join(pilotDir, 'resumes', 'resume.pdf'), '%PDF-1.4\n%synthetic\n%%EOF\n');
  const ledger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  ledger.candidate = 'Synthetic Candidate';
  ledger.email = 'synthetic@example.test';
  writeFileSync(initRes.ledger_path, `${JSON.stringify(ledger, null, 2)}\n`);

  const queuePath = join(pilotDir, 'jobs.jsonl');
  appendQueueItems(queuePath, [
    { url: 'https://www.naukri.com/job-listings-test-101010101010', site: 'naukri', title: 'SDET A', score: 95 },
    { url: 'https://www.hirist.tech/j/test-202020', site: 'hirist', title: 'SDET B', score: 90 },
  ]);

  const events = [];
  const commands = [];
  const stderrLines = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    stderrLines.push(String(chunk));
    return origWrite(chunk, ...rest);
  };

  try {
    const exit = await runCli([
      'go',
      '--pilot-dir', pilotDir,
      '--limit', '2',
    ], {}, {
      openBrowserContext: async () => ({ context: { pages: () => [] }, close: async () => {} }),
      executeUnifiedTarget: async ({ command }) => {
        commands.push(command);
        events.push(`start:${command.site}`);
        await new Promise(resolve => setTimeout(resolve, command.site === 'naukri' ? 40 : 10));
        events.push(`end:${command.site}`);
        return {
          status: 'preflight_ready',
          simplify: { filledCount: 1 },
          autoapply: { filledCount: 2 },
        };
      },
    });
    assert.equal(exit, 0);
  } finally {
    process.stderr.write = origWrite;
  }

  // Both lanes should start before the slower naukri lane finishes
  assert.equal(events.indexOf('start:hirist') < events.indexOf('end:naukri'), true);
  assert.equal(commands.length, 2);
  for (const cmd of commands) {
    assert.equal(cmd.allowScreeningAutoFill, true);
    assert.equal(cmd.nonBlockingAssisted, true);
  }
  const goLines = stderrLines.filter(l => l.startsWith('[go] '));
  assert.equal(goLines.length, 2);
  assert.match(goLines[0], /^\[go\] \(1\/2\) \w+ \S+ -> preflight_ready \(simplify=1, autoapply=2\)/);
});
});
