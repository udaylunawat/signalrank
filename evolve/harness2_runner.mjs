import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireHeadlessBrowser } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import {
  DEFAULT_OVERRIDES_PATH,
  loadSelectorOverrides,
  saveSelectorOverrides,
} from '../.agents/skills/autoapply/scripts/selector_runtime.mjs';
import { scanFilesForPii } from '../.agents/skills/autoapply/scripts/sanitizer.mjs';
import { discoverFixtures, probeHarness, probeHarnessBatch } from './loopback_probe.mjs';
import { proposeDeterministicCandidates, proposeExternalCandidates } from './proposer.mjs';
import {
  appendExperienceEntry,
  compareProbeSummaries,
  hasNoRegressions,
  isCandidateSafe,
  parseExperienceMarkdown,
} from './schema.mjs';
export {
  evaluatePromotionEligibility,
  promotePlaybookCandidate,
  promoteSemanticCacheCandidates,
} from './promoter.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_EXPERIENCE_PATH = resolve(__dirname, '../.agents/skills/autoapply/EXPERIENCE.md');
const DEFAULT_FIXTURES_DIR = resolve(__dirname, 'fixtures');
const DEFAULT_RUNS_DIR = resolve(__dirname, 'runs');

function makeRunId() {
  return `h2-${new Date().toISOString().replace(/[:.]/g, '-')}`;
}

function buildExperienceDraft(winner, baseline) {
  const portals = [...new Set((winner.touched ?? []).map(t => t.site))].sort().join(',');
  const controls = [...new Set((winner.touched ?? []).map(t => `${t.site}:${t.control_name} -> ${t.rule_name}`))];
  return {
    title: `Promoted Tier-0 selectors (${winner.id})`,
    portal: portals || 'multi',
    cue: `Loopback fixtures showed ${baseline.failed_count} failure(s) and ${baseline.drift_count} selector drift(s) before evolution`,
    lesson: `Adopt ${winner.description}. Promoted deterministic rules: ${controls.join('; ')}.`,
    contrastive_evidence: `Passed ${baseline.passed_count}/${baseline.total_fixtures} -> ${winner.probe.passed_count}/${winner.probe.total_fixtures}; Tier-0 hits ${baseline.tier0_count} -> ${winner.probe.tier0_count}; false_submits=0; latency ${baseline.total_latency_ms}ms -> ${winner.probe.total_latency_ms}ms.`,
    status: 'verified',
  };
}

/**
 * Harness² Two-Level Recursive Evolution Runner:
 * - Level 1 (Task-Level): Propose -> Probe -> Compose on sanitized loopback fixtures.
 * - Level 2 (Harnessing-Level): Extract generalized lesson into EXPERIENCE.md.
 */
export async function runEvolution({
  fixturesDir = DEFAULT_FIXTURES_DIR,
  overridesPath = DEFAULT_OVERRIDES_PATH,
  experiencePath = DEFAULT_EXPERIENCE_PATH,
  runsDir = DEFAULT_RUNS_DIR,
  k = 3,
  apply = false,
  proposerCmd = null,
} = {}) {
  const runId = makeRunId();
  const fixtures = discoverFixtures(fixturesDir);
  const piiScan = scanFilesForPii(fixtures.flatMap(f => f.files));
  const currentOverrides = loadSelectorOverrides(overridesPath);
  const experienceText = existsSync(experiencePath) ? readFileSync(experiencePath, 'utf8') : '';
  const experienceEntries = parseExperienceMarkdown(experienceText);

  const browser = await acquireHeadlessBrowser(browserOptions({ headless: true }));
  try {
    // Step 1: Baseline Probe (reuses pre-loaded fixtures & PII scan, parallel across fixtures)
    const baseline = await probeHarness({
      fixturesDir,
      fixtures,
      piiScan,
      overrides: currentOverrides,
      browser,
    });

    // Step 2: Propose candidates (deterministic + optional external Harness² proposer)
    let candidates = [];
    if (proposerCmd) {
      candidates = proposeExternalCandidates({
        proposerCmd,
        fixtures,
        baseline,
        overrides: currentOverrides,
        experienceEntries,
        k,
      });
    } else {
      candidates = proposeDeterministicCandidates({
        fixtures,
        baseline,
        overrides: currentOverrides,
        k,
      });
    }

    // Step 3: Probe ALL candidates contrastively in a single parallel fixture load pass
    const probeSummaries = candidates.length > 0
      ? await probeHarnessBatch({
          fixturesDir,
          fixtures,
          piiScan,
          overrideList: candidates.map(c => c.overrides),
          browser,
        })
      : [];
    const probedCandidates = candidates.map((candidate, idx) => {
      const probe = probeSummaries[idx];
      return {
        id: candidate.id,
        source: candidate.source,
        description: candidate.description,
        touched: candidate.touched,
        overrides: candidate.overrides,
        probe,
        safe: isCandidateSafe(probe),
        no_regressions: hasNoRegressions(baseline, probe),
        beats_baseline: isCandidateSafe(probe) &&
          hasNoRegressions(baseline, probe) &&
          compareProbeSummaries(probe, baseline) > 0,
      };
    });

    // Step 4: Compose — select strictly best safe candidate with zero regressions
    const eligible = probedCandidates.filter(c => c.beats_baseline);
    eligible.sort((a, b) => compareProbeSummaries(b.probe, a.probe));
    const winner = eligible[0] || null;

    let appliedOverridesPath = null;
    let experienceUpdate = null;

    if (apply && winner) {
      appliedOverridesPath = saveSelectorOverrides(winner.overrides, overridesPath);
      experienceUpdate = appendExperienceEntry(experiencePath, buildExperienceDraft(winner, baseline));
    }

    const report = {
      run_id: runId,
      timestamp: new Date().toISOString(),
      fixtures_dir: resolve(fixturesDir),
      experience_loaded_count: experienceEntries.length,
      k,
      applied: Boolean(apply && winner),
      applied_overrides_path: appliedOverridesPath,
      experience_update: experienceUpdate,
      baseline,
      candidates: probedCandidates.map(({ overrides: _omitted, ...rest }) => rest),
      winner: winner ? {
        id: winner.id,
        source: winner.source,
        description: winner.description,
        touched: winner.touched,
        probe: winner.probe,
      } : null,
      status: winner
        ? (apply ? 'evolved_and_applied' : 'winner_found_dry_run')
        : (baseline.failed_count === 0 && baseline.drift_count === 0 ? 'already_optimal' : 'no_improving_candidate'),
    };

    const runOutDir = join(resolve(runsDir), runId);
    mkdirSync(runOutDir, { recursive: true });
    writeFileSync(join(runOutDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    report.report_path = join(runOutDir, 'report.json');
    return report;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes('--apply');
  runEvolution({ apply }).then(report => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.baseline.pii_clean ? 0 : 1);
  }).catch(err => {
    process.stderr.write(`Error: ${err?.message ?? err}\n`);
    process.exit(1);
  });
}
