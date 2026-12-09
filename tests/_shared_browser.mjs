import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Validates that a shared test browser WebSocket endpoint is strictly loopback.
 */
export function isLoopbackWsEndpoint(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false;
    if (parsed.username || parsed.password) return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Parses loopback-validated endpoints from AUTOAPPLY_TEST_BROWSER_WS_ENDPOINTS
 * (comma-separated pool) or AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT (single fallback).
 */
export function getSharedBrowserEndpoints(env = process.env) {
  const poolRaw = String(env?.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINTS ?? '').trim();
  const candidates = poolRaw
    ? poolRaw.split(',').map(s => s.trim()).filter(Boolean)
    : [];
  const single = String(env?.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT ?? '').trim();
  if (single && !candidates.includes(single)) {
    candidates.push(single);
  }
  return candidates.filter(isLoopbackWsEndpoint);
}

let cachedPoolIndex = null;

/**
 * Atomically claims the next round-robin index across concurrent test worker processes
 * using O_CREAT|O_EXCL slot files in AUTOAPPLY_TEST_BROWSER_POOL_DIR (falling back to PID).
 */
function claimPoolIndex(poolSize, env = process.env) {
  if (poolSize <= 1) return 0;
  if (cachedPoolIndex !== null) return cachedPoolIndex % poolSize;

  const poolDir = String(env?.AUTOAPPLY_TEST_BROWSER_POOL_DIR ?? '').trim();
  if (poolDir) {
    const maxClaims = Math.max(poolSize * 8, 64);
    for (let i = 0; i < maxClaims; i += 1) {
      try {
        const fd = openSync(join(poolDir, `slot-${i}`), 'wx', 0o600);
        closeSync(fd);
        cachedPoolIndex = i % poolSize;
        return cachedPoolIndex;
      } catch (err) {
        if (err?.code === 'EEXIST') continue;
        break;
      }
    }
  }

  cachedPoolIndex = Math.abs(process.pid) % poolSize;
  return cachedPoolIndex;
}

/**
 * Acquires a Playwright Browser for automated loopback tests:
 * - Connects to an assigned server from the shared persistent BrowserServer pool when
 *   AUTOAPPLY_TEST_BROWSER_WS_ENDPOINTS / AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT is set
 *   (fast ~15ms connect, browser.close() disconnects only this client without killing
 *   the shared server).
 * - Falls back seamlessly to launching a local headless browser when invoked standalone
 *   (e.g. `node --test tests/ats_adapters.test.mjs`).
 */
export async function acquireTestBrowser(options = {}) {
  const endpoints = getSharedBrowserEndpoints(process.env);
  if (endpoints.length > 0) {
    const startIdx = claimPoolIndex(endpoints.length, process.env);
    for (let offset = 0; offset < endpoints.length; offset += 1) {
      const wsEndpoint = endpoints[(startIdx + offset) % endpoints.length];
      try {
        return await chromium.connect(wsEndpoint);
      } catch {
        // Try next server in pool before falling back to standalone launch.
      }
    }
  }
  return chromium.launch(browserOptions({ headless: true, ...options }));
}

/**
 * Connects a heavy multi-test browser suite to `count` distinct Chromium servers from
 * the shared pool and returns a Browser-compatible round-robin facade for `newContext()`.
 * Falls back cleanly to a single `acquireTestBrowser()` when no multi-server pool is active.
 */
export async function acquireTestBrowserPool(count = 2, options = {}) {
  const endpoints = getSharedBrowserEndpoints(process.env);
  const desired = Math.max(1, Math.min(Number(count) || 1, endpoints.length));
  if (desired <= 1) {
    return acquireTestBrowser(options);
  }

  const startIdx = claimPoolIndex(endpoints.length, process.env);
  const selected = [];
  for (let i = 0; i < desired; i += 1) {
    selected.push(endpoints[(startIdx + i) % endpoints.length]);
  }

  const settled = await Promise.allSettled(selected.map(ws => chromium.connect(ws)));
  const browsers = settled
    .filter(item => item.status === 'fulfilled' && item.value)
    .map(item => item.value);

  if (browsers.length === 0) {
    return acquireTestBrowser(options);
  }
  if (browsers.length === 1) {
    return browsers[0];
  }

  let nextIdx = 0;
  return {
    newContext(...args) {
      const target = browsers[nextIdx % browsers.length];
      nextIdx += 1;
      return target.newContext(...args);
    },
    newPage(...args) {
      const target = browsers[nextIdx % browsers.length];
      nextIdx += 1;
      return target.newPage(...args);
    },
    contexts() {
      return browsers.flatMap(b => b.contexts());
    },
    isConnected() {
      return browsers.some(b => b.isConnected());
    },
    version() {
      return browsers[0].version();
    },
    async close() {
      await Promise.allSettled(browsers.map(b => b.close().catch(() => null)));
    },
  };
}

/**
 * Closes a Node http.Server immediately without waiting 4s for undici keep-alive sockets.
 */
export function closeHttpServerFast(server) {
  if (!server) return Promise.resolve();
  return new Promise(resolve => {
    try { server.closeIdleConnections?.(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    server.close(() => resolve());
  });
}
