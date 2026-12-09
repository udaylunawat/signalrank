import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  PACE_PROFILES,
  PortalRateGovernor,
  parseRetryAfterMs,
} from '../autoapply/rate_governor.mjs';

function makeClock(startMs = 1_700_000_000_000) {
  let current = startMs;
  const sleeps = [];
  return {
    now: () => current,
    sleep: async ms => {
      sleeps.push(ms);
      current += ms;
    },
    advance: ms => {
      current += ms;
    },
    sleeps,
  };
}

test('PACE_PROFILES exposes expected conservative, balanced, and fast_test profiles', () => {
  assert.deepEqual(PACE_PROFILES.conservative, {
    minGapMs: 2000,
    maxGapMs: 4000,
    maxPerMinute: 6,
    maxPerHour: 30,
    maxPerDay: 100,
  });
  assert.deepEqual(PACE_PROFILES.balanced, {
    minGapMs: 1500,
    maxGapMs: 3000,
    maxPerMinute: 10,
    maxPerHour: 60,
    maxPerDay: 200,
  });
  assert.deepEqual(PACE_PROFILES.fast_test, {
    minGapMs: 0,
    maxGapMs: 0,
    maxPerMinute: 1000,
    maxPerHour: 10000,
    maxPerDay: 100000,
  });
});

test('parseRetryAfterMs parses delta-seconds, HTTP-date, clamps to 0..600000, and rejects invalid', () => {
  const nowMs = Date.UTC(2026, 11, 5, 12, 0, 0);
  assert.equal(parseRetryAfterMs('30', nowMs), 30000);
  assert.equal(parseRetryAfterMs('0', nowMs), 0);
  assert.equal(parseRetryAfterMs('1.5', nowMs), 1500);
  assert.equal(parseRetryAfterMs(12, nowMs), 12000);
  assert.equal(parseRetryAfterMs('9999', nowMs), 600000);

  const futureDate = new Date(nowMs + 45000).toUTCString();
  assert.equal(parseRetryAfterMs(futureDate, nowMs), 45000);

  const farFutureDate = new Date(nowMs + 1_200_000).toUTCString();
  assert.equal(parseRetryAfterMs(farFutureDate, nowMs), 600000);

  const pastDate = new Date(nowMs - 10000).toUTCString();
  assert.equal(parseRetryAfterMs(pastDate, nowMs), 0);

  for (const invalid of [null, undefined, '', '   ', '-5', -1, 'not-a-date', {}]) {
    assert.equal(parseRetryAfterMs(invalid, nowMs), null);
  }
});

test('acquire enforces jittered spacing, 1m wait, and hourly/daily caps independently per portal', async () => {
  const clock = makeClock();
  const gov = new PortalRateGovernor({
    profile: 'balanced',
    overrides: {
      naukri: { maxPerMinute: 2, maxPerHour: 3, maxPerDay: 4 },
    },
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0.5, // midpoint of 1500..3000 => 1500 + 750 = 2250ms
  });

  await gov.acquire('naukri');
  assert.equal(clock.sleeps.length, 0);

  // Second acquire waits jittered gap 2250ms
  await gov.acquire('naukri');
  assert.deepEqual(clock.sleeps, [2250]);

  // Hirist is independent and does not wait on naukri's lastAcquireAt
  await gov.acquire('hirist');
  assert.deepEqual(clock.sleeps, [2250]);

  // Third naukri acquire hits maxPerMinute=2, so it waits until 1m window clears (~57751ms)
  await gov.acquire('naukri');
  assert.equal(clock.sleeps.length, 2);
  assert.ok(clock.sleeps[1] >= 57000);

  // Fourth naukri acquire hits maxPerHour=3 and throws
  await assert.rejects(() => gov.acquire('naukri'), /Hourly rate cap/);

  // fast_test profile does not sleep
  const fastGov = new PortalRateGovernor({ profile: 'fast_test', now: clock.now, sleep: clock.sleep });
  const before = clock.sleeps.length;
  await fastGov.acquire('cutshort');
  await fastGov.acquire('cutshort');
  assert.equal(clock.sleeps.length, before);
});

