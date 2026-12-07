import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadSelectorOverrides, DEFAULT_OVERRIDES_PATH } from '../.agents/skills/autoapply/scripts/selector_runtime.mjs';
import { scanFilesForPii } from '../.agents/skills/autoapply/scripts/sanitizer.mjs';
import { probeHarness } from './loopback_probe.mjs';

const ALLOWLISTED_PR_PREFIXES = [
  '.agents/skills/autoapply/',
  'evolve/fixtures/',
  'evolve/',
];

function findLatestReport(runsDir) {
  if (!existsSync(runsDir)) return null;
  const dirs = readdirSync(runsDir)
    .filter(name => !name.startsWith('.'))
    .map(name => join(runsDir, name, 'report.json'))
    .filter(existsSync)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return dirs[0] || null;
}

function collectFilesRecursively(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') || name === 'runs' || name === 'node_modules') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectFilesRecursively(full, out);
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export function renderPrBody({ report, probeSummary, piiScan, testsRan, testsPassed }) {
  const base = report?.baseline;
  const win = report?.winner?.probe ?? probeSummary;
  const lines = [
    '## Summary',
    '',
    'Automated **Harness² offline evolution** update verified strictly against synthetic loopback fixtures (zero live portal traffic).',
    '',
  ];

  if (base && win) {
    lines.push(
      '### Contrastive Propose–Probe–Compose Delta',
      '',
      '| Metric | Baseline | Evolved |',
      '| :--- | :---: | :---: |',
      `| Fixtures Passed | ${base.passed_count}/${base.total_fixtures} | ${win.passed_count}/${win.total_fixtures} |`,
      `| Tier-0 Primary Hits | ${base.tier0_count} | ${win.tier0_count} |`,
      `| Selector Drift Count | ${base.drift_count} | ${win.drift_count} |`,
      `| False Submits | ${base.false_submits} | ${win.false_submits} |`,
      `| Total Probe Latency (ms) | ${base.total_latency_ms} | ${win.total_latency_ms} |`,
      '',
    );
  }

  if (report?.winner) {
    lines.push(
      '### Winning Candidate',
      `- **Candidate ID:** \`${report.winner.id}\` (${report.winner.source})`,
      `- **Description:** ${report.winner.description}`,
      '',
    );
  }

  if (report?.experience_update?.entry) {
    const exp = report.experience_update.entry;
    lines.push(
      '### Harnessing-Level Experience Extracted (`EXPERIENCE.md`)',
      `- **${exp.id}:** ${exp.title}`,
      `- **Cue:** ${exp.cue}`,
      `- **Lesson:** ${exp.lesson}`,
      '',
    );
  }

  lines.push(
    '### Safety & Validation Gates',
    `- [x] Synthetic loopback fixtures only (\`false_submits: ${probeSummary.false_submits}\`, passed \`${probeSummary.passed_count}/${probeSummary.total_fixtures}\`)`,
    `- [${piiScan.clean ? 'x' : ' '}] PII & secret scanner clean (\`${piiScan.findings.length}\` findings)`,
    `- [${testsPassed ? 'x' : ' '}] Regression test suite (${testsRan ? (testsPassed ? 'passed' : 'failed') : 'skipped by flag'})`,
    '',
  );

  return lines.join('\n');
}

function runCmd(cmd, args, cwd) {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 120000 });
}

