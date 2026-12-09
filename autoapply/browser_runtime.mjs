import { chromium } from 'playwright';

export { chromium };

const LOOPBACK_WS_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function getValidatedTestBrowserEndpoint(env = process.env) {
  const raw = String(env?.AUTOAPPLY_TEST_BROWSER_WS_ENDPOINT ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!['ws:', 'wss:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password) return null;
    if (!LOOPBACK_WS_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return parsed.toString();
  } catch {
    return null;
  }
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