test('AIMD backoff on 429/503/403, Retry-After cooldown, and 2xx decay/latency spike', async () => {
  const clock = makeClock();
  const gov = new PortalRateGovernor({
    profile: 'balanced',
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0,
  });

  // First 429 -> backing_off, gap doubles 1500 -> 3000, Retry-After 10s
  gov.recordResponse('hirist', { status: 429, retryAfterHeader: '10' });
  let snap = gov.snapshot().hirist;
  assert.equal(snap.state, 'backing_off');
  assert.equal(snap.consecutive429s, 1);
  assert.equal(snap.currentGapMs, 3000);
  assert.equal(snap.cooldownUntil, clock.now() + 10000);
  assert.equal(gov.isPaused('hirist'), false);

  // Acquiring while in backing_off sleeps out cooldown
  await gov.acquire('hirist');
  assert.equal(clock.sleeps[0], 10000);
  assert.equal(gov.snapshot().hirist.state, 'closed');
  gov.recordSuccess('hirist');

  // Two consecutive 429/503 -> open_rate_limit and acquire throws
  gov.recordResponse('hirist', { status: 503 });
  assert.equal(gov.snapshot().hirist.state, 'backing_off');
  gov.recordResponse('hirist', { status: 429 });
  snap = gov.snapshot().hirist;
  assert.equal(snap.state, 'open_rate_limit');
  assert.equal(gov.isPaused('hirist'), true);
  await assert.rejects(() => gov.acquire('hirist'), /paused \(open_rate_limit\)/);

  // Resume and test 403 escalation
  gov.resumePortal('hirist');
  assert.equal(gov.isPaused('hirist'), false);
  gov.recordResponse('hirist', { status: 403 });
  assert.equal(gov.snapshot().hirist.state, 'closed');
  gov.recordResponse('hirist', { status: 403 });
  assert.equal(gov.snapshot().hirist.state, 'open_rate_limit');

  // Resume and test 2xx latency spike & decay
  gov.resumePortal('hirist');
  for (let i = 0; i < 5; i += 1) {
    gov.recordResponse('hirist', { status: 200, latencyMs: 500 });
  }
  const beforeSpike = gov.snapshot().hirist.currentGapMs;
  gov.recordResponse('hirist', { status: 200, latencyMs: 2500 }); // > 3*500 and > 1500
  const afterSpike = gov.snapshot().hirist.currentGapMs;
  assert.ok(afterSpike > beforeSpike);
  assert.equal(gov.snapshot().hirist.lastReason, 'high_latency');

  // Normal 2xx decays currentGapMs by 10% toward learnedMinGapMs
  gov.recordResponse('hirist', { status: 200, latencyMs: 400 });
  assert.ok(gov.snapshot().hirist.currentGapMs <= afterSpike);
});

test('human gate, manual pause, resume, export/hydrate, and abort signal', async () => {
  const clock = makeClock();
  const gov = new PortalRateGovernor({ profile: 'balanced', now: clock.now, sleep: clock.sleep });

  gov.tripHumanGate('naukri', 'captcha_challenge');
  assert.equal(gov.isPaused('naukri'), true);
  await assert.rejects(() => gov.acquire('naukri'), /captcha_challenge/);

  gov.tripHumanGate('hirist', { kind: 'login_required', reason: 'session_expired' });
  assert.equal(gov.snapshot().hirist.lastReason, 'login_required');
  gov.tripHumanGate('instahyre', { reason: 'otp_required' });
  assert.equal(gov.snapshot().instahyre.lastReason, 'otp_required');

  gov.pausePortal('cutshort', 'operator_pause');
  assert.equal(gov.isPaused('cutshort'), true);
  await assert.rejects(() => gov.acquire('cutshort'), /operator_pause/);

  const saved = gov.exportLearnedState();
  const gov2 = new PortalRateGovernor({ profile: 'balanced', now: clock.now, sleep: clock.sleep });
  gov2.hydrateLearnedState(saved);
  assert.equal(gov2.isPaused('naukri'), true);
  assert.equal(gov2.isPaused('cutshort'), true);

  gov2.resumePortal('naukri');
  assert.equal(gov2.isPaused('naukri'), false);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => gov2.acquire('naukri', { signal: ac.signal }), /aborted/);
});

test('attachResponseTelemetry passively records first-party and loopback responses only', () => {
  const clock = makeClock();
  const gov = new PortalRateGovernor({ profile: 'balanced', now: clock.now, sleep: clock.sleep });
  const emitter = new EventEmitter();

  const unsubscribe = gov.attachResponseTelemetry(emitter, 'naukri');

  // Third-party tracker should be ignored
  emitter.emit('response', {
    url: () => 'https://analytics.thirdparty.invalid/collect',
    status: () => 429,
    headers: () => ({ 'retry-after': '60' }),
  });
  assert.equal(gov.snapshot().naukri.consecutive429s, 0);

  // First-party host should be recorded
  emitter.emit('response', {
    url: () => 'https://www.naukri.com/jobapi/v3/search',
    status: () => 429,
    headers: () => ({ 'retry-after': '5' }),
  });
  assert.equal(gov.snapshot().naukri.consecutive429s, 1);
  assert.equal(gov.snapshot().naukri.lastHttpStatus, 429);

  // Loopback host should also be recorded, but passive 200 must NOT reset consecutive429s
  emitter.emit('response', {
    url: () => 'http://127.0.0.1:4123/apply',
    status: () => 200,
    headers: () => ({}),
    request: () => ({ resourceType: () => 'fetch' }),
  });
  assert.equal(gov.snapshot().naukri.consecutive429s, 1);
  assert.equal(gov.snapshot().naukri.lastHttpStatus, 200);

  // Explicit recordSuccess resets consecutive429s
  gov.recordSuccess('naukri');
  assert.equal(gov.snapshot().naukri.consecutive429s, 0);

  unsubscribe();
  emitter.emit('response', {
    url: () => 'https://www.naukri.com/jobapi/v3/search',
    status: () => 429,
    headers: () => ({}),
    request: () => ({ resourceType: () => 'xhr' }),
  });
  assert.equal(gov.snapshot().naukri.consecutive429s, 0);
});

