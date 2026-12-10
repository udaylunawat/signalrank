import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import {
  inspectSimplifyTargets,
  normalizeAllowedHostRule,
  openApprovedCdpBridge,
  probeSimplifyExtension,
} from '../autoapply/cdp_bridge.mjs';
import {
  SIMPLIFY_EXTENSION_ID,
  browserOptions,
  detectInstalledSimplifyExtension,
} from '../autoapply/browser_config.mjs';

const require = createRequire(import.meta.url);
const { ws: WebSocketClient, wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle');

describe('cdp bridge suite', { concurrency: 6 }, () => {
test('openApprovedCdpBridge rejects non-loopback endpoints', async () => {
  await assert.rejects(() => openApprovedCdpBridge('ws://example.com:9222/devtools/browser'), /loopback/);
});

test('openApprovedCdpBridge approves Browser.getVersion once and bridges client CDP messages', async t => {
  const upstreamServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => upstreamServer.once('listening', resolve));
  t.after(() => {
    for (const sock of upstreamServer.clients ?? []) sock.terminate();
    return new Promise(resolve => upstreamServer.close(() => resolve()));
  });

  let connections = 0;
  upstreamServer.on('connection', sock => {
    connections += 1;
    sock.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'Browser.getVersion') {
        sock.send(JSON.stringify({ id: msg.id, result: { product: 'Chrome/158.0.0.0' } }));
      } else if (msg.method === 'Target.getTargets') {
        sock.send(JSON.stringify({ id: msg.id, result: { targetInfos: [{ type: 'page' }, { type: 'service_worker' }] } }));
      } else if (msg.method === 'Target.getTargetInfo') {
        sock.send(JSON.stringify({ id: msg.id, result: { targetInfo: { type: 'browser' } } }));
      }
    });
  });

  const logs = [];
  const port = upstreamServer.address().port;
  const bridge = await openApprovedCdpBridge(`ws://127.0.0.1:${port}/devtools/browser`, {
    timeoutMs: 5000,
    log: entry => logs.push(entry),
  });
  t.after(() => bridge.close());

  assert.equal(connections, 1);
  assert.ok(logs.some(e => e.status === 'cdp_approved' && e.product === 'Chrome/158.0.0.0'));
  assert.ok(logs.some(e => e.status === 'cdp_targets' && e.total === 2));

  const client = new WebSocketClient(bridge.wsEndpoint);
  await new Promise(resolve => client.once('open', resolve));
  t.after(() => client.close());

  const reply = await new Promise(resolve => {
    client.once('message', raw => resolve(JSON.parse(raw.toString('utf8'))));
    client.send(JSON.stringify({ id: 42, method: 'Target.getTargetInfo', params: {} }));
  });
  assert.equal(reply.id, 42);
  assert.equal(reply.result.targetInfo.type, 'browser');
  assert.equal(connections, 1);
});

