import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { openSession } from '../autoapply/session_browser.mjs';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { openApprovedCdpBridge } from '../autoapply/cdp_bridge.mjs';
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';
import { extractForm } from '../vendor/career_ops/web/src/lib/apply/extract.ts';

const root = resolve('private/pilot-2026-12-03');
const captures = resolve(root, 'playwright-pages');
mkdirSync(captures, { recursive: true, mode: 0o700 });
const ledgerPath = resolve(root, 'pilot-ledger.json');
const setup = new PilotBenchmark();
const attachExisting = process.argv.includes('--attach-existing');
const announce = value => process.stdout.write(JSON.stringify(value) + '\n');
const allowed = new Set(['cutshort.io', 'www.cutshort.io', 'hirist.com',
  'www.hirist.com', 'naukri.com', 'www.naukri.com', 'instahyre.com', 'www.instahyre.com']);
async function attach() {
  const bridge = await openApprovedCdpBridge('ws://127.0.0.1:9222/devtools/browser', {
    timeoutMs: 180000,
    allowedHosts: allowed,
    log: announce,
  });
  try {
    const browser = await chromium.connectOverCDP(bridge.wsEndpoint, {
      timeout: 60000, noDefaults: true,
    });
    bridge.markHandshakeComplete();
    const context = browser.contexts()[0];
    if (!context) throw Error('Existing Chrome context unavailable');
    return {
      context,
      mode: 'user_approved_existing_chrome',
      close: async () => { await browser.close().catch(() => null); await bridge.close(); },
    };
  } catch (error) {
    await bridge.close();
    throw error;
  }
}
const session = await setup.measure(attachExisting ? 'attach_existing_browser' : 'persistent_browser_launch',
  () => attachExisting ? attach() : openSession({
    profileDir: 'private/nikita-playwright-profile', headless: false,
  }), { category: 'setup' });
const context = session.context;
context.setDefaultTimeout(10000);
let sequence = 0;
let capturing = Promise.resolve();

function portal(url) {
  try { const u = new URL(url); return u.protocol === 'https:' && allowed.has(u.hostname); }
  catch { return false; }
}

async function capture(page, stage = 'page') {
  if (!portal(page.url()) || page.isClosed()) return null;
  const pathname = new URL(page.url()).pathname;
  if (/login|sign[-_]?in|register|verify|password|oauth|callback/i.test(pathname) ||
      await page.locator('input[type="password"]').count()) return { stage, skipped: 'manual_authentication' };
  const base = `${Date.now()}-${++sequence}-${stage.replace(/[^a-z0-9_-]/gi, '_')}`;
  const withTimeout = (p, ms = 6000) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(Error(`capture_timeout_${ms}ms`)), ms)),
  ]);
  const html = await withTimeout(page.content(), 6000);
  const htmlPath = resolve(captures, base + '.html');
  writeFileSync(htmlPath, html, { mode: 0o600 });
  const fields = await withTimeout(extractForm(page), 6000).catch(() => ({ fields: [] }));
  const metadata = {
    captured_at: new Date().toISOString(), stage, url: page.url(),
    html_sha256: createHash('sha256').update(html).digest('hex'),
    fields: fields.fields.map(({ value, ...structure }) => structure),
  };
  try { await page.screenshot({ path: resolve(captures, base + '.png'), fullPage: true, timeout: 8000 }); }
  catch { metadata.screenshot_unavailable = true; }
  writeFileSync(resolve(captures, base + '.json'), JSON.stringify(metadata, null, 2), { mode: 0o600 });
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
  await setup.measure('open_' + new URL(url).hostname, () => page.goto(url, {
    waitUntil: 'domcontentloaded', timeout: 30000,
  }).catch(() => null), { category: 'setup' });
}
writeFileSync(resolve(root, 'playwright-setup-timing.json'), JSON.stringify(setup.report(), null, 2), { mode: 0o600 });
announce({ status: attachExisting ? 'existing_session_connected' : 'manual_login_ready', mode: session.mode,
  instahyre: 'deferred' });

const input = createInterface({ input: process.stdin, terminal: false });
const commandQueue = [];
let queueWake = null;
let handoverResolver = null;
let inputClosed = false;

input.on('line', line => {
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
    await new Promise(resolveWake => { queueWake = resolveWake; });
  }
  return commandQueue.shift();
}

function createHandoverRequester(timeoutMs = 120000) {
  return async payload => {
    const token = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    announce({ status: 'handover_required', token, ...payload });
    return await new Promise(resolveHandover => {
      const timer = setTimeout(() => {
        if (handoverResolver === finish) {
          handoverResolver = null;
          resolveHandover({ op: 'answer', abort: true, reason: 'handover_timeout' });
        }
      }, timeoutMs);
      function finish(reply) {
        clearTimeout(timer);
        resolveHandover(reply);
      }
      handoverResolver = finish;
    });
  };
}

for (;;) {
  const command = await nextCommand();
  if (!command) break;
  try {
    const pages = context.pages();
    const page = pages[command.page ?? 0];
    if (command.op === 'status') {
      announce({ pages: pages.map((p, index) => {
        if (!portal(p.url())) return null;
        let url; try { const u = new URL(p.url()); url = u.origin + u.pathname; }
        catch { url = '[unavailable]'; }
        return { index, url };
      }).filter(Boolean) });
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
          .map(t => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
        const buttons = (await target.locator('button:visible').allInnerTexts())
          .map(t => t.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 25);
        const bodySnippet = await target.evaluate(() =>
          (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 1200)
        ).catch(() => '');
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
      try {
        announce(await runAutonomousBatch({ context, ledgerPath, capture, benchmark, command }));
      } finally {
        const file = resolve(root, `benchmark-autonomous-${Date.now()}.json`);
        writeFileSync(file, JSON.stringify(benchmark.report(), null, 2), { mode: 0o600 });
        announce({ benchmark_path: file });
      }
    } else if (command.op === 'run') {
      if (!['cutshort', 'hirist', 'naukri', 'instahyre'].includes(command.site)) throw Error('Site not authorized');
      const adapter = await import(`../autoapply/pilot_adapters/${command.site}.mjs?t=${Date.now()}`);
      const benchmark = new PilotBenchmark();
      const requestHandover = command.handover === false
        ? undefined
        : createHandoverRequester(command.handoverTimeoutMs ?? 120000);
      try {
        announce(await adapter.run({ context, ledgerPath, capture, benchmark, command, requestHandover }));
      } finally {
        const file = resolve(root, `benchmark-${command.site}-${Date.now()}.json`);
        writeFileSync(file, JSON.stringify(benchmark.report(), null, 2), { mode: 0o600 });
        announce({ benchmark_path: file });
      }
    } else if (command.op === 'close') break;
    else throw Error('Unknown operation');
  } catch (error) {
    const safeMsg = String(error?.message ?? '')
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
      .slice(0, 240);
    announce({ status: 'blocked', error_type: error.name, error_message: safeMsg });
  }
}
await capturing;
await session.close();
