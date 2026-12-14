import { spawn } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomicPrivateJson } from './apply_launcher.mjs';

const require = createRequire(import.meta.url);
const { ws: WebSocketClient, wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const INTERNAL_ID_START = 950000000;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, '..');

function assertLoopbackWsUrl(rawUrl, label = 'CDP relay upstream') {
  const url = new URL(rawUrl);
  if (!['ws:', 'wss:'].includes(url.protocol) || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`${label} requires a loopback WebSocket endpoint`);
  }
  return url.toString();
}

function assertLoopbackHost(host) {
  const normalized = String(host || '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(`CDP relay bind host must be loopback (got ${host})`);
  }
  return normalized;
}

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return true;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // ignore cleanup errors
  }
}

export async function startPersistentCdpRelay({
  upstreamUrl = 'ws://127.0.0.1:9222/devtools/browser',
  host = '127.0.0.1',
  port = 9228,
  connectTimeoutMs = 180000,
  statePath = null,
  log = () => {},
  onUpstreamClose = null,
} = {}) {
  const endpoint = assertLoopbackWsUrl(upstreamUrl);
  const bindHost = assertLoopbackHost(host);
  const listenHost = bindHost === '[::1]' ? '::1' : bindHost;
  const urlHost = bindHost === '::1' || bindHost === '[::1]' ? '[::1]' : bindHost;

  const upstream = new WebSocketClient(endpoint, [], { maxPayload: 256 * 1024 * 1024 });

  await new Promise((resolveOpen, rejectOpen) => {
    const timer = setTimeout(() => {
      upstream.terminate();
      rejectOpen(new Error('Timed out opening upstream CDP WebSocket'));
    }, connectTimeoutMs);
    upstream.once('open', () => {
      clearTimeout(timer);
      resolveOpen();
    });
    upstream.once('error', (err) => {
      clearTimeout(timer);
      rejectOpen(err);
    });
  });

  let nextInternalId = INTERNAL_ID_START;
  const internalWaiters = new Map();
  const trackedSessions = new Set();
  let activeClient = null;
  let connectionsServed = 0;
  let closed = false;
  let wss = null;
  let server = null;

  async function close() {
    if (closed) return;
    closed = true;
    for (const waiter of [...internalWaiters.values()]) {
      waiter.reject(new Error(`CDP relay closed while waiting on ${waiter.method}`));
    }
    internalWaiters.clear();
    if (activeClient) {
      try {
        activeClient.terminate();
      } catch {
        // ignore
      }
      activeClient = null;
    }
    if (wss) {
      try {
        wss.close();
      } catch {
        // ignore
      }
    }
    if (server) {
      await new Promise((resolveClose) => {
        server.close(() => resolveClose());
      });
    }
    if (upstream.readyState === 1 || upstream.readyState === 0) {
      try {
        upstream.close();
      } catch {
        // ignore
      }
    }
    safeUnlink(statePath);
  }

  upstream.on('error', (err) => {
    log(`Upstream CDP socket error: ${err?.message || String(err)}`);
  });

  upstream.once('close', () => {
    for (const waiter of [...internalWaiters.values()]) {
      waiter.reject(new Error(`Upstream CDP closed while waiting on ${waiter.method}`));
    }
    internalWaiters.clear();
    if (!closed) {
      close().finally(() => {
        if (typeof onUpstreamClose === 'function') {
          onUpstreamClose();
        }
      });
    }
  });

  function sendInternal(method, params = {}, waitMs = connectTimeoutMs) {
    const id = ++nextInternalId;
    return new Promise((resolveReq, rejectReq) => {
      if (upstream.readyState !== 1) {
        rejectReq(new Error(`Upstream CDP socket not open for ${method}`));
        return;
      }
      const timer = setTimeout(() => {
        internalWaiters.delete(id);
        rejectReq(new Error(`Timed out waiting for ${method}`));
      }, waitMs);

      internalWaiters.set(id, {
        method,
        resolve: (val) => {
          clearTimeout(timer);
          internalWaiters.delete(id);
          resolveReq(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          internalWaiters.delete(id);
          rejectReq(err);
        },
      });

      try {
        upstream.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        internalWaiters.delete(id);
        rejectReq(err);
      }
    });
  }

  function fireInternal(method, params = {}) {
    if (upstream.readyState !== 1) return;
    const id = ++nextInternalId;
    internalWaiters.set(id, {
      method,
      resolve: () => internalWaiters.delete(id),
      reject: () => internalWaiters.delete(id),
    });
    try {
      upstream.send(JSON.stringify({ id, method, params }));
    } catch {
      internalWaiters.delete(id);
    }
  }

  upstream.on('message', (rawData) => {
    const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof msg.id === 'number' && msg.id >= INTERNAL_ID_START) {
      const waiter = internalWaiters.get(msg.id);
      if (waiter) {
        if (msg.error) {
          waiter.reject(new Error(msg.error.message || `CDP error on ${waiter.method}`));
        } else {
          waiter.resolve(msg.result || {});
        }
      }
      return;
    }

    if (msg.method === 'Target.attachedToTarget' && msg.params?.sessionId) {
      if (!activeClient || activeClient.readyState !== 1) {
        fireInternal('Target.detachFromTarget', { sessionId: msg.params.sessionId });
        return;
      }
      trackedSessions.add(msg.params.sessionId);
    } else if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId) {
      trackedSessions.delete(msg.params.sessionId);
    }

    if (activeClient && activeClient.readyState === 1) {
      try {
        activeClient.send(text);
      } catch {
        // ignore send errors on closing client
      }
    }
  });

  // Trigger Chrome's native Allow dialog ONCE
  const versionInfo = await sendInternal('Browser.getVersion', {}, connectTimeoutMs);
  const browserProduct = String(versionInfo?.product || 'Chrome/Unknown');
  const protocolVersion = String(versionInfo?.protocolVersion || '1.3');

  wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });

  server = http.createServer((req, res) => {
    if (req.headers.origin || !isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    const urlPath = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/json/version') {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const body = JSON.stringify({
        Browser: browserProduct,
        'Protocol-Version': protocolVersion,
        webSocketDebuggerUrl: `ws://${urlHost}:${actualPort}/devtools/browser`,
        autoapply_persistent_relay: true,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && urlPath === '/json/list') {
      sendInternal('Target.getTargets', {}, 2500)
        .then((result) => {
          const infos = Array.isArray(result?.targetInfos) ? result.targetInfos : [];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(infos));
        })
        .catch(() => {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([]));
        });
      return;
    }

    if (req.method === 'GET' && urlPath === '/health') {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const body = JSON.stringify({
        ok: true,
        autoapply_persistent_relay: true,
        pid: process.pid,
        port: actualPort,
        upstream_open: upstream.readyState === 1,
        active_client: Boolean(activeClient),
        connections_served: connectionsServed,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  server.on('upgrade', (req, socket, head) => {
    if (req.headers.origin || !isLoopbackHostHeader(req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath !== '/devtools/browser') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    ws.on('error', () => {});
    if (activeClient && activeClient.readyState === 1) {
      ws.close(4009, 'Relay busy: another executor is active');
      return;
    }

    activeClient = ws;
    connectionsServed += 1;

    ws.on('message', (rawData) => {
      const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
      if (upstream.readyState === 1) {
        try {
          upstream.send(text);
        } catch {
          // ignore
        }
      }
    });

    ws.on('close', () => {
      if (activeClient === ws) {
        activeClient = null;
      }
      // Keep upstream open; clean up auto-attach and tracked sessions
      fireInternal('Target.setAutoAttach', {
        autoAttach: false,
        waitForDebuggerOnStart: false,
      });
      fireInternal('Target.setDiscoverTargets', { discover: false });
      for (const sessionId of trackedSessions) {
        fireInternal('Target.detachFromTarget', { sessionId });
      }
      trackedSessions.clear();
    });
  });

  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(port, listenHost, () => {
        server.removeListener('error', rejectListen);
        resolveListen();
      });
    });
  } catch (err) {
    try {
      upstream.terminate();
    } catch {
      // ignore
    }
    throw err;
  }

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const wsEndpoint = `ws://${urlHost}:${actualPort}/devtools/browser`;
  const httpUrl = `http://${urlHost}:${actualPort}`;

  if (statePath) {
    writeAtomicPrivateJson(statePath, {
      pid: process.pid,
      host: urlHost,
      port: actualPort,
      wsEndpoint,
      upstream: endpoint,
      browser: browserProduct,
      started_at: new Date().toISOString(),
    });
  }

  log(`Persistent CDP relay listening on ${wsEndpoint} -> ${endpoint}`);

  return {
    wsEndpoint,
    port: actualPort,
    httpUrl,
    browser: browserProduct,
    close,
  };
}

