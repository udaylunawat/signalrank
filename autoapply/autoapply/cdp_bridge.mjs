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

const INTERNAL_ID_START = 900000000;

export async function openApprovedCdpBridge(
  upstreamUrl,
  {
    timeoutMs = 180000,
    probeTimeoutMs = 1500,
    probeRetries = 1,
    probeRetryDelayMs = 150,
    allowedHosts = null,
    log = () => {},
  } = {},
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
  const expiredInternalIds = new Map();
  let clientSocket = null;
  let handshakeActive = true;
  const inflight = new Map();
  const createdTargetIds = new Set();
  const pendingCreateIds = new Set();
  const responsiveTargetIds = new Set();
  const unresponsiveTargetIds = new Set();
  const ignoredSessionIds = new Set();
  let nextInternalId = INTERNAL_ID_START;

  function recordExpiredInternal(id, method) {
    expiredInternalIds.set(id, { method, expiredAt: Date.now() });
    if (expiredInternalIds.size > 512) {
      const oldestKey = expiredInternalIds.keys().next().value;
      if (oldestKey !== undefined) expiredInternalIds.delete(oldestKey);
    }
  }

  function fireAndForget(method, params = {}, sessionId = undefined) {
    if (upstream.readyState !== 1) return;
    const id = ++nextInternalId;
    internalWaiters.set(id, { method, resolve: () => {}, reject: () => {} });
    const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
    try {
      upstream.send(JSON.stringify(payload));
    } catch {
      internalWaiters.delete(id);
    }
  }

  function sendInternal(method, params = {}, { sessionId, waitMs = timeoutMs, signal } = {}) {
    const id = ++nextInternalId;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const settleResolve = val => {
        if (settled) return;
        settled = true;
        cleanup();
        internalWaiters.delete(id);
        resolve(val);
      };
      const settleReject = (err, { expired = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanup();
        internalWaiters.delete(id);
        if (expired) recordExpiredInternal(id, method);
        reject(err);
      };
      const onAbort = () => {
        settleReject(Error(`Aborted ${method}`), { expired: true });
      };
      const timer = setTimeout(() => {
        settleReject(Error(`Timed out on ${method}`), { expired: true });
      }, waitMs);

      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      if (upstream.readyState !== 1) {
        settleReject(Error(`Upstream CDP socket not open for ${method}`));
        return;
      }

      internalWaiters.set(id, {
        method,
        resolve: settleResolve,
        reject: err => settleReject(err),
      });
      const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
      try {
        upstream.send(JSON.stringify(payload));
      } catch (err) {
        settleReject(err);
      }
    });
  }

  upstream.once('close', () => {
    for (const waiter of [...internalWaiters.values()]) {
      waiter.reject(Error(`Upstream CDP closed while waiting on ${waiter.method}`));
    }
    internalWaiters.clear();
  });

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

    // Discard late replies for timed-out/aborted internal probes so they never leak to Playwright.
    if (
      msg.id !== undefined
      && (expiredInternalIds.has(msg.id)
        || (typeof msg.id === 'number' && msg.id > INTERNAL_ID_START))
    ) {
      const expiredEntry = expiredInternalIds.get(msg.id);
      expiredInternalIds.delete(msg.id);
      if (expiredEntry?.method === 'Target.attachToTarget' && msg.result?.sessionId) {
        const lateSessionId = msg.result.sessionId;
        ignoredSessionIds.add(lateSessionId);
        fireAndForget('Target.detachFromTarget', { sessionId: lateSessionId });
      }
      log({ status: 'cdp_late_probe_reply_discarded', id: msg.id, method: expiredEntry?.method ?? 'internal' });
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
    if (info.type === 'page' && info.targetId && isAllowedPortalUrl(info.url, allowedHostSet)) {
      portalCandidates.push(info.targetId);
    }
  }

  async function probeSingleTarget(targetId) {
    const maxAttempts = Math.max(1, 1 + Math.max(0, Number(probeRetries) || 0));
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let probeSession = null;
      const controller = new AbortController();
      try {
        const attached = await sendInternal(
          'Target.attachToTarget',
          { targetId, flatten: true },
          { waitMs: probeTimeoutMs, signal: controller.signal },
        );
        probeSession = attached?.sessionId ?? null;
        if (!probeSession) throw Error('No sessionId');
        ignoredSessionIds.add(probeSession);
        await sendInternal(
          'Page.getFrameTree',
          {},
          { sessionId: probeSession, waitMs: probeTimeoutMs, signal: controller.signal },
        );
        responsiveTargetIds.add(targetId);
        return;
      } catch {
        controller.abort();
        if (attempt + 1 < maxAttempts && probeRetryDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, probeRetryDelayMs));
        }
      } finally {
        if (probeSession) {
          fireAndForget('Target.detachFromTarget', { sessionId: probeSession });
        }
      }
    }
    unresponsiveTargetIds.add(targetId);
  }

  if (portalCandidates.length > 0) {
    await Promise.allSettled(portalCandidates.map(targetId => probeSingleTarget(targetId)));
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
    if (clientSocket && clientSocket.readyState === 1) {
      socket.close(4009, 'Another client is already connected to this CDP bridge');
      return;
    }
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
