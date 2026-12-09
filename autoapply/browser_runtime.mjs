import { chromium } from 'playwright';

export { chromium };

const LOOPBACK_WS_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function validateLoopbackWsEndpoint(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!['ws:', 'wss:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password) return null;
    if (!LOOPBACK_WS_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getValidatedTestBrowserEndpoint(env = process.env) {
  const rawPool = String(env?.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINTS ?? '').trim();
  if (rawPool) {
    const valid = rawPool
      .split(',')
      .map(validateLoopbackWsEndpoint)
      .filter(Boolean);
    if (valid.length > 0) {
      return valid[process.pid % valid.length];
    }
  }
  return validateLoopbackWsEndpoint(env?.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT);
}

/**
 * Reuse the shared loopback test BrowserServer when `AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT` is set,
 * otherwise launch a standalone headless Chromium instance.
 */
export async function acquireHeadlessBrowser(launchOptions = { headless: true }) {
  const wsEndpoint = getValidatedTestBrowserEndpoint();
  if (wsEndpoint) {
    return chromium.connect(wsEndpoint);
  }
  return chromium.launch(launchOptions);
}
