import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { openSession } from '../autoapply/session_browser.mjs';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { openApprovedCdpBridge } from '../autoapply/cdp_bridge.mjs';
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';
import { PortalRateGovernor } from '../autoapply/rate_governor.mjs';
import { isHostAllowedForSite, updatePortalRateState } from '../autoapply/pilot_guard.mjs';
import {
  acquireExecutorLock,
  readFlagValue,
  redactSafeText as redactErrorText,
  releaseExecutorLock,
} from '../autoapply/apply_launcher.mjs';
import { autoReconcileUnconfirmedAttempt } from '../autoapply/pilot_adapters/_shared.mjs';
import { extractForm } from '../vendor/career_ops/web/src/lib/apply/extract.ts';

export const DEFAULT_CDP_URL = 'ws://127.0.0.1:9222/devtools/browser';
export const DEFAULT_ALLOWED_HOSTS = [
  'cutshort.io',
  'www.cutshort.io',
  'hirist.com',
  'www.hirist.com',
  'hirist.tech',
  'www.hirist.tech',
  'naukri.com',
  'www.naukri.com',
  'instahyre.com',
  'www.instahyre.com',
];
export const ATS_ALLOWED_HOSTS = [
  'hiring.cafe',
  'www.hiring.cafe',
  'hiringcafe.com',
  'www.hiringcafe.com',
  'openingsfirst.com',
  'www.openingsfirst.com',
  'boards.greenhouse.io',
  'job-boards.greenhouse.io',
  'jobs.lever.co',
  'jobs.ashbyhq.com',
];

export { redactErrorText };

export function validateDashboardUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid --dashboard-url: "${trimmed}"`);
  }
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (parsed.protocol !== 'http:' || !loopbackHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error(`--dashboard-url must be a loopback http://127.0.0.1 or http://localhost URL; got "${trimmed}"`);
  }
  return parsed.origin;
}

const CAPTURE_MODES = new Set(['minimal', 'balanced', 'full']);
const PACE_PROFILES = new Set(['conservative', 'balanced', 'fast_test']);
export const ATS_SITES = new Set(['hiringcafe', 'openingsfirst', 'greenhouse', 'lever', 'ashby', 'workday']);

export function isPilotPortalUrl(url, { allowedHosts = [], enableAts = false } = {}) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    const hostSet = allowedHosts instanceof Set
      ? allowedHosts
      : new Set([...allowedHosts].map((h) => String(h).trim().toLowerCase()).filter(Boolean));
    if (hostSet.has(host)) return true;
    if (enableAts) {
      return host === 'myworkdayjobs.com'
        || host.endsWith('.myworkdayjobs.com')
        || host === 'myworkdaysite.com'
        || host.endsWith('.myworkdaysite.com');
    }
    return false;
  } catch {
    return false;
  }
}

export function redactForStdout(value) {
  if (Array.isArray(value)) {
    return value.map((item) => redactForStdout(item));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if ((key === 'filledFields' || key === 'filled_fields') && Array.isArray(val)) {
      out[key] = val.map((field) => {
        if (field && typeof field === 'object' && 'value_preview' in field) {
          return { ...redactForStdout(field), value_preview: '[redacted]' };
        }
        return redactForStdout(field);
      });
    } else {
      out[key] = redactForStdout(val);
    }
  }
  return out;
}

export function resolveEffectivePaceProfile({
  paceProfile = 'balanced',
  paceProfileExplicit = false,
  ledgerRateProfile = null,
} = {}) {
  return paceProfileExplicit ? paceProfile : (ledgerRateProfile || paceProfile);
}