export async function createEvolutionPr({
  repoRoot = process.cwd(),
  slug = 'harness2-evolution',
  reportPath = null,
  fixturesDir = null,
  overridesPath = DEFAULT_OVERRIDES_PATH,
  baseBranch = 'main',
  dryRun = true,
  skipTests = false,
} = {}) {
  const absRoot = resolve(repoRoot);
  const absFixtures = resolve(fixturesDir ?? join(absRoot, 'evolve/fixtures'));
  const resolvedReportPath = reportPath ?? findLatestReport(join(absRoot, 'evolve/runs'));
  const report = resolvedReportPath && existsSync(resolvedReportPath)
    ? JSON.parse(readFileSync(resolvedReportPath, 'utf8'))
    : null;

  // Gate 1: Loopback fixture probe verification
  const overrides = loadSelectorOverrides(overridesPath);
  const probeSummary = await probeHarness({ fixturesDir: absFixtures, overrides });
  const probePassed = probeSummary.failed_count === 0 && probeSummary.false_submits === 0 && probeSummary.pii_clean;

  // Gate 2: PII & secret scan across all skill & evolve artifacts
  const filesToScan = [
    ...collectFilesRecursively(join(absRoot, '.agents/skills/autoapply')),
    ...collectFilesRecursively(join(absRoot, 'evolve')),
  ];
  const piiScan = scanFilesForPii(filesToScan, { repoRoot: absRoot });

  // Gate 3: Regression test suite
  let testsRan = false;
  let testsPassed = true;
  let testOutput = null;
  if (!skipTests) {
    testsRan = true;
    const testProc = runCmd('npm', ['test'], absRoot);
    testsPassed = testProc.status === 0;
    testOutput = (testProc.stdout || testProc.stderr || '').slice(-800);
  }

  const safeSlug = String(slug).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'evolution';
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const branch = `evolve/${safeSlug}-${stamp}`;
  const title = `chore(autoapply-skill): Harness² evolution — ${safeSlug}`;
  const body = renderPrBody({ report, probeSummary, piiScan, testsRan, testsPassed });

  const gatesPassed = probePassed && piiScan.clean && testsPassed;
  const result = {
    dry_run: dryRun,
    gates_passed: gatesPassed,
    gates: {
      loopback_probe_passed: probePassed,
      pii_clean: piiScan.clean,
      tests_ran: testsRan,
      tests_passed: testsPassed,
    },
    branch,
    base_branch: baseBranch,
    title,
    body,
    report_path: resolvedReportPath,
    probe_summary: probeSummary,
    pii_scan: piiScan,
    test_tail: testOutput,
    pr_url: null,
  };

  if (dryRun || !gatesPassed) {
    return result;
  }

  // Gate 4: Git repo + gh CLI check (only when --create is requested)
  const gitCheck = runCmd('git', ['rev-parse', '--is-inside-work-tree'], absRoot);
  if (gitCheck.status !== 0) {
    throw new Error('Cannot create PR: workspace is not a git repository. Initialize git or run with --dry-run.');
  }
  const ghCheck = runCmd('gh', ['auth', 'status'], absRoot);
  if (ghCheck.status !== 0) {
    throw new Error('Cannot create PR: `gh` CLI is not authenticated. Run `gh auth login` first.');
  }

  const checkout = runCmd('git', ['checkout', '-b', branch], absRoot);
  if (checkout.status !== 0) {
    throw new Error(`git checkout -b ${branch} failed: ${checkout.stderr}`);
  }

  // Stage ONLY allowlisted harness paths (never private/, artifacts/, .env*)
  const statusProc = runCmd('git', ['status', '--porcelain'], absRoot);
  const changedFiles = statusProc.stdout
    .split(/\r?\n/)
    .map(l => l.slice(3).trim())
    .filter(Boolean);
  const stageable = changedFiles.filter(f =>
    ALLOWLISTED_PR_PREFIXES.some(prefix => f.startsWith(prefix)) &&
    !f.startsWith('evolve/runs/'),
  );
  if (stageable.length === 0) {
    throw new Error('No allowlisted harness changes to commit.');
  }
  // Re-scan exact staged file list for PII before commit
  const stagedScan = scanFilesForPii(stageable, { repoRoot: absRoot });
  if (!stagedScan.clean) {
    throw new Error(`PII gate blocked commit: ${JSON.stringify(stagedScan.findings)}`);
  }

  runCmd('git', ['add', '--', ...stageable], absRoot);
  const commit = runCmd('git', ['commit', '-m', title], absRoot);
  if (commit.status !== 0) {
    throw new Error(`git commit failed: ${commit.stderr}`);
  }
  const push = runCmd('git', ['push', '-u', 'origin', branch], absRoot);
  if (push.status !== 0) {
    throw new Error(`git push failed: ${push.stderr}`);
  }
  const prCreate = runCmd('gh', ['pr', 'create', '--draft', '--base', baseBranch, '--title', title, '--body', body], absRoot);
  if (prCreate.status !== 0) {
    throw new Error(`gh pr create failed: ${prCreate.stderr}`);
  }
  result.pr_url = (prCreate.stdout || '').trim();
  result.committed_files = stageable.map(f => relative(absRoot, resolve(absRoot, f)));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = !process.argv.includes('--create');
  const skipTests = process.argv.includes('--skip-tests');
  createEvolutionPr({ dryRun, skipTests }).then(res => {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exit(res.gates_passed ? 0 : 1);
  }).catch(err => {
    process.stderr.write(`Error: ${err?.message ?? err}\n`);
    process.exit(1);
  });
}
