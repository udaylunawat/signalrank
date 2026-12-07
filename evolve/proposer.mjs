import { spawnSync } from 'node:child_process';
import {
  getPortalControlRules,
  setPortalControlRules,
} from '../.agents/skills/autoapply/scripts/selector_runtime.mjs';

function findTargetControl(fixture) {
  const controls = Array.isArray(fixture.controls) ? fixture.controls : [];
  const { manifest } = fixture;
  return controls.find(c => {
    if (manifest.expected_control_testid && c.testid === manifest.expected_control_testid) return true;
    if (manifest.expected_control_id && c.id === manifest.expected_control_id) return true;
    if (manifest.expected_control_text) {
      const target = manifest.expected_control_text.toLowerCase();
      return String(c.accessible_name || '').toLowerCase() === target ||
        String(c.text || '').toLowerCase() === target;
    }
    return false;
  }) || null;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function prependUniqueRule(existingRules, newRule) {
  const filtered = existingRules.filter(r => r.name !== newRule.name);
  return [newRule, ...filtered];
}

function buildStrategyRule(strategyKind, fixture, targetControl) {
  const { site, control_name: controlName } = fixture.manifest;
  if (!targetControl) return null;

  if (strategyKind === 'testid' && targetControl.testid) {
    return {
      name: `${site}-${controlName}-testid-${targetControl.testid}`,
      strategy: 'testid',
      testid: targetControl.testid,
    };
  }

  if (strategyKind === 'role' && targetControl.accessible_name) {
    return {
      name: `${site}-${controlName}-role-${targetControl.accessible_name.replace(/[^a-z0-9]+/gi, '')}`,
      strategy: 'role',
      role: targetControl.role || 'button',
      accessible_name: targetControl.accessible_name,
      exact: true,
    };
  }

  if (strategyKind === 'css_text' && targetControl.text) {
    return {
      name: `${site}-${controlName}-text-${targetControl.text.replace(/[^a-z0-9]+/gi, '')}`,
      strategy: 'css_text',
      selector: 'button, [role="button"], input[type="submit"]',
      text_regex: `^${escapeRegex(targetControl.text)}$`,
      flags: 'i',
    };
  }

  return null;
}

/**
 * Deterministic zero-API-key proposer inspired by Harness²'s local demo mode.
 * Generates diverse candidate harness edits for every failing or drifted fixture,
 * plus a composed multi-fixture candidate.
 */
export function proposeDeterministicCandidates({
  fixtures,
  baseline,
  overrides,
  k = 3,
}) {
  const needingImprovement = (baseline.results ?? []).filter(r => !r.passed || r.tier_index > 0);
  if (needingImprovement.length === 0) return [];

  const fixtureById = new Map(fixtures.map(f => [f.id, f]));
  const strategies = [
    { id: 'promote-aria-role', kind: 'role', desc: 'Promote exact ARIA role + accessible name to Tier 0' },
    { id: 'promote-testid', kind: 'testid', desc: 'Promote stable data-testid locator to Tier 0' },
    { id: 'promote-css-text', kind: 'css_text', desc: 'Promote strict visible button text regex to Tier 0' },
  ];

  const candidates = [];

  for (const strat of strategies) {
    let nextOverrides = structuredClone(overrides);
    const touched = [];
    for (const item of needingImprovement) {
      const fx = fixtureById.get(item.fixture_id);
      if (!fx) continue;
      const target = findTargetControl(fx);
      const rule = buildStrategyRule(strat.kind, fx, target);
      if (!rule) continue;
      const currentRules = getPortalControlRules(nextOverrides, fx.manifest.site, fx.manifest.control_name);
      nextOverrides = setPortalControlRules(
        nextOverrides,
        fx.manifest.site,
        fx.manifest.control_name,
        prependUniqueRule(currentRules, rule),
      );
      touched.push({
        fixture_id: fx.id,
        site: fx.manifest.site,
        control_name: fx.manifest.control_name,
        rule_name: rule.name,
        strategy: rule.strategy,
      });
    }
    if (touched.length > 0) {
      candidates.push({
        id: strat.id,
        source: 'deterministic_proposer',
        description: strat.desc,
        touched,
        overrides: nextOverrides,
      });
    }
  }

  // Hybrid candidate: prefer ARIA role when unique, falling back to testid per fixture
  let hybridOverrides = structuredClone(overrides);
  const hybridTouched = [];
  for (const item of needingImprovement) {
    const fx = fixtureById.get(item.fixture_id);
    if (!fx) continue;
    const target = findTargetControl(fx);
    const rule = buildStrategyRule('testid', fx, target) || buildStrategyRule('role', fx, target);
    if (!rule) continue;
    const currentRules = getPortalControlRules(hybridOverrides, fx.manifest.site, fx.manifest.control_name);
    hybridOverrides = setPortalControlRules(
      hybridOverrides,
      fx.manifest.site,
      fx.manifest.control_name,
      prependUniqueRule(currentRules, rule),
    );
    hybridTouched.push({
      fixture_id: fx.id,
      site: fx.manifest.site,
      control_name: fx.manifest.control_name,
      rule_name: rule.name,
      strategy: rule.strategy,
    });
  }
  if (hybridTouched.length > 0 && !candidates.some(c => JSON.stringify(c.overrides) === JSON.stringify(hybridOverrides))) {
    candidates.push({
      id: 'compose-hybrid-tier0',
      source: 'deterministic_proposer',
      description: 'Compose per-fixture optimal Tier-0 selector rules',
      touched: hybridTouched,
      overrides: hybridOverrides,
    });
  }

  return candidates.slice(0, Math.max(1, k));
}

/**
 * Optional external proposer hook (e.g., google-research/harness2, Codex, OpenCode).
 * Sends strictly sanitized JSON payload on stdin and parses candidate array from stdout.
 */
export function proposeExternalCandidates({
  proposerCmd,
  fixtures,
  baseline,
  overrides,
  experienceEntries,
  k = 3,
}) {
  if (!proposerCmd) return [];
  const payload = {
    k,
    baseline,
    overrides,
    experience_entries: experienceEntries,
    fixtures: fixtures.map(f => ({
      id: f.id,
      manifest: f.manifest,
      controls: f.controls,
      aria_snapshot: f.ariaSnapshot,
    })),
  };
  const proc = spawnSync(proposerCmd, {
    shell: true,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 60000,
  });
  if (proc.status !== 0) {
    throw new Error(`External proposer command failed (exit ${proc.status}): ${(proc.stderr || '').slice(0, 240)}`);
  }
  const parsed = JSON.parse(proc.stdout);
  if (!Array.isArray(parsed)) {
    throw new Error('External proposer must output a JSON array of candidates');
  }
  return parsed.slice(0, Math.max(1, k)).map((cand, idx) => ({
    id: String(cand.id || `external-candidate-${idx + 1}`),
    source: 'external_proposer',
    description: String(cand.description || 'External Harness² candidate'),
    touched: Array.isArray(cand.touched) ? cand.touched : [],
    overrides: cand.overrides,
  }));
}