export async function probePersistentCdpRelay(
  port = 9228,
  { fetchFn = globalThis.fetch, timeoutMs = 400 } = {},
) {
  if (typeof fetchFn !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/json/version`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (
      data?.autoapply_persistent_relay === true &&
      typeof data?.webSocketDebuggerUrl === 'string' &&
      data.webSocketDebuggerUrl.startsWith('ws://127.0.0.1')
    ) {
      return {
        wsEndpoint: data.webSocketDebuggerUrl,
        browser: data.Browser || 'Chrome/Unknown',
        running: true,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function ensurePersistentCdpRelay({
  upstreamUrl = 'ws://127.0.0.1:9222/devtools/browser',
  relayPort = 9228,
  pilotDir,
  connectTimeoutMs = 180000,
  fetchFn = globalThis.fetch,
  spawnFn = spawn,
} = {}) {
  const existing = await probePersistentCdpRelay(relayPort, { fetchFn });
  if (existing) {
    return {
      wsEndpoint: existing.wsEndpoint,
      reused: true,
      spawned: false,
    };
  }

  const scriptPath = join(REPO_ROOT, 'scripts', 'cdp_relay.mjs');
  const args = [
    scriptPath,
    '--upstream',
    upstreamUrl,
    '--port',
    String(relayPort),
    '--timeout-ms',
    String(connectTimeoutMs),
  ];
  if (pilotDir) {
    args.push('--pilot-dir', pilotDir);
  }

  const child = spawnFn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
    windowsHide: true,
  });

  const readyResult = await new Promise((resolveReady, rejectReady) => {
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearInterval(pollTimer);
      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      child.removeAllListeners('error');
      child.removeAllListeners('exit');
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (typeof child.unref === 'function') {
        child.unref();
      }
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveReady(val);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectReady(err);
    };

    const timeoutTimer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finishReject(new Error(`Timed out waiting for persistent CDP relay on port ${relayPort}`));
    }, connectTimeoutMs);

    const pollTimer = setInterval(async () => {
      const probed = await probePersistentCdpRelay(relayPort, { fetchFn, timeoutMs: 300 });
      if (probed) {
        finishResolve({
          wsEndpoint: probed.wsEndpoint,
          reused: false,
          spawned: true,
          pid: child.pid,
        });
      }
    }, 250);

    child.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed?.status === 'ready' && parsed?.wsEndpoint) {
            finishResolve({
              wsEndpoint: parsed.wsEndpoint,
              reused: false,
              spawned: true,
              pid: parsed.pid || child.pid,
            });
            return;
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });

    child.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.once('error', (err) => {
      finishReject(err);
    });

    child.once('exit', (code) => {
      if (!settled) {
        finishReject(
          new Error(`Persistent CDP relay exited early (code ${code}): ${stderrBuf.trim()}`),
        );
      }
    });
  });

  return readyResult;
}

export async function stopPersistentCdpRelay({
  pilotDir,
  relayPort = 9228,
  fetchFn = globalThis.fetch,
} = {}) {
  const statePath = pilotDir ? join(pilotDir, 'cdp-relay.json') : null;
  let statePid = null;
  let effectivePort = relayPort;
  if (statePath && existsSync(statePath)) {
    try {
      const raw = JSON.parse(readFileSync(statePath, 'utf8'));
      if (typeof raw?.pid === 'number' && raw.pid > 0) {
        statePid = raw.pid;
      }
      if (typeof raw?.port === 'number' && raw.port > 0) {
        effectivePort = raw.port;
      }
    } catch {
      // ignore corrupt state file
    }
  }

  let health = null;
  if (typeof fetchFn === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 400);
    try {
      const res = await fetchFn(`http://127.0.0.1:${effectivePort}/health`, {
        signal: controller.signal,
      });
      if (res.ok) {
        health = await res.json();
      }
    } catch {
      health = null;
    } finally {
      clearTimeout(timer);
    }
  }

  let stopped = false;
  let killedPid = null;
  if (
    health?.autoapply_persistent_relay === true &&
    typeof health?.pid === 'number' &&
    health.pid > 0 &&
    (!statePid || health.pid === statePid)
  ) {
    try {
      process.kill(health.pid, 'SIGTERM');
      stopped = true;
      killedPid = health.pid;
    } catch {
      stopped = false;
    }
  }

  safeUnlink(statePath);
  return { stopped, pid: killedPid };
}
