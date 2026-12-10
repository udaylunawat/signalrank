import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAutoApplyStore } from '../autoapply/store.mjs';
import {
  readCrystallizationEconomics,
  startDashboardServer,
} from '../autoapply/dashboard_server.mjs';

function makeTempPilotDir() {
  return mkdtempSync(join(tmpdir(), 'aa-econ-test-'));
}

function seedStore(pilotDir) {
  const dbPath = join(pilotDir, 'autoapply.db');
  const store = openAutoApplyStore(dbPath);
  try {
    store.db.prepare(`
      INSERT INTO crystallization_events
        (key, site, step, tier_used, simplify_filled, autoapply_filled, llm_calls, llm_cost_usd, readback_ok, demoted, elapsed_ms, ts)
      VALUES
        ('job-1', 'greenhouse', 'fill', 1, 8, 2, 0, 0.0, 1, 0, 120, '2026-12-10T01:00:00Z'),
        ('job-2', 'lever', 'fill', 2, 6, 4, 2, 0.004, 1, 0, 450, '2026-12-10T02:00:00Z'),
        ('job-3', 'workday', 'fill', 3, 2, 8, 5, 0.012, 0, 1, 1800, '2026-12-10T03:00:00Z'),
        ('job-4', 'greenhouse', 'fill', 1, 9, 1, 0, 0.0, 1, 0, 100, '2026-12-10T04:00:00Z')
    `).run();

    store.db.prepare(`
      INSERT INTO playbooks
        (site, version, tier, spec_json, success_streak, failure_count, demotion_reason, updated_at)
      VALUES
        ('workday', 1, 3, '[]', 0, 3, 'readback_mismatch', '2026-12-10T03:00:00Z'),
        ('greenhouse', 1, 1, '[]', 5, 0, NULL, '2026-12-10T04:00:00Z')
    `).run();
  } finally {
    store.close();
  }
}

test('readCrystallizationEconomics returns available: false when autoapply.db is absent', () => {
  const pilotDir = makeTempPilotDir();
  try {
    const res = readCrystallizationEconomics(pilotDir);
    assert.deepEqual(res, { available: false, economics: null, playbooks: [] });
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('readCrystallizationEconomics returns accurate, PII-free economics and playbooks', () => {
  const pilotDir = makeTempPilotDir();
  try {
    seedStore(pilotDir);
    const res = readCrystallizationEconomics(pilotDir);
    assert.equal(res.available, true);
    assert.ok(res.economics);
    assert.equal(res.economics.totalEvents, 4);
    assert.equal(res.economics.tierShares.tier1, 0.5);
    assert.equal(res.economics.tierShares.tier2, 0.25);
    assert.equal(res.economics.tierShares.tier3, 0.25);
    // simplify_filled = 8+6+2+9 = 25; autoapply_filled = 2+4+8+1 = 15; total = 40
    assert.equal(res.economics.simplifyShare, 25 / 40);
    assert.equal(res.economics.autoapplyShare, 15 / 40);
    assert.equal(res.economics.llmCallsTotal, 7);
    assert.ok(Math.abs(res.economics.llmCostUsdTotal - 0.016) < 1e-9);
    assert.equal(res.economics.readbackIntegrityPct, 75);
    assert.equal(res.economics.demotionCount, 1);

    assert.equal(res.playbooks.length, 2);
    assert.equal(res.playbooks[0].site, 'workday');
    assert.equal(res.playbooks[0].failure_count, 3);
    assert.equal(res.playbooks[0].demotion_reason, 'readback_mismatch');

    const serialized = JSON.stringify(res);
    assert.ok(!serialized.includes('@'));
    assert.ok(!serialized.includes('candidate'));
  } finally {
    rmSync(pilotDir, { recursive: true, force: true });
  }
});

test('GET /api/economics and GET /api/status serve crystallization economics on loopback', async (t) => {
  const pilotDir = makeTempPilotDir();
  seedStore(pilotDir);
  let handle = null;
  try {
    try {
      handle = await startDashboardServer({ pilotDir, host: '127.0.0.1', port: 0 });
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        t.skip(`Loopback bind blocked in sandbox (${err.code})`);
        return;
      }
      throw err;
    }

    const base = handle.url;

    const econRes = await fetch(`${base}/api/economics`);
    assert.equal(econRes.status, 200);
    const econ = await econRes.json();
    assert.equal(econ.available, true);
    assert.equal(econ.economics.totalEvents, 4);
    assert.equal(econ.playbooks[0].site, 'workday');

    const statusRes = await fetch(`${base}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.ok(status.crystallization_economics);
    assert.equal(status.crystallization_economics.available, true);
    assert.equal(status.crystallization_economics.economics.demotionCount, 1);
  } finally {
    if (handle) {
      await handle.close();
    }
    rmSync(pilotDir, { recursive: true, force: true });
  }
});
