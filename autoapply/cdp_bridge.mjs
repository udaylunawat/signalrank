import { createRequire } from 'node:module';
import { SIMPLIFY_EXTENSION_ID, detectInstalledSimplifyExtension } from './browser_config.mjs';

const require = createRequire(import.meta.url);
let cachedWsBundle = null;
function getWsBundle() {
  if (!cachedWsBundle) {
    const { ws: WebSocketClient, wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle');
    cachedWsBundle = { WebSocketClient, WebSocketServer };
  }
  return cachedWsBundle;
}

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const VALID_HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function assertLoopbackEndpoint(rawUrl, allowedProtocols = ['ws:', 'wss:']) {
  const url = new URL(rawUrl);
  if (!allowedProtocols.includes(url.protocol) || !loopbackHosts.has(url.hostname.toLowerCase())) {
    throw Error('CDP bridge requires a loopback WebSocket endpoint');
  }
  return url.toString();
}

export function normalizeAllowedHostRule(rawHost) {
  const cleaned = String(rawHost ?? '').trim().toLowerCase();
  if (!cleaned || /[\s/@:?#\\]/.test(cleaned)) {
    throw Error(`Invalid allowed host rule: "${rawHost}"`);
  }
  const isWildcard = cleaned.startsWith('*.');
  const base = isWildcard ? cleaned.slice(2) : cleaned;
  const labels = base.split('.');
  if (labels.length < 2 || labels.some(lbl => !VALID_HOST_LABEL_RE.test(lbl))) {
    throw Error(`Invalid allowed host rule: "${rawHost}"`);
  }
  return isWildcard ? `*.${base}` : base;
}

export function isHostAllowedByRules(hostname, allowedRules) {
  if (!allowedRules || allowedRules.size === 0) return true;
  const host = String(hostname ?? '').trim().toLowerCase();
  if (!host) return false;
  if (allowedRules.has(host)) return true;
  for (const rule of allowedRules) {
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(2);
      if (host === suffix || host.endsWith(`.${suffix}`)) {
        return true;
      }
    }
  }
  return false;
}

function isAllowedPortalUrl(rawUrl, allowedRules) {
  if (!allowedRules || allowedRules.size === 0) return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    return parsed.protocol === 'https:' && isHostAllowedByRules(parsed.hostname, allowedRules);
  } catch {
    return false;
  }
}

export function inspectSimplifyTargets(targetInfos = []) {
  const targetTypes = new Set();
  let extensionId = null;
  let activeTargets = 0;

  for (const info of Array.isArray(targetInfos) ? targetInfos : []) {
    const url = String(info?.url ?? '');
    if (!url.startsWith('chrome-extension://')) continue;
    let extHost = '';
    try {
      extHost = new URL(url).hostname.toLowerCase();
    } catch {
      continue;
    }
    const title = String(info?.title ?? '');
    const matchesSimplifyId = extHost === SIMPLIFY_EXTENSION_ID;
    const matchesSimplifyName = /\bsimplify\b/i.test(title) || /\bsimplify\b/i.test(url);
    if (matchesSimplifyId || matchesSimplifyName) {
      activeTargets += 1;
      extensionId = extensionId || extHost || SIMPLIFY_EXTENSION_ID;
      if (info?.type) targetTypes.add(String(info.type));
    }
  }

  return {
    installed: activeTargets > 0,
    extensionId: activeTargets > 0 ? (extensionId || SIMPLIFY_EXTENSION_ID) : null,
    targetTypes: [...targetTypes],
    activeTargets,
  };
}

