import { randomUUID } from 'node:crypto';

export const DEFAULT_CDP_URL = 'ws://127.0.0.1:9222/devtools/browser';

export const DEFAULT_ALLOWED_HOSTS = [
  'cutshort.io',
  'www.cutshort.io',
  'hirist.com',
  'www.hirist.com',
  'hirist.tech',
  'www.hirist.tech',
  'naukri.com',
  'www.naukri.com',
  'instahyre.com',
  'www.instahyre.com',
];

export const ATS_ALLOWED_HOSTS = [
  'hiring.cafe',
  'www.hiring.cafe',
  'hiringcafe.com',
  'www.hiringcafe.com',
  'openingsfirst.com',
  'www.openingsfirst.com',
  'boards.greenhouse.io',
  'job-boards.greenhouse.io',
  '*.greenhouse.io',
  'jobs.lever.co',
  '*.lever.co',
  'jobs.ashbyhq.com',
  '*.ashbyhq.com',
  '*.myworkdayjobs.com',
  '*.myworkdaysite.com',
  '*.workday.com',
  '*.icims.com',
  '*.taleo.net',
  '*.successfactors.com',
  '*.successfactors.eu',
  '*.smartrecruiters.com',
  '*.bamboohr.com',
  '*.workable.com',
];

export function validateDashboardUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid --dashboard-url: "${trimmed}"`);
  }
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (parsed.protocol !== 'http:' || !loopbackHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error(`--dashboard-url must be a loopback http://127.0.0.1 or http://localhost URL; got "${trimmed}"`);
  }
  return parsed.origin;
}

export function redactForStdout(value) {
  if (Array.isArray(value)) {
    return value.map((item) => redactForStdout(item));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if ((key === 'filledFields' || key === 'filled_fields') && Array.isArray(val)) {
      out[key] = val.map((field) => {
        if (field && typeof field === 'object' && 'value_preview' in field) {
          return { ...redactForStdout(field), value_preview: '[redacted]' };
        }
        return redactForStdout(field);
      });
    } else {
      out[key] = redactForStdout(val);
    }
  }
  return out;
}

export function createHandoverRequester(timeoutMs = 120000, deps = {}) {
  const defaultMap = new Map();
  const handoverResolvers = deps.handoverResolvers instanceof Map ? deps.handoverResolvers : null;
  const hasLegacyCallbacks = typeof deps.setHandoverResolver === 'function' || typeof deps.getHandoverResolver === 'function';
  let localResolver = null;
  const announce = deps.announce ?? ((value) => process.stdout.write(JSON.stringify(redactForStdout(value)) + '\n'));
  const setHandoverResolver = deps.setHandoverResolver ?? ((fn) => { localResolver = fn; });
  const getHandoverResolver = deps.getHandoverResolver ?? (() => localResolver);
  const dashboardUrl = deps.dashboardUrl || null;
  const fetchFn = deps.fetchFn ?? fetch;

  return async (payload = {}) => {
    const token = randomUUID();
    announce({ status: 'handover_required', token, ...payload });
    return await new Promise((resolveHandover) => {
      let settled = false;
      let timer = null;
      const abortController = new AbortController();

      function finish(reply) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        abortController.abort();
        if (handoverResolvers) {
          if (handoverResolvers.get(token) === finish) {
            handoverResolvers.delete(token);
          }
        } else if (hasLegacyCallbacks) {
          if (getHandoverResolver(token) === finish) {
            setHandoverResolver(null, token);
          }
        } else if (defaultMap.get(token) === finish) {
          defaultMap.delete(token);
        }
        resolveHandover(reply);
      }

      timer = setTimeout(() => {
        finish({ op: 'answer', abort: true, reason: 'handover_timeout' });
      }, timeoutMs);

      if (handoverResolvers) {
        handoverResolvers.set(token, finish);
      } else if (hasLegacyCallbacks) {
        setHandoverResolver(finish, token);
      } else {
        defaultMap.set(token, finish);
      }

      if (dashboardUrl) {
        (async () => {
          try {
            const createRes = await fetchFn(`${dashboardUrl}/api/handover`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token, ...payload }),
              signal: abortController.signal,
            });
            if (!createRes.ok || settled) return;
            const waitRes = await fetchFn(
              `${dashboardUrl}/api/handover/${encodeURIComponent(token)}/wait?timeoutMs=${encodeURIComponent(timeoutMs)}`,
              { signal: abortController.signal }
            );
            if (!waitRes.ok || settled) return;
            const waitData = await waitRes.json().catch(() => null);
            if (waitData?.resolved && waitData.reply && !settled) {
              finish(waitData.reply);
            }
          } catch {
            // Fall back to stdin resolver or timeout if dashboard is unreachable or aborted.
          }
        })();
      }
    });
  };
}
