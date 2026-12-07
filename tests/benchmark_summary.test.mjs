import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildSummary,
  parseArgs,
  renderMarkdown,
  resolvePilotDir,
} from '../scripts/benchmark_summary.mjs';

test('parseArgs parses flags and defaults dir to null', () => {
  assert.deepEqual(parseArgs([]), { dir: null, format: 'both' });
  assert.deepEqual(parseArgs(['--json-only']), { dir: null, format: 'json' });
  assert.deepEqual(parseArgs(['--markdown-only', '--dir', 'private/pilot-x']), {
    dir: resolve('private/pilot-x'),
    format: 'markdown',
  });
});

test('resolvePilotDir enforces precedence: argvDir > AUTOAPPLY_PILOT_DIR > latest private/*/pilot-ledger.json > error', () => {
  const root = mkdtempSync(join(tmpdir(), 'bench-resolve-'));
  try {
    const privateDir = join(root, 'private');
    mkdirSync(join(privateDir, 'pilot-2026-01-01'), { recursive: true });
    mkdirSync(join(privateDir, 'pilot-2026-02-01'), { recursive: true });
    mkdirSync(join(privateDir, 'pilot-2026-03-01-no-ledger'), { recursive: true });
    writeFileSync(join(privateDir, 'pilot-2026-01-01', 'pilot-ledger.json'), '{}');
    writeFileSync(join(privateDir, 'pilot-2026-02-01', 'pilot-ledger.json'), '{}');

    // 1. argvDir wins over env and private/
    assert.equal(
      resolvePilotDir('/tmp/explicit-pilot', {
        env: { AUTOAPPLY_PILOT_DIR: '/tmp/env-pilot' },
        repoRoot: root,
      }),
      resolve('/tmp/explicit-pilot'),
    );

    // 2. AUTOAPPLY_PILOT_DIR wins over private/
    assert.equal(
      resolvePilotDir(null, {
        env: { AUTOAPPLY_PILOT_DIR: '/tmp/env-pilot' },
        repoRoot: root,
      }),
      resolve('/tmp/env-pilot'),
    );

    // 3. Latest private/<pilot>/pilot-ledger.json lexicographically
    assert.equal(
      resolvePilotDir(null, { env: {}, repoRoot: root }),
      resolve(privateDir, 'pilot-2026-02-01'),
    );

    // 4. Explicit error when no pilot directory exists
    const emptyRoot = mkdtempSync(join(tmpdir(), 'bench-empty-'));
    try {
      assert.throws(
        () => resolvePilotDir(null, { env: {}, repoRoot: emptyRoot }),
        /No pilot directory found/,
      );
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildSummary sorts jobs and portals deterministically and renders exact JSON and Markdown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-summary-'));
  try {
    writeFileSync(join(dir, 'pilot-ledger.json'), JSON.stringify({
      playwright_attempts: [
        {
          id: 'att-naukri',
          site: 'naukri',
          key: 'naukri:300',
          status: 'submitted',
          created_at: '2026-12-01T10:02:00Z',
          updated_at: '2026-12-01T10:02:05Z',
          evidence_path: join(dir, 'naukri-evidence.json'),
        },
        {
          id: 'att-hirist-b',
          site: 'hirist',
          key: 'hirist:200',
          status: 'submitted',
          created_at: '2026-12-01T10:01:00Z',
          updated_at: '2026-12-01T10:01:04Z',
        },
        {
          id: 'att-hirist-a',
          site: 'hirist',
          key: 'hirist:200',
          status: 'submitted',
          created_at: '2026-12-01T10:01:00Z',
          updated_at: '2026-12-01T10:01:02Z',
        },
        {
          id: 'att-cutshort',
          site: 'cutshort',
          key: 'cutshort:100',
          status: 'unconfirmed',
          created_at: '2026-12-01T10:00:00Z',
          updated_at: '2026-12-01T10:00:03Z',
        },
        {
          id: 'att-skipped',
          site: 'hirist',
          key: 'hirist:999',
          status: 'blocked',
          created_at: '2026-12-01T09:59:00Z',
          updated_at: '2026-12-01T09:59:01Z',
        },
      ],
    }));

    writeFileSync(join(dir, 'cutshort-reconciliation.json'), JSON.stringify({
      attempt_id: 'att-cutshort',
      status_observed: 'applied',
    }));

    writeFileSync(join(dir, 'naukri-evidence.json'), JSON.stringify({
      attempt_id: 'att-naukri',
      chatbot_rounds: 2,
      handover_rounds: 1,
    }));

    writeFileSync(join(dir, 'benchmark-naukri-1.json'), JSON.stringify({
      wall_start: '2026-12-01T10:01:59Z',
      wall_end: '2026-12-01T10:02:05Z',
      elapsed_ms: 5000,
      category_elapsed_ms: { setup: 1000, execution: 4000 },
      stages: [
        { stage: 'naukri.resume_upload', elapsed_ms: 800 },
        { stage: 'naukri.submit_to_confirmation', elapsed_ms: 1200 },
        { stage: 'naukri.history_reconciliation', elapsed_ms: 400 },
      ],
    }));

    const summary = buildSummary(dir);

    assert.equal(summary.confirmed_submissions, 4);
    assert.deepEqual(
      summary.jobs.map((j) => [j.key, j.attempt_id, j.confirmation_status]),
      [
        ['cutshort:100', 'att-cutshort', 'reconciled_submitted'],
        ['hirist:200', 'att-hirist-a', 'submitted'],
        ['hirist:200', 'att-hirist-b', 'submitted'],
        ['naukri:300', 'att-naukri', 'submitted'],
      ],
    );
    assert.deepEqual(Object.keys(summary.portals), ['cutshort', 'hirist', 'naukri']);
    assert.deepEqual(summary.portals.naukri.totals, {
      elapsed_ms: 5000,
      setup_ms: 1000,
      execution_ms: 4000,
      resume_upload_ms: 800,
      submit_to_confirmation_ms: 1200,
      history_reconciliation_ms: 400,
      chatbot_rounds: 2,
      handover_rounds: 1,
    });

    const md = renderMarkdown(summary);
    assert.ok(md.includes('| cutshort:100 | cutshort | reconciled_submitted |'));
    assert.ok(md.includes('| naukri:300 | naukri | submitted | 5000 | 1000 | 4000 | 800 | 1200 | 400 | 2 | 1 | benchmark-naukri-1.json |'));
    assert.ok(md.includes('| overall | totals | 4 |'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