test('openApprovedCdpBridge filters non-portal root targets and detaches them cleanly', async t => {
  const upstreamServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => upstreamServer.once('listening', resolve));
  t.after(() => {
    for (const sock of upstreamServer.clients ?? []) sock.terminate();
    return new Promise(resolve => upstreamServer.close(() => resolve()));
  });

  const detached = [];
  upstreamServer.on('connection', sock => {
    sock.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'Browser.getVersion') {
        sock.send(JSON.stringify({ id: msg.id, result: { product: 'Chrome/158.0.0.0' } }));
      } else if (msg.method === 'Target.getTargets') {
        sock.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }));
      } else if (msg.method === 'Target.setAutoAttach') {
        sock.send(JSON.stringify({
          method: 'Target.attachedToTarget',
          params: { sessionId: 's-other', targetInfo: { targetId: 't-other', type: 'page', url: 'https://www.youtube.com/' } },
        }));
        sock.send(JSON.stringify({
          method: 'Target.attachedToTarget',
          params: { sessionId: 's-portal', targetInfo: { targetId: 't-portal', type: 'page', url: 'https://www.hirist.com/myprofile' } },
        }));
        sock.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === 'Target.detachFromTarget') {
        detached.push(msg.params.sessionId);
      }
    });
  });

  const port = upstreamServer.address().port;
  const bridge = await openApprovedCdpBridge(`ws://127.0.0.1:${port}/devtools/browser`, {
    timeoutMs: 5000,
    allowedHosts: ['www.hirist.com'],
  });
  t.after(() => bridge.close());

  const client = new WebSocketClient(bridge.wsEndpoint);
  await new Promise(resolve => client.once('open', resolve));
  t.after(() => client.close());

  const received = [];
  await new Promise(resolve => {
    client.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      received.push(msg);
      if (msg.id === 10) resolve();
    });
    client.send(JSON.stringify({ id: 10, method: 'Target.setAutoAttach', params: {} }));
  });

  assert.deepEqual(detached, ['s-other']);
  assert.equal(received.filter(m => m.method === 'Target.attachedToTarget').length, 1);
  assert.equal(received.find(m => m.method === 'Target.attachedToTarget').params.sessionId, 's-portal');
});

test('openApprovedCdpBridge skips unresponsive portal tabs discovered during probe', async t => {
  const upstreamServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => upstreamServer.once('listening', resolve));
  t.after(() => {
    for (const sock of upstreamServer.clients ?? []) sock.terminate();
    return new Promise(resolve => upstreamServer.close(() => resolve()));
  });

  const detached = [];
  upstreamServer.on('connection', sock => {
    sock.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'Browser.getVersion') {
        sock.send(JSON.stringify({ id: msg.id, result: { product: 'Chrome/158.0.0.0' } }));
      } else if (msg.method === 'Target.getTargets') {
        sock.send(JSON.stringify({
          id: msg.id,
          result: {
            targetInfos: [
              { targetId: 't-alive', type: 'page', url: 'https://www.hirist.com/myprofile' },
              { targetId: 't-stuck', type: 'page', url: 'https://www.naukri.com/' },
            ],
          },
        }));
      } else if (msg.method === 'Target.attachToTarget') {
        sock.send(JSON.stringify({ id: msg.id, result: { sessionId: `probe-${msg.params.targetId}` } }));
      } else if (msg.method === 'Page.getFrameTree') {
        if (msg.sessionId === 'probe-t-alive') {
          sock.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: { frameTree: {} } }));
        }
        // probe-t-stuck intentionally never responds
      } else if (msg.method === 'Target.setAutoAttach') {
        sock.send(JSON.stringify({
          method: 'Target.attachedToTarget',
          params: { sessionId: 's-stuck', targetInfo: { targetId: 't-stuck', type: 'page', url: 'https://www.naukri.com/' } },
        }));
        sock.send(JSON.stringify({
          method: 'Target.attachedToTarget',
          params: { sessionId: 's-alive', targetInfo: { targetId: 't-alive', type: 'page', url: 'https://www.hirist.com/myprofile' } },
        }));
        sock.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === 'Target.detachFromTarget') {
        detached.push(msg.params.sessionId);
      }
    });
  });

  const logs = [];
  const port = upstreamServer.address().port;
  const bridge = await openApprovedCdpBridge(`ws://127.0.0.1:${port}/devtools/browser`, {
    timeoutMs: 5000,
    probeTimeoutMs: 100,
    allowedHosts: ['www.hirist.com', 'www.naukri.com'],
    log: entry => logs.push(entry),
  });
  t.after(() => bridge.close());

  const targetsLog = logs.find(e => e.status === 'cdp_targets');
  assert.equal(targetsLog.responsive_portal_pages, 1);
  assert.equal(targetsLog.unresponsive_portal_pages, 1);

  const client = new WebSocketClient(bridge.wsEndpoint);
  await new Promise(resolve => client.once('open', resolve));
  t.after(() => client.close());

  const received = [];
  await new Promise(resolve => {
    client.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      received.push(msg);
      if (msg.id === 11) resolve();
    });
    client.send(JSON.stringify({ id: 11, method: 'Target.setAutoAttach', params: {} }));
  });

  assert.ok(detached.includes('s-stuck'));
  assert.equal(received.filter(m => m.method === 'Target.attachedToTarget').length, 1);
  assert.equal(received.find(m => m.method === 'Target.attachedToTarget').params.sessionId, 's-alive');
});