export function validatePilotCommand(command, { enableAts = false, isAllowedPortal } = {}) {
  const checkPortal = (url) => {
    if (typeof isAllowedPortal === 'function' && !isAllowedPortal(url)) {
      throw new Error('URL not in allowed portals');
    }
  };
  const checkDirectHost = (url, site) => {
    if (command?.directOnly !== true || !url) return;
    const res = isHostAllowedForSite(url, site, { directOnly: true });
    if (!res.allowed) {
      throw new Error(`URL blocked by directOnly host policy (${res.reason || 'external_host_blocked'})`);
    }
  };
  const checkAtsSite = (site) => {
    const normalized = String(site ?? '').trim().toLowerCase();
    if (normalized && ATS_SITES.has(normalized) && enableAts !== true) {
      throw new Error('ATS / HiringCafe operations require --enable-ats');
    }
  };

  if (command?.op === 'run') {
    checkAtsSite(command.site);
    if (command.searchUrl) {
      checkPortal(command.searchUrl);
      checkDirectHost(command.searchUrl, command.site);
    }
    if (command.jobUrl) {
      checkPortal(command.jobUrl);
      checkDirectHost(command.jobUrl, command.site);
    }
  } else if (command?.op === 'discover') {
    checkAtsSite(command.site);
    if (command.searchUrl) {
      checkPortal(command.searchUrl);
      checkDirectHost(command.searchUrl, command.site);
    }
  } else if (command?.op === 'autonomous') {
    if (command.site) checkAtsSite(command.site);
    if (Array.isArray(command.sites)) {
      for (const site of command.sites) checkAtsSite(site);
    }
    if (command.searchUrl) {
      checkPortal(command.searchUrl);
      checkDirectHost(command.searchUrl, command.site);
    }
    if (command.searchUrls) {
      if (Array.isArray(command.searchUrls)) {
        for (const url of command.searchUrls) {
          if (url) {
            checkPortal(url);
            checkDirectHost(url, command.site);
          }
        }
      } else if (typeof command.searchUrls === 'object') {
        for (const [site, urlOrList] of Object.entries(command.searchUrls)) {
          checkAtsSite(site);
          if (Array.isArray(urlOrList)) {
            for (const url of urlOrList) {
              if (url) {
                checkPortal(url);
                checkDirectHost(url, site);
              }
            }
          } else if (urlOrList) {
            checkPortal(urlOrList);
            checkDirectHost(urlOrList, site);
          }
        }
      }
    }
  } else if (command?.op === 'reconcile_auto') {
    if (command.jobUrl) {
      checkPortal(command.jobUrl);
      checkDirectHost(command.jobUrl, command.site);
    }
  } else if (command?.op === 'discover_openingsfirst') {
    checkAtsSite('openingsfirst');
    if (command.searchUrl) {
      checkPortal(command.searchUrl);
      checkDirectHost(command.searchUrl, 'openingsfirst');
    }
  } else if (command?.op === 'inspect') {
    if (command.url) {
      checkPortal(command.url);
      if (command.site) checkDirectHost(command.url, command.site);
    }
  }
}

