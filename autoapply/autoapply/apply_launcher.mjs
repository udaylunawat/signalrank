import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserOptions, resolveLowMemoryMode } from './browser_config.mjs';
import { startDashboardServer } from './dashboard_server.mjs';
import { PilotBenchmark } from './pilot_benchmark.mjs';
import {
  advancePilotBatch,
  computePortalReadiness,
  importPreferencesSnapshot,
  updateCandidatePreferences,
  updatePortalRateState,
  upsertAssistedAtsQueueItems,
} from './pilot_guard.mjs';
import { PortalRateGovernor } from './rate_governor.mjs';

export const AUTOAPPLY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_APPLY_SITES = Object.freeze(['naukri', 'hirist', 'cutshort']);
export const ALLOWED_APPLY_SITES = new Set([
  'naukri',
  'hirist',
  'cutshort',
  'instahyre',
  'hiringcafe',
  'greenhouse',
  'lever',
  'ashby',
  'workday',
  'openingsfirst',
]);
export const DEFAULT_CDP_URL = 'ws://127.0.0.1:9222/devtools/browser';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function readFlagValue(argv, index, flagName) {
  const arg = argv[index];
  if (arg.startsWith(`${flagName}=`)) {
    return { value: arg.slice(flagName.length + 1), consumed: 0 };
  }
  if (index + 1 >= argv.length || argv[index + 1] === undefined || argv[index + 1] === '') {
    throw new Error(`Missing value for ${flagName}`);
  }
  return { value: argv[index + 1], consumed: 1 };
}

export function redactSafeText(msg) {
  return String(msg ?? '')
    .replace(/(\bhttps?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?[redacted-query]')
    .replace(/\?[A-Za-z0-9_.-]+=[^\s&#]*/g, '?[redacted-query]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/(?:\+?\d[\d\s().-]{8,}\d)/g, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 10 ? '[redacted-phone]' : match;
    })
    .slice(0, 240);
}

export function writeAtomicPrivateJson(filePath, data) {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temp)) unlinkSync(temp);
  }
}

export function formatApplyHelp() {
  return [
    'AutoApply — One-Command Cross-Platform Job Application Runner (Windows & macOS)',
    '',
    'Usage:',
    '  node apply.mjs --resume <path-to-resume.pdf> [options]',
    '  npm run apply -- --resume <path-to-resume.pdf> [options]',
    '',
    'Examples:',
    '  # Dry-run preflight (default, safe — discovers & validates without submitting):',
    '  node apply.mjs --resume ~/Documents/resume.pdf',
    '  node apply.mjs --resume C:\\Users\\you\\Documents\\resume.pdf',
    '',
    '  # Live authorized batch run:',
    '  node apply.mjs --resume ~/Documents/resume.pdf --execute --sites naukri,instahyre,hirist,cutshort --per-site-limit 5 --query "senior sdet" --location bengaluru',
    '',
    'Options:',
    '  --resume <path>                Path to local PDF resume (required unless --help)',
    '  --dry-run                      Preflight & discovery only, no live submission (default)',
    '  --execute                      Authorize live application submission for this run',
    '  --sites <csv>                  Portals to run (default: naukri,hirist,cutshort; allowed: naukri,hirist,cutshort,instahyre,hiringcafe,greenhouse,lever,ashby,workday,openingsfirst)',
    '  --enable-ats                   Enable automated ATS lanes (Greenhouse, Lever, Ashby, Workday) from discovery/fan-out',
    '  --ats-mode <draft|submit>      ATS submission mode: draft (default, pauses before final Submit) or submit',
    '  --allow-account-creation       Opt-in: allow Workday automated account creation & OS vault sign-in (default: false)',
    '  --export-passwords-csv <path>  Export stored OS vault credentials to a Chrome Password Manager CSV (0600) and exit',
    '  --simplify <auto|prefer|off>   Simplify Copilot cooperation mode (default: auto)',
    '  --targets-file <path>          Local JSON/JSONL file of direct ATS job targets (e.g., OpeningsFirst MCP export)',
    '  --per-site-limit <1..25>       Max jobs per portal (default: 5)',
    '  --limit <1..100>               Total batch job cap (default: perSiteLimit * sites.length)',
    '  --direct-only                  Block external ATS redirects (default: true)',
    '  --allow-external-redirects     Opt out of direct-only host restriction',
    '  --max-age-hours <n>            Max job age in hours (default: 24; 0 disables)',
    '  --require-exact-timestamp      Require exact publication timestamp (default: true when max-age-hours > 0)',
    '  --allow-approximate-timestamps Allow relative date labels when exact timestamps are absent',
    '  --query <text>                 Role / keyword filter for portal search',
    '  --location <city>              Preferred location for portal search',
    '  --low-memory / --no-low-memory Force or disable 1-tab Low Memory Mode (auto on <= 8 GiB RAM)',
    '  --attach                       Strictly require attaching to an existing Chrome CDP window (default: auto-attach if listening, else fallback)',
    '  --cdp-url <ws://...>           Strict loopback CDP WebSocket URL (default probe: AUTOAPPLY_CDP_URL / 127.0.0.1:9222 / 9228)',
    '  --persistent-cdp / --no-persistent-cdp Reuse one Allow-Once Chrome CDP relay across runs (default: true)',
    '  --stop-cdp-relay               Stop the background persistent Chrome CDP relay and exit',
    '  --new-browser / --managed-profile Always launch a separate managed persistent Chrome window instead of attaching to existing Chrome',
    '  --pilot-dir <dir>              Private pilot ledger & capture dir (default: <autoapply>/private/pilot)',
    '  --profile-dir <dir>            Managed Chrome profile dir (default: <autoapply>/private/browser-profile)',
    '  --profile-import <json>        Import candidate preferences snapshot JSON on bootstrap',
    '  --name <str>                   Candidate full name (optional CLI seed)',
    '  --email <str>                  Candidate email (optional CLI seed)',
    '  --port <0..65535>              Assistance Dashboard loopback port (default: 4317, auto-falls back if busy)',
    '  --no-open                      Do not auto-open the Assistance Dashboard in your browser',
    '  --skip-onboarding              Bypass the first-run Onboarding Wizard readiness gate',
    '  --fast-reconcile               Defer post-submit history reload when strong confirmation is observed (default: true)',
    '  --strict-reconcile             Force per-job post-submit history reload (disables --fast-reconcile)',
    '  --help, -h                     Show this help message',
  ].join('\n');
}

