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
 * Acquires a Playwright Browser for automated loopback tests:
 * - Connects to the shared persistent BrowserServer when AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT
 *   is set to a valid loopback ws:// endpoint (fast ~15ms connect, browser.close() disconnects
 *   only this client without killing the shared server).
 * - Falls back seamlessly to launching a local headless browser when invoked standalone
 *   (e.g. `node --test tests/ats_adapters.test.mjs`).
 */
export async function acquireTestBrowser(options = {}) {
  const wsEndpoint = process.env.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT;
  if (isLoopbackWsEndpoint(wsEndpoint)) {
    try {
      return await chromium.connect(wsEndpoint.trim());
    } catch {
      // Fall back to standalone launch if shared server is unreachable.
    }
  }
  return chromium.launch(browserOptions({ headless: true, ...options }));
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