test('openApprovedCdpBridge blocks Page.navigate and Target.createTarget to non-allowed hosts', async t => {
  const upstreamServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => upstreamServer.once('listening', resolve));
  t.after(() => {
    for (const sock of upstreamServer.clients ?? []) sock.terminate();
    return new Promise(resolve => upstreamServer.close(() => resolve()));
  });

  const forwarded = [];
  upstreamServer.on('connection', sock => {
    sock.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'Browser.getVersion') {
        sock.send(JSON.stringify({ id: msg.id, result: { product: 'Chrome/158.0.0.0' } }));
      } else if (msg.method === 'Target.getTargets') {
        sock.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }));
      } else {
        forwarded.push(msg);
        sock.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: { ok: true } }));
      }
    });
  });

  const port = upstreamServer.address().port;
  const bridge = await openApprovedCdpBridge(`ws://127.0.0.1:${port}/devtools/browser`, {
    timeoutMs: 5000,
    allowedHosts: ['WWW.HIRIST.COM'],
  });
  t.after(() => bridge.close());

  const client = new WebSocketClient(bridge.wsEndpoint);
  await new Promise(resolve => client.once('open', resolve));
  t.after(() => client.close());

  const sendAndWait = payload => new Promise(resolve => {
    client.once('message', raw => resolve(JSON.parse(raw.toString('utf8'))));
    client.send(JSON.stringify(payload));
  });

  // Blocked Page.navigate
  const blockedNav = await sendAndWait({
    id: 21,
    sessionId: 's-1',
    method: 'Page.navigate',
    params: { url: 'https://evil.example.com/phish' },
  });
  assert.equal(blockedNav.id, 21);
  assert.equal(blockedNav.sessionId, 's-1');
  assert.equal(blockedNav.error.code, -32000);
  assert.equal(blockedNav.error.message, 'Blocked navigation to non-allowed host');

  // Blocked Target.createTarget
  const blockedCreate = await sendAndWait({
    id: 22,
    method: 'Target.createTarget',
    params: { url: 'https://evil.example.com/tab' },
  });
  assert.equal(blockedCreate.id, 22);
  assert.equal(blockedCreate.error.code, -32000);
  assert.equal(blockedCreate.error.message, 'Blocked navigation to non-allowed host');

  // Allowed Page.navigate (case-insensitive allowedHosts)
  const allowedNav = await sendAndWait({
    id: 23,
    sessionId: 's-1',
    method: 'Page.navigate',
    params: { url: 'https://www.hirist.com/jobs' },
  });
  assert.equal(allowedNav.id, 23);
  assert.deepEqual(allowedNav.result, { ok: true });

  // Allowed Target.createTarget with about:blank
  const blankCreate = await sendAndWait({
    id: 24,
    method: 'Target.createTarget',
    params: { url: 'about:blank' },
  });
  assert.equal(blankCreate.id, 24);
  assert.deepEqual(blankCreate.result, { ok: true });

  assert.deepEqual(forwarded.map(m => m.id), [23, 24]);
});

