import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ws: WebSocketClient, wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle');

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function assertLoopbackEndpoint(rawUrl) {
  const url = new URL(rawUrl);
  if (!['ws:', 'wss:'].includes(url.protocol) || !loopbackHosts.has(url.hostname)) {
    throw Error('CDP bridge requires a loopback WebSocket endpoint');
  }
  return url.toString();
}

function isAllowedPortalUrl(rawUrl, allowedHosts) {
  if (!allowedHosts || allowedHosts.size === 0) return true;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && allowedHosts.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export async function openApprovedCdpBridge(
  upstreamUrl,
  { timeoutMs = 180000, probeTimeoutMs = 1500, allowedHosts = null, log = () => {} } = {},
) {
  const endpoint = assertLoopbackEndpoint(upstreamUrl);
  const allowedHostSet = allowedHosts ? new Set([...allowedHosts].map(h => String(h).toLowerCase())) : null;
  const upstream = new WebSocketClient(endpoint, [], { maxPayload: 256 * 1024 * 1024 });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      upstream.terminate();
      reject(Error('Timed out opening upstream CDP WebSocket'));
    }, timeoutMs);
    upstream.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    upstream.once('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const internalWaiters = new Map();
  let clientSocket = null;
  let handshakeActive = true;
  const inflight = new Map();
  const createdTargetIds = new Set();
  const pendingCreateIds = new Set();
  const responsiveTargetIds = new Set();
  const unresponsiveTargetIds = new Set();
  const ignoredSessionIds = new Set();
  let nextInternalId = 900000000;

  function fireAndForget(method, params = {}, sessionId = undefined) {
    if (upstream.readyState !== 1) return;
    const id = ++nextInternalId;
    internalWaiters.set(id, { method, resolve: () => {}, reject: () => {} });
    const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
    upstream.send(JSON.stringify(payload));
  }

  function sendInternal(method, params = {}, { sessionId, waitMs = timeoutMs } = {}) {
    const id = ++nextInternalId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        internalWaiters.delete(id);
        reject(Error(`Timed out on ${method}`));
      }, waitMs);
      internalWaiters.set(id, {
        method,
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
      upstream.send(JSON.stringify(payload));
    });
  }

  function shouldAllowRootTarget(targetInfo) {
    if (!targetInfo) return false;
    if (createdTargetIds.has(targetInfo.targetId)) return true;
    if (targetInfo.type !== 'page') return false;
    if (pendingCreateIds.size > 0 && targetInfo.url === 'about:blank') {
      createdTargetIds.add(targetInfo.targetId);
      return true;
    }
    if (!isAllowedPortalUrl(targetInfo.url, allowedHostSet)) return false;
    return !unresponsiveTargetIds.has(targetInfo.targetId);
  }

  upstream.on('message', raw => {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    let msg;
    try { msg = JSON.parse(text); } catch { return; }

    if (msg.id !== undefined && internalWaiters.has(msg.id)) {
      const waiter = internalWaiters.get(msg.id);
      internalWaiters.delete(msg.id);
      if (msg.error) waiter.reject(Error(`${waiter.method}: ${msg.error.message ?? 'CDP error'}`));
      else waiter.resolve(msg.result);
      return;
    }

    if (msg.id !== undefined && pendingCreateIds.has(msg.id)) {
      pendingCreateIds.delete(msg.id);
      if (msg.result?.targetId) createdTargetIds.add(msg.result.targetId);
    }

    if (msg.id !== undefined && inflight.has(msg.id)) {
      const entry = inflight.get(msg.id);
      inflight.delete(msg.id);
      if (handshakeActive && msg.error) {
        log({ status: 'cdp_handshake_error', method: entry.method, code: msg.error.code ?? null });
      }
    }

    if (msg.sessionId && ignoredSessionIds.has(msg.sessionId)) return;

    if (!msg.sessionId && msg.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo, waitingForDebugger } = msg.params ?? {};
      if (!shouldAllowRootTarget(targetInfo)) {
        if (sessionId) ignoredSessionIds.add(sessionId);
        if (waitingForDebugger && sessionId) {
          fireAndForget('Runtime.runIfWaitingForDebugger', {}, sessionId);
        }
        if (sessionId) fireAndForget('Target.detachFromTarget', { sessionId });
        return;
      }
    } else if (!msg.sessionId && msg.method === 'Target.detachedFromTarget') {
      const { sessionId } = msg.params ?? {};
      if (sessionId && ignoredSessionIds.delete(sessionId)) return;
    }

    if (clientSocket && clientSocket.readyState === 1) {
      clientSocket.send(text);
    }
  });

  log({ status: 'connecting_cdp', endpoint, timeout_ms: timeoutMs });
  const version = await sendInternal('Browser.getVersion');
  log({ status: 'cdp_approved', product: version?.product ?? 'unknown' });

  const targetsResult = await sendInternal('Target.getTargets').catch(() => ({ targetInfos: [] }));
  const typeCounts = {};
  const portalCandidates = [];
  for (const info of targetsResult?.targetInfos ?? []) {
    typeCounts[info.type ?? 'unknown'] = (typeCounts[info.type ?? 'unknown'] ?? 0) + 1;
    if (info.type === 'page' && isAllowedPortalUrl(info.url, allowedHostSet)) {
      portalCandidates.push(info.targetId);
    }
  }

  if (portalCandidates.length > 0) {
    await Promise.all(portalCandidates.map(async targetId => {
      let probeSession = null;
      try {
        const attached = await sendInternal('Target.attachToTarget', { targetId, flatten: true }, { waitMs: probeTimeoutMs });
        probeSession = attached?.sessionId ?? null;
        if (!probeSession) throw Error('No sessionId');
        await sendInternal('Page.getFrameTree', {}, { sessionId: probeSession, waitMs: probeTimeoutMs });
        responsiveTargetIds.add(targetId);
      } catch {
        unresponsiveTargetIds.add(targetId);
      } finally {
        if (probeSession) fireAndForget('Target.detachFromTarget', { sessionId: probeSession });
      }
    }));
  }

  log({
    status: 'cdp_targets',
    total: targetsResult?.targetInfos?.length ?? 0,
    portal_pages: portalCandidates.length,
    responsive_portal_pages: responsiveTargetIds.size,
    unresponsive_portal_pages: unresponsiveTargetIds.size,
    types: typeCounts,
  });

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 256 * 1024 * 1024 });
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  const localEndpoint = `ws://127.0.0.1:${address.port}/devtools/browser`;

  server.on('connection', socket => {
    clientSocket = socket;
    socket.on('message', raw => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.method === 'Page.navigate' || msg.method === 'Target.createTarget') {
        const targetUrl = msg.params?.url;
        if (targetUrl && targetUrl !== 'about:blank' && !isAllowedPortalUrl(targetUrl, allowedHostSet)) {
          if (msg.id !== undefined && socket.readyState === 1) {
            const errPayload = msg.sessionId
              ? { id: msg.id, sessionId: msg.sessionId, error: { code: -32000, message: 'Blocked navigation to non-allowed host' } }
              : { id: msg.id, error: { code: -32000, message: 'Blocked navigation to non-allowed host' } };
            socket.send(JSON.stringify(errPayload));
          }
          return;
        }
      }
      if (msg.id !== undefined && msg.method) {
        inflight.set(msg.id, { method: msg.method, sentAt: Date.now() });
        if (msg.method === 'Target.createTarget') pendingCreateIds.add(msg.id);
      }
      if (upstream.readyState === 1) upstream.send(text);
    });
    socket.on('close', () => {
      if (clientSocket === socket) clientSocket = null;
    });
  });

  const diagTimer = setInterval(() => {
    if (!handshakeActive || inflight.size === 0) return;
    const now = Date.now();
    const pending = [...inflight.values()]
      .filter(item => now - item.sentAt >= 2000)
      .map(item => item.method);
    if (pending.length) log({ status: 'cdp_handshake_waiting', pending: pending.slice(0, 10) });
  }, 5000);
  diagTimer.unref();

  return {
    wsEndpoint: localEndpoint,
    markHandshakeComplete() {
      handshakeActive = false;
      clearInterval(diagTimer);
    },
    async close() {
      handshakeActive = false;
      clearInterval(diagTimer);
      for (const sock of server.clients ?? []) sock.terminate();
      await new Promise(resolve => server.close(() => resolve())).catch(() => null);
      if (upstream.readyState === 1 || upstream.readyState === 0) upstream.terminate();
    },
  };
}