export async function probeSimplifyExtension({
  cdpUrl = 'ws://127.0.0.1:9222/devtools/browser',
  relayPort = Number(process.env.AUTOAPPLY_CDP_RELAY_PORT || 9228) || 9228,
  timeoutMs = 2500,
  platform = process.platform,
  env = process.env,
  homeDir,
  pathExists,
  listDir,
  fetcher = fetch,
} = {}) {
  const local = detectInstalledSimplifyExtension({
    platform,
    env,
    ...(homeDir !== undefined ? { homeDir } : {}),
    ...(pathExists !== undefined ? { pathExists } : {}),
    ...(listDir !== undefined ? { listDir } : {}),
  });

  let cdpReachable = false;
  let product = null;
  let cdpSimplify = {
    installed: false,
    extensionId: null,
    targetTypes: [],
    activeTargets: 0,
  };
  let totalTargets = 0;

  // If the persistent CDP relay is running on loopback, probe it over HTTP (/json/version + /json/list)
  // so we never open a new WebSocket to Chrome 136+ (which would trigger an "Allow remote debugging?" dialog).
  let effectiveProbeUrl = cdpUrl;
  if (effectiveProbeUrl && relayPort > 0) {
    try {
      const parsedInput = new URL(effectiveProbeUrl);
      const isRawLoopbackWs = (parsedInput.protocol === 'ws:' || parsedInput.protocol === 'wss:')
        && loopbackHosts.has(parsedInput.hostname.toLowerCase())
        && parsedInput.port !== String(relayPort);
      if (isRawLoopbackWs) {
        const relayVer = await fetcher(`http://127.0.0.1:${relayPort}/json/version`, {
          signal: AbortSignal.timeout(Math.min(timeoutMs, 500)),
        }).catch(() => null);
        if (relayVer?.ok) {
          const verJson = await relayVer.json().catch(() => null);
          if (verJson?.autoapply_persistent_relay === true) {
            effectiveProbeUrl = `http://127.0.0.1:${relayPort}`;
          }
        }
      }
    } catch {
      // ignore invalid URL or relay probe failure
    }
  }

  if (effectiveProbeUrl) {
    const parsed = new URL(assertLoopbackEndpoint(effectiveProbeUrl, ['ws:', 'wss:', 'http:', 'https:']));
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      try {
        const origin = parsed.origin;
        const [verRes, listRes] = await Promise.all([
          fetcher(`${origin}/json/version`, { signal: AbortSignal.timeout(timeoutMs) }).catch(() => null),
          fetcher(`${origin}/json/list`, { signal: AbortSignal.timeout(timeoutMs) }).catch(() => null),
        ]);
        if (verRes?.ok) {
          cdpReachable = true;
          const verJson = await verRes.json().catch(() => null);
          product = verJson?.Browser ?? verJson?.product ?? null;
        }
        if (listRes?.ok) {
          cdpReachable = true;
          const listJson = await listRes.json().catch(() => []);
          if (Array.isArray(listJson)) {
            totalTargets = listJson.length;
            cdpSimplify = inspectSimplifyTargets(listJson);
          }
        }
      } catch {
        cdpReachable = false;
      }
    } else {
      const { WebSocketClient } = getWsBundle();
      let sock = null;
      try {
        sock = new WebSocketClient(parsed.toString(), [], { maxPayload: 32 * 1024 * 1024 });
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            sock.terminate();
            reject(Error('CDP probe timed out'));
          }, timeoutMs);
          sock.once('open', () => { clearTimeout(timer); resolve(); });
          sock.once('error', err => { clearTimeout(timer); reject(err); });
        });
        cdpReachable = true;
        const sendProbe = (id, method) => new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error(`Timed out on ${method}`)), timeoutMs);
          const onMsg = raw => {
            let msg;
            try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { return; }
            if (msg.id !== id) return;
            clearTimeout(timer);
            sock.off('message', onMsg);
            if (msg.error) reject(Error(msg.error.message || 'CDP error'));
            else resolve(msg.result);
          };
          sock.on('message', onMsg);
          sock.send(JSON.stringify({ id, method, params: {} }));
        });
        const version = await sendProbe(1, 'Browser.getVersion').catch(() => null);
        product = version?.product ?? null;
        const targets = await sendProbe(2, 'Target.getTargets').catch(() => ({ targetInfos: [] }));
        const infos = targets?.targetInfos ?? [];
        totalTargets = infos.length;
        cdpSimplify = inspectSimplifyTargets(infos);
      } catch {
        // Chrome not reachable on CDP URL — preserve local profile findings.
      } finally {
        if (sock && (sock.readyState === 0 || sock.readyState === 1)) {
          sock.terminate();
        }
      }
    }
  }

  return {
    installed: Boolean(cdpSimplify.installed || local.installed),
    activeInCdp: Boolean(cdpSimplify.installed),
    extensionId: cdpSimplify.extensionId || local.extensionId || SIMPLIFY_EXTENSION_ID,
    cdpReachable,
    product,
    totalTargets,
    targetTypes: cdpSimplify.targetTypes,
    activeTargets: cdpSimplify.activeTargets,
    localProfileDetected: local.installed,
    localProfileVersion: local.version,
    localProfileSource: local.source,
  };
}

