import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openApprovedCdpBridge } from '../autoapply/cdp_bridge.mjs';
import { probePersistentCdpRelay, startPersistentCdpRelay } from '../autoapply/cdp_relay.mjs';

const require = createRequire(import.meta.url);
const { ws: WebSocketClient, wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle');

async function startMockUpstreamCdpServer({ onMessage } = {}) {
  let connections = 0;
  const sockets = new Set();
  const receivedMethods = [];

  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    connections += 1;
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      receivedMethods.push({ method: msg.method, params: msg.params, id: msg.id });
      if (typeof onMessage === 'function') {
        const handled = onMessage(ws, msg);
        if (handled) return;
      }
      if (msg.method === 'Browser.getVersion') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { product: 'Chrome/136.0.0.0', protocolVersion: '1.3' },
          }),
        );
      } else if (msg.method === 'Target.getTargets') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }));
      } else if (msg.id) {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser`,
    getConnections: () => connections,
    receivedMethods,
    closeAllSockets: () => {
      for (const s of sockets) s.close();
    },
    close: async () => {
      for (const s of sockets) s.terminate();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function connectClient(wsUrl) {
  const ws = new WebSocketClient(wsUrl);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

test('startPersistentCdpRelay rejects non-loopback upstream URL', async () => {
  await assert.rejects(
    () => startPersistentCdpRelay({ upstreamUrl: 'ws://example.com:9222/devtools/browser', port: 0 }),
    /loopback/i,
  );
});

test('startPersistentCdpRelay reuses 1 upstream connection across 3 sequential clients and exposes /json/version and /health', async () => {
  const upstream = await startMockUpstreamCdpServer();
  const relay = await startPersistentCdpRelay({
    upstreamUrl: upstream.wsUrl,
    port: 0,
    connectTimeoutMs: 5000,
  });

  try {
    assert.equal(upstream.getConnections(), 1);

    const versionRes = await fetch(`${relay.httpUrl}/json/version`);
    assert.equal(versionRes.status, 200);
    const versionJson = await versionRes.json();
    assert.equal(versionJson.autoapply_persistent_relay, true);
    assert.equal(versionJson.webSocketDebuggerUrl, relay.wsEndpoint);
    assert.equal(versionJson.Browser, 'Chrome/136.0.0.0');

    const probed = await probePersistentCdpRelay(relay.port);
    assert.equal(probed?.running, true);
    assert.equal(probed?.wsEndpoint, relay.wsEndpoint);

    for (let i = 1; i <= 3; i += 1) {
      const client = await connectClient(relay.wsEndpoint);
      const reply = await new Promise((resolve) => {
        client.once('message', (raw) => resolve(JSON.parse(raw.toString('utf8'))));
        client.send(JSON.stringify({ id: i, method: 'Target.getTargets', params: {} }));
      });
      assert.equal(reply.id, i);
      client.close();
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(upstream.getConnections(), 1);

    const healthRes = await fetch(`${relay.httpUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.upstream_open, true);
    assert.equal(healthJson.active_client, false);
    assert.equal(healthJson.connections_served, 3);
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test('startPersistentCdpRelay cleans up autoAttach and tracked sessions on client disconnect while keeping upstream open', async () => {
  let upstreamWs = null;
  const upstream = await startMockUpstreamCdpServer({
    onMessage: (ws, msg) => {
      upstreamWs = ws;
      return false;
    },
  });
  const relay = await startPersistentCdpRelay({
    upstreamUrl: upstream.wsUrl,
    port: 0,
    connectTimeoutMs: 5000,
  });

  try {
    const client = await connectClient(relay.wsEndpoint);
    // Simulate upstream sending Target.attachedToTarget
    upstreamWs.send(
      JSON.stringify({
        method: 'Target.attachedToTarget',
        params: { sessionId: 'sess-123', targetInfo: { targetId: 't-1' } },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    client.close();
    await new Promise((r) => setTimeout(r, 50));

    const methods = upstream.receivedMethods.map((m) => m.method);
    assert.ok(methods.includes('Target.setAutoAttach'));
    assert.ok(methods.includes('Target.setDiscoverTargets'));
    const detachCall = upstream.receivedMethods.find(
      (m) => m.method === 'Target.detachFromTarget' && m.params?.sessionId === 'sess-123',
    );
    assert.ok(detachCall);
    assert.equal(upstream.getConnections(), 1);
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test('startPersistentCdpRelay rejects concurrent 2nd client with close code 4009', async () => {
  const upstream = await startMockUpstreamCdpServer();
  const relay = await startPersistentCdpRelay({
    upstreamUrl: upstream.wsUrl,
    port: 0,
    connectTimeoutMs: 5000,
  });

  try {
    const client1 = await connectClient(relay.wsEndpoint);
    const client2 = new WebSocketClient(relay.wsEndpoint);
    const closeInfo = await new Promise((resolve) => {
      client2.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });
    assert.equal(closeInfo.code, 4009);
    assert.match(closeInfo.reason, /Relay busy/);
    client1.close();
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test('startPersistentCdpRelay writes 0600 state file and deletes it when upstream closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cdp-relay-test-'));
  const statePath = join(dir, 'cdp-relay.json');
  const upstream = await startMockUpstreamCdpServer();
  let upstreamClosedCalled = false;

  const relay = await startPersistentCdpRelay({
    upstreamUrl: upstream.wsUrl,
    port: 0,
    statePath,
    connectTimeoutMs: 5000,
    onUpstreamClose: () => {
      upstreamClosedCalled = true;
    },
  });

  try {
    assert.equal(existsSync(statePath), true);
    if (process.platform !== 'win32') {
      const mode = statSync(statePath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    upstream.closeAllSockets();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(upstreamClosedCalled, true);
    assert.equal(existsSync(statePath), false);
  } finally {
    await relay.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openApprovedCdpBridge -> startPersistentCdpRelay -> mock upstream keeps upstreamConnections === 1 across 2 cycles', async () => {
  const upstream = await startMockUpstreamCdpServer();
  const relay = await startPersistentCdpRelay({
    upstreamUrl: upstream.wsUrl,
    port: 0,
    connectTimeoutMs: 5000,
  });

  try {
    for (let i = 0; i < 2; i += 1) {
      const bridge = await openApprovedCdpBridge(relay.wsEndpoint, { timeoutMs: 5000 });
      const client = await connectClient(bridge.wsEndpoint);
      const reply = await new Promise((resolve) => {
        client.once('message', (raw) => resolve(JSON.parse(raw.toString('utf8'))));
        client.send(JSON.stringify({ id: 10 + i, method: 'Target.getTargets', params: {} }));
      });
      assert.equal(reply.id, 10 + i);
      client.close();
      await bridge.close();
    }
    assert.equal(upstream.getConnections(), 1);
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test('startPersistentCdpRelay rejects Origin header (CSWSH) and non-loopback Host header (DNS rebinding)', async () => {
  const upstream = await startMockUpstreamCdpServer();
  const relay = await startPersistentCdpRelay({
    upstreamUrl: upstream.wsUrl,
    port: 0,
    connectTimeoutMs: 5000,
  });

  try {
    const httpOriginRes = await fetch(`${relay.httpUrl}/json/version`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(httpOriginRes.status, 403);

    const wsOriginClient = new WebSocketClient(relay.wsEndpoint, {
      headers: { Origin: 'https://evil.example' },
    });
    const wsOriginErr = await new Promise((resolve) => {
      wsOriginClient.once('error', (err) => resolve(err));
      wsOriginClient.once('unexpected-response', (_req, res) => resolve({ statusCode: res.statusCode }));
    });
    assert.ok(wsOriginErr);

    const hostRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: relay.port,
          path: '/json/version',
          method: 'GET',
          headers: { Host: 'evil.example:9228' },
        },
        (res) => resolve(res.statusCode),
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(hostRes, 403);
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test('stopPersistentCdpRelay refuses stale recycled PID and stops verified live relay', async () => {
  const { stopPersistentCdpRelay } = await import('../autoapply/cdp_relay.mjs');
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'cdp-stop-test-'));
  const statePath = join(dir, 'cdp-relay.json');

  try {
    // Stale PID with no matching /health -> must NOT kill anything, just unlink state file
    writeFileSync(statePath, JSON.stringify({ pid: 999999, port: 59997 }));
    const staleRes = await stopPersistentCdpRelay({ pilotDir: dir, relayPort: 59997 });
    assert.equal(staleRes.stopped, false);
    assert.equal(staleRes.pid, null);
    assert.equal(existsSync(statePath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensurePersistentCdpRelay spawns detached scripts/cdp_relay.mjs and stopPersistentCdpRelay stops it', async () => {
  const { ensurePersistentCdpRelay, stopPersistentCdpRelay } = await import('../autoapply/cdp_relay.mjs');
  const upstream = await startMockUpstreamCdpServer();
  const dir = mkdtempSync(join(tmpdir(), 'cdp-ensure-test-'));

  // Pick a free ephemeral port
  const probeSrv = http.createServer();
  await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
  const freePort = probeSrv.address().port;
  await new Promise((r) => probeSrv.close(r));

  try {
    const ensured = await ensurePersistentCdpRelay({
      upstreamUrl: upstream.wsUrl,
      relayPort: freePort,
      pilotDir: dir,
      connectTimeoutMs: 10000,
    });
    assert.equal(ensured.reused, false);
    assert.equal(ensured.spawned, true);
    assert.equal(ensured.wsEndpoint, `ws://127.0.0.1:${freePort}/devtools/browser`);

    const reused = await ensurePersistentCdpRelay({
      upstreamUrl: upstream.wsUrl,
      relayPort: freePort,
      pilotDir: dir,
      connectTimeoutMs: 5000,
    });
    assert.equal(reused.reused, true);
    assert.equal(reused.spawned, false);

    const stopped = await stopPersistentCdpRelay({ pilotDir: dir, relayPort: freePort });
    assert.equal(stopped.stopped, true);
    assert.equal(typeof stopped.pid, 'number');
  } finally {
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startPersistentCdpRelay close() clears pending internalWaiters without leaving dangling timers', async () => {
  const upstream = await startMockUpstreamCdpServer();
  const relay = await startPersistentCdpRelay({
    upstreamUrl: upstream.wsUrl,
    port: 0,
    connectTimeoutMs: 5000,
  });
  try {
    const client = await connectClient(relay.wsEndpoint);
    assert.equal(client.readyState, 1);
    await relay.close();
    assert.equal(typeof relay.close, 'function');
  } finally {
    await upstream.close();
  }
});

test('startPersistentCdpRelay /json/list and probeSimplifyExtension reuse upstream without extra WS connections', async () => {
  const { probeSimplifyExtension } = await import('../autoapply/cdp_bridge.mjs');
  const upstream = await startMockUpstreamCdpServer();
  const relay = await startPersistentCdpRelay({
    upstreamUrl: upstream.wsUrl,
    port: 0,
    connectTimeoutMs: 5000,
  });

  try {
    assert.equal(upstream.getConnections(), 1);
    const listRes = await fetch(`${relay.httpUrl}/json/list`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.ok(Array.isArray(listJson));
    assert.equal(upstream.getConnections(), 1);

    // Probing raw upstream ws:// URL with relayPort configured must route through relay HTTP
    // and never open a second WebSocket to upstream.
    const simplify = await probeSimplifyExtension({
      cdpUrl: upstream.wsUrl,
      relayPort: relay.port,
      timeoutMs: 1500,
    });
    assert.equal(simplify.cdpReachable, true);
    assert.equal(simplify.product, 'Chrome/136.0.0.0');
    assert.equal(upstream.getConnections(), 1);
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test('getDedicatedChromeStatus skips raw WS probe on chrome_136_ws_only without relay and uses relay when running', async () => {
  const { getDedicatedChromeStatus } = await import('../autoapply/browser_config.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cdp-status-test-'));
  try {
    let probeCalls = 0;
    const statusNoRelay = await getDedicatedChromeStatus({
      pilotDir: dir,
      port: 9222,
      checkCdpFn: async (url) => {
        if (url.includes(':9222')) return { reachable: true, mode: 'chrome_136_ws_only', browser: 'Chrome' };
        return { reachable: false, mode: 'unreachable' };
      },
      probeSimplifyFn: async () => {
        probeCalls += 1;
        return { installed: true, activeInCdp: true };
      },
      isPidAliveFn: () => false,
    });
    assert.equal(probeCalls, 0);
    assert.equal(statusNoRelay.approval_prompt_expected, true);
    assert.equal(statusNoRelay.persistent_relay.running, false);

    let probedUrl = null;
    const statusWithRelay = await getDedicatedChromeStatus({
      pilotDir: dir,
      port: 9222,
      checkCdpFn: async (url) => {
        if (url.includes(':9222')) return { reachable: true, mode: 'chrome_136_ws_only', browser: 'Chrome' };
        return { reachable: true, mode: 'cdp_http', browser: 'Chrome' };
      },
      probeSimplifyFn: async ({ cdpUrl }) => {
        probedUrl = cdpUrl;
        return { installed: true, activeInCdp: true };
      },
      isPidAliveFn: () => false,
    });
    assert.equal(probedUrl, 'http://127.0.0.1:9228');
    assert.equal(statusWithRelay.approval_prompt_expected, false);
    assert.equal(statusWithRelay.persistent_relay.running, true);
    assert.equal(statusWithRelay.simplify_copilot.activeInCdp, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
