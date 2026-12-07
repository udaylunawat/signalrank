import test from 'node:test';
import assert from 'node:assert/strict';
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';

function fixture() {
  let tick = 0;
  let wall = 0;
  return {
    benchmark: new PilotBenchmark({
      clock: () => tick,
      now: () => new Date(1_800_000_000_000 + wall++ * 1000).toISOString(),
    }),
    advance: elapsed => { tick += elapsed; },
  };
}

test('measures execution stages and returns the original action result', async () => {
  const { benchmark, advance } = fixture();
  advance(3);
  const result = await benchmark.measure('fill', async () => { advance(12.5); return 'filled'; });
  advance(2);
  const report = benchmark.report();
  assert.equal(result, 'filled');
  assert.equal(report.elapsed_ms, 17.5);
  assert.equal(report.category_elapsed_ms.execution, 12.5);
  assert.equal(report.unmeasured_ms, 5);
  assert.equal(report.stages[0].status, 'succeeded');
  assert.equal(report.stages[0].elapsed_ms, 12.5);
  assert.ok(Date.parse(report.stages[0].wall_end) > Date.parse(report.stages[0].wall_start));
  assert.equal(report.scope, 'single_observed_run');
  assert.equal(report.throughput_estimate, null);
});

test('separates setup, authentication and user waiting from execution', async () => {
  const { benchmark, advance } = fixture();
  for (const [category, elapsed] of [['setup', 10], ['auth', 20], ['user_wait', 100], ['execution', 5]]) {
    await benchmark.measure(category, async () => advance(elapsed), { category });
  }
  assert.deepEqual(benchmark.report().category_elapsed_ms, {
    execution: 5, setup: 10, auth: 20, user_wait: 100,
  });
});

test('records failed durations and rethrows the exact error without logging its contents', async () => {
  const { benchmark, advance } = fixture();
  const failure = new Error('PRIVATE_SENTINEL');
  await assert.rejects(benchmark.measure('submit', async () => {
    advance(7);
    throw failure;
  }), error => error === failure);
  const report = benchmark.report();
  assert.equal(report.stages[0].status, 'failed');
  assert.equal(report.stages[0].elapsed_ms, 7);
  assert.equal(report.category_elapsed_ms.execution, 7);
  assert.ok(!JSON.stringify(report).includes('PRIVATE_SENTINEL'));
  await benchmark.measure('confirmation', async () => advance(3));
  assert.equal(benchmark.report().category_elapsed_ms.execution, 10);
});

test('rejects overlapping stages and reports the currently measured duration', async () => {
  const { benchmark, advance } = fixture();
  let finish;
  const pending = benchmark.measure('login', () => new Promise(resolve => { finish = resolve; }), { category: 'auth' });
  advance(9);
  await assert.rejects(benchmark.measure('fill', async () => {}), /must not overlap/);
  const report = benchmark.report();
  assert.equal(report.status, 'running');
  assert.equal(report.stages[0].elapsed_ms, 9);
  assert.equal(report.stages[0].wall_end, null);
  finish();
  await pending;
  assert.equal(benchmark.report().stages[0].status, 'succeeded');
});

test('report snapshots cannot mutate later benchmark output', async () => {
  const { benchmark, advance } = fixture();
  await benchmark.measure('preparation', async () => advance(4));
  const report = benchmark.report();
  report.stages[0].status = 'failed';
  report.category_elapsed_ms.execution = 100;
  report.stages.push({ stage: 'invented' });
  const fresh = benchmark.report();
  assert.equal(fresh.stages.length, 1);
  assert.equal(fresh.stages[0].status, 'succeeded');
  assert.equal(fresh.category_elapsed_ms.execution, 4);
});

test('invalid configuration and stages fail before invoking actions', async () => {
  assert.throws(() => new PilotBenchmark({ clock: 3 }), /must be functions/);
  const { benchmark } = fixture();
  let calls = 0;
  const action = async () => { calls++; };
  await assert.rejects(benchmark.measure('', action), /stage name/);
  await assert.rejects(benchmark.measure('fill', null), /action function/);
  await assert.rejects(benchmark.measure('fill', action, { category: 'historical_estimate' }), /Unknown/);
  assert.equal(calls, 0);
  assert.equal(benchmark.report().stages.length, 0);
});

test('rejects nonfinite and regressing monotonic clocks', () => {
  assert.throws(() => new PilotBenchmark({ clock: () => NaN }), /finite and monotonic/);
  let tick = 3;
  const benchmark = new PilotBenchmark({ clock: () => tick });
  tick = 2;
  assert.throws(() => benchmark.report(), /finite and monotonic/);
});
