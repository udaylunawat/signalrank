const KNOWN_PORTALS = [
  'hirist', 'naukri', 'cutshort', 'instahyre',
  'hiringcafe', 'greenhouse', 'lever', 'ashby', 'workday',
];
const VALID_STATES = new Set([
  'closed',
  'backing_off',
  'open_rate_limit',
  'paused_human_gate',
  'paused_manual',
]);
const PAUSED_STATES = new Set([
  'paused_human_gate',
  'paused_manual',
  'open_rate_limit',
]);
const PORTAL_HOST_SUFFIXES = Object.freeze({
  hirist: Object.freeze(['hirist.com']),
  naukri: Object.freeze(['naukri.com']),
  cutshort: Object.freeze(['cutshort.io']),
  instahyre: Object.freeze(['instahyre.com']),
  hiringcafe: Object.freeze(['hiring.cafe', 'hiringcafe.com']),
  greenhouse: Object.freeze(['greenhouse.io']),
  lever: Object.freeze(['lever.co']),
  ashby: Object.freeze(['ashbyhq.com']),
  workday: Object.freeze(['myworkdayjobs.com', 'myworkdaysite.com']),
});
const TELEMETRY_RESOURCE_TYPES = new Set(['document', 'xhr', 'fetch']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const ONE_MINUTE_MS = 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RETRY_AFTER_MS = 600000;
const MAX_BACKOFF_GAP_MS = 60000;
const MAX_LATENCY_SAMPLES = 20;

export const PACE_PROFILES = Object.freeze({
  conservative: Object.freeze({
    minGapMs: 2000,
    maxGapMs: 4000,
    maxPerMinute: 6,
    maxPerHour: 30,
    maxPerDay: 100,
  }),
  balanced: Object.freeze({
    minGapMs: 1500,
    maxGapMs: 3000,
    maxPerMinute: 10,
    maxPerHour: 60,
    maxPerDay: 200,
  }),
  fast_test: Object.freeze({
    minGapMs: 0,
    maxGapMs: 0,
    maxPerMinute: 1000,
    maxPerHour: 10000,
    maxPerDay: 100000,
  }),
});

/**
 * Parses an HTTP Retry-After header (delta-seconds or HTTP-date) into milliseconds,
 * clamped safely to 0..600000ms. Returns null if invalid.
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue === null || headerValue === undefined) return null;
  if (typeof headerValue === 'number') {
    if (!Number.isFinite(headerValue) || headerValue < 0) return null;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(headerValue * 1000)));
  }
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(seconds * 1000)));
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) return null;
  const delta = parsedDateMs - nowMs;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(delta)));
}

function isSiteOrLoopbackHost(urlString, site) {
  try {
    const host = new URL(urlString).hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host)) return true;
    const suffixes = PORTAL_HOST_SUFFIXES[site];
    if (!suffixes) return false;
    return suffixes.some(
      suffix => host === suffix || host.endsWith(`.${suffix}`),
    );
  } catch {
    return false;
  }
}

function extractResourceType(response) {
  try {
    if (!response) return null;
    const req = typeof response.request === 'function' ? response.request() : response.request;
    if (req && typeof req.resourceType === 'function') {
      const rt = req.resourceType();
      return typeof rt === 'string' ? rt.toLowerCase() : null;
    }
    if (typeof response.resourceType === 'function') {
      const rt = response.resourceType();
      return typeof rt === 'string' ? rt.toLowerCase() : null;
    }
    if (typeof response.resourceType === 'string') {
      return response.resourceType.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

function medianOf(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function extractRetryAfterHeader(response) {
  try {
    if (!response) return null;
    if (typeof response.headers === 'function') {
      const headers = response.headers();
      if (headers && typeof headers === 'object') {
        return headers['retry-after'] ?? headers['Retry-After'] ?? null;
      }
    } else if (response.headers && typeof response.headers === 'object') {
      return response.headers['retry-after'] ?? response.headers['Retry-After'] ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Per-portal passive rate governor with AIMD backoff, sliding window caps,
 * jittered request pacing, and human/rate-limit gate pausing.
 */
export class PortalRateGovernor {
  constructor({
    profile = 'balanced',
    overrides = {},
    now = () => Date.now(),
    sleep = null,
    random = Math.random,
  } = {}) {
    this._baseProfile = PACE_PROFILES[profile] ?? PACE_PROFILES.balanced;
    this._overrides = overrides && typeof overrides === 'object' ? overrides : {};
    this._now = now;
    this._customSleep = typeof sleep === 'function' ? sleep : null;
    this._sleep = this._customSleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this._random = random;
    this._portals = new Map();

    for (const site of KNOWN_PORTALS) {
      this._portals.set(site, this._createPortalState(site));
    }
  }

  _profileFor(site) {
    const globalOverrides = {};
    for (const key of ['minGapMs', 'maxGapMs', 'maxPerMinute', 'maxPerHour', 'maxPerDay']) {
      if (this._overrides[key] !== undefined) {
        if (key === 'maxPerMinute' && (!Number.isFinite(this._overrides[key]) || this._overrides[key] <= 0)) {
          throw new RangeError('maxPerMinute must be > 0');
        }
        if (Number.isFinite(this._overrides[key]) && this._overrides[key] >= 0) {
          globalOverrides[key] = this._overrides[key];
        }
      }
    }
    const siteOverrides =
      this._overrides[site] && typeof this._overrides[site] === 'object'
        ? this._overrides[site]
        : {};
    const merged = {
      ...this._baseProfile,
      ...globalOverrides,
      ...siteOverrides,
    };
    if (!Number.isFinite(merged.maxPerMinute) || merged.maxPerMinute <= 0) {
      throw new RangeError(`maxPerMinute must be > 0 for ${site}`);
    }
    return merged;
  }

  _createPortalState(site) {
    const prof = this._profileFor(site);
    return {
      state: 'closed',
      currentGapMs: prof.minGapMs,
      learnedMinGapMs: prof.minGapMs,
      cooldownUntil: 0,
      consecutive429s: 0,
      timestamps: [],
      recentLatencies: [],
      lastHttpStatus: null,
      lastReason: null,
      lastUpdatedAt: null,
      lastAcquireAt: 0,
    };
  }

  _ensurePortal(site) {
    const key = String(site ?? '').trim().toLowerCase();
    if (!key) throw Error('Portal site required');
    if (!this._portals.has(key)) {
      this._portals.set(key, this._createPortalState(key));
    }
    return { key, portal: this._portals.get(key), profile: this._profileFor(key) };
  }

  _pruneTimestamps(portal, nowMs) {
    const cutoff = nowMs - ONE_DAY_MS;
    if (portal.timestamps.length > 0 && portal.timestamps[0] <= cutoff) {
      portal.timestamps = portal.timestamps.filter(ts => ts > cutoff);
    }
  }

  async _sleepWithSignal(ms, signal) {
    if (ms <= 0) return;
    if (signal?.aborted) {
      throw Error('Rate governor wait aborted');
    }
    if (!this._customSleep) {
      await new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const cleanup = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(Error('Rate governor wait aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        }, ms);
      });
      return;
    }
    if (!signal) {
      await this._customSleep(ms);
      return;
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(Error('Rate governor wait aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(this._customSleep(ms, { signal })).then(
        () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        err => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  isPaused(site) {
    const { portal } = this._ensurePortal(site);
    return PAUSED_STATES.has(portal.state);
  }

  async waitIfCoolingDown(site, { signal } = {}) {
    const { key, portal } = this._ensurePortal(site);
    if (signal?.aborted) throw Error('Rate governor wait aborted');

    const assertNotPaused = () => {
      if (PAUSED_STATES.has(portal.state)) {
        throw Error(
          `Portal ${key} is paused (${portal.state})${portal.lastReason ? `: ${portal.lastReason}` : ''}`,
        );
      }
    };

    assertNotPaused();
    const nowMs = this._now();
    if (portal.cooldownUntil > nowMs) {
      await this._sleepWithSignal(portal.cooldownUntil - nowMs, signal);
      assertNotPaused();
    }
    const afterMs = this._now();
    if (portal.state === 'backing_off' && afterMs >= portal.cooldownUntil) {
      portal.state = 'closed';
      portal.consecutive429s = 0;
      portal.lastUpdatedAt = afterMs;
    }
  }

  async acquire(site, { signal } = {}) {
    const { key, portal, profile } = this._ensurePortal(site);
    if (signal?.aborted) throw Error('Rate governor acquire aborted');

    const assertNotPaused = () => {
      if (PAUSED_STATES.has(portal.state)) {
        throw Error(
          `Portal ${key} is paused (${portal.state})${portal.lastReason ? `: ${portal.lastReason}` : ''}`,
        );
      }
    };

    assertNotPaused();

    // Wait out active cooldown if any
    let nowMs = this._now();
    if (portal.cooldownUntil > nowMs) {
      await this._sleepWithSignal(portal.cooldownUntil - nowMs, signal);
      assertNotPaused();
      nowMs = this._now();
    }

    // Enforce sliding 24h, 1h, and 1m caps
    this._pruneTimestamps(portal, nowMs);
    const dayCount = portal.timestamps.length;
    if (dayCount >= profile.maxPerDay) {
      throw Error(`Daily rate cap (${profile.maxPerDay}) exceeded for ${key}`);
    }

    const hourCutoff = nowMs - ONE_HOUR_MS;
    const hourCount = portal.timestamps.filter(ts => ts > hourCutoff).length;
    if (hourCount >= profile.maxPerHour) {
      throw Error(`Hourly rate cap (${profile.maxPerHour}) exceeded for ${key}`);
    }

    while (true) {
      nowMs = this._now();
      this._pruneTimestamps(portal, nowMs);
      const minCutoff = nowMs - ONE_MINUTE_MS;
      const inMinute = portal.timestamps.filter(ts => ts > minCutoff);
      if (inMinute.length < profile.maxPerMinute) break;
      const waitMs = Math.max(1, inMinute[0] + ONE_MINUTE_MS - nowMs + 1);
      await this._sleepWithSignal(waitMs, signal);
      assertNotPaused();
    }

    // Enforce jittered gap since last request
    nowMs = this._now();
    const baseFloor = Math.max(
      profile.minGapMs,
      portal.learnedMinGapMs,
      portal.currentGapMs,
    );
    const jitterSpan = Math.max(0, profile.maxGapMs - profile.minGapMs);
    const jitter = jitterSpan > 0 ? Math.round(this._random() * jitterSpan) : 0;
    const requiredGap = baseFloor + jitter;
    if (portal.lastAcquireAt > 0 && requiredGap > 0) {
      const elapsed = nowMs - portal.lastAcquireAt;
      if (elapsed < requiredGap) {
        await this._sleepWithSignal(requiredGap - elapsed, signal);
        assertNotPaused();
      }
    }

    const acquiredAt = this._now();
    portal.timestamps.push(acquiredAt);
    portal.lastAcquireAt = acquiredAt;
    portal.lastUpdatedAt = acquiredAt;
    if (portal.state === 'backing_off' && acquiredAt >= portal.cooldownUntil) {
      portal.state = 'closed';
      portal.consecutive429s = 0;
    }
    return acquiredAt;
  }

  attachResponseTelemetry(page, site) {
    if (!page || typeof page.on !== 'function') {
      return () => {};
    }
    const { key } = this._ensurePortal(site);
    const handler = response => {
      try {
        const url = typeof response?.url === 'function' ? response.url() : '';
        if (!url || !isSiteOrLoopbackHost(url, key)) return;
        const resourceType = extractResourceType(response);
        if (resourceType !== null && !TELEMETRY_RESOURCE_TYPES.has(resourceType)) return;
        const status = typeof response?.status === 'function' ? response.status() : null;
        if (!Number.isFinite(status)) return;
        const retryAfterHeader = extractRetryAfterHeader(response);
        this.recordResponse(key, { status, retryAfterHeader, passive: true });
      } catch {
        // Passive telemetry must never break page navigation
      }
    };
    page.on('response', handler);
    return () => {
      if (typeof page.off === 'function') {
        page.off('response', handler);
      } else if (typeof page.removeListener === 'function') {
        page.removeListener('response', handler);
      }
    };
  }

  recordResponse(site, { status, retryAfterHeader = null, latencyMs = null, passive = false } = {}) {
    const { portal, profile } = this._ensurePortal(site);
    const nowMs = this._now();
    portal.lastHttpStatus = status;
    portal.lastUpdatedAt = nowMs;

    if (status === 429 || status === 503) {
      portal.consecutive429s += 1;
      const retryMs = parseRetryAfterMs(retryAfterHeader, nowMs);
      const baseMinGap = profile.minGapMs > 0 ? profile.minGapMs : 1000;
      portal.currentGapMs = Math.min(
        MAX_BACKOFF_GAP_MS,
        Math.max(baseMinGap, portal.currentGapMs || baseMinGap) * 2,
      );
      portal.learnedMinGapMs = Math.min(
        MAX_BACKOFF_GAP_MS,
        Math.max(portal.learnedMinGapMs, Math.round(portal.currentGapMs * 0.5)),
      );
      const waitMs = retryMs !== null ? Math.max(retryMs, portal.currentGapMs) : portal.currentGapMs;
      portal.cooldownUntil = Math.max(portal.cooldownUntil, nowMs + waitMs);
      portal.lastReason = `HTTP ${status}`;
      if (portal.state !== 'paused_human_gate' && portal.state !== 'paused_manual') {
        portal.state = portal.consecutive429s >= 2 ? 'open_rate_limit' : 'backing_off';
      }
      return;
    }

    if (status === 403) {
      portal.consecutive429s += 1;
      portal.lastReason = 'HTTP 403';
      if (
        portal.consecutive429s >= 2 &&
        portal.state !== 'paused_human_gate' &&
        portal.state !== 'paused_manual'
      ) {
        portal.state = 'open_rate_limit';
      }
      return;
    }

    if (status >= 200 && status < 300) {
      let latencySpiked = false;
      if (Number.isFinite(latencyMs) && latencyMs >= 0) {
        if (portal.recentLatencies.length >= 5) {
          const median = medianOf(portal.recentLatencies);
          if (latencyMs > 3 * median && latencyMs > 1500) {
            latencySpiked = true;
            const baseGap = Math.max(profile.minGapMs > 0 ? profile.minGapMs : 500, portal.currentGapMs);
            portal.currentGapMs = Math.min(MAX_BACKOFF_GAP_MS, Math.round(baseGap * 1.5));
            portal.lastReason = 'high_latency';
          }
        }
        portal.recentLatencies.push(latencyMs);
        if (portal.recentLatencies.length > MAX_LATENCY_SAMPLES) {
          portal.recentLatencies.shift();
        }
      }

      if (!latencySpiked && !passive) {
        portal.consecutive429s = 0;
        const floorGap = Math.max(profile.minGapMs, portal.learnedMinGapMs);
        portal.currentGapMs = Math.max(floorGap, Math.round(portal.currentGapMs * 0.9));
        if (portal.state === 'backing_off' && nowMs >= portal.cooldownUntil) {
          portal.state = 'closed';
        }
      }
    }
  }

  recordSuccess(site) {
    const { portal, profile } = this._ensurePortal(site);
    const nowMs = this._now();
    portal.consecutive429s = 0;
    const floorGap = Math.max(profile.minGapMs, portal.learnedMinGapMs);
    portal.currentGapMs = Math.max(floorGap, Math.round(portal.currentGapMs * 0.9));
    if (portal.state === 'backing_off' && nowMs >= portal.cooldownUntil) {
      portal.state = 'closed';
    }
    portal.lastUpdatedAt = nowMs;
  }

  tripHumanGate(site, gate) {
    const { portal } = this._ensurePortal(site);
    portal.state = 'paused_human_gate';
    if (gate && typeof gate === 'object') {
      portal.lastReason = String(gate.kind || gate.reason || 'human_gate');
    } else {
      portal.lastReason = gate ? String(gate) : 'human_gate';
    }
    portal.lastUpdatedAt = this._now();
  }

  pausePortal(site, reason = 'manual') {
    const { portal } = this._ensurePortal(site);
    portal.state = 'paused_manual';
    portal.lastReason = reason ? String(reason) : 'manual';
    portal.lastUpdatedAt = this._now();
  }

  resumePortal(site) {
    const { portal } = this._ensurePortal(site);
    portal.state = 'closed';
    portal.consecutive429s = 0;
    portal.cooldownUntil = 0;
    portal.lastReason = 'resumed';
    portal.lastUpdatedAt = this._now();
  }

  snapshot() {
    const nowMs = this._now();
    const out = {};
    for (const [site, portal] of this._portals.entries()) {
      this._pruneTimestamps(portal, nowMs);
      const minCutoff = nowMs - ONE_MINUTE_MS;
      const hourCutoff = nowMs - ONE_HOUR_MS;
      out[site] = {
        state: portal.state,
        currentGapMs: portal.currentGapMs,
        learnedMinGapMs: portal.learnedMinGapMs,
        cooldownUntil: portal.cooldownUntil,
        consecutive429s: portal.consecutive429s,
        counts: {
          last1m: portal.timestamps.filter(ts => ts > minCutoff).length,
          last1h: portal.timestamps.filter(ts => ts > hourCutoff).length,
          last24h: portal.timestamps.length,
        },
        lastHttpStatus: portal.lastHttpStatus,
        lastReason: portal.lastReason,
        lastUpdatedAt: portal.lastUpdatedAt,
      };
    }
    return out;
  }

  exportLearnedState() {
    const out = {};
    for (const [site, portal] of this._portals.entries()) {
      out[site] = {
        state: portal.state,
        currentGapMs: portal.currentGapMs,
        learnedMinGapMs: portal.learnedMinGapMs,
        cooldownUntil: portal.cooldownUntil,
        consecutive429s: portal.consecutive429s,
        lastHttpStatus: portal.lastHttpStatus,
        lastReason: portal.lastReason,
        lastUpdatedAt: portal.lastUpdatedAt,
      };
    }
    return out;
  }

  hydrateLearnedState(saved) {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [site, entry] of Object.entries(saved)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const { portal, profile } = this._ensurePortal(site);
      if (typeof entry.state === 'string' && VALID_STATES.has(entry.state)) {
        portal.state = entry.state;
      }
      if (Number.isFinite(entry.currentGapMs) && entry.currentGapMs >= 0) {
        portal.currentGapMs = Math.min(MAX_BACKOFF_GAP_MS, Math.max(profile.minGapMs, entry.currentGapMs));
      }
      if (Number.isFinite(entry.learnedMinGapMs) && entry.learnedMinGapMs >= 0) {
        portal.learnedMinGapMs = Math.min(MAX_BACKOFF_GAP_MS, Math.max(profile.minGapMs, entry.learnedMinGapMs));
      }
      if (Number.isFinite(entry.cooldownUntil) && entry.cooldownUntil >= 0) {
        portal.cooldownUntil = entry.cooldownUntil;
      }
      if (Number.isInteger(entry.consecutive429s) && entry.consecutive429s >= 0) {
        portal.consecutive429s = entry.consecutive429s;
      }
      if (Number.isFinite(entry.lastHttpStatus)) {
        portal.lastHttpStatus = entry.lastHttpStatus;
      }
      if (typeof entry.lastReason === 'string' || entry.lastReason === null) {
        portal.lastReason = entry.lastReason;
      }
      if (Number.isFinite(entry.lastUpdatedAt) || typeof entry.lastUpdatedAt === 'string' || entry.lastUpdatedAt === null) {
        portal.lastUpdatedAt = entry.lastUpdatedAt;
      }
    }
  }
}