export function parsePilotArgs(argv = process.argv.slice(2), env = process.env) {
  let cliPilotDir = '';
  let cliLedgerPath = '';
  let cliProfileDir = '';
  let cliCdpUrl = '';
  let cliAllowedHosts = '';
  let cliDashboardUrl = '';
  let cliCaptureMode = '';
  let cliPaceProfile = '';
  let cliTrimTrackers = false;
  let cliEnableAts = false;
  let cliAllowAccountCreation = false;
  let cliAtsMode = '';
  let cliSimplifyMode = '';
  let cliTargetsFile = '';
  let attachExisting = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--attach-existing') {
      attachExisting = true;
    } else if (arg === '--trim-trackers') {
      cliTrimTrackers = true;
    } else if (arg === '--enable-ats') {
      cliEnableAts = true;
    } else if (arg === '--allow-account-creation') {
      cliAllowAccountCreation = true;
    } else if (arg === '--ats-mode' || arg.startsWith('--ats-mode=')) {
      const { value, consumed } = readFlagValue(argv, i, '--ats-mode');
      cliAtsMode = value;
      i += consumed;
    } else if (arg === '--simplify' || arg.startsWith('--simplify=')) {
      const { value, consumed } = readFlagValue(argv, i, '--simplify');
      cliSimplifyMode = value;
      i += consumed;
    } else if (arg === '--targets-file' || arg.startsWith('--targets-file=')) {
      const { value, consumed } = readFlagValue(argv, i, '--targets-file');
      cliTargetsFile = value;
      i += consumed;
    } else if (arg === '--pilot-dir' || arg.startsWith('--pilot-dir=')) {
      const { value, consumed } = readFlagValue(argv, i, '--pilot-dir');
      cliPilotDir = value;
      i += consumed;
    } else if (arg === '--ledger' || arg.startsWith('--ledger=')) {
      const { value, consumed } = readFlagValue(argv, i, '--ledger');
      cliLedgerPath = value;
      i += consumed;
    } else if (arg === '--profile-dir' || arg.startsWith('--profile-dir=')) {
      const { value, consumed } = readFlagValue(argv, i, '--profile-dir');
      cliProfileDir = value;
      i += consumed;
    } else if (arg === '--cdp-url' || arg.startsWith('--cdp-url=')) {
      const { value, consumed } = readFlagValue(argv, i, '--cdp-url');
      cliCdpUrl = value;
      i += consumed;
    } else if (arg === '--allowed-hosts' || arg.startsWith('--allowed-hosts=')) {
      const { value, consumed } = readFlagValue(argv, i, '--allowed-hosts');
      cliAllowedHosts = value;
      i += consumed;
    } else if (arg === '--dashboard-url' || arg.startsWith('--dashboard-url=')) {
      const { value, consumed } = readFlagValue(argv, i, '--dashboard-url');
      cliDashboardUrl = value;
      i += consumed;
    } else if (arg === '--capture-mode' || arg.startsWith('--capture-mode=')) {
      const { value, consumed } = readFlagValue(argv, i, '--capture-mode');
      cliCaptureMode = value;
      i += consumed;
    } else if (arg === '--pace-profile' || arg.startsWith('--pace-profile=')) {
      const { value, consumed } = readFlagValue(argv, i, '--pace-profile');
      cliPaceProfile = value;
      i += consumed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const rawPilotDir = (cliPilotDir || env.AUTOAPPLY_PILOT_DIR || '').trim();
  const rawLedgerPath = (cliLedgerPath || env.AUTOAPPLY_LEDGER_PATH || '').trim();
  const rawProfileDir = (cliProfileDir || env.AUTOAPPLY_PROFILE_DIR || '').trim();
  const cdpUrl = (cliCdpUrl || env.AUTOAPPLY_CDP_URL || DEFAULT_CDP_URL).trim();
  const rawAllowedHosts = (cliAllowedHosts || env.AUTOAPPLY_ALLOWED_HOSTS || DEFAULT_ALLOWED_HOSTS.join(',')).trim();
  const dashboardUrl = validateDashboardUrl(cliDashboardUrl || env.AUTOAPPLY_DASHBOARD_URL || '');
  const captureMode = (cliCaptureMode || env.AUTOAPPLY_CAPTURE_MODE || 'balanced').trim().toLowerCase();
  const paceProfileExplicit = Boolean((cliPaceProfile || env.AUTOAPPLY_PACE_PROFILE || '').trim());
  const paceProfile = (cliPaceProfile || env.AUTOAPPLY_PACE_PROFILE || 'balanced').trim().toLowerCase();
  const trimTrackers = cliTrimTrackers || /^(?:1|true)$/i.test(String(env.AUTOAPPLY_TRIM_TRACKERS ?? '').trim());

  if (!CAPTURE_MODES.has(captureMode)) {
    throw new Error(`Invalid --capture-mode "${captureMode}". Expected minimal, balanced, or full.`);
  }
  if (!PACE_PROFILES.has(paceProfile)) {
    throw new Error(`Invalid --pace-profile "${paceProfile}". Expected conservative, balanced, or fast_test.`);
  }

  if (!rawPilotDir && !rawLedgerPath) {
    throw new Error(
      'Missing required --pilot-dir (or AUTOAPPLY_PILOT_DIR) or --ledger (or AUTOAPPLY_LEDGER_PATH). '
      + 'Usage: node scripts/playwright_pilot.mjs --pilot-dir <path> [--profile-dir <path> | --attach-existing]'
    );
  }

  if (!attachExisting && !rawProfileDir) {
    throw new Error(
      'Missing required --profile-dir (or AUTOAPPLY_PROFILE_DIR) when --attach-existing is not set.'
    );
  }

  const ledgerPath = rawLedgerPath
    ? resolve(rawLedgerPath)
    : resolve(rawPilotDir, 'pilot-ledger.json');
  const pilotDir = rawPilotDir
    ? resolve(rawPilotDir)
    : dirname(ledgerPath);
  const capturesDir = resolve(pilotDir, 'playwright-pages');
  const profileDir = rawProfileDir ? resolve(rawProfileDir) : null;

  const enableAts = cliEnableAts || /^(?:1|true)$/i.test(String(env.AUTOAPPLY_ENABLE_ATS ?? '').trim());
  const allowAccountCreation = cliAllowAccountCreation;
  const atsMode = (cliAtsMode || env.AUTOAPPLY_ATS_MODE || 'draft').trim().toLowerCase();
  if (atsMode !== 'draft' && atsMode !== 'submit') {
    throw new Error(`Invalid --ats-mode "${atsMode}". Expected draft or submit.`);
  }
  const simplifyMode = (cliSimplifyMode || env.AUTOAPPLY_SIMPLIFY_MODE || 'auto').trim().toLowerCase();
  if (simplifyMode !== 'auto' && simplifyMode !== 'prefer' && simplifyMode !== 'off') {
    throw new Error(`Invalid --simplify "${simplifyMode}". Expected auto, prefer, or off.`);
  }
  const targetsFile = (cliTargetsFile || env.AUTOAPPLY_TARGETS_FILE || '').trim() || null;
  const hosts = rawAllowedHosts
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (enableAts) {
    for (const h of ATS_ALLOWED_HOSTS) {
      const lower = h.toLowerCase();
      if (!hosts.includes(lower)) hosts.push(lower);
    }
  }
  if (hosts.length === 0) {
    throw new Error('At least one host must be specified in --allowed-hosts.');
  }

  return {
    pilotDir,
    capturesDir,
    ledgerPath,
    profileDir,
    cdpUrl,
    dashboardUrl,
    captureMode,
    paceProfile,
    paceProfileExplicit,
    trimTrackers,
    enableAts,
    allowAccountCreation,
    atsMode,
    simplifyMode,
    targetsFile,
    attachExisting,
    allowedHosts: new Set(hosts),
  };
}

