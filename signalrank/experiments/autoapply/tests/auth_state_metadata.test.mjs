import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readNaukriState } from '../autoapply/auth_state_metadata.mjs';

function stateFile(t, data, mode = 0o600) {
  const directory = mkdtempSync(join(tmpdir(), 'auth-state-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.json');
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data), { mode });
  return path;
}
const fixture = () => ({ cookies: [{ name: 'synthetic', value: 'PRIVATE_SENTINEL', domain: '.naukri.com', path: '/' }],
  origins: [{ origin: 'https://www.naukri.com', localStorage: [{ name: 'synthetic', value: 'PRIVATE_SENTINEL' }] }] });

test('only metadata is reportable while scoped state remains local', t => {
  const result = readNaukriState(stateFile(t, fixture()));
  assert.equal(result.state.cookies[0].value, 'PRIVATE_SENTINEL');
  assert.deepEqual(result.metadata, { cookies: 1, origins: 1, indexed_db_origins: 0, values_logged: false });
  assert.ok(!JSON.stringify(result.metadata).includes('PRIVATE_SENTINEL'));
});
test('rejects unrelated and deceptive cookie domains', t => {
  for (const domain of ['naukri.com.example.invalid', 'notnaukri.com', 'example.invalid']) {
    const state = fixture(); state.cookies[0].domain = domain;
    assert.throws(() => readNaukriState(stateFile(t, state)), /Naukri scoped/);
  }
});
test('rejects untrusted origins and insecure file permissions', t => {
  for (const origin of ['http://www.naukri.com', 'https://example.invalid', 'https://user@www.naukri.com']) {
    const state = fixture(); state.origins[0].origin = origin;
    assert.throws(() => readNaukriState(stateFile(t, state)), /HTTPS Naukri/);
  }
  if (process.platform !== 'win32') assert.throws(() => readNaukriState(stateFile(t, fixture(), 0o644)), /accessible/);
});
test('parse failures do not echo authentication contents', t => {
  assert.throws(() => readNaukriState(stateFile(t, '{PRIVATE_SENTINEL')), error =>
    error.message === 'Authentication state could not be parsed');
});