export async function openApprovedCdpBridge(
  upstreamUrl,
  { timeoutMs = 180000, probeTimeoutMs = 1500, allowedHosts = null, allowOpenerPopups = false, log = () => {} } = {},
) {
  const { WebSocketClient, WebSocketServer } = getWsBundle();
  const endpoint = assertLoopbackEndpoint(upstreamUrl);
  const allowedHostSet = allowedHosts
    ? new Set([...allowedHosts].map(h => normalizeAllowedHostRule(h)))
    : null;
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
  const allowedRootTargetIds = new Set();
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

  function isSafePopupUrl(rawUrl) {
    const value = String(rawUrl ?? '').trim();
    if (!value || value === 'about:blank') return true;
    try {
      const parsed = new URL(value);
      if (parsed.username || parsed.password) return false;
      return parsed.protocol === 'https:' || (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        loopbackHosts.has(parsed.hostname.toLowerCase())
      );
    } catch {
      return false;
    }
  }

  function shouldAllowRootTarget(targetInfo) {
    if (!targetInfo) return false;
    if (createdTargetIds.has(targetInfo.targetId)) {
      allowedRootTargetIds.add(targetInfo.targetId);
      return true;
    }
    if (targetInfo.type !== 'page') return false;
    if (pendingCreateIds.size > 0 && targetInfo.url === 'about:blank') {
      createdTargetIds.add(targetInfo.targetId);
      allowedRootTargetIds.add(targetInfo.targetId);
      return true;
    }
    if (
      allowOpenerPopups &&
      targetInfo.openerId &&
      allowedRootTargetIds.has(targetInfo.openerId) &&
      isSafePopupUrl(targetInfo.url)
    ) {
      createdTargetIds.add(targetInfo.targetId);
      allowedRootTargetIds.add(targetInfo.targetId);
      return true;
    }
    if (!isAllowedPortalUrl(targetInfo.url, allowedHostSet)) return false;
    if (unresponsiveTargetIds.has(targetInfo.targetId)) return false;
    allowedRootTargetIds.add(targetInfo.targetId);
    return true;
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
      if (msg.result?.targetId) {
        createdTargetIds.add(msg.result.targetId);
        allowedRootTargetIds.add(msg.result.targetId);
      }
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
  const targetInfos = targetsResult?.targetInfos ?? [];
  const simplifyExtension = inspectSimplifyTargets(targetInfos);
  const typeCounts = {};
  const portalCandidates = [];
  for (const info of targetInfos) {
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
    total: targetInfos.length,
    portal_pages: portalCandidates.length,
    responsive_portal_pages: responsiveTargetIds.size,
    unresponsive_portal_pages: unresponsiveTargetIds.size,
    simplify_extension_installed: simplifyExtension.installed,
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
    product: version?.product ?? 'unknown',
    simplifyExtension,
    addAllowedHost(rawHost) {
      const normalized = normalizeAllowedHostRule(rawHost);
      if (allowedHostSet) {
        allowedHostSet.add(normalized);
      }
      return normalized;
    },
    getAllowedHosts() {
      return allowedHostSet ? [...allowedHostSet] : null;
    },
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
