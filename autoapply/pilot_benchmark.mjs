import { performance } from 'node:perf_hooks';

const categories = new Set(['execution', 'setup', 'auth', 'user_wait']);

export class PilotBenchmark {
  #clock;
  #now;
  #start;
  #startedAt;
  #lastTick = -Infinity;
  #stages = [];
  #active = null;

  constructor({ clock = () => performance.now(), now = () => new Date().toISOString() } = {}) {
    if (typeof clock !== 'function' || typeof now !== 'function') {
      throw new TypeError('Benchmark clocks must be functions');
    }
    this.#clock = clock;
    this.#now = now;
    this.#start = this.#tick();
    this.#startedAt = this.#now();
  }

  #tick() {
    const value = this.#clock();
    if (!Number.isFinite(value) || value < this.#lastTick) {
      throw new Error('Benchmark clock must be finite and monotonic');
    }
    this.#lastTick = value;
    return value;
  }

  async measure(stage, action, { category = 'execution' } = {}) {
    if (typeof stage !== 'string' || !stage.trim() || typeof action !== 'function') {
      throw new TypeError('A stage name and action function are required');
    }
    if (!categories.has(category)) throw new Error('Unknown benchmark category');
    if (this.#active) throw new Error('Benchmark stages must not overlap');
    const start = this.#tick();
    const record = {
      stage: stage.trim(),
      category,
      status: 'running',
      wall_start: this.#now(),
      wall_end: null,
      elapsed_ms: null,
    };
    this.#stages.push(record);
    this.#active = { record, start };
    try {
      const result = await action();
      record.status = 'succeeded';
      return result;
    } catch (error) {
      record.status = 'failed';
      throw error;
    } finally {
      try {
        record.elapsed_ms = this.#tick() - start;
        record.wall_end = this.#now();
      } finally {
        this.#active = null;
      }
    }
  }

  report() {
    const tick = this.#tick();
    const stages = this.#stages.map(record => ({
      ...record,
      elapsed_ms: record === this.#active?.record
        ? tick - this.#active.start
        : record.elapsed_ms,
    }));
    const totals = Object.fromEntries([...categories].map(category => [category, 0]));
    for (const stage of stages) totals[stage.category] += stage.elapsed_ms;
    const elapsed = tick - this.#start;
    return {
      scope: 'single_observed_run',
      throughput_estimate: null,
      wall_start: this.#startedAt,
      wall_end: this.#now(),
      status: this.#active ? 'running' : 'idle',
      elapsed_ms: elapsed,
      category_elapsed_ms: totals,
      unmeasured_ms: elapsed - Object.values(totals).reduce((sum, value) => sum + value, 0),
      stages,
    };
  }
}