export function createBenchmarkFilename({ site, seq, batchId, nowMs = Date.now() }) {
  const safeSite = String(site || 'unknown').replace(/[^a-z0-9_-]/gi, '_');
  const rawBatch = batchId == null
    ? ''
    : String(batchId).replace(/[^a-z0-9_-]/gi, '_').replace(/^_+|_+$/g, '');
  const batchSegment = rawBatch ? `${rawBatch}-` : '';
  const seqSegment = String(seq).padStart(4, '0');
  return `benchmark-${safeSite}-${batchSegment}${seqSegment}-${nowMs}.json`;
}

export function shouldTakeScreenshot(captureMode, stage) {
  const mode = String(captureMode || 'balanced').toLowerCase();
  const stageText = String(stage || 'page');
  if (mode === 'full') return true;
  if (mode === 'minimal') return /fail|error|gate/i.test(stageText);
  return /confirm|submit|fail|error|gate|handover|modal|inspection/i.test(stageText);
}

export function createStageCapture({
  capturesDir,
  isAllowedPortal,
  captureMode = 'balanced',
  extractFormFn = extractForm,
} = {}) {
  let sequence = 0;
  const pendingWrites = new Set();

  function trackWrite(promise) {
    pendingWrites.add(promise);
    promise.finally(() => pendingWrites.delete(promise));
  }

  async function capture(page, stage = 'page') {
    if (!isAllowedPortal(page.url()) || page.isClosed()) return null;
    const parsedUrl = new URL(page.url());
    const pathname = parsedUrl.pathname;
    const sanitizedUrl = parsedUrl.origin + parsedUrl.pathname;
    if (
      /login|sign[-_]?in|register|verify|password|oauth|callback/i.test(pathname)
      || await page.locator('input[type="password"]').count()
    ) {
      return { stage, skipped: 'manual_authentication' };
    }
    const base = `${Date.now()}-${++sequence}-${stage.replace(/[^a-z0-9_-]/gi, '_')}`;
    const withTimeout = (p, ms = 6000) => Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(Error(`capture_timeout_${ms}ms`)), ms)),
    ]);
    const html = await withTimeout(page.content(), 6000);
    const htmlPath = captureMode === 'minimal' ? null : resolve(capturesDir, base + '.html');
    if (htmlPath) {
      writeFileSync(htmlPath, html, { mode: 0o600 });
    }
    const fields = await withTimeout(extractFormFn(page), 6000).catch(() => ({ fields: [] }));
    const metadata = {
      captured_at: new Date().toISOString(),
      stage,
      capture_mode: captureMode,
      url: sanitizedUrl,
      html_sha256: createHash('sha256').update(html).digest('hex'),
      fields: fields.fields.map(({ value, ...structure }) => structure),
    };

    const takePng = shouldTakeScreenshot(captureMode, stage);
    if (takePng) {
      const pngPath = resolve(capturesDir, base + '.png');
      if (captureMode === 'full') {
        try {
          const pngBuffer = await page.screenshot({ fullPage: true, timeout: 8000 });
          writeFileSync(pngPath, pngBuffer, { mode: 0o600 });
        } catch {
          metadata.screenshot_unavailable = true;
        }
      } else {
        try {
          const pngBuffer = await page.screenshot({ fullPage: false, timeout: 8000 });
          trackWrite(writeFile(pngPath, pngBuffer, { mode: 0o600 }).catch(() => null));
        } catch {
          metadata.screenshot_unavailable = true;
        }
      }
    } else {
      metadata.screenshot_skipped = captureMode;
    }

    writeFileSync(resolve(capturesDir, base + '.json'), JSON.stringify(metadata, null, 2), { mode: 0o600 });
    return {
      stage,
      url: metadata.url,
      html_path: htmlPath,
      fields: metadata.fields,
      screenshot_taken: takePng && !metadata.screenshot_unavailable,
    };
  }

  capture.flush = () => Promise.all([...pendingWrites]);
  return capture;
}

export function resolveHandoverAnswer(handoverResolvers, parsed) {
  if (!(handoverResolvers instanceof Map) || parsed?.op !== 'answer') return false;
  if (typeof parsed.token === 'string' && parsed.token && handoverResolvers.has(parsed.token)) {
    const resolveHandover = handoverResolvers.get(parsed.token);
    handoverResolvers.delete(parsed.token);
    resolveHandover(parsed);
    return true;
  }
  if (!parsed.token && handoverResolvers.size === 1) {
    const [token, resolveHandover] = handoverResolvers.entries().next().value;
    handoverResolvers.delete(token);
    resolveHandover(parsed);
    return true;
  }
  return false;
}

