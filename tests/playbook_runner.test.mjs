import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openAutoApplyStore } from '../autoapply/store.mjs';
import {
  validatePlaybook,
  loadPlaybook,
  listPlaybooks,
} from '../autoapply/runtime/playbook_schema.mjs';
import { runPlaybook } from '../autoapply/runtime/playbook_runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYBOOKS_DIR = path.resolve(__dirname, '../playbooks');

const EXPECTED_SITES = [
  'ashby',
  'company_portal',
  'cutshort',
  'greenhouse',
  'hiringcafe',
  'hirist',
  'instahyre',
  'lever',
  'naukri',
  'workday',
];

const RUN_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

function createMockPage({
  url = 'https://boards.greenhouse.io/acme/jobs/123',
  bodyText = 'Application form',
  loggedIn = true,
} = {}) {
  return {
    url: () => url,
    textContent: async () => bodyText,
    locator: () => ({
      count: async () => (loggedIn ? 1 : 0),
      first: () => ({ click: async () => {} }),
    }),
  };
}

function createStoreWithBatch(batchId = 'batch-1') {
  const store = openAutoApplyStore(':memory:');
  store.advanceBatch({
    id: batchId,
    limits: { greenhouse: 10, hirist: 10 },
    deferred: [],
    authorization: 'test-auth',
  });
  return store;
}

test('all 10 starter playbooks load and pass validatePlaybook', () => {
  const list = listPlaybooks({ playbooksDir: PLAYBOOKS_DIR });
  assert.equal(list.length, 10);
  assert.deepEqual(
    list.map((p) => p.site),
    EXPECTED_SITES
  );

  for (const item of list) {
    const validated = validatePlaybook(item.spec);
    assert.equal(validated.site, item.site);
  }

  const companyPortal = loadPlaybook('company_portal', { playbooksDir: PLAYBOOKS_DIR });
  assert.equal(companyPortal.autonomous_submit_allowed, false);

  const workday = loadPlaybook('workday', { playbooksDir: PLAYBOOKS_DIR });
  assert.equal(workday.identity.allow_account_creation, false);
});

test('validatePlaybook rejects autonomous_submit_allowed: true for tier2_ats and company_portal', () => {
  const base = {
    site: 'icims',
    version: 1,
    tier: 2,
    hosts: ['*.icims.com'],
    portal_type: 'tier2_ats',
    autonomous_submit_allowed: true,
    identity: {},
    discovery: {},
    apply: {},
  };

  assert.throws(() => validatePlaybook(base), /Safety invariant violation/);
  assert.throws(
    () => validatePlaybook({ ...base, site: 'custom', portal_type: 'company_portal' }),
    /Safety invariant violation/
  );
});