export function parseApplyArgs(
  argv = process.argv.slice(2),
  env = process.env,
  { rootDir = AUTOAPPLY_ROOT } = {},
) {
  let help = false;
  let resumePath = '';
  let executeFlag = false;
  let dryRunFlag = false;
  let sitesRaw = '';
  let perSiteLimitRaw = '';
  let limitRaw = '';
  let directOnlyFlag = null;
  let maxAgeHoursRaw = '';
  let requireExactTimestampFlag = null;
  let query = '';
  let location = '';
  let lowMemory;
  let attachFlag = null;
  let newBrowserFlag = false;
  let cdpUrl = '';
  let cdpUrlExplicit = false;
  let pilotDirRaw = '';
  let profileDirRaw = '';
  let profileImportPath = '';
  let name = '';
  let email = '';
  let portRaw = '';
  let openBrowser = true;
  let skipOnboarding = false;
  let fastReconcile = true;
  let persistentCdp = true;
  let stopCdpRelay = false;
  let enableAts = false;
  let allowAccountCreation = false;
  let exportPasswordsCsv = '';
  let atsMode = 'draft';
  let simplifyMode = 'auto';
  let targetsFileRaw = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--execute') {
      executeFlag = true;
    } else if (arg === '--dry-run') {
      dryRunFlag = true;
    } else if (arg === '--direct-only') {
      directOnlyFlag = true;
    } else if (arg === '--allow-external-redirects') {
      directOnlyFlag = false;
    } else if (arg === '--require-exact-timestamp') {
      requireExactTimestampFlag = true;
    } else if (arg === '--allow-approximate-timestamps') {
      requireExactTimestampFlag = false;
    } else if (arg === '--low-memory') {
      lowMemory = true;
    } else if (arg === '--no-low-memory') {
      lowMemory = false;
    } else if (arg === '--attach') {
      attachFlag = 'strict';
    } else if (arg.startsWith('--attach=')) {
      const val = arg.slice('--attach='.length).trim().toLowerCase();
      if (val === 'auto') attachFlag = 'auto';
      else if (val === 'true' || val === '1' || val === 'strict') attachFlag = 'strict';
      else if (val === 'false' || val === '0' || val === 'none') attachFlag = 'none';
      else throw new Error(`Invalid --attach value "${val}". Expected true, false, auto, strict, or none.`);
    } else if (arg === '--new-browser' || arg === '--managed-profile') {
      newBrowserFlag = true;
    } else if (arg === '--no-open' || arg === '--no-open-browser') {
      openBrowser = false;
    } else if (arg === '--skip-onboarding') {
      skipOnboarding = true;
    } else if (arg === '--fast-reconcile') {
      fastReconcile = true;
    } else if (arg === '--no-fast-reconcile' || arg === '--strict-reconcile') {
      fastReconcile = false;
    } else if (arg === '--enable-ats') {
      enableAts = true;
    } else if (arg === '--allow-account-creation') {
      allowAccountCreation = true;
    } else if (arg === '--export-passwords-csv' || arg.startsWith('--export-passwords-csv=')) {
      const { value, consumed } = readFlagValue(argv, i, '--export-passwords-csv');
      exportPasswordsCsv = resolve(value);
      i += consumed;
    } else if (arg === '--ats-mode' || arg.startsWith('--ats-mode=')) {
      const { value, consumed } = readFlagValue(argv, i, '--ats-mode');
      const normalized = value.trim().toLowerCase();
      if (normalized !== 'draft' && normalized !== 'submit') {
        throw new Error(`Invalid --ats-mode "${value}". Expected draft or submit.`);
      }
      atsMode = normalized;
      i += consumed;
    } else if (arg === '--simplify' || arg.startsWith('--simplify=')) {
      const { value, consumed } = readFlagValue(argv, i, '--simplify');
      const normalized = value.trim().toLowerCase();
      if (normalized !== 'auto' && normalized !== 'prefer' && normalized !== 'off') {
        throw new Error(`Invalid --simplify "${value}". Expected auto, prefer, or off.`);
      }
      simplifyMode = normalized;
      i += consumed;
    } else if (arg === '--targets-file' || arg.startsWith('--targets-file=')) {
      const { value, consumed } = readFlagValue(argv, i, '--targets-file');
      targetsFileRaw = value;
      i += consumed;
    } else if (arg === '--resume' || arg.startsWith('--resume=')) {
      const { value, consumed } = readFlagValue(argv, i, '--resume');
      resumePath = value;
      i += consumed;
    } else if (arg === '--sites' || arg.startsWith('--sites=')) {
      const { value, consumed } = readFlagValue(argv, i, '--sites');
      sitesRaw = value;
      i += consumed;
    } else if (arg === '--per-site-limit' || arg.startsWith('--per-site-limit=')) {
      const { value, consumed } = readFlagValue(argv, i, '--per-site-limit');
      perSiteLimitRaw = value;
      i += consumed;
    } else if (arg === '--limit' || arg.startsWith('--limit=')) {
      const { value, consumed } = readFlagValue(argv, i, '--limit');
      limitRaw = value;
      i += consumed;
    } else if (arg === '--max-age-hours' || arg.startsWith('--max-age-hours=')) {
      const { value, consumed } = readFlagValue(argv, i, '--max-age-hours');
      maxAgeHoursRaw = value;
      i += consumed;
    } else if (arg === '--query' || arg.startsWith('--query=')) {
      const { value, consumed } = readFlagValue(argv, i, '--query');
      query = value;
      i += consumed;
    } else if (arg === '--location' || arg.startsWith('--location=')) {
      const { value, consumed } = readFlagValue(argv, i, '--location');
      location = value;
      i += consumed;
    } else if (arg === '--cdp-url' || arg.startsWith('--cdp-url=')) {
      const { value, consumed } = readFlagValue(argv, i, '--cdp-url');
      cdpUrl = value;
      cdpUrlExplicit = true;
      i += consumed;
    } else if (arg === '--pilot-dir' || arg.startsWith('--pilot-dir=')) {
      const { value, consumed } = readFlagValue(argv, i, '--pilot-dir');
      pilotDirRaw = value;
      i += consumed;
    } else if (arg === '--profile-dir' || arg.startsWith('--profile-dir=')) {
      const { value, consumed } = readFlagValue(argv, i, '--profile-dir');
      profileDirRaw = value;
      i += consumed;
    } else if (arg === '--profile-import' || arg.startsWith('--profile-import=')) {
      const { value, consumed } = readFlagValue(argv, i, '--profile-import');
      profileImportPath = value;
      i += consumed;
    } else if (arg === '--name' || arg.startsWith('--name=')) {
      const { value, consumed } = readFlagValue(argv, i, '--name');
      name = value;
      i += consumed;
    } else if (arg === '--email' || arg.startsWith('--email=')) {
      const { value, consumed } = readFlagValue(argv, i, '--email');
      email = value;
      i += consumed;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const { value, consumed } = readFlagValue(argv, i, '--port');
      portRaw = value;
      i += consumed;
    } else if (arg === '--persistent-cdp') {
      persistentCdp = true;
    } else if (arg === '--no-persistent-cdp') {
      persistentCdp = false;
    } else if (arg === '--stop-cdp-relay') {
      stopCdpRelay = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (executeFlag && dryRunFlag) {
    throw new Error('Choose either --dry-run or --execute, not both.');
  }
  if (newBrowserFlag && (attachFlag === 'strict' || cdpUrlExplicit)) {
    throw new Error('Choose either --attach/--cdp-url or --new-browser/--managed-profile, not both.');
  }

  const attachMode = newBrowserFlag
    ? 'none'
    : (attachFlag ?? (cdpUrlExplicit ? 'strict' : 'auto'));
  const attach = attachMode === 'strict' ? true : attachMode === 'auto' ? 'auto' : false;

  const effectiveResumeRaw = (resumePath || env?.AUTOAPPLY_RESUME_PATH || '').trim();
  if (!help && !stopCdpRelay && !exportPasswordsCsv && !effectiveResumeRaw) {
    throw new Error(
      'Missing required --resume <path-to-resume.pdf>. Run `node apply.mjs --help` for usage.',
    );
  }

  const targetsFile = targetsFileRaw.trim() ? resolve(targetsFileRaw.trim()) : null;
  const hasExplicitSites = sitesRaw.trim() !== '';
  const sites = hasExplicitSites
    ? sitesRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    : (targetsFile ? [] : [...DEFAULT_APPLY_SITES]);
  if (hasExplicitSites && sites.length === 0) {
    throw new Error('At least one site must be specified in --sites.');
  }
  const uniqueSites = [...new Set(sites)];
  const atsOnlySites = new Set(['greenhouse', 'lever', 'ashby', 'workday', 'openingsfirst']);
  for (const site of uniqueSites) {
    if (!ALLOWED_APPLY_SITES.has(site)) {
      throw new Error(`Unsupported site "${site}". Allowed: ${[...ALLOWED_APPLY_SITES].join(', ')}`);
    }
    if (atsOnlySites.has(site) && !enableAts) {
      throw new Error(`Site "${site}" requires --enable-ats.`);
    }
  }

  const perSiteLimit = perSiteLimitRaw === '' ? 5 : Number(perSiteLimitRaw);
  if (!Number.isInteger(perSiteLimit) || perSiteLimit < 1 || perSiteLimit > 25) {
    throw new Error(`Invalid --per-site-limit "${perSiteLimitRaw}". Integer 1..25 required.`);
  }

  const limit = limitRaw === ''
    ? Math.min(100, perSiteLimit * Math.max(1, uniqueSites.length))
    : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error(`Invalid --limit "${limitRaw}". Integer 1..100 required.`);
  }

  const directOnly = directOnlyFlag === null ? true : directOnlyFlag;
  const maxAgeHoursParsed = maxAgeHoursRaw === '' ? 24 : Number(maxAgeHoursRaw);
  if (!Number.isFinite(maxAgeHoursParsed) || maxAgeHoursParsed < 0) {
    throw new Error(`Invalid --max-age-hours "${maxAgeHoursRaw}". Non-negative number required (0 disables).`);
  }
  const maxAgeHours = maxAgeHoursParsed === 0 ? null : maxAgeHoursParsed;
  const requireExactTimestamp = requireExactTimestampFlag === null
    ? maxAgeHours !== null
    : requireExactTimestampFlag;

  const port = (portRaw || env?.AUTOAPPLY_DASHBOARD_PORT || '4317').trim();
  const parsedPort = Number(port);
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw new Error(`Invalid --port "${port}". Integer 0..65535 required.`);
  }

  const defaultPilotDir = resolve(rootDir, 'private', 'pilot');
  const defaultProfileDir = resolve(rootDir, 'private', 'browser-profile');
  const resolvedPilotDir = (pilotDirRaw || env?.AUTOAPPLY_PILOT_DIR || '').trim()
    ? resolve((pilotDirRaw || env?.AUTOAPPLY_PILOT_DIR).trim())
    : defaultPilotDir;
  const resolvedProfileDir = (profileDirRaw || env?.AUTOAPPLY_PROFILE_DIR || '').trim()
    ? resolve((profileDirRaw || env?.AUTOAPPLY_PROFILE_DIR).trim())
    : defaultProfileDir;

  return {
    help,
    resumePath: effectiveResumeRaw,
    execute: executeFlag,
    sites: uniqueSites,
    perSiteLimit,
    limit,
    directOnly,
    directOnlyExplicit: directOnlyFlag !== null,
    maxAgeHours,
    maxAgeHoursExplicit: maxAgeHoursRaw !== '',
    requireExactTimestamp,
    requireExactTimestampExplicit: requireExactTimestampFlag !== null,
    query: query.trim() || null,
    location: location.trim() || null,
    lowMemory,
    attachMode,
    attach,
    cdpUrl: (cdpUrl || env?.AUTOAPPLY_CDP_URL || DEFAULT_CDP_URL).trim(),
    pilotDir: resolvedPilotDir,
    ledgerPath: resolve(resolvedPilotDir, 'pilot-ledger.json'),
    profileDir: resolvedProfileDir,
    profileImportPath: profileImportPath.trim() ? resolve(profileImportPath.trim()) : null,
    name: name.trim() || null,
    email: email.trim() || null,
    port: parsedPort,
    openBrowser,
    skipOnboarding,
    fastReconcile,
    persistentCdp,
    stopCdpRelay,
    enableAts,
    allowAccountCreation,
    exportPasswordsCsv,
    atsMode,
    simplifyMode,
    targetsFile,
    rootDir: resolve(rootDir),
  };
}