export function createHandoverRequester(timeoutMs = 120000, deps = {}) {
  const defaultMap = new Map();
  const handoverResolvers = deps.handoverResolvers instanceof Map ? deps.handoverResolvers : null;
  const hasLegacyCallbacks = typeof deps.setHandoverResolver === 'function' || typeof deps.getHandoverResolver === 'function';
  let localResolver = null;
  const announce = deps.announce ?? ((value) => process.stdout.write(JSON.stringify(redactForStdout(value)) + '\n'));
  const setHandoverResolver = deps.setHandoverResolver ?? ((fn) => { localResolver = fn; });
  const getHandoverResolver = deps.getHandoverResolver ?? (() => localResolver);
  const dashboardUrl = deps.dashboardUrl || null;
  const fetchFn = deps.fetchFn ?? fetch;

  return async (payload = {}) => {
    const token = randomUUID();
    announce({ status: 'handover_required', token, ...payload });
    return await new Promise((resolveHandover) => {
      let settled = false;
      let timer = null;
      const abortController = new AbortController();

      function finish(reply) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        abortController.abort();
        if (handoverResolvers) {
          if (handoverResolvers.get(token) === finish) {
            handoverResolvers.delete(token);
          }
        } else if (hasLegacyCallbacks) {
          if (getHandoverResolver(token) === finish) {
            setHandoverResolver(null, token);
          }
        } else if (defaultMap.get(token) === finish) {
          defaultMap.delete(token);
        }
        resolveHandover(reply);
      }

      timer = setTimeout(() => {
        finish({ op: 'answer', abort: true, reason: 'handover_timeout' });
      }, timeoutMs);

      if (handoverResolvers) {
        handoverResolvers.set(token, finish);
      } else if (hasLegacyCallbacks) {
        setHandoverResolver(finish, token);
      } else {
        defaultMap.set(token, finish);
      }

      if (dashboardUrl) {
        (async () => {
          try {
            const createRes = await fetchFn(`${dashboardUrl}/api/handover`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token, ...payload }),
              signal: abortController.signal,
            });
            if (!createRes.ok || settled) return;
            const waitRes = await fetchFn(
              `${dashboardUrl}/api/handover/${encodeURIComponent(token)}/wait?timeoutMs=${encodeURIComponent(timeoutMs)}`,
              { signal: abortController.signal }
            );
            if (!waitRes.ok || settled) return;
            const waitData = await waitRes.json().catch(() => null);
            if (waitData?.resolved && waitData.reply && !settled) {
              finish(waitData.reply);
            }
          } catch {
            // Fall back to stdin resolver or timeout if dashboard is unreachable or aborted.
          }
        })();
      }
    });
  };
}

