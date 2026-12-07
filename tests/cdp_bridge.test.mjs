import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { openApprovedCdpBridge } from '../autoapply/cdp_bridge.mjs';

const require = createRequire(import.meta.url);
const { ws: WebSocketClient, wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle');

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