test('openApprovedCdpBridge allows newly opened portal tabs after startup probe completes', async t => {
  const upstreamServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => upstreamServer.once('listening', resolve));
  t.after(() => {
    for (const sock of upstreamServer.clients ?? []) sock.terminate();
    return new Promise(resolve => upstreamServer.close(() => resolve()));
  });

  const detached = [];
  let upstreamSock = null;
  upstreamServer.on('connection', sock => {
    upstreamSock = sock;
    sock.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'Browser.getVersion') {
        sock.send(JSON.stringify({ id: msg.id, result: { product: 'Chrome/158.0.0.0' } }));
      } else if (msg.method === 'Target.getTargets') {
        sock.send(JSON.stringify({
          id: msg.id,
          result: {
            targetInfos: [
              { targetId: 't-alive', type: 'page', url: 'https://www.hirist.com/myprofile' },
              { targetId: 't-stuck', type: 'page', url: 'https://www.naukri.com/' },
            ],
          },
        }));
      } else if (msg.method === 'Target.attachToTarget') {
        sock.send(JSON.stringify({ id: msg.id, result: { sessionId: `probe-${msg.params.targetId}` } }));
      } else if (msg.method === 'Page.getFrameTree') {
        if (msg.sessionId === 'probe-t-alive') {
          sock.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: { frameTree: {} } }));
        }
      } else if (msg.method === 'Target.detachFromTarget') {
        detached.push(msg.params.sessionId);
      }
    });
  });

  const port = upstreamServer.address().port;
  const bridge = await openApprovedCdpBridge(`ws://127.0.0.1:${port}/devtools/browser`, {
    timeoutMs: 5000,
    probeTimeoutMs: 100,
    allowedHosts: ['www.hirist.com', 'www.naukri.com'],
  });
  t.after(() => bridge.close());

  const client = new WebSocketClient(bridge.wsEndpoint);
  await new Promise(resolve => client.once('open', resolve));
  t.after(() => client.close());

  const attachedPromise = new Promise(resolve => {
    client.once('message', raw => resolve(JSON.parse(raw.toString('utf8'))));
  });

  // Simulate a new target="_blank" / window.open allowed portal tab attaching after probe
  upstreamSock.send(JSON.stringify({
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-new-popup',
      targetInfo: { targetId: 't-new-popup', type: 'page', url: 'https://www.hirist.com/job/123' },
    },
  }));

  const msg = await attachedPromise;
  assert.equal(msg.method, 'Target.attachedToTarget');
  assert.equal(msg.params.sessionId, 's-new-popup');
  assert.ok(!detached.includes('s-new-popup'));
});