export async function dispatchPilotCommand(command, runtime) {
  const {
    context,
    ledgerPath,
    pilotDir,
    capture,
    portal,
    enableAts = false,
    allowAccountCreation = false,
    atsMode = 'draft',
    simplifyMode = 'auto',
    targetsFile = null,
    trimTrackers = false,
    effectivePaceProfile = 'balanced',
    rateGovernor = null,
    handoverDeps = {},
    announce = () => {},
    persistAndPushRateTelemetry = async () => {},
    nextBenchmarkSeq = () => 1,
    discoverPortalJobsFn = null,
    runAutonomousBatchFn = null,
    loadAdapterFn = null,
    reconcileFn = autoReconcileUnconfirmedAttempt,
  } = runtime;

  const pages = context.pages();
  const page = pages[command.page ?? 0] ?? null;
  const requireExistingPage = () => {
    if (!page) {
      throw new Error('no_cdp_page_selected: no existing browser page available for this operation (pass newTab: true to open a new tab)');
    }
    return page;
  };

  if (command.op === 'status') {
    announce({
      pages: pages.map((p, index) => {
        if (!portal(p.url())) return null;
        let url;
        try {
          const u = new URL(p.url());
          url = u.origin + u.pathname;
        } catch {
          url = '[unavailable]';
        }
        return { index, url };
      }).filter(Boolean),
    });
    return { close: false };
  }
  if (command.op === 'capture') {
    if (!page) throw Error('Missing page');
    announce(await capture(page, command.stage ?? 'inspection'));
    return { close: false };
  }
  if (command.op === 'inspect') {
    validatePilotCommand(command, { enableAts, isAllowedPortal: portal });
    let target = null;
    let temp = false;
    if (command.newTab === true) {
      target = await context.newPage();
      temp = true;
      if (command.url) {
        await target.goto(command.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
    } else {
      target = requireExistingPage();
      if (command.url) {
        await target.goto(command.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
    }
    if (!portal(target.url())) throw Error('URL not in allowed portals');
    try {
      await target.locator('h1').first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => null);
      const h1 = (await target.locator('h1').allInnerTexts())
        .map((t) => t.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const buttons = (await target.locator('button:visible').allInnerTexts())
        .map((t) => t.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 25);
      const bodySnippet = await target.evaluate(() => (
        (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 1200)
      )).catch(() => '');
      const u = new URL(target.url());
      announce({
        url: u.origin + u.pathname + (command.includeSearch ? u.search : ''),
        title: await target.title(),
        h1,
        buttons,
        ...(command.includeBody ? { bodySnippet } : {}),
      });
    } finally {
      if (temp && !command.keepOpen) await target.close().catch(() => null);
    }
    return { close: false };
  }
  if (command.op === 'discover') {
    validatePilotCommand(command, { enableAts, isAllowedPortal: portal });
    const targetPage = command.newTab === true ? null : requireExistingPage();
    const discoverFn = discoverPortalJobsFn
      ?? (await import('../autoapply/autonomous_pilot.mjs')).discoverPortalJobs;
    announce(await discoverFn({
      context,
      page: targetPage,
      site: command.site,
      searchUrl: command.searchUrl,
      searchState: command.searchState,
      query: command.query,
      location: command.location,
      locations: command.locations,
      workplaceTypes: command.workplaceTypes,
      seniorityLevels: command.seniorityLevels,
      ledgerPath,
      limit: command.limit ?? 3,
      directOnly: command.directOnly === true,
      ...(command.maxAgeHours !== undefined ? { maxAgeHours: command.maxAgeHours } : {}),
      requireExactTimestamp: command.requireExactTimestamp === true,
    }));
    return { close: false };
  }
  if (command.op === 'rate_status') {
    announce({ status: 'rate_status', portals: rateGovernor.snapshot() });
    return { close: false };
  }
  if (command.op === 'pause_portal') {
    if (!command.site) throw Error('Missing site for pause_portal');
    rateGovernor.pausePortal(command.site, command.reason || 'manual');
    await persistAndPushRateTelemetry();
    announce({ status: 'portal_paused', site: command.site, portals: rateGovernor.snapshot() });
    return { close: false };
  }
  if (command.op === 'resume_portal') {
    if (!command.site) throw Error('Missing site for resume_portal');
    rateGovernor.resumePortal(command.site);
    await persistAndPushRateTelemetry();
    announce({ status: 'portal_resumed', site: command.site, portals: rateGovernor.snapshot() });
    return { close: false };
  }
  if (command.op === 'reconcile_auto') {
    validatePilotCommand(command, { enableAts, isAllowedPortal: portal });
    const targetPage = command.newTab === true ? null : requireExistingPage();
    const reconciled = await reconcileFn({
      context,
      page: targetPage,
      ledgerPath,
      attemptId: command.attemptId,
      site: command.site,
      jobUrl: command.jobUrl,
    });
    announce(reconciled);
    return { close: false };
  }
  if (command.op === 'autonomous') {
    validatePilotCommand(command, { enableAts, isAllowedPortal: portal });
    const runBatchFn = runAutonomousBatchFn
      ?? (await import('../autoapply/autonomous_pilot.mjs')).runAutonomousBatch;
    const benchmark = new PilotBenchmark();
    const requestHandover = command.handover === false
      ? undefined
      : createHandoverRequester(command.handoverTimeoutMs ?? 120000, handoverDeps);
    const effectiveCommand = {
      trimTrackers,
      paceProfile: effectivePaceProfile,
      enableAts,
      allowAccountCreation,
      atsMode,
      simplifyMode,
      targetsFile,
      ...command,
    };
    try {
      announce(await runBatchFn({
        context,
        ledgerPath,
        capture,
        benchmark,
        command: effectiveCommand,
        requestHandover,
        rateGovernor,
      }));
    } finally {
      await persistAndPushRateTelemetry();
      if (pilotDir) {
        const filename = createBenchmarkFilename({
          site: 'autonomous',
          seq: nextBenchmarkSeq(),
          batchId: command.batchId,
        });
        const file = resolve(pilotDir, filename);
        writeFileSync(file, JSON.stringify(benchmark.report(), null, 2), { mode: 0o600 });
        announce({ benchmark_path: file });
      }
    }
    return { close: false };
  }
  if (command.op === 'discover_openingsfirst') {
    validatePilotCommand(command, { enableAts, isAllowedPortal: portal });
    const targetPage = command.newTab === true ? null : requireExistingPage();
    const adapter = loadAdapterFn
      ? await loadAdapterFn('openingsfirst')
      : await import('../autoapply/pilot_adapters/openingsfirst.mjs');
    const discovered = await adapter.discoverOpeningsFirstJobs({
      context,
      page: targetPage,
      ledgerPath,
      filters: command.filters ?? {},
      limit: command.limit,
      maxPages: command.maxPages,
      enableAts,
      enabledAtsSites: command.enabledAtsSites,
      promoteWorkdayToAutomated: Boolean(enableAts),
      lowMemoryMode: command.lowMemory,
      searchUrl: command.searchUrl,
      allowLoopback: command.allowLoopback,
    });
    announce(discovered);
    return { close: false };
  }
  if (command.op === 'run') {
    validatePilotCommand(command, { enableAts, isAllowedPortal: portal });
    if (!['cutshort', 'hirist', 'naukri', 'instahyre', 'greenhouse', 'lever', 'ashby', 'workday'].includes(command.site)) {
      throw Error('Site not authorized');
    }
    const targetPage = command.newTab === true ? null : requireExistingPage();
    const adapter = loadAdapterFn
      ? await loadAdapterFn(command.site)
      : await import(`../autoapply/pilot_adapters/${command.site}.mjs`);
    const benchmark = new PilotBenchmark();
    const requestHandover = command.handover === false
      ? undefined
      : createHandoverRequester(command.handoverTimeoutMs ?? 120000, handoverDeps);
    const effectiveCommand = {
      trimTrackers,
      enableAts,
      allowAccountCreation,
      atsMode,
      simplifyMode,
      targetsFile,
      ...command,
    };
    try {
      announce(await adapter.run({
        context,
        page: targetPage,
        ledgerPath,
        capture,
        benchmark,
        command: effectiveCommand,
        requestHandover,
        rateGovernor,
      }));
    } finally {
      await persistAndPushRateTelemetry();
      if (pilotDir) {
        const filename = createBenchmarkFilename({
          site: command.site,
          seq: nextBenchmarkSeq(),
          batchId: command.batchId,
        });
        const file = resolve(pilotDir, filename);
        writeFileSync(file, JSON.stringify(benchmark.report(), null, 2), { mode: 0o600 });
        announce({ benchmark_path: file });
      }
    }
    return { close: false };
  }
  if (command.op === 'close') {
    return { close: true };
  }
  throw Error('Unknown operation');
}

export async function runPilot(config) {
  const {
    pilotDir,
    capturesDir,
    ledgerPath,
    profileDir,
    cdpUrl,
    dashboardUrl,
    captureMode = 'balanced',
    paceProfile = 'balanced',
    paceProfileExplicit = false,
    trimTrackers = false,
    enableAts = false,
    allowAccountCreation = false,
    atsMode = 'draft',
    simplifyMode = 'auto',
    targetsFile = null,
    attachExisting,
    allowedHosts,
  } = config;

  const normalizedAllowedHosts = new Set(
    [...(allowedHosts ?? [])].map((h) => String(h).trim().toLowerCase()).filter(Boolean)
  );

  mkdirSync(capturesDir, { recursive: true, mode: 0o700 });
  const lock = acquireExecutorLock(pilotDir, {
    ledgerPath,
    pid: config.pid ?? process.pid,
    probePid: config.probePid,
  });
  let session = null;
  let capturing = Promise.resolve();
  let capture = null;
  try {
    const setup = new PilotBenchmark();
    const announce = (value) => process.stdout.write(JSON.stringify(redactForStdout(value)) + '\n');

    let initialLedger = null;
    try {
      if (existsSync(ledgerPath)) {
        initialLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      }
    } catch {
      initialLedger = null;
    }

    const effectivePaceProfile = resolveEffectivePaceProfile({
      paceProfile,
      paceProfileExplicit,
      ledgerRateProfile: initialLedger?.rate_profile,
    });

    const rateGovernor = new PortalRateGovernor({
      profile: effectivePaceProfile,
    });
    if (initialLedger?.portal_rate_state && typeof rateGovernor.hydrateLearnedState === 'function') {
      rateGovernor.hydrateLearnedState(initialLedger.portal_rate_state);
    }

    async function persistAndPushRateTelemetry() {
      try {
        if (existsSync(ledgerPath) && typeof rateGovernor.exportLearnedState === 'function') {
          const learned = rateGovernor.exportLearnedState();
          for (const [site, state] of Object.entries(learned)) {
            updatePortalRateState(ledgerPath, site, state);
          }
        }
      } catch {
        // Do not fail pilot ops if rate telemetry persistence encounters a transient lock.
      }
      if (dashboardUrl) {
        fetch(`${dashboardUrl}/api/rate-telemetry`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ portals: rateGovernor.snapshot() }),
        }).catch(() => null);
      }
    }

    async function attach() {
      const bridge = await openApprovedCdpBridge(cdpUrl, {
        timeoutMs: 180000,
        allowedHosts,
        log: announce,
      });
      try {
        const browser = await chromium.connectOverCDP(bridge.wsEndpoint, {
          timeout: 60000,
          noDefaults: true,
        });
        bridge.markHandshakeComplete();
        const context = browser.contexts()[0];
        if (!context) throw Error('Existing Chrome context unavailable');
        return {
          context,
          mode: 'user_approved_existing_chrome',
          close: async () => {
            await browser.close().catch(() => null);
            await bridge.close();
          },
        };
      } catch (error) {
        await bridge.close();
        throw error;
      }
    }

    session = await setup.measure(
      attachExisting ? 'attach_existing_browser' : 'persistent_browser_launch',
      () => (attachExisting ? attach() : openSession({ profileDir, headless: false })),
      { category: 'setup' }
    );
    const context = session.context;
    context.setDefaultTimeout(10000);
    let benchmarkSeq = 0;

    function portal(url) {
      return isPilotPortalUrl(url, { allowedHosts: normalizedAllowedHosts, enableAts });
    }

    capture = createStageCapture({
      capturesDir,
      isAllowedPortal: portal,
      captureMode,
    });

    function watch(page) {
      page.on('domcontentloaded', () => {
        capturing = capturing.then(() => capture(page, 'navigation')).catch(() => null);
      });
    }

    if (captureMode === 'full') {
      context.pages().forEach(watch);
      context.on('page', watch);
    }
    for (const url of attachExisting ? [] : ['https://cutshort.io/', 'https://www.hirist.com/', 'https://www.naukri.com/']) {
      const page = await context.newPage();
      await setup.measure(
        'open_' + new URL(url).hostname,
        () => page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null),
        { category: 'setup' }
      );
    }

    writeFileSync(resolve(pilotDir, 'playwright-setup-timing.json'), JSON.stringify(setup.report(), null, 2), { mode: 0o600 });
    announce({
      status: attachExisting ? 'existing_session_connected' : 'manual_login_ready',
      mode: session.mode,
      instahyre: 'deferred',
    });

    const input = createInterface({ input: process.stdin, terminal: false });
    const commandQueue = [];
    let queueWake = null;
    const handoverResolvers = new Map();
    let inputClosed = false;

    input.on('line', (line) => {
      if (!line.trim()) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        announce({ status: 'blocked', error_type: error.name, error_message: String(error.message ?? '').slice(0, 120) });
        return;
      }
      if (parsed?.op === 'answer' && resolveHandoverAnswer(handoverResolvers, parsed)) {
        return;
      }
      commandQueue.push(parsed);
      if (queueWake) {
        const wake = queueWake;
        queueWake = null;
        wake();
      }
    });

    input.on('close', () => {
      inputClosed = true;
      for (const [token, resolveHandover] of handoverResolvers.entries()) {
        handoverResolvers.delete(token);
        resolveHandover({ op: 'answer', abort: true, reason: 'stdin_closed' });
      }
      if (queueWake) {
        const wake = queueWake;
        queueWake = null;
        wake();
      }
    });

    async function nextCommand() {
      while (commandQueue.length === 0) {
        if (inputClosed) return null;
        await new Promise((resolveWake) => { queueWake = resolveWake; });
      }
      return commandQueue.shift();
    }

    const handoverDeps = {
      announce,
      dashboardUrl,
      handoverResolvers,
    };

    const dispatchRuntime = {
      context,
      ledgerPath,
      pilotDir,
      capture,
      portal,
      enableAts,
      allowAccountCreation,
      atsMode,
      simplifyMode,
      targetsFile,
      trimTrackers,
      effectivePaceProfile,
      rateGovernor,
      handoverDeps,
      announce,
      persistAndPushRateTelemetry,
      nextBenchmarkSeq: () => ++benchmarkSeq,
    };

    for (;;) {
      const command = await nextCommand();
      if (!command) break;
      try {
        const outcome = await dispatchPilotCommand(command, dispatchRuntime);
        if (outcome?.close) break;
      } catch (error) {
        const safeMsg = redactErrorText(error?.message);
        announce({ status: 'blocked', error_type: error.name, error_message: safeMsg });
      }
    }
  } finally {
    await capturing.catch(() => null);
    if (capture) await capture.flush().catch(() => null);
    if (session) await session.close().catch(() => null);
    releaseExecutorLock(lock);
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  try {
    const config = parsePilotArgs(process.argv.slice(2), process.env);
    await runPilot(config);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