test('waitIfCoolingDown skips inter-job jitter/budget when healthy, waits on 429 cooldown, and throws when paused', async () => {
  let clock = 1_000_000;
  const sleeps = [];
  const gov = new PortalRateGovernor({
    profile: 'balanced',
    now: () => clock,
    sleep: async ms => {
      sleeps.push(ms);
      clock += ms;
    },
    random: () => 0.5,
  });

  await gov.acquire('hirist');
  assert.equal(gov.snapshot().hirist.counts.last1m, 1);
  assert.equal(sleeps.length, 0);

  // Calling waitIfCoolingDown repeatedly inside the same job must NOT sleep or burn tokens
  await gov.waitIfCoolingDown('hirist');
  await gov.waitIfCoolingDown('hirist');
  assert.equal(sleeps.length, 0);
  assert.equal(gov.snapshot().hirist.counts.last1m, 1);

  // If a mid-job 429 with Retry-After triggers, waitIfCoolingDown must obey cooldown
  gov.recordResponse('hirist', { status: 429, retryAfterHeader: '4' });
  await gov.waitIfCoolingDown('hirist');
  assert.deepEqual(sleeps, [4000]);
  assert.equal(gov.snapshot().hirist.state, 'closed');
  assert.equal(gov.snapshot().hirist.counts.last1m, 1);

  // If portal is paused, waitIfCoolingDown must fail closed immediately
  gov.pausePortal('hirist', 'manual_stop');
  await assert.rejects(() => gov.waitIfCoolingDown('hirist'), /paused/);
});

test('P1-3: interleaved 429 + static asset 200s/403s do not reset backoff or trip circuit, and cross-portal hosts are ignored', () => {
  const clock = makeClock();
  const gov = new PortalRateGovernor({ profile: 'balanced', now: clock.now, sleep: clock.sleep });
  const emitter = new EventEmitter();

  const unsubscribe = gov.attachResponseTelemetry(emitter, 'greenhouse');

  // Cross-portal host (naukri.com on greenhouse listener) must be ignored
  emitter.emit('response', {
    url: () => 'https://www.naukri.com/jobapi/v3/search',
    status: () => 429,
    headers: () => ({ 'retry-after': '10' }),
    request: () => ({ resourceType: () => 'xhr' }),
  });
  assert.equal(gov.snapshot().greenhouse.consecutive429s, 0);
  assert.equal(gov.snapshot().greenhouse.state, 'closed');

  // Static asset 403s must be ignored and never trip open_rate_limit
  for (const rt of ['image', 'script', 'stylesheet', 'font', 'media', 'other']) {
    emitter.emit('response', {
      url: () => `https://boards.greenhouse.io/assets/file.${rt}`,
      status: () => 403,
      headers: () => ({}),
      request: () => ({ resourceType: () => rt }),
    });
  }
  assert.equal(gov.snapshot().greenhouse.consecutive429s, 0);
  assert.equal(gov.snapshot().greenhouse.state, 'closed');

  // Real API 429 enters backing_off
  emitter.emit('response', {
    url: () => 'https://boards.greenhouse.io/api/v1/apply',
    status: () => 429,
    headers: () => ({ 'retry-after': '5' }),
    request: () => ({ resourceType: () => 'fetch' }),
  });
  const afterFirst429 = gov.snapshot().greenhouse;
  assert.equal(afterFirst429.state, 'backing_off');
  assert.equal(afterFirst429.consecutive429s, 1);
  const gapAfter429 = afterFirst429.currentGapMs;

  // Interleaved static image/script 200s must NOT reset consecutive429s or decay backoff
  emitter.emit('response', {
    url: () => 'https://boards.greenhouse.io/assets/logo.png',
    status: () => 200,
    headers: () => ({}),
    request: () => ({ resourceType: () => 'image' }),
  });
  emitter.emit('response', {
    url: () => 'https://boards.greenhouse.io/assets/app.js',
    status: () => 200,
    headers: () => ({}),
    request: () => ({ resourceType: () => 'script' }),
  });
  assert.equal(gov.snapshot().greenhouse.consecutive429s, 1);
  assert.equal(gov.snapshot().greenhouse.currentGapMs, gapAfter429);

  // Even a passive document/xhr 200 must NOT reset consecutive429s
  emitter.emit('response', {
    url: () => 'https://boards.greenhouse.io/embed/job_app',
    status: () => 200,
    headers: () => ({}),
    request: () => ({ resourceType: () => 'document' }),
  });
  assert.equal(gov.snapshot().greenhouse.consecutive429s, 1);
  assert.equal(gov.snapshot().greenhouse.currentGapMs, gapAfter429);

  // Second 429 escalates to open_rate_limit
  emitter.emit('response', {
    url: () => 'https://boards.greenhouse.io/api/v1/apply',
    status: () => 429,
    headers: () => ({}),
    request: () => ({ resourceType: () => 'xhr' }),
  });
  assert.equal(gov.snapshot().greenhouse.consecutive429s, 2);
  assert.equal(gov.snapshot().greenhouse.state, 'open_rate_limit');

  unsubscribe();
});

