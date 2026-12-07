import http from 'node:http';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from '../autoapply/browser_runtime.mjs';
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

async function startFixtureServer(fixtures) {
  const byKey = new Map();
  for (const fx of fixtures) {
    byKey.set(`${fx.manifest.host}${fx.manifest.path}`, fx.html);
  }
  const server = http.createServer((req, res) => {
    const host = req.headers['x-fixture-host'] || 'localhost';
    const parsed = new URL(req.url, `http://${host}`);
    const html = byKey.get(`${host}${parsed.pathname}`);
    if (html === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Fixture route not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return {
    port,
    close: () => new Promise(resolveClose => server.close(() => resolveClose())),
  };
}

async function probeSingleFixture(browser, serverPort, fixture, overrides) {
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

  const context = await browser.newContext();
  try {
    await context.route('**/*', async route => {
      const reqUrl = new URL(route.request().url());
      // Strict offline isolation: only fixture host is served from 127.0.0.1
      if (reqUrl.hostname !== manifest.host) {
        return route.abort();
      }
      const resp = await fetch(`http://127.0.0.1:${serverPort}${reqUrl.pathname}${reqUrl.search}`, {
        headers: { 'x-fixture-host': manifest.host },
      });
      return route.fulfill({
        status: resp.status,
        contentType: resp.headers.get('content-type') || 'text/html; charset=utf-8',
        body: await resp.text(),
      });
    });

    const page = await context.newPage();
    await page.goto(`https://${manifest.host}${manifest.path}`, { waitUntil: 'domcontentloaded', timeout: 10000 });

    let matched = null;
    for (let i = 0; i < tiers.length; i += 1) {
      const tier = tiers[i];
      const loc = tier.locator(page);
      const count = await loc.count().catch(() => 0);
      if (count !== 1) continue;
      const visible = await loc.first().isVisible().catch(() => false);
      if (!visible) continue;
      matched = { tierIndex: i, tierName: tier.name, locator: loc.first() };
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
  } finally {
    await context.close();
  }
}

export async function probeHarness({
  fixturesDir,
  overrides,
  browser: externalBrowser = null,
} = {}) {
  const fixtures = discoverFixtures(fixturesDir);
  const allFiles = fixtures.flatMap(f => f.files);
  const piiScan = scanFilesForPii(allFiles);

  if (fixtures.length === 0) {
    return {
      total_fixtures: 0,
      passed_count: 0,
      failed_count: 0,
      tier0_count: 0,
      drift_count: 0,
      false_submits: 0,
      llm_calls: 0,
      total_latency_ms: 0,
      pii_clean: piiScan.clean,
      pii_findings: piiScan.findings,
      results: [],
    };
  }

  const server = await startFixtureServer(fixtures);
  const browser = externalBrowser || await chromium.launch(browserOptions({ headless: true }));
  try {
    const results = [];
    for (const fx of fixtures) {
      results.push(await probeSingleFixture(browser, server.port, fx, overrides));
    }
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
  } finally {
    if (!externalBrowser) await browser.close();
    await server.close();
  }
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