export function runPreflightChecks({
  resumePath,
  nodeVersion = process.versions.node,
  resolvePlaywright = () => import.meta.resolve('playwright'),
} = {}) {
  const major = Number.parseInt(String(nodeVersion ?? '').split('.')[0], 10);
  if (!Number.isInteger(major) || major < 26) {
    throw new Error(
      `Node.js >= 26 is required (found v${nodeVersion}). `
      + 'Install Node 26+: macOS `brew install node` or `nvm install 26`; '
      + 'Windows `winget install OpenJS.NodeJS` or a checksum-verified portable Node 26 zip.',
    );
  }

  try {
    const resolvedPw = resolvePlaywright();
    if (!resolvedPw) {
      throw new Error('Playwright module not found');
    }
  } catch {
    throw new Error(
      'Playwright is not installed in autoapply/. Run:\n  cd autoapply && npm ci',
    );
  }

  if (typeof resumePath !== 'string' || !resumePath.trim()) {
    throw new Error('Missing required --resume <path-to-resume.pdf>.');
  }
  const resolvedResumePath = resolve(resumePath.trim());
  if (!existsSync(resolvedResumePath)) {
    throw new Error(`Resume PDF not found: ${resolvedResumePath}`);
  }
  let stat;
  try {
    stat = statSync(resolvedResumePath);
  } catch {
    throw new Error(`Unable to stat resume file: ${resolvedResumePath}`);
  }
  if (!stat.isFile() || !/\.pdf$/i.test(resolvedResumePath)) {
    throw new Error(`Resume must be a local .pdf file: ${resolvedResumePath}`);
  }
  const bytes = readFileSync(resolvedResumePath);
  if (bytes.length < 5 || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error(`Invalid PDF file (missing %PDF- header): ${resolvedResumePath}`);
  }
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');

  return {
    ok: true,
    nodeVersion: String(nodeVersion),
    resumePath: resolvedResumePath,
    resumeSha256,
    resumeBytes: bytes.length,
  };
}

function defaultProbePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