test('openApprovedCdpBridge detects Simplify extension targets, supports wildcard hosts, addAllowedHost, and blocks credentialed URLs', async t => {
  const upstreamServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => upstreamServer.once('listening', resolve));
  t.after(() => {
    for (const sock of upstreamServer.clients ?? []) sock.terminate();
    return new Promise(resolve => upstreamServer.close(() => resolve()));
  });

  upstreamServer.on('connection', sock => {
    sock.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'Browser.getVersion') {
        sock.send(JSON.stringify({ id: msg.id, result: { product: 'Chrome/158.0.0.0' } }));
      } else if (msg.method === 'Target.getTargets') {
        sock.send(JSON.stringify({
          id: msg.id,
          result: {
            targetInfos: [
              {
                targetId: 't-ext-sw',
                type: 'service_worker',
                title: 'Simplify Copilot',
                url: `chrome-extension://${SIMPLIFY_EXTENSION_ID}/service-worker.js`,
              },
            ],
          },
        }));
      } else {
        sock.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: { ok: true } }));
      }
    });
  });

  const logs = [];
  const port = upstreamServer.address().port;
  const bridge = await openApprovedCdpBridge(`ws://127.0.0.1:${port}/devtools/browser`, {
    timeoutMs: 5000,
    allowedHosts: ['*.myworkdayjobs.com', 'boards.greenhouse.io'],
    log: entry => logs.push(entry),
  });
  t.after(() => bridge.close());

  assert.equal(bridge.simplifyExtension.installed, true);
  assert.equal(bridge.simplifyExtension.extensionId, SIMPLIFY_EXTENSION_ID);
  assert.deepEqual(bridge.simplifyExtension.targetTypes, ['service_worker']);
  assert.ok(logs.some(e => e.status === 'cdp_targets' && e.simplify_extension_installed === true));

  const client = new WebSocketClient(bridge.wsEndpoint);
  await new Promise(resolve => client.once('open', resolve));
  t.after(() => client.close());

  const sendAndWait = payload => new Promise(resolve => {
    client.once('message', raw => resolve(JSON.parse(raw.toString('utf8'))));
    client.send(JSON.stringify(payload));
  });

  // Wildcard tenant matches
  const wdOk = await sendAndWait({
    id: 101,
    sessionId: 's-1',
    method: 'Page.navigate',
    params: { url: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/123' },
  });
  assert.deepEqual(wdOk.result, { ok: true });

  // Credentialed URL blocked even on allowed host
  const credBlocked = await sendAndWait({
    id: 102,
    sessionId: 's-1',
    method: 'Page.navigate',
    params: { url: 'https://user:pass@boards.greenhouse.io/acme/jobs/1' },
  });
  assert.equal(credBlocked.error.code, -32000);

  // Suffix spoof blocked
  const spoofBlocked = await sendAndWait({
    id: 103,
    sessionId: 's-1',
    method: 'Page.navigate',
    params: { url: 'https://evilmyworkdayjobs.com/phish' },
  });
  assert.equal(spoofBlocked.error.code, -32000);

  // Dynamic external company portal host added safely
  assert.equal(bridge.addAllowedHost('Careers.AcmeCorp.com'), 'careers.acmecorp.com');
  assert.throws(() => bridge.addAllowedHost('https://evil.com/path'), /Invalid allowed host rule/);
  assert.throws(() => bridge.addAllowedHost('*'), /Invalid allowed host rule/);

  const dynOk = await sendAndWait({
    id: 104,
    sessionId: 's-1',
    method: 'Page.navigate',
    params: { url: 'https://careers.acmecorp.com/jobs/42' },
  });
  assert.deepEqual(dynOk.result, { ok: true });
});

test('probeSimplifyExtension inspects loopback WS & HTTP CDP endpoints and rejects non-loopback', async t => {
  await assert.rejects(
    () => probeSimplifyExtension({ cdpUrl: 'ws://example.com:9222/devtools/browser', pathExists: () => false }),
    /loopback/,
  );

  // 1. Loopback HTTP CDP discovery endpoint (/json/version + /json/list)
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Chrome/159.0.0.0' }));
      return;
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([
        { type: 'page', title: 'Greenhouse', url: 'https://boards.greenhouse.io/acme/jobs/1' },
        { type: 'service_worker', title: 'Simplify Copilot', url: `chrome-extension://${SIMPLIFY_EXTENSION_ID}/bg.js` },
      ]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => httpServer.close(() => resolve())));
  const httpPort = httpServer.address().port;

  const httpProbe = await probeSimplifyExtension({
    cdpUrl: `http://127.0.0.1:${httpPort}`,
    timeoutMs: 2000,
    pathExists: () => false,
  });
  assert.equal(httpProbe.cdpReachable, true);
  assert.equal(httpProbe.activeInCdp, true);
  assert.equal(httpProbe.installed, true);
  assert.equal(httpProbe.product, 'Chrome/159.0.0.0');
  assert.equal(httpProbe.extensionId, SIMPLIFY_EXTENSION_ID);

  // 2. Local profile detection & browserOptions extensionPaths support (unit, zero filesystem mutation)
  const localProfile = detectInstalledSimplifyExtension({
    platform: 'darwin',
    env: {},
    homeDir: '/Users/synthetic',
    pathExists: p => p.endsWith('Google/Chrome') || p.includes(`Extensions/${SIMPLIFY_EXTENSION_ID}`),
    listDir: () => ['1.8.0', '2.1.4'],
  });
  assert.equal(localProfile.installed, true);
  assert.equal(localProfile.source, 'chrome_profile');
  assert.equal(localProfile.version, '2.1.4');

  const optsWithExt = browserOptions({
    platform: 'linux',
    headless: false,
    env: {},
    pathExists: p => p === '/opt/simplify-ext',
    extensionPaths: ['/opt/simplify-ext'],
  });
  assert.deepEqual(optsWithExt.args, [
    '--disable-extensions-except=/opt/simplify-ext',
    '--load-extension=/opt/simplify-ext',
  ]);

  assert.equal(inspectSimplifyTargets([]).installed, false);
  assert.equal(normalizeAllowedHostRule('*.Workday.com'), '*.workday.com');
});