test('P2 #16: rejects maxPerMinute <= 0, clears expired backing_off in waitIfCoolingDown, and cleans up abort timer', async () => {
  // Reject maxPerMinute <= 0 globally and per-site
  assert.throws(
    () => new PortalRateGovernor({ overrides: { maxPerMinute: 0 } }),
    /maxPerMinute must be > 0/,
  );
  assert.throws(
    () => new PortalRateGovernor({ overrides: { maxPerMinute: -5 } }),
    /maxPerMinute must be > 0/,
  );
  assert.throws(
    () => new PortalRateGovernor({ overrides: { naukri: { maxPerMinute: 0 } } }),
    /maxPerMinute must be > 0/,
  );

  // Clear expired backing_off cleanly in waitIfCoolingDown without sleeping
  const clock = makeClock();
  const gov = new PortalRateGovernor({ profile: 'balanced', now: clock.now, sleep: clock.sleep });
  gov.recordResponse('lever', { status: 429, retryAfterHeader: '3' });
  assert.equal(gov.snapshot().lever.state, 'backing_off');
  clock.advance(5000); // cooldown already expired before waitIfCoolingDown
  await gov.waitIfCoolingDown('lever');
  assert.equal(clock.sleeps.length, 0);
  assert.equal(gov.snapshot().lever.state, 'closed');

  // Default setTimeout sleep clears timer and rejects promptly on abort
  const realGov = new PortalRateGovernor({ profile: 'balanced' });
  realGov.recordResponse('ashby', { status: 429, retryAfterHeader: '60' });
  const ac = new AbortController();
  const start = Date.now();
  const waitPromise = realGov.waitIfCoolingDown('ashby', { signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(() => waitPromise, /aborted/);
  assert.ok(Date.now() - start < 1000);
});


test('Fix #13: resets consecutive429s on backing_off expiration and serializes concurrent acquire()', async () => {
  const clock = makeClock();
  const gov = new PortalRateGovernor({ profile: 'fast_test', now: clock.now, sleep: clock.sleep });

  // One 429 -> backing_off with consecutive429s = 1
  gov.recordResponse('greenhouse', { status: 429, retryAfterHeader: '2' });
  assert.equal(gov.snapshot().greenhouse.consecutive429s, 1);
  assert.equal(gov.snapshot().greenhouse.state, 'backing_off');

  // Cooldown expires -> waitIfCoolingDown resets consecutive429s to 0
  clock.advance(3000);
  await gov.waitIfCoolingDown('greenhouse');
  assert.equal(gov.snapshot().greenhouse.state, 'closed');
  assert.equal(gov.snapshot().greenhouse.consecutive429s, 0);

  // Same via acquire() directly
  gov.recordResponse('lever', { status: 429, retryAfterHeader: '2' });
  assert.equal(gov.snapshot().lever.consecutive429s, 1);
  clock.advance(3000);
  await gov.acquire('lever');
  assert.equal(gov.snapshot().lever.state, 'closed');
  assert.equal(gov.snapshot().lever.consecutive429s, 0);

  // Concurrent Promise.all([acquire(), acquire()])
  const [t1, t2] = await Promise.all([gov.acquire('ashby'), gov.acquire('ashby')]);
  assert.ok(Number.isFinite(t1));
  assert.ok(Number.isFinite(t2));
  assert.equal(gov.snapshot().ashby.counts.last1m, 2);
});
