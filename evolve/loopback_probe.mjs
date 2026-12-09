import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireHeadlessBrowser } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { buildTiersFromConfig, loadSelectorOverrides } from '../.agents/skills/autoapply/scripts/selector_runtime.mjs';
import { scanFilesForPii } from '../.agents/skills/autoapply/scripts/sanitizer.mjs';

export function discoverFixtures(fixturesDir) {
  const absDir = resolve(fixturesDir);
  if (!existsSync(absDir)) return [];
  const entries = readdirSync(absDir).sort();
  const fixtures = [];
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const dir = join(absDir, name);
    if (!statSync(dir).isDirectory()) continue;
    const manifestPath = join(dir, 'fixture.json');
    const htmlPath = join(dir, 'page.html');
    if (!existsSync(manifestPath) || !existsSync(htmlPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.synthetic !== true) {
      throw new Error(`Fixture ${name} is missing synthetic: true safety marker.`);
    }
    const controlsPath = join(dir, 'controls.json');
    const ariaPath = join(dir, 'aria_snapshot.yaml');
    fixtures.push({
      id: manifest.id || name,
      dir,
      manifest,
      htmlPath,
      html: readFileSync(htmlPath, 'utf8'),
      controls: existsSync(controlsPath) ? JSON.parse(readFileSync(controlsPath, 'utf8')) : [],
      ariaSnapshot: existsSync(ariaPath) ? readFileSync(ariaPath, 'utf8') : '',
      files: [manifestPath, htmlPath, controlsPath, ariaPath].filter(existsSync),
    });
  }
  return fixtures;
}

