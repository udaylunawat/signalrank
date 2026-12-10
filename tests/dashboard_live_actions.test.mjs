import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { startDashboardServer } from '../autoapply/dashboard_server.mjs';

function makeTempPilotDir() {
  const dir = mkdtempSync(join(tmpdir(), 'autoapply-live-actions-'));
  writeFileSync(
    join(dir, 'pilot-ledger.json'),
    JSON.stringify({ candidate: 'Test Candidate', email: 'test@example.com' }, null, 2),
  );
  return dir;
}

function createMockChild(pid = 42424) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killedWith = null;
  child.kill = (sig) => {
    child.killedWith = sig;
    child.emit('exit', 0);
  };
  return child;
}

async function withLoopbackServer(options, fn) {
  let srv = null;
  try {
    srv = await startDashboardServer({ host: '127.0.0.1', port: 0, ...options });
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      return { skipped: true, reason: err.code };
    }
    throw err;
  }
  try {
    await fn(srv);
    return { skipped: false };
  } finally {
    await srv.close();
  }
}

test('managed runner: allowlisted spawn, SSE runner_log, 409 conflict guard, and POST /api/runner/stop', async (t) => {
  const pilotDir = makeTempPilotDir();
  const spawnedCalls = [];
  let mockChild = null;

  try {
    const res = await withLoopbackServer(
      {
        pilotDir,
        spawnRunnerFn: (cmd, args, opts) => {
          spawnedCalls.push({ cmd, args, opts });
          mockChild = createMockChild(51515);
          return mockChild;
        },
      },
      async (srv) => {
        const sseAbort = new AbortController();
        const sseRes = await fetch(`${srv.url}/api/events`, { signal: sseAbort.signal });
        assert.equal(sseRes.status, 200);
        const sseReader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        let sseBuffer = '';

        const spawnRes = await fetch(`${srv.url}/api/control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'dry_run' }),
        });
        assert.equal(spawnRes.status, 200);
        const spawnBody = await spawnRes.json();
        assert.equal(spawnBody.ok, true);
        assert.equal(spawnBody.mode, 'spawned');
        assert.equal(spawnBody.active_runner.running, true);
        assert.equal(spawnBody.active_runner.action, 'dry_run');
        assert.equal(spawnBody.active_runner.pid, 51515);

        assert.equal(spawnedCalls.length, 1);
        assert.equal(spawnedCalls[0].opts.shell, false);
        assert.ok(spawnedCalls[0].args.includes('--dry-run'));

        // Emit stdout line with an email to verify redaction + SSE streaming
        mockChild.stdout.write('Processing candidate@example.com\n');

        // Read SSE chunks until runner_log arrives
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && !sseBuffer.includes('event: runner_log')) {
          const { value, done } = await sseReader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
        assert.ok(sseBuffer.includes('event: runner_log'));
        assert.ok(sseBuffer.includes('[redacted-email]'));
        assert.ok(!sseBuffer.includes('candidate@example.com'));

        // Single-executor 409 conflict guard
        const conflictRes = await fetch(`${srv.url}/api/control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'run_batch' }),
        });
        assert.equal(conflictRes.status, 409);
        const conflictBody = await conflictRes.json();
        assert.equal(conflictBody.error, 'executor_already_running');

        // Stop runner cleanly
        const stopRes = await fetch(`${srv.url}/api/runner/stop`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        assert.equal(stopRes.status, 200);
        const stopBody = await stopRes.json();
        assert.equal(stopBody.ok, true);
        assert.equal(stopBody.stopped, true);
        assert.equal(mockChild.killedWith, 'SIGTERM');

        sseAbort.abort();
      },
    );
    if (res.skipped) {
      t.skip(`Loopback socket bind blocked in sandbox (${res.reason})`);
    }
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('POST /api/evolve/promote: eligible promotion, ineligible rejection, and invalid site 400', async (t) => {
  const pilotDir = makeTempPilotDir();
  try {
    const res = await withLoopbackServer(
      {
        pilotDir,
        promoteFn: async ({ site, apply }) => {
          if (site === 'greenhouse') {
            return { status: apply ? 'promoted' : 'eligible_dry_run', site, fromTier: 2, toTier: 1 };
          }
          return { status: 'rejected', site, failedGates: ['loopback_probe_failed'] };
        },
      },
      async (srv) => {
        const badRes = await fetch(`${srv.url}/api/evolve/promote`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ site: '../bad-site' }),
        });
        assert.equal(badRes.status, 400);

        const okRes = await fetch(`${srv.url}/api/evolve/promote`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ site: 'greenhouse', apply: true }),
        });
        assert.equal(okRes.status, 200);
        const okBody = await okRes.json();
        assert.equal(okBody.ok, true);
        assert.equal(okBody.report.status, 'promoted');

        const rejRes = await fetch(`${srv.url}/api/evolve/promote`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ site: 'lever', apply: true }),
        });
        assert.equal(rejRes.status, 200);
        const rejBody = await rejRes.json();
        assert.equal(rejBody.ok, false);
        assert.equal(rejBody.report.status, 'rejected');
      },
    );
    if (res.skipped) {
      t.skip(`Loopback socket bind blocked in sandbox (${res.reason})`);
    }
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});
