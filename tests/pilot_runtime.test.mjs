import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ATS_ALLOWED_HOSTS,
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_CDP_URL,
  createHandoverRequester,
  redactForStdout,
  validateDashboardUrl,
} from '../autoapply/pilot_runtime.mjs';

test('pilot_runtime exports expected constants', () => {
  assert.equal(DEFAULT_CDP_URL, 'ws://127.0.0.1:9222/devtools/browser');
  assert.ok(DEFAULT_ALLOWED_HOSTS.includes('naukri.com'));
  assert.ok(DEFAULT_ALLOWED_HOSTS.includes('hirist.tech'));
  assert.ok(ATS_ALLOWED_HOSTS.includes('boards.greenhouse.io'));
  assert.ok(ATS_ALLOWED_HOSTS.includes('*.myworkdayjobs.com'));
});

test('validateDashboardUrl accepts loopback http URLs and rejects others', () => {
  assert.equal(validateDashboardUrl(''), null);
  assert.equal(validateDashboardUrl('http://127.0.0.1:4317/'), 'http://127.0.0.1:4317');
  assert.equal(validateDashboardUrl('http://localhost:4317'), 'http://localhost:4317');
  assert.throws(() => validateDashboardUrl('http://0.0.0.0:4317'), /loopback/i);
  assert.throws(() => validateDashboardUrl('https://127.0.0.1:4317'), /loopback/i);
  assert.throws(() => validateDashboardUrl('not-a-url'), /Invalid --dashboard-url/);
});

test('redactForStdout redacts filledFields value_preview recursively', () => {
  const input = {
    status: 'ok',
    filledFields: [
      { label: 'Email', value_preview: 'secret@example.com' },
      { label: 'Other' },
    ],
    nested: {
      filled_fields: [{ label: 'Phone', value_preview: '9999999999' }],
    },
  };
  const redacted = redactForStdout(input);
  assert.equal(redacted.filledFields[0].value_preview, '[redacted]');
  assert.equal(redacted.filledFields[1].label, 'Other');
  assert.equal(redacted.nested.filled_fields[0].value_preview, '[redacted]');
});

test('createHandoverRequester resolves via legacy resolver and times out cleanly', async () => {
  const announced = [];
  let resolver = null;
  const requester = createHandoverRequester(500, {
    announce: (msg) => announced.push(msg),
    setHandoverResolver: (fn) => { resolver = fn; },
    getHandoverResolver: () => resolver,
  });

  const pending = requester({ reason: 'manual_otp' });
  assert.equal(announced.length, 1);
  assert.equal(announced[0].status, 'handover_required');
  assert.equal(typeof resolver, 'function');

  resolver({ op: 'answer', text: '123456' });
  const reply = await pending;
  assert.deepEqual(reply, { op: 'answer', text: '123456' });

  const timeoutRequester = createHandoverRequester(20, { announce: () => {} });
  const timedOut = await timeoutRequester({ reason: 'timeout_test' });
  assert.equal(timedOut.abort, true);
  assert.equal(timedOut.reason, 'handover_timeout');
});