test('runPlaybook draft mode performs 0 claims and records crystallization_event', async () => {
  const store = createStoreWithBatch('batch-shared');
  const page = createMockPage();

  const res = await runPlaybook({
    page,
    site: 'greenhouse',
    job: { key: `gh:draft:${RUN_ID}`, url: 'https://boards.greenhouse.io/acme/jobs/1' },
    store,
    command: { execute: false, batchId: 'batch-shared' },
    axPrimitives: {
      runSimplifyFirst: async () => ({ filledCount: 3 }),
      resolveResidual: async () => ({ filledCount: 2, unknownQuestions: [], llmCalls: 1, llmCostUsd: 0.001 }),
      applyAndReadback: async () => ({ readbackOk: true }),
    },
    playbooksDir: PLAYBOOKS_DIR,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 'blocked_draft_mode');
  assert.equal(res.claimed, false);

  const attempts = store.db.prepare('SELECT COUNT(*) AS cnt FROM attempts WHERE key = ?').get(`gh:draft:${RUN_ID}`);
  assert.equal(attempts.cnt, 0);

  const events = store.db.prepare('SELECT * FROM crystallization_events WHERE key = ?').all(`gh:draft:${RUN_ID}`);
  assert.equal(events.length, 1);
  assert.equal(events[0].site, 'greenhouse');
  assert.equal(events[0].simplify_filled, 3);
  assert.equal(events[0].autoapply_filled, 2);
});

test('runPlaybook execute mode claims, submits, verifies proof, and updates attempt to submitted', async () => {
  const store = createStoreWithBatch('batch-shared');
  let submittedClicked = false;
  const page = createMockPage({
    url: 'https://boards.greenhouse.io/acme/jobs/2',
    bodyText: 'Thank you for applying to Acme!',
  });

  const res = await runPlaybook({
    page,
    site: 'greenhouse',
    job: { key: `gh:exec:${RUN_ID}`, url: 'https://boards.greenhouse.io/acme/jobs/2' },
    store,
    command: { execute: true, batchId: 'batch-shared' },
    axPrimitives: {
      runSimplifyFirst: async () => ({ filledCount: 4 }),
      resolveResidual: async () => ({ filledCount: 1, unknownQuestions: [], llmCalls: 0, llmCostUsd: 0 }),
      applyAndReadback: async () => ({ readbackOk: true }),
      submitApplication: async () => {
        submittedClicked = true;
      },
    },
    playbooksDir: PLAYBOOKS_DIR,
  });

  assert.equal(submittedClicked, true);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'submitted');
  assert.equal(res.claimed, true);

  const attempt = store.db.prepare('SELECT * FROM attempts WHERE key = ?').get(`gh:exec:${RUN_ID}`);
  assert.equal(attempt.status, 'submitted');

  const events = store.db.prepare('SELECT * FROM crystallization_events WHERE key = ?').all(`gh:exec:${RUN_ID}`);
  assert.equal(events.length, 1);
  assert.equal(events[0].step, 'submitted');
  assert.equal(events[0].readback_ok, 1);
});

test('runPlaybook fail-closes on unknownQuestions without claiming', async () => {
  const store = createStoreWithBatch('batch-shared');
  const page = createMockPage();

  const res = await runPlaybook({
    page,
    site: 'greenhouse',
    job: { key: `gh:unknown:${RUN_ID}`, url: 'https://boards.greenhouse.io/acme/jobs/3' },
    store,
    command: { execute: true, batchId: 'batch-shared' },
    axPrimitives: {
      resolveResidual: async () => ({
        filledCount: 0,
        unknownQuestions: ['What is your security clearance level?'],
      }),
      applyAndReadback: async () => ({ readbackOk: true }),
    },
    playbooksDir: PLAYBOOKS_DIR,
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, 'blocked_unknown_questions');
  assert.equal(res.claimed, false);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS cnt FROM attempts WHERE key = ?').get(`gh:unknown:${RUN_ID}`).cnt, 0);
});

test('runPlaybook triggers circuitBreaker.evaluateStepFailure on readback failure', async () => {
  const store = createStoreWithBatch('batch-shared');
  const page = createMockPage();
  const breakerCalls = [];

  const res = await runPlaybook({
    page,
    site: 'greenhouse',
    job: { key: `gh:rb:${RUN_ID}`, url: 'https://boards.greenhouse.io/acme/jobs/4' },
    store,
    command: { execute: true, batchId: 'batch-shared' },
    axPrimitives: {
      applyAndReadback: async () => ({
        readbackOk: false,
        failureReason: 'value_mismatch',
        selector: '#email',
      }),
    },
    circuitBreaker: {
      evaluateStepFailure: async (payload) => {
        breakerCalls.push(payload);
      },
    },
    playbooksDir: PLAYBOOKS_DIR,
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed_readback');
  assert.equal(res.demoted, true);
  assert.equal(breakerCalls.length, 1);
  assert.equal(breakerCalls[0].site, 'greenhouse');
  assert.equal(breakerCalls[0].reason, 'value_mismatch');

  const events = store.db.prepare('SELECT * FROM crystallization_events WHERE key = ?').all(`gh:rb:${RUN_ID}`);
  assert.equal(events.length, 1);
  assert.equal(events[0].demoted, 1);
  assert.equal(events[0].readback_ok, 0);
});