test('openApprovedCdpBridge allowOpenerPopups forwards external popups opened by allowed Naukri tabs while blocking unrelated tabs', async t => {
  const upstreamServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => upstreamServer.once('listening', resolve));
  t.after(() => {
    for (const sock of upstreamServer.clients ?? []) sock.terminate();
    return new Promise(resolve => upstreamServer.close(() => resolve()));
  });

  const detached = [];
  let upstreamSock = null;
  upstreamServer.on('connection', sock => {
    upstreamSock = sock;
    sock.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'Browser.getVersion') {
        sock.send(JSON.stringify({ id: msg.id, result: { product: 'Chrome/159.0.0.0' } }));
      } else if (msg.method === 'Target.getTargets') {
        sock.send(JSON.stringify({
          id: msg.id,
          result: {
            targetInfos: [{ targetId: 't-naukri', type: 'page', url: 'https://www.naukri.com/job-listings-test-123' }],
          },
        }));
      } else if (msg.method === 'Target.attachToTarget') {
        sock.send(JSON.stringify({ id: msg.id, result: { sessionId: `probe-${msg.params.targetId}` } }));
      } else if (msg.method === 'Page.getFrameTree') {
        sock.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: { frameTree: {} } }));
      } else if (msg.method === 'Target.detachFromTarget') {
        detached.push(msg.params.sessionId);
      }
    });
  });

  const port = upstreamServer.address().port;
  const bridge = await openApprovedCdpBridge(`ws://127.0.0.1:${port}/devtools/browser`, {
    timeoutMs: 5000,
    probeTimeoutMs: 100,
    allowedHosts: ['www.naukri.com'],
    allowOpenerPopups: true,
  });
  t.after(() => bridge.close());

  const client = new WebSocketClient(bridge.wsEndpoint);
  await new Promise(resolve => client.once('open', resolve));
  t.after(() => client.close());

  const received = [];
  client.on('message', raw => received.push(JSON.parse(raw.toString('utf8'))));

  // 1. Attach allowed Naukri tab first so its targetId enters allowedRootTargetIds
  upstreamSock.send(JSON.stringify({
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-naukri',
      targetInfo: { targetId: 't-naukri', type: 'page', url: 'https://www.naukri.com/job-listings-test-123' },
    },
  }));
  // 2. Unrelated personal tab (no opener) must STILL be detached & hidden
  upstreamSock.send(JSON.stringify({
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-personal',
      targetInfo: { targetId: 't-personal', type: 'page', url: 'https://mail.google.com/mail/u/0/' },
    },
  }));
  // 3. External company-portal popup spawned by t-naukri (even starting at about:blank or company domain) must be forwarded
  upstreamSock.send(JSON.stringify({
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-company-popup',
      targetInfo: { targetId: 't-company-popup', openerId: 't-naukri', type: 'page', url: 'https://careers.company-example.com/apply/1' },
    },
  }));

  await new Promise(resolve => setTimeout(resolve, 60));
  const sessions = received.filter(m => m.method === 'Target.attachedToTarget').map(m => m.params.sessionId);
  assert.ok(sessions.includes('s-naukri'));
  assert.ok(sessions.includes('s-company-popup'));
  assert.ok(!sessions.includes('s-personal'));
  assert.ok(detached.includes('s-personal'));
  assert.ok(!detached.includes('s-company-popup'));
});
});