export function acquireExecutorLock(
  pilotDir,
  { pid = process.pid, ledgerPath = null, probePid = defaultProbePid } = {},
) {
  const resolvedDir = resolve(pilotDir);
  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const lockPath = resolve(resolvedDir, 'executor.lock');
  const payload = {
    pid,
    started_at: new Date().toISOString(),
    ledger_path: ledgerPath ? resolve(ledgerPath) : resolve(resolvedDir, 'pilot-ledger.json'),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return { lockPath, pid, startedAt: payload.started_at };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let existing = null;
      try {
        existing = JSON.parse(readFileSync(lockPath, 'utf8'));
      } catch {
        existing = null;
      }
      const existingPid = Number(existing?.pid);
      if (Number.isInteger(existingPid) && existingPid > 0 && probePid(existingPid)) {
        throw new Error(
          `Another AutoApply executor is already running (PID ${existingPid}) for ${resolvedDir}. `
          + 'Wait for it to finish or stop it before starting a new run.',
        );
      }
      // Stale lock from a crashed process — safely reclaim.
      try {
        unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') throw unlinkErr;
      }
    }
  }
  throw new Error(`Unable to acquire executor lock at ${lockPath}`);
}

export function releaseExecutorLock(lock) {
  if (!lock?.lockPath) return false;
  try {
    const existing = JSON.parse(readFileSync(lock.lockPath, 'utf8'));
    if (existing?.pid !== lock.pid) return false;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
  }
  try {
    unlinkSync(lock.lockPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function findExistingPilotLedgerHint(pilotDir, rootDir) {
  const defaultPilotDir = resolve(rootDir, 'private', 'pilot');
  if (resolve(pilotDir) !== defaultPilotDir) return null;
  const privateDir = resolve(rootDir, 'private');
  if (!existsSync(privateDir)) return null;
  try {
    const entries = readdirSync(privateDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('pilot-')) continue;
      const candidateLedger = join(privateDir, entry.name, 'pilot-ledger.json');
      if (existsSync(candidateLedger)) {
        return candidateLedger;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function ensureActiveBatchForExecute(ledgerPath, { sites = DEFAULT_APPLY_SITES, perSiteLimit = 5 } = {}) {
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  const active = ledger.playwright_batch;
  const attempts = Array.isArray(ledger.playwright_attempts) ? ledger.playwright_attempts : [];
  const effectiveSites = sites.filter((s) => s !== 'hiringcafe');
  const checkSites = effectiveSites.length > 0 ? effectiveSites : ['naukri', 'hirist', 'cutshort'];

  let needsAdvance = !active || typeof active.id !== 'string' || !active.limits;
  if (!needsAdvance) {
    for (const site of checkSites) {
      const limit = active.limits?.[site];
      const deferred = Array.isArray(active.deferred) && active.deferred.includes(site);
      const used = attempts.filter((a) => a && a.batch_id === active.id && a.site === site).length;
      if (deferred || !Number.isInteger(limit) || limit < 1 || used >= limit) {
        needsAdvance = true;
        break;
      }
    }
  }

  if (!needsAdvance) {
    return { advanced: false, batch: active };
  }

  const limits = { ...(active?.limits ?? {}) };
  for (const site of checkSites) {
    limits[site] = Math.max(1, Math.min(25, perSiteLimit));
  }
  const existingDeferred = Array.isArray(active?.deferred) ? active.deferred : ['instahyre'];
  const deferred = existingDeferred.filter((site) => !checkSites.includes(site));
  const batch = advancePilotBatch(ledgerPath, {
    id: `apply-${Date.now()}-${randomUUID().slice(0, 6)}`,
    limits,
    deferred,
    authorization: 'one_command_cli_execute',
  });
  return { advanced: true, batch };
}

export function stageResumeAndEnsureLedger({
  pilotDir,
  ledgerPath,
  resumePath,
  resumeSha256 = null,
  profileImportPath = null,
  name = null,
  email = null,
  cliFilters = null,
  sites = DEFAULT_APPLY_SITES,
  perSiteLimit = 5,
  execute = false,
  rootDir = AUTOAPPLY_ROOT,
} = {}) {
  const resolvedPilotDir = resolve(pilotDir);
  const resolvedLedgerPath = ledgerPath ? resolve(ledgerPath) : resolve(resolvedPilotDir, 'pilot-ledger.json');
  const resolvedResume = resolve(resumePath);
  const pdfBytes = readFileSync(resolvedResume);
  if (pdfBytes.length < 5 || !pdfBytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error(`Invalid PDF file (missing %PDF- header): ${resolvedResume}`);
  }
  const sha256 = resumeSha256 || createHash('sha256').update(pdfBytes).digest('hex');

  mkdirSync(resolvedPilotDir, { recursive: true, mode: 0o700 });
  const resumesDir = resolve(resolvedPilotDir, 'resumes');
  mkdirSync(resumesDir, { recursive: true, mode: 0o700 });
  const stagedResumePath = resolve(resumesDir, `resume-${sha256.slice(0, 8)}.pdf`);
  if (!existsSync(stagedResumePath)) {
    const tmpResume = `${stagedResumePath}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = openSync(tmpResume, 'wx', 0o600);
      writeFileSync(fd, pdfBytes);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmpResume, stagedResumePath);
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (existsSync(tmpResume)) unlinkSync(tmpResume);
    }
  }

  let created = false;
  let existingLedgerHint = null;
  if (!existsSync(resolvedLedgerPath)) {
    created = true;
    existingLedgerHint = findExistingPilotLedgerHint(resolvedPilotDir, rootDir);
    const defaultFilters = {
      excluded_companies: [],
      excluded_title_keywords: [],
      min_salary_lpa: null,
      direct_only: cliFilters?.direct_only ?? true,
      max_age_hours: cliFilters?.max_age_hours !== undefined ? cliFilters.max_age_hours : 24,
      require_exact_timestamp: cliFilters?.require_exact_timestamp ?? true,
    };
    writeAtomicPrivateJson(resolvedLedgerPath, {
      candidate: '',
      email: '',
      candidate_facts: {},
      job_filters: defaultFilters,
      sites: {},
      playwright_attempts: [],
      reconciliations: [],
      saved_form_answers: [],
      openrouter_fact_map_cache: [],
      selector_drift: [],
      assisted_ats_queue: [],
      created_at: new Date().toISOString(),
    });
  }

  if (profileImportPath) {
    const rawSnapshot = JSON.parse(readFileSync(resolve(profileImportPath), 'utf8'));
    importPreferencesSnapshot(resolvedLedgerPath, rawSnapshot);
  }

  const prefUpdate = {};
  if (typeof name === 'string' && name.trim()) prefUpdate.candidate = name.trim();
  if (typeof email === 'string' && email.trim()) prefUpdate.email = email.trim();
  if (cliFilters && Object.keys(cliFilters).length > 0) {
    prefUpdate.jobFilters = cliFilters;
  }
  if (Object.keys(prefUpdate).length > 0) {
    updateCandidatePreferences(resolvedLedgerPath, prefUpdate);
  }

  let batchResult = { advanced: false, batch: null };
  if (execute === true) {
    batchResult = ensureActiveBatchForExecute(resolvedLedgerPath, { sites, perSiteLimit });
  }

  const finalLedger = JSON.parse(readFileSync(resolvedLedgerPath, 'utf8'));
  const readiness = computePortalReadiness(finalLedger, sites);
  const needsProfileSetup = !String(finalLedger.candidate ?? '').trim() || !String(finalLedger.email ?? '').trim();
  const needsOnboarding = !readiness.onboarding_completed && !readiness.is_ready_for_run;

  return {
    ledgerPath: resolvedLedgerPath,
    stagedResumePath,
    resumeSha256: sha256,
    created,
    needsProfileSetup,
    needsOnboarding,
    readiness,
    existingLedgerHint,
    activeBatch: batchResult.batch ?? finalLedger.playwright_batch ?? null,
    batchAdvanced: batchResult.advanced,
  };
}

export function openLoopbackInBrowser(
  rawUrl,
  { platform = process.platform, spawnFn = spawn } = {},
) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new Error(`Invalid loopback URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing to open non-loopback URL: "${rawUrl}"`);
  }
  const safeUrl = parsed.toString();
  let child;
  if (platform === 'darwin') {
    child = spawnFn('open', [safeUrl], { detached: true, stdio: 'ignore' });
  } else if (platform === 'win32') {
    child = spawnFn('cmd', ['/c', 'start', '', safeUrl], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    child = spawnFn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore' });
  }
  child?.on?.('error', () => {});
  child?.unref?.();
  return { opened: true, url: safeUrl, platform };
}

async function isChrome136Cdp404Response(resp) {
  if (resp?.status !== 404) return false;
  const headers = resp.headers;
  const getHeader = name => (typeof headers?.get === 'function' ? headers.get(name) : null);
  if (getHeader('server') || getHeader('x-powered-by')) return false;
  const contentType = getHeader('content-type');
  if (contentType && !contentType.toLowerCase().includes('text/html')) return false;
  const contentLength = getHeader('content-length');
  if (contentLength !== null && contentLength !== undefined && contentLength !== '' && Number(contentLength) !== 0) {
    return false;
  }
  const body = typeof resp.text === 'function' ? await resp.text().catch(() => '') : '';
  return body.trim().length === 0;
}

export async function probeLoopbackCdpUrl(
  cdpUrl = DEFAULT_CDP_URL,
  { fetchFn = fetch, timeoutMs = 800 } = {},
) {
  let preferredPort = 9222;
  try {
    const parsed = new URL(cdpUrl);
    if (parsed.port) preferredPort = Number(parsed.port);
  } catch {
    // Keep default 9222.
  }
  const ports = [...new Set([preferredPort, 9222, 9228])];
  let fallbackWsUrl = null;
  for (const port of ports) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchFn(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal });
      if (resp?.ok) {
        const data = await resp.json().catch(() => null);
        if (typeof data?.webSocketDebuggerUrl === 'string' && data.webSocketDebuggerUrl.startsWith('ws://')) {
          return data.webSocketDebuggerUrl;
        }
      } else if (!fallbackWsUrl && await isChrome136Cdp404Response(resp)) {
        // Chrome 136+ native remote debugging (chrome://inspect/#remote-debugging)
        // serves ws://127.0.0.1:<port>/devtools/browser directly and returns 404 on /json/version.
        fallbackWsUrl = `ws://127.0.0.1:${port}/devtools/browser`;
      }
    } catch {
      // Port not listening.
    } finally {
      clearTimeout(timer);
    }
  }
  return fallbackWsUrl;
}

function formatReadinessSummary(readiness, sites = DEFAULT_APPLY_SITES) {
  const labels = {
    naukri: 'Naukri',
    cutshort: 'Cutshort',
    hirist: 'Hirist',
    instahyre: 'Instahyre',
    ats: 'ATS',
  };
  const portals = readiness?.portals ?? {};
  const ordered = [...new Set([...sites.filter((s) => portals[s]), ...Object.keys(portals)])];
  const parts = ordered.map((site) => `${labels[site] || site} ${portals[site]?.score_pct ?? 0}%`);
  return `Readiness: ${parts.join(' | ')}`;
}

function summarizeRunForTerminal(result) {
  const portals = {};
  for (const [site, info] of Object.entries(result?.portal_statuses ?? {})) {
    portals[site] = {
      status: info?.status ?? 'unknown',
      processed: info?.processed ?? 0,
      submitted: info?.submitted ?? 0,
      unconfirmed: info?.unconfirmed ?? 0,
      blocked: info?.blocked ?? 0,
    };
  }
  return {
    status: result?.status ?? 'unknown',
    execute: Boolean(result?.execute),
    jobs_discovered: result?.jobs_discovered ?? 0,
    jobs_processed: result?.jobs_processed ?? 0,
    jobs_submitted: result?.jobs_submitted ?? 0,
    jobs_ready: result?.jobs_ready ?? 0,
    jobs_unconfirmed: result?.jobs_unconfirmed ?? 0,
    jobs_blocked: result?.jobs_blocked ?? 0,
    portals,
  };
}

export async function runOneCommandApply(options, deps = {}) {
  const log = deps.log ?? ((line) => process.stdout.write(`${line}\n`));
  const logErr = deps.logErr ?? ((line) => process.stderr.write(`${line}\n`));

  if (options.stopCdpRelay) {
    const stopRelayFn = deps.stopPersistentCdpRelayFn
      ?? (await import('./cdp_relay.mjs')).stopPersistentCdpRelay;
    const res = await stopRelayFn({ pilotDir: options.pilotDir });
    if (res.stopped) {
      log(`Stopped persistent Chrome CDP relay (pid ${res.pid})`);
    } else {
      log('No active persistent Chrome CDP relay found.');
    }
    return { stopped: res.stopped, pid: res.pid, exitCode: 0 };
  }

  if (options.exportPasswordsCsv) {
    const createVaultFn = deps.createCredentialVaultFn
      ?? (await import('./credential_vault.mjs')).createCredentialVault;
    const vault = createVaultFn({ pilotDir: options.pilotDir });
    const res = await vault.exportChromeCsv(options.exportPasswordsCsv);
    log(`Exported ${res?.count ?? 0} credential(s) to ${options.exportPasswordsCsv} (0600).`);
    log('Import at chrome://password-manager/settings and delete the CSV immediately after importing.');
    return { exported: true, path: options.exportPasswordsCsv, count: res?.count ?? 0, exitCode: 0 };
  }

  const preflight = runPreflightChecks({
    resumePath: options.resumePath,
    nodeVersion: deps.nodeVersion ?? process.versions.node,
    resolvePlaywright: deps.resolvePlaywright,
  });

  const lock = acquireExecutorLock(options.pilotDir, {
    pid: deps.pid ?? process.pid,
    ledgerPath: options.ledgerPath,
    probePid: deps.probePid,
  });

  let dashboard = null;
  let session = null;
  let unsubscribeControl = null;
  let closed = false;
  let exitResolver = null;
  const shutdownController = new AbortController();

  const cleanupSignalHandlers = [];
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    shutdownController.abort();
    for (const off of cleanupSignalHandlers) off();
    try {
      unsubscribeControl?.();
    } catch {}
    if (session) {
      await session.close().catch(() => null);
      session = null;
    }
    if (dashboard) {
      await dashboard.close().catch(() => null);
      dashboard = null;
    }
    releaseExecutorLock(lock);
    exitResolver?.();
  };

  try {
    const cliFilters = {};
    if (options.directOnlyExplicit) cliFilters.direct_only = options.directOnly;
    if (options.maxAgeHoursExplicit) cliFilters.max_age_hours = options.maxAgeHours;
    if (options.requireExactTimestampExplicit) cliFilters.require_exact_timestamp = options.requireExactTimestamp;

    const staged = stageResumeAndEnsureLedger({
      pilotDir: options.pilotDir,
      ledgerPath: options.ledgerPath,
      resumePath: preflight.resumePath,
      resumeSha256: preflight.resumeSha256,
      profileImportPath: options.profileImportPath,
      name: options.name,
      email: options.email,
      cliFilters: Object.keys(cliFilters).length > 0 ? cliFilters : null,
      sites: options.sites,
      perSiteLimit: options.perSiteLimit,
      execute: options.execute,
      rootDir: options.rootDir ?? AUTOAPPLY_ROOT,
    });

    const lowMemoryMode = resolveLowMemoryMode({ lowMemory: options.lowMemory });
    const detectedBrowser = browserOptions({ headless: false, lowMemory: lowMemoryMode.enabled });

    const startDashFn = deps.startDashboardServerFn ?? startDashboardServer;
    dashboard = await startDashFn({
      pilotDir: options.pilotDir,
      ledgerPath: staged.ledgerPath,
      host: '127.0.0.1',
      port: options.port ?? 4317,
      fallbackToEphemeralPort: true,
    });

    const registerSignal = (sig) => {
      const handler = () => {
        log(`\nReceived ${sig} — shutting down AutoApply cleanly...`);
        shutdown();
      };
      process.once(sig, handler);
      cleanupSignalHandlers.push(() => process.removeListener(sig, handler));
    };
    if (deps.registerSignals !== false) {
      registerSignal('SIGINT');
      registerSignal('SIGTERM');
      if (process.platform === 'win32') registerSignal('SIGBREAK');
    }

    log(`AutoApply Dashboard: ${dashboard.url}`);
    log(
      `Mode: ${options.execute ? 'LIVE AUTHORIZED (--execute)' : 'DRY-RUN PREFLIGHT (default)'} | `
      + `Sites: ${options.sites.join(', ')} | `
      + `Direct-only: ${options.directOnly} | `
      + `Max age: ${options.maxAgeHours == null ? 'off' : `${options.maxAgeHours}h`}`,
    );
    log(
      `Browser: ${detectedBrowser.executablePath || detectedBrowser.channel || 'Playwright Chromium'} (sandbox: on) | `
      + `Low Memory Mode: ${lowMemoryMode.enabled ? `ON (${lowMemoryMode.reason}, ${lowMemoryMode.totalRamGb} GiB total / ${lowMemoryMode.freeRamGb} GiB avail)` : `OFF (${lowMemoryMode.totalRamGb} GiB total / ${lowMemoryMode.freeRamGb} GiB avail)`}`,
    );
    log(`Resume staged: sha256:${staged.resumeSha256.slice(0, 12)} (${preflight.resumeBytes} bytes)`);
    if (staged.existingLedgerHint) {
      log(
        `Note: Existing historical ledger detected at ${staged.existingLedgerHint}. `
        + `Pass --pilot-dir "${dirname(staged.existingLedgerHint)}" to reuse it.`,
      );
    }

    if (options.openBrowser !== false) {
      const openFn = deps.openBrowserFn ?? openLoopbackInBrowser;
      try {
        openFn(dashboard.url);
      } catch {
        // Non-fatal: dashboard URL is already printed above.
      }
    }

    // Readiness-gated first-run onboarding wait:
    // Wait when onboarding has not been completed AND the ledger is not ready for the target portals
    // (unless --skip-onboarding was explicitly passed).
    let currentReadiness = staged.readiness;
    if (
      !currentReadiness.onboarding_completed &&
      !currentReadiness.is_ready_for_run &&
      !options.skipOnboarding
    ) {
      dashboard.setRunStatus?.({
        active: false,
        phase: 'awaiting_onboarding',
        mode: options.execute ? 'execute' : 'dry_run',
        low_memory_mode: lowMemoryMode.enabled,
        readiness: currentReadiness,
      });
      const missingList = currentReadiness.missing_critical_all?.length
        ? currentReadiness.missing_critical_all.join(', ')
        : 'candidate, email';
      log(
        `First-run onboarding required — missing critical fields: ${missingList}. `
        + `Complete the 4-Step Onboarding Wizard at ${dashboard.url} and click "Confirm & Start" (or pass --skip-onboarding).`,
      );
      const pollMs = deps.profileWaitPollMs ?? 400;
      const maxWaitMs = deps.profileWaitTimeoutMs ?? 0;
      const startedWait = Date.now();
      while (!shutdownController.signal.aborted) {
        try {
          const current = JSON.parse(readFileSync(staged.ledgerPath, 'utf8'));
          const latestReadiness = computePortalReadiness(current, options.sites);
          const hasIdentity = Boolean(
            String(current.candidate ?? '').trim() && String(current.email ?? '').trim(),
          );
          if (hasIdentity && latestReadiness.onboarding_completed) {
            currentReadiness = latestReadiness;
            log('Onboarding confirmed in ledger. Continuing...');
            break;
          }
        } catch {
          // Retry on transient write.
        }
        if (maxWaitMs > 0 && Date.now() - startedWait >= maxWaitMs) {
          throw new Error('Timed out waiting for Onboarding Wizard confirmation in Dashboard.');
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      if (shutdownController.signal.aborted) {
        return { aborted: true, dashboardUrl: dashboard.url, ledgerPath: staged.ledgerPath };
      }
    }
    log(formatReadinessSummary(currentReadiness, options.sites));

    // Dynamic imports of Playwright-backed modules happen ONLY after preflight succeeds.
    const effectiveAttachMode = options.attachMode
      ?? (options.attach === true ? 'strict' : options.attach === false ? 'none' : 'auto');
    const openSessionFn = deps.openSessionFn ?? (async () => {
      if (effectiveAttachMode !== 'none') {
        const probeCdpFn = deps.probeLoopbackCdpUrlFn ?? probeLoopbackCdpUrl;
        const discoveredWs = await probeCdpFn(options.cdpUrl);
        if (discoveredWs || effectiveAttachMode === 'strict') {
          let targetWs = discoveredWs || options.cdpUrl;
          const openBridgeFn = deps.openApprovedCdpBridgeFn
            ?? (await import('./cdp_bridge.mjs')).openApprovedCdpBridge;
          const connectOverCdpFn = deps.connectOverCdpFn
            ?? (async (wsEndpoint, connectOpts) => {
              const { chromium } = await import('./browser_runtime.mjs');
              return chromium.connectOverCDP(wsEndpoint, connectOpts);
            });
          let bridge = null;
          try {
            if (
              options.persistentCdp !== false &&
              (!deps.openApprovedCdpBridgeFn || deps.ensurePersistentCdpRelayFn)
            ) {
              const targetPort = (() => {
                try {
                  return new URL(targetWs).port;
                } catch {
                  return '';
                }
              })();
              if (targetPort !== '9228') {
                const cdpRelayMod = (!deps.probePersistentCdpRelayFn || !deps.ensurePersistentCdpRelayFn)
                  ? await import('./cdp_relay.mjs')
                  : null;
                const probeRelayFn = deps.probePersistentCdpRelayFn ?? cdpRelayMod.probePersistentCdpRelay;
                const ensureRelayFn = deps.ensurePersistentCdpRelayFn ?? cdpRelayMod.ensurePersistentCdpRelay;
                const runningRelay = await probeRelayFn(9228);
                if (runningRelay?.wsEndpoint) {
                  targetWs = runningRelay.wsEndpoint;
                  log('Reusing persistent Chrome CDP session (no Allow prompt needed)');
                } else {
                  const relay = await ensureRelayFn({
                    upstreamUrl: targetWs,
                    relayPort: 9228,
                    pilotDir: options.pilotDir,
                  });
                  targetWs = relay.wsEndpoint;
                  log(
                    relay.reused
                      ? 'Reusing persistent Chrome CDP session (no Allow prompt needed)'
                      : 'Started persistent Chrome CDP relay on 127.0.0.1:9228 (future runs reuse this Allow approval)',
                  );
                }
              }
            }
            bridge = await openBridgeFn(targetWs, {
              timeoutMs: 180000,
            });
            const browser = await connectOverCdpFn(bridge.wsEndpoint, {
              timeout: 60000,
              noDefaults: true,
            });
            bridge.markHandshakeComplete?.();
            const context = browser.contexts()[0];
            if (!context) throw new Error('Existing Chrome context unavailable');
            log(`Attached to existing Chrome window (${targetWs})`);
            return {
              context,
              mode: 'user_approved_existing_chrome',
              lowMemoryMode,
              close: async () => {
                await browser.close().catch(() => null);
                await bridge.close();
              },
            };
          } catch (err) {
            if (bridge) await bridge.close().catch(() => null);
            if (effectiveAttachMode === 'strict') throw err;
            log(
              'No existing Chrome CDP detected on 9222/9228 — enable chrome://inspect/#remote-debugging to reuse your logged-in Chrome window; falling back to managed persistent profile.',
            );
          }
        } else {
          log(
            'No existing Chrome CDP detected on 9222/9228 — enable chrome://inspect/#remote-debugging to reuse your logged-in Chrome window; falling back to managed persistent profile.',
          );
        }
      }
      const openManagedFn = deps.openManagedSessionFn
        ?? (await import('./session_browser.mjs')).openSession;
      return openManagedFn({
        profileDir: options.profileDir,
        rootDir: options.rootDir ?? AUTOAPPLY_ROOT,
        headless: false,
        lowMemory: lowMemoryMode.enabled,
      });
    });

    session = await openSessionFn();
    const context = session.context;
    context.setDefaultTimeout?.(15000);

    const runBatchFn = deps.runAutonomousBatchFn ?? (await import('./autonomous_pilot.mjs')).runAutonomousBatch;
    const autoReconcileFn = deps.autoReconcileFn ?? (await import('./pilot_adapters/_shared.mjs')).autoReconcileUnconfirmedAttempt;
    const capturesDir = resolve(options.pilotDir, 'playwright-pages');
    mkdirSync(capturesDir, { recursive: true, mode: 0o700 });
    const capture = deps.captureFn ?? (async (page, stage) => ({
      stage,
      url: (() => {
        try {
          const u = new URL(page.url());
          return `${u.origin}${u.pathname}`;
        } catch {
          return '[unavailable]';
        }
      })(),
      captured_at: new Date().toISOString(),
    }));

    const initialLedger = JSON.parse(readFileSync(staged.ledgerPath, 'utf8'));
    const rateGovernor = new PortalRateGovernor({
      profile: initialLedger?.rate_profile || 'balanced',
    });
    if (initialLedger?.portal_rate_state && typeof rateGovernor.hydrateLearnedState === 'function') {
      rateGovernor.hydrateLearnedState(initialLedger.portal_rate_state);
    }

    const persistRateTelemetry = () => {
      try {
        if (typeof rateGovernor.exportLearnedState === 'function') {
          for (const [site, state] of Object.entries(rateGovernor.exportLearnedState())) {
            updatePortalRateState(staged.ledgerPath, site, state);
          }
        }
      } catch {}
    };

    const handoverTimeoutMs = deps.handoverTimeoutMs ?? 300000;
    const requestHandover = async (payload = {}) => {
      if (payload.kind === 'captcha' && options.pauseOnCaptcha !== true) {
        const jobUrl = payload.jobUrl || payload.observedUrl || null;
        if (jobUrl) {
          try {
            upsertAssistedAtsQueueItems(staged.ledgerPath, [{
              key: `${payload.site || 'portal'}:captcha:${createHash('sha256').update(jobUrl).digest('hex').slice(0, 12)}`,
              source: payload.site || 'portal',
              ats: payload.site || 'portal',
              title: payload.title || payload.reason || 'CAPTCHA-gated application',
              apply_url: jobUrl,
              reason: 'captcha_skipped',
              status: 'manual_apply_recommended',
            }]);
            dashboard.broadcast?.('state_changed', { reason: 'captcha_skipped', site: payload.site || 'portal' });
          } catch {}
        }
        log(
          `[Skipped CAPTCHA] ${payload.site || 'portal'}${jobUrl ? ` (${jobUrl})` : ''} — queued for manual review; continuing with other applications`,
        );
        return { op: 'answer', abort: true, reason: 'captcha_skipped' };
      }
      const handover = dashboard.handoverStore.create(payload);
      dashboard.broadcast?.('handover_created', { token: handover.token, handover });
      dashboard.broadcast?.('state_changed', { reason: 'handover_created', token: handover.token });
      log(
        `[Assistance Needed] ${payload.kind || 'action'} on ${payload.site || 'portal'} — resolve at ${dashboard.url}`,
      );
      const outcome = await dashboard.handoverStore.wait(
        handover.token,
        handoverTimeoutMs,
        shutdownController.signal,
      );
      if (outcome?.resolved && outcome.reply) {
        return outcome.reply;
      }
      return { op: 'answer', abort: true, reason: outcome?.cancelled ? 'shutdown' : 'handover_timeout' };
    };

    const onAuthRequired = async ({ site, feedUrl }) => {
      dashboard.setRunStatus?.({
        active: true,
        phase: 'awaiting_login',
        mode: options.execute ? 'execute' : 'dry_run',
        site,
        low_memory_mode: lowMemoryMode.enabled,
      });
      const reply = await requestHandover({
        kind: 'login',
        site,
        jobUrl: feedUrl,
        reason: 'portal_login_required',
        message: `Please sign in to ${site} in the managed Chrome window, then click Resume.`,
      });
      return { resume: Boolean(reply && !reply.abort) };
    };

    let runInFlight = false;
    let benchmarkSeq = 0;

    const executeBatchRun = async ({
      execute: runExecute,
      sites: runSites = options.sites,
      perSiteLimit: runPerSiteLimit = options.perSiteLimit,
      limit: runLimit = options.limit,
      enableAts: runEnableAts = options.enableAts,
    }) => {
      if (runInFlight) {
        log('A batch run is already in progress; ignoring overlapping trigger.');
        return null;
      }
      runInFlight = true;
      const benchmark = new PilotBenchmark();
      try {
        if (runExecute === true) {
          ensureActiveBatchForExecute(staged.ledgerPath, {
            sites: runSites,
            perSiteLimit: runPerSiteLimit,
          });
        }
        dashboard.setRunStatus?.({
          active: true,
          phase: 'running',
          mode: runExecute ? 'execute' : 'dry_run',
          sites: runSites,
          low_memory_mode: lowMemoryMode.enabled,
        });
        const activeLedger = JSON.parse(readFileSync(staged.ledgerPath, 'utf8'));
        const result = await runBatchFn({
          context,
          ledgerPath: staged.ledgerPath,
          capture,
          benchmark,
          requestHandover,
          rateGovernor,
          onAuthRequired,
          command: {
            execute: Boolean(runExecute),
            sites: runSites,
            perSiteLimit: runPerSiteLimit,
            limit: runLimit,
            batchId: activeLedger?.playwright_batch?.id,
            resumePath: staged.stagedResumePath,
            resumeSha256: staged.resumeSha256,
            directOnly: options.directOnly,
            maxAgeHours: options.maxAgeHours,
            requireExactTimestamp: options.requireExactTimestamp,
            query: options.query,
            location: options.location,
            lowMemory: lowMemoryMode.enabled,
            fastReconcile: options.fastReconcile,
            enableAts: Boolean(runEnableAts),
            allowAccountCreation: Boolean(options.allowAccountCreation),
            atsMode: options.atsMode ?? 'draft',
            simplifyMode: options.simplifyMode ?? 'auto',
            targetsFile: options.targetsFile ?? null,
          },
        });
        persistRateTelemetry();
        benchmarkSeq += 1;
        const benchFile = resolve(
          options.pilotDir,
          `benchmark-autonomous-${String(benchmarkSeq).padStart(4, '0')}-${Date.now()}.json`,
        );
        writeAtomicPrivateJson(benchFile, benchmark.report());
        const summary = summarizeRunForTerminal(result);
        dashboard.setRunStatus?.({
          active: false,
          phase: 'idle',
          mode: runExecute ? 'execute' : 'dry_run',
          sites: runSites,
          low_memory_mode: lowMemoryMode.enabled,
          simplify_detected: Boolean(result?.simplify_detected),
          simplify_assisted_count: Number(result?.simplify_assisted_count ?? 0),
          portals: summary.portals,
          last_summary: summary,
        });
        dashboard.broadcast?.('state_changed', { reason: 'batch_complete', status: summary.status });
        log(`Batch summary: ${JSON.stringify(summary)}`);
        return result;
      } catch (err) {
        const safeErr = redactSafeText(err?.message || err);
        dashboard.setRunStatus?.({
          active: false,
          phase: 'error',
          mode: runExecute ? 'execute' : 'dry_run',
          low_memory_mode: lowMemoryMode.enabled,
          error: safeErr,
        });
        logErr(`Batch error: ${safeErr}`);
        throw err;
      } finally {
        runInFlight = false;
      }
    };

    if (typeof dashboard.onControl === 'function') {
      unsubscribeControl = dashboard.onControl(async (control) => {
        try {
          const action = control?.action;
          const payload = control?.payload ?? {};
          if (action === 'pause_portal' && payload.site) {
            rateGovernor.pausePortal(payload.site, payload.reason || 'dashboard_manual');
            persistRateTelemetry();
            dashboard.broadcast?.('rate_updated', { portals: rateGovernor.snapshot() });
          } else if (action === 'resume_portal' && payload.site) {
            rateGovernor.resumePortal(payload.site);
            persistRateTelemetry();
            dashboard.broadcast?.('rate_updated', { portals: rateGovernor.snapshot() });
          } else if (action === 'dry_run') {
            await executeBatchRun({
              execute: false,
              sites: Array.isArray(payload.sites) && payload.sites.length ? payload.sites : options.sites,
              perSiteLimit: Number.isInteger(payload.perSiteLimit) ? payload.perSiteLimit : options.perSiteLimit,
              limit: Number.isInteger(payload.limit) ? payload.limit : options.limit,
            });
          } else if (action === 'run_batch') {
            await executeBatchRun({
              execute: true,
              sites: Array.isArray(payload.sites) && payload.sites.length ? payload.sites : options.sites,
              perSiteLimit: Number.isInteger(payload.perSiteLimit) ? payload.perSiteLimit : options.perSiteLimit,
              limit: Number.isInteger(payload.limit) ? payload.limit : options.limit,
            });
          } else if (action === 'discover_hiringcafe' || action === 'discover_openingsfirst') {
            const targetSite = action === 'discover_openingsfirst' ? 'openingsfirst' : 'hiringcafe';
            await executeBatchRun({
              execute: false,
              enableAts: true,
              sites: [targetSite],
              perSiteLimit: Number.isInteger(payload.perSiteLimit) ? payload.perSiteLimit : options.perSiteLimit,
              limit: Number.isInteger(payload.limit) ? payload.limit : options.perSiteLimit,
            });
          } else if (action === 'auto_reconcile' && payload.attemptId && payload.site && payload.jobUrl) {
            if (runInFlight) {
              throw new Error('Cannot auto_reconcile while a batch run is in progress');
            }
            const existingPages = context.pages?.() ?? [];
            await autoReconcileFn({
              context,
              page: existingPages[0] ?? null,
              ledgerPath: staged.ledgerPath,
              attemptId: payload.attemptId,
              site: payload.site,
              jobUrl: payload.jobUrl,
            });
            dashboard.broadcast?.('state_changed', { reason: 'attempt_reconciled', attempt_id: payload.attemptId });
          }
        } catch (ctrlErr) {
          logErr(`Dashboard control error (${control?.action}): ${redactSafeText(ctrlErr?.message)}`);
        }
      });
    }

    let initialResult = null;
    if (options.waitOnly !== true) {
      initialResult = await executeBatchRun({
        execute: options.execute,
        sites: options.sites,
        perSiteLimit: options.perSiteLimit,
        limit: options.limit,
      });
    }

    if (deps.waitForExit !== false && !shutdownController.signal.aborted) {
      log(
        `Dashboard stays open at ${dashboard.url} — review results, adjust preferences, or click "Run Authorized Batch". Press Ctrl+C to quit.`,
      );
      await new Promise((resolveExit) => {
        exitResolver = resolveExit;
      });
    }

    return {
      result: initialResult,
      dashboardUrl: dashboard?.url ?? null,
      ledgerPath: staged.ledgerPath,
      stagedResumePath: staged.stagedResumePath,
      resumeSha256: staged.resumeSha256,
      lowMemoryMode,
      shutdown,
    };
  } catch (err) {
    await shutdown();
    throw err;
  } finally {
    if (deps.waitForExit !== false || deps.autoCloseOnReturn === true) {
      await shutdown();
    }
  }
}
