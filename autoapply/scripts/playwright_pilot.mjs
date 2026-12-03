import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { openSession } from '../autoapply/session_browser.mjs';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { openApprovedCdpBridge } from '../autoapply/cdp_bridge.mjs';
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';
import { extractForm } from '../vendor/career_ops/web/src/lib/apply/extract.ts';

export const DEFAULT_CDP_URL = 'ws://127.0.0.1:9222/devtools/browser';
export const DEFAULT_ALLOWED_HOSTS = [
  'cutshort.io',
  'www.cutshort.io',
  'hirist.com',
  'www.hirist.com',
  'naukri.com',
  'www.naukri.com',
  'instahyre.com',
  'www.instahyre.com',
];

function readFlagValue(argv, index, flagName) {
  const arg = argv[index];
  if (arg.startsWith(`${flagName}=`)) {
    return { value: arg.slice(flagName.length + 1), consumed: 0 };
  }
  if (index + 1 >= argv.length || !argv[index + 1]) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return { value: argv[index + 1], consumed: 1 };
}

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

export function parsePilotArgs(argv = process.argv.slice(2), env = process.env) {
  let cliPilotDir = '';
  let cliLedgerPath = '';
  let cliProfileDir = '';
  let cliCdpUrl = '';
  let cliAllowedHosts = '';
  let cliDashboardUrl = '';
  let attachExisting = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--attach-existing') {
      attachExisting = true;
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

  const hosts = rawAllowedHosts
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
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

export function createHandoverRequester(timeoutMs = 120000, deps = {}) {
  let localResolver = null;
  const announce = deps.announce ?? ((value) => process.stdout.write(JSON.stringify(value) + '\n'));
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
        if (getHandoverResolver() === finish) {
          setHandoverResolver(null);
        }
        resolveHandover(reply);
      }

      timer = setTimeout(() => {
        finish({ op: 'answer', abort: true, reason: 'handover_timeout' });
      }, timeoutMs);
      setHandoverResolver(finish);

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

export async function runPilot(config) {
  const {
    pilotDir,
    capturesDir,
    ledgerPath,
    profileDir,
    cdpUrl,
    dashboardUrl,
    attachExisting,
    allowedHosts,
  } = config;

  mkdirSync(capturesDir, { recursive: true, mode: 0o700 });
  const setup = new PilotBenchmark();
  const announce = (value) => process.stdout.write(JSON.stringify(value) + '\n');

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

  const session = await setup.measure(
    attachExisting ? 'attach_existing_browser' : 'persistent_browser_launch',
    () => (attachExisting ? attach() : openSession({ profileDir, headless: false })),
    { category: 'setup' }
  );
  const context = session.context;
  context.setDefaultTimeout(10000);
  let sequence = 0;
  let benchmarkSeq = 0;
  let capturing = Promise.resolve();

  function portal(url) {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' && allowedHosts.has(u.hostname);
    } catch {
      return false;
    }
  }

  async function capture(page, stage = 'page') {
    if (!portal(page.url()) || page.isClosed()) return null;
    const pathname = new URL(page.url()).pathname;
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
    const htmlPath = resolve(capturesDir, base + '.html');
    writeFileSync(htmlPath, html, { mode: 0o600 });
    const fields = await withTimeout(extractForm(page), 6000).catch(() => ({ fields: [] }));
    const metadata = {
      captured_at: new Date().toISOString(),
      stage,
      url: page.url(),
      html_sha256: createHash('sha256').update(html).digest('hex'),
      fields: fields.fields.map(({ value, ...structure }) => structure),
    };
    try {
      await page.screenshot({ path: resolve(capturesDir, base + '.png'), fullPage: true, timeout: 8000 });
    } catch {
      metadata.screenshot_unavailable = true;
    }
    writeFileSync(resolve(capturesDir, base + '.json'), JSON.stringify(metadata, null, 2), { mode: 0o600 });
    return { stage, url: metadata.url, html_path: htmlPath, fields: metadata.fields };
  }

  function watch(page) {
    page.on('domcontentloaded', () => {
      capturing = capturing.then(() => capture(page, 'navigation')).catch(() => null);
    });
  }

  context.pages().forEach(watch);
  context.on('page', watch);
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
  let handoverResolver = null;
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
    if (parsed?.op === 'answer' && handoverResolver) {
      const resolveHandover = handoverResolver;
      handoverResolver = null;
      resolveHandover(parsed);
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
    if (handoverResolver) {
      const resolveHandover = handoverResolver;
      handoverResolver = null;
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
    setHandoverResolver: (fn) => { handoverResolver = fn; },
    getHandoverResolver: () => handoverResolver,
  };

  for (;;) {
    const command = await nextCommand();
    if (!command) break;
    try {
      const pages = context.pages();
      const page = pages[command.page ?? 0];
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
      } else if (command.op === 'capture') {
        if (!page) throw Error('Missing page');
        announce(await capture(page, command.stage ?? 'inspection'));
      } else if (command.op === 'inspect') {
        let target = page;
        let temp = false;
        if (command.url) {
          if (!portal(command.url)) throw Error('URL not in allowed portals');
          target = await context.newPage();
          temp = true;
          await target.goto(command.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        }
        if (!target) throw Error('Missing page');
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
      } else if (command.op === 'discover') {
        const { discoverPortalJobs } = await import(`../autoapply/autonomous_pilot.mjs?t=${Date.now()}`);
        announce(await discoverPortalJobs({
          context,
          site: command.site,
          searchUrl: command.searchUrl,
          ledgerPath,
          limit: command.limit ?? 3,
        }));
      } else if (command.op === 'autonomous') {
        const { runAutonomousBatch } = await import(`../autoapply/autonomous_pilot.mjs?t=${Date.now()}`);
        const benchmark = new PilotBenchmark();
        const requestHandover = command.handover === false
          ? undefined
          : createHandoverRequester(command.handoverTimeoutMs ?? 120000, handoverDeps);
        try {
          announce(await runAutonomousBatch({ context, ledgerPath, capture, benchmark, command, requestHandover }));
        } finally {
          const filename = createBenchmarkFilename({
            site: 'autonomous',
            seq: ++benchmarkSeq,
            batchId: command.batchId,
          });
          const file = resolve(pilotDir, filename);
          writeFileSync(file, JSON.stringify(benchmark.report(), null, 2), { mode: 0o600 });
          announce({ benchmark_path: file });
        }
      } else if (command.op === 'run') {
        if (!['cutshort', 'hirist', 'naukri', 'instahyre'].includes(command.site)) {
          throw Error('Site not authorized');
        }
        const adapter = await import(`../autoapply/pilot_adapters/${command.site}.mjs?t=${Date.now()}`);
        const benchmark = new PilotBenchmark();
        const requestHandover = command.handover === false
          ? undefined
          : createHandoverRequester(command.handoverTimeoutMs ?? 120000, handoverDeps);
        try {
          announce(await adapter.run({ context, ledgerPath, capture, benchmark, command, requestHandover }));
        } finally {
          const filename = createBenchmarkFilename({
            site: command.site,
            seq: ++benchmarkSeq,
            batchId: command.batchId,
          });
          const file = resolve(pilotDir, filename);
          writeFileSync(file, JSON.stringify(benchmark.report(), null, 2), { mode: 0o600 });
          announce({ benchmark_path: file });
        }
      } else if (command.op === 'close') {
        break;
      } else {
        throw Error('Unknown operation');
      }
    } catch (error) {
      const safeMsg = String(error?.message ?? '')
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
        .slice(0, 240);
      announce({ status: 'blocked', error_type: error.name, error_message: safeMsg });
    }
  }

  await capturing;
  await session.close();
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