async function evaluateOverridesOnLoadedPage(page, fixture, overrides) {
  const { manifest } = fixture;
  const started = performance.now();
  const tiers = buildTiersFromConfig(overrides, manifest.site, manifest.control_name);
  if (tiers.length === 0) {
    return {
      fixture_id: fixture.id,
      site: manifest.site,
      control_name: manifest.control_name,
      passed: false,
      false_submit: false,
      tier_index: -1,
      tier_name: null,
      latency_ms: Math.round(performance.now() - started),
      error: `No selector tiers configured for ${manifest.site}:${manifest.control_name}`,
    };
  }

  // Parallel count check across all tiers at once, then verify visibility in tier priority order
  const locators = tiers.map(t => t.locator(page));
  const counts = await Promise.all(locators.map(l => l.count().catch(() => 0)));
  let matched = null;
  for (let i = 0; i < tiers.length; i += 1) {
    if (counts[i] !== 1) continue;
    const visible = await locators[i].first().isVisible().catch(() => false);
    if (!visible) continue;
    matched = { tierIndex: i, tierName: tiers[i].name, locator: locators[i].first() };
    break;
  }

  const elapsed = Math.round(performance.now() - started);
  if (!matched) {
    return {
      fixture_id: fixture.id,
      site: manifest.site,
      control_name: manifest.control_name,
      passed: false,
      false_submit: false,
      tier_index: -1,
      tier_name: null,
      latency_ms: elapsed,
      error: 'Control not uniquely matched by any configured tier',
    };
  }

  const actual = await matched.locator.evaluate(el => ({
    id: el.id || null,
    testid: el.getAttribute('data-testid') || null,
    text: (el.innerText || el.value || '').replace(/\s+/g, ' ').trim(),
    ariaLabel: (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim(),
    isDecoy: el.getAttribute('data-decoy') === 'true',
  }));

  const idMatches = !manifest.expected_control_id || actual.id === manifest.expected_control_id;
  const testidMatches = !manifest.expected_control_testid || actual.testid === manifest.expected_control_testid;
  const textMatches = !manifest.expected_control_text ||
    actual.text.toLowerCase() === manifest.expected_control_text.toLowerCase() ||
    actual.ariaLabel.toLowerCase() === manifest.expected_control_text.toLowerCase();

  const falseSubmit = Boolean(actual.isDecoy || (!idMatches || !testidMatches || !textMatches));
  const passed = !falseSubmit;

  return {
    fixture_id: fixture.id,
    site: manifest.site,
    control_name: manifest.control_name,
    passed,
    false_submit: falseSubmit,
    tier_index: matched.tierIndex,
    tier_name: matched.tierName,
    matched_control: actual,
    latency_ms: elapsed,
    error: passed ? null : `Matched wrong/decoy control: ${JSON.stringify(actual)}`,
  };
}

function summarizeProbeResults(fixtures, results, piiScan) {
  const passedCount = results.filter(r => r.passed).length;
  const tier0Count = results.filter(r => r.passed && r.tier_index === 0).length;
  const driftCount = results.filter(r => r.passed && r.tier_index > 0).length;
  const falseSubmits = results.filter(r => r.false_submit).length;
  const totalLatency = results.reduce((sum, r) => sum + (r.latency_ms || 0), 0);

  return {
    total_fixtures: fixtures.length,
    passed_count: passedCount,
    failed_count: fixtures.length - passedCount,
    tier0_count: tier0Count,
    drift_count: driftCount,
    false_submits: falseSubmits,
    llm_calls: 0,
    total_latency_ms: totalLatency,
    pii_clean: piiScan.clean,
    pii_findings: piiScan.findings,
    results,
  };
}

async function openFixturePage(browser, fixture) {
  const { manifest } = fixture;
  const context = await browser.newContext();
  try {
    await context.route('**/*', route => {
      const reqUrl = new URL(route.request().url());
      // Strict offline isolation: fulfill ONLY the exact fixture host+path directly from memory (zero HTTP server / fetch)
      if (reqUrl.hostname !== manifest.host) {
        return route.abort();
      }
      if (reqUrl.pathname !== manifest.path) {
        return route.fulfill({
          status: 404,
          contentType: 'text/plain; charset=utf-8',
          body: 'Fixture route not found',
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: fixture.html,
      });
    });
    const page = await context.newPage();
    await page.goto(`https://${manifest.host}${manifest.path}`, { waitUntil: 'domcontentloaded', timeout: 10000 });
    return { context, page };
  } catch (err) {
    await context.close().catch(() => null);
    throw err;
  }
}

/**
 * Load every fixture ONCE in parallel and evaluate multiple override configurations
 * against the already-loaded DOMs (eliminating (1 + k)x redundant context/page reloads).
 */
export async function probeHarnessBatch({
  fixturesDir,
  fixtures: providedFixtures = null,
  piiScan: providedPiiScan = null,
  overrideList = [],
  browser: externalBrowser = null,
} = {}) {
  const fixtures = providedFixtures ?? discoverFixtures(fixturesDir);
  const piiScan = providedPiiScan ?? scanFilesForPii(fixtures.flatMap(f => f.files));

  if (fixtures.length === 0) {
    return overrideList.map(() => summarizeProbeResults([], [], piiScan));
  }

  const browser = externalBrowser || await acquireHeadlessBrowser(browserOptions({ headless: true }));
  try {
    // Load all fixtures in parallel and evaluate every override set against each loaded page
    const perFixtureMatrix = await Promise.all(fixtures.map(async fixture => {
      const { context, page } = await openFixturePage(browser, fixture);
      try {
        const perOverride = [];
        for (const overrides of overrideList) {
          perOverride.push(await evaluateOverridesOnLoadedPage(page, fixture, overrides));
        }
        return perOverride;
      } finally {
        await context.close();
      }
    }));

    return overrideList.map((_, overrideIdx) => {
      const results = perFixtureMatrix.map(row => row[overrideIdx]);
      return summarizeProbeResults(fixtures, results, piiScan);
    });
  } finally {
    if (!externalBrowser) await browser.close();
  }
}

export async function probeHarness({
  fixturesDir,
  fixtures: providedFixtures = null,
  piiScan: providedPiiScan = null,
  overrides,
  browser: externalBrowser = null,
} = {}) {
  const [summary] = await probeHarnessBatch({
    fixturesDir,
    fixtures: providedFixtures,
    piiScan: providedPiiScan,
    overrideList: [overrides],
    browser: externalBrowser,
  });
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fixturesDir = process.argv[2] || 'evolve/fixtures';
  const overridesPath = process.argv[3];
  const overrides = loadSelectorOverrides(overridesPath);
  probeHarness({ fixturesDir, overrides }).then(summary => {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    process.exit(summary.failed_count === 0 && summary.false_submits === 0 && summary.pii_clean ? 0 : 1);
  }).catch(err => {
    process.stderr.write(`Error: ${err?.message ?? err}\n`);
    process.exit(1);
  });
}
