import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PLAYBOOKS_DIR = path.resolve(__dirname, '../../playbooks');

export const VALID_TIERS = new Set([1, 2, 3]);
export const VALID_PORTAL_TYPES = new Set([
  'indian_portal',
  'tier1_ats',
  'tier2_ats',
  'aggregator',
  'company_portal',
]);
export const AUTONOMOUS_SUBMIT_FORBIDDEN_TYPES = new Set([
  'tier2_ats',
  'company_portal',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate a declarative site playbook specification.
 * Throws an Error if any required field or safety invariant is violated.
 *
 * @param {object} spec
 * @returns {object} validated spec
 */
export function validatePlaybook(spec) {
  if (!isPlainObject(spec)) {
    throw new Error('Playbook spec must be a plain object');
  }

  const errors = [];

  if (typeof spec.site !== 'string' || spec.site.trim().length === 0) {
    errors.push('site must be a non-empty string');
  }

  const validVersion =
    (typeof spec.version === 'number' && Number.isFinite(spec.version) && spec.version >= 1) ||
    (typeof spec.version === 'string' && spec.version.trim().length > 0);
  if (!validVersion) {
    errors.push('version must be a positive number or non-empty string');
  }

  if (!VALID_TIERS.has(spec.tier)) {
    errors.push(`tier must be one of [1, 2, 3], got ${JSON.stringify(spec.tier)}`);
  }

  if (
    !Array.isArray(spec.hosts) ||
    spec.hosts.length === 0 ||
    spec.hosts.some((h) => typeof h !== 'string' || h.trim().length === 0)
  ) {
    errors.push('hosts must be a non-empty array of non-empty strings');
  }

  if (!VALID_PORTAL_TYPES.has(spec.portal_type)) {
    errors.push(
      `portal_type must be one of ${Array.from(VALID_PORTAL_TYPES).join(', ')}, got ${JSON.stringify(spec.portal_type)}`
    );
  }

  if (typeof spec.autonomous_submit_allowed !== 'boolean') {
    errors.push('autonomous_submit_allowed must be a boolean');
  }

  if (
    AUTONOMOUS_SUBMIT_FORBIDDEN_TYPES.has(spec.portal_type) &&
    spec.autonomous_submit_allowed === true
  ) {
    errors.push(
      `Safety invariant violation: portal_type "${spec.portal_type}" MUST NEVER have autonomous_submit_allowed: true`
    );
  }

  for (const section of ['identity', 'discovery', 'apply']) {
    if (!isPlainObject(spec[section])) {
      errors.push(`${section} must be a plain object`);
    }
  }

  if (errors.length > 0) {
    const label = typeof spec.site === 'string' && spec.site ? spec.site : '<unknown>';
    throw new Error(`Invalid playbook "${label}": ${errors.join('; ')}`);
  }

  return spec;
}

function compareVersions(a, b) {
  const numA = Number(a);
  const numB = Number(b);
  if (Number.isFinite(numA) && Number.isFinite(numB)) {
    return numA - numB;
  }
  return String(a).localeCompare(String(b));
}

/**
 * Load and validate a playbook for `site`.
 * Checks `store?.getPlaybook(site)` first (if newer/valid), then falls back to `playbooks/<site>.json`.
 *
 * @param {string} site
 * @param {object} [options]
 * @param {string} [options.playbooksDir]
 * @param {object} [options.store]
 * @returns {object} validated playbook spec
 */
export function loadPlaybook(site, { playbooksDir = DEFAULT_PLAYBOOKS_DIR, store } = {}) {
  if (typeof site !== 'string' || site.trim().length === 0) {
    throw new Error('loadPlaybook requires a non-empty site name');
  }

  const normalizedSite = site.trim();
  const filePath = path.join(playbooksDir, `${normalizedSite}.json`);
  let diskSpec = null;

  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf8');
    diskSpec = validatePlaybook(JSON.parse(raw));
  }

  if (store && typeof store.getPlaybook === 'function') {
    const stored = store.getPlaybook(normalizedSite);
    if (stored && isPlainObject(stored.spec) && Object.keys(stored.spec).length > 0) {
      const candidate = {
        ...stored.spec,
        ...(VALID_TIERS.has(stored.tier) ? { tier: stored.tier } : {}),
      };
      const validStored = validatePlaybook(candidate);
      if (!diskSpec || compareVersions(validStored.version, diskSpec.version) >= 0) {
        return validStored;
      }
    }
  }

  if (diskSpec) {
    return diskSpec;
  }

  throw new Error(`Playbook not found for site "${normalizedSite}" at ${filePath}`);
}

/**
 * List and validate all playbooks in `playbooksDir`.
 *
 * @param {object} [options]
 * @param {string} [options.playbooksDir]
 * @returns {Array<object>}
 */
export function listPlaybooks({ playbooksDir = DEFAULT_PLAYBOOKS_DIR } = {}) {
  if (!fs.existsSync(playbooksDir)) {
    return [];
  }

  const entries = fs
    .readdirSync(playbooksDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name));

  return entries.map((entry) => {
    const filePath = path.join(playbooksDir, entry.name);
    const spec = validatePlaybook(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    return {
      site: spec.site,
      version: spec.version,
      tier: spec.tier,
      portal_type: spec.portal_type,
      autonomous_submit_allowed: spec.autonomous_submit_allowed,
      hosts: spec.hosts,
      path: filePath,
      spec,
    };
  });
}
