import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OVERRIDES_PATH = resolve(__dirname, '../playbooks/selector_overrides.json');

export function loadSelectorOverrides(overridesPath = DEFAULT_OVERRIDES_PATH) {
  if (!existsSync(overridesPath)) {
    return { schema_version: 1, updated_at: null, portals: {} };
  }
  return JSON.parse(readFileSync(overridesPath, 'utf8'));
}

export function saveSelectorOverrides(overrides, overridesPath = DEFAULT_OVERRIDES_PATH) {
  const payload = {
    schema_version: 1,
    updated_at: new Date().toISOString(),
    portals: overrides?.portals ?? {},
  };
  writeFileSync(overridesPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return overridesPath;
}

export function compileTierRule(rule) {
  if (!rule || typeof rule !== 'object') {
    throw new Error('Invalid selector tier rule');
  }
  const name = String(rule.name ?? '').trim();
  if (!name) throw new Error('Selector tier rule requires name');

  if (rule.strategy === 'role') {
    const role = String(rule.role ?? 'button');
    const accessibleName = rule.accessible_name;
    const regex = rule.name_regex ? new RegExp(rule.name_regex, rule.flags ?? 'i') : null;
    const exact = Boolean(rule.exact);
    return {
      name,
      locator: scope => {
        const opts = regex ? { name: regex } : { name: accessibleName, exact };
        return scope.getByRole(role, opts).filter({ visible: true });
      },
    };
  }

  if (rule.strategy === 'css_text') {
    const selector = String(rule.selector ?? 'button, [role="button"]');
    const re = new RegExp(String(rule.text_regex ?? ''), rule.flags ?? 'i');
    return {
      name,
      locator: scope => scope.locator(selector).filter({ hasText: re }).filter({ visible: true }),
    };
  }

  if (rule.strategy === 'css') {
    const selector = String(rule.selector ?? '').trim();
    if (!selector) throw new Error(`CSS tier "${name}" requires selector`);
    return {
      name,
      locator: scope => scope.locator(selector).filter({ visible: true }),
    };
  }

  if (rule.strategy === 'testid') {
    const testId = String(rule.testid ?? '').trim();
    if (!testId) throw new Error(`testid tier "${name}" requires testid`);
    return {
      name,
      locator: scope => scope.getByTestId(testId).filter({ visible: true }),
    };
  }

  throw new Error(`Unsupported selector tier strategy: ${rule.strategy}`);
}

export function buildTiersFromConfig(overrides, site, controlName) {
  const rules = overrides?.portals?.[site]?.[controlName];
  if (!Array.isArray(rules) || rules.length === 0) return [];
  return rules.map(compileTierRule);
}

export function getPortalControlRules(overrides, site, controlName) {
  const rules = overrides?.portals?.[site]?.[controlName];
  return Array.isArray(rules) ? structuredClone(rules) : [];
}

export function setPortalControlRules(overrides, site, controlName, rules) {
  const next = structuredClone(overrides ?? { schema_version: 1, portals: {} });
  if (!next.portals || typeof next.portals !== 'object') next.portals = {};
  if (!next.portals[site] || typeof next.portals[site] !== 'object') next.portals[site] = {};
  next.portals[site][controlName] = structuredClone(rules);
  return next;
}
