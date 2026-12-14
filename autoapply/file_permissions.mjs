import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { userInfo } from 'node:os';

const BROAD_WINDOWS_PRINCIPALS = new Set([
  'everyone',
  'builtin\\users',
  'users',
  'nt authority\\authenticated users',
  'authenticated users',
  'nt authority\\anonymous logon',
  'anonymous logon',
]);

const WELL_KNOWN_PREFIX_RE =
  /\s+((?:NT AUTHORITY\\|BUILTIN\\|Everyone$|Authenticated Users$|ANONYMOUS LOGON$|CREATOR OWNER$|Users$).*)$/i;

function extractPrincipalFromIcaclsLeft(left, filePath) {
  let candidate = left.trim();
  if (filePath) {
    const lowerCand = candidate.toLowerCase();
    const lowerPath = String(filePath).trim().toLowerCase();
    if (lowerPath && lowerCand.startsWith(lowerPath)) {
      const rest = candidate.slice(lowerPath.length).trim();
      if (rest) return rest;
    }
  }

  // First line of `icacls` output is "<path> <principal>:(perms)"; subsequent lines are "<principal>:(perms)".
  if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith('\\\\')) {
    const wellKnown = candidate.match(WELL_KNOWN_PREFIX_RE);
    if (wellKnown) return wellKnown[1].trim();
    const domainUser = candidate.match(/\s+([^\s\\]+\\[^\s\\]+)$/);
    if (domainUser) return domainUser[1].trim();
    const lastToken = candidate.match(/\s+([^\s]+)$/);
    if (lastToken) return lastToken[1].trim();
  }
  return candidate;
}

/**
 * Parse Windows `icacls <path>` output into normalized ACL entries and check
 * that no broad non-owner principal (Everyone / BUILTIN\Users / Authenticated Users)
 * has an allow grant while the current user (or SYSTEM/Administrators) has access.
 */
export function parseWindowsIcaclsOutput(output, { currentUser = null, filePath = null } = {}) {
  const text = String(output ?? '');
  const lines = text.split(/\r?\n/);
  const entries = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^Successfully processed\b/i.test(trimmed)) continue;

    const permMatch = trimmed.match(/:(\([^)]+\)(?:\([^)]+\))*)$/);
    if (!permMatch || permMatch.index === undefined) continue;

    const left = trimmed.slice(0, permMatch.index);
    const perms = permMatch[1].trim();
    const principal = extractPrincipalFromIcaclsLeft(left, filePath);
    if (!principal) continue;

    const normalizedPrincipal = principal.toLowerCase();
    const isDeny = /\((?:DENY|N)\)/i.test(perms);
    const isBroad = BROAD_WINDOWS_PRINCIPALS.has(normalizedPrincipal);
    entries.push({ principal, normalizedPrincipal, perms, isDeny, isBroad });
  }

  const broadAllows = entries.filter((e) => e.isBroad && !e.isDeny);
  const expectedUser = (currentUser || '').trim().toLowerCase();
  const hasCurrentUserGrant = expectedUser
    ? entries.some(
        (e) =>
          !e.isDeny &&
          (e.normalizedPrincipal === expectedUser ||
            e.normalizedPrincipal.endsWith(`\\${expectedUser}`))
      )
    : entries.some((e) => !e.isDeny && !e.isBroad);

  return {
    entries,
    broadAllows,
    hasCurrentUserGrant,
    isPrivate: entries.length > 0 && broadAllows.length === 0 && hasCurrentUserGrant,
  };
}

/**
 * Assert private owner-only file permissions cross-platform:
 * - POSIX: exact `(mode & 0o777) === 0o600`
 * - Windows: verifies regular file + `icacls` ACL grants current user access without
 *   broad `Everyone` / `BUILTIN\Users` / `Authenticated Users` allow entries.
 */
export function assertPrivateFilePermissions(
  filePath,
  {
    platform = process.platform,
    execFileSyncFn = execFileSync,
    currentUser = undefined,
    expectedMode = 0o600,
  } = {}
) {
  const info = statSync(filePath);
  assert.equal(info.isFile(), true, `Expected regular file at ${filePath}`);

  if (platform !== 'win32') {
    const mode = info.mode & 0o777;
    assert.equal(
      mode,
      expectedMode,
      `Expected POSIX mode 0o${expectedMode.toString(8)} on ${filePath}, got 0o${mode.toString(8)}`
    );
    return { platform, mode };
  }

  let resolvedUser = currentUser;
  if (resolvedUser === undefined) {
    try {
      resolvedUser = userInfo().username || null;
    } catch {
      resolvedUser = null;
    }
  }

  const output = execFileSyncFn('icacls', [filePath], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const parsed = parseWindowsIcaclsOutput(output, { currentUser: resolvedUser, filePath });
  assert.equal(
    parsed.broadAllows.length,
    0,
    `File ${filePath} grants broad Windows ACL access: ${parsed.broadAllows
      .map((e) => `${e.principal}:${e.perms}`)
      .join(', ')}`
  );
  assert.equal(
    parsed.hasCurrentUserGrant,
    true,
    `File ${filePath} missing Windows ACL grant for current user (${resolvedUser || 'owner'})`
  );
  return { platform, acl: parsed };
}
