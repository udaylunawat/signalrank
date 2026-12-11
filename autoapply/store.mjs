import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  limits_json TEXT NOT NULL,
  deferred_json TEXT NOT NULL,
  authorization TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  source_key TEXT,
  site TEXT NOT NULL,
  batch_id TEXT,
  status TEXT NOT NULL,
  evidence_path TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_attempts_one_active_intent
  ON attempts(key) WHERE status = 'submit_intent';
CREATE INDEX IF NOT EXISTS idx_attempts_key ON attempts(key);
CREATE INDEX IF NOT EXISTS idx_attempts_site_batch ON attempts(site, batch_id);
CREATE INDEX IF NOT EXISTS idx_attempts_status ON attempts(status);

CREATE TABLE IF NOT EXISTS reconciliations (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  key TEXT NOT NULL,
  status_observed TEXT NOT NULL,
  evidence_path TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reconciliations_key_created
  ON reconciliations(key, created_at DESC);

CREATE TABLE IF NOT EXISTS queue (
  key TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT,
  company TEXT,
  tier INTEGER DEFAULT 1,
  status TEXT NOT NULL,
  source TEXT,
  redirect_target_url TEXT,
  simplify_filled INTEGER DEFAULT 0,
  autoapply_filled INTEGER DEFAULT 0,
  extra_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_queue_site_status ON queue(site, status);

CREATE TABLE IF NOT EXISTS saved_answers (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  normalized_question TEXT NOT NULL,
  question TEXT NOT NULL,
  control_type TEXT NOT NULL,
  values_json TEXT NOT NULL,
  grounded_fact_hash TEXT,
  use_count INTEGER DEFAULT 0,
  source TEXT,
  scope TEXT NOT NULL DEFAULT 'reusable',
  job_key TEXT,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_answers_unique
  ON saved_answers(site, normalized_question, control_type);

CREATE TABLE IF NOT EXISTS semantic_cache (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  site TEXT NOT NULL,
  normalized_question TEXT NOT NULL,
  control_type TEXT NOT NULL,
  options_sig TEXT NOT NULL,
  fact_id TEXT,
  fact_keys_hash TEXT,
  success_count INTEGER DEFAULT 0,
  override_count INTEGER DEFAULT 0,
  tier INTEGER DEFAULT 2,
  pinned INTEGER DEFAULT 0,
  expires_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_semantic_cache_lookup
  ON semantic_cache(purpose, site, normalized_question, control_type, options_sig);

CREATE TABLE IF NOT EXISTS playbooks (
  site TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  tier INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  success_streak INTEGER DEFAULT 0,
  failure_count INTEGER DEFAULT 0,
  demotion_reason TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crystallization_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  site TEXT NOT NULL,
  key TEXT,
  step TEXT NOT NULL,
  tier_used INTEGER NOT NULL,
  simplify_filled INTEGER DEFAULT 0,
  autoapply_filled INTEGER DEFAULT 0,
  llm_calls INTEGER DEFAULT 0,
  llm_cost_usd REAL DEFAULT 0,
  readback_ok INTEGER DEFAULT 1,
  demoted INTEGER DEFAULT 0,
  elapsed_ms INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_cryst_events_site_ts
  ON crystallization_events(site, ts);

CREATE TABLE IF NOT EXISTS metadata (
  k TEXT PRIMARY KEY,
  v_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const UNBLOCKING_RECONCILIATIONS = new Set([
  'not_applied',
  'reopened',
  'retry_allowed',
]);

function nowIso() {
  return new Date().toISOString();
}

function normalizeQuestion(q) {
  return String(q || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function parseJson(str, fallback = null) {
  if (str == null) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

/**
 * Open (and initialize if needed) the AutoApply ACID SQLite store.
 * Uses Node 26 built-in `node:sqlite` (`DatabaseSync`).
 */
export function openAutoApplyStore(dbPath, { readonly = false } = {}) {
  const isMemory = dbPath === ':memory:';
  const absPath = isMemory ? ':memory:' : resolve(dbPath);
  if (!isMemory && !readonly) {
    mkdirSync(dirname(absPath), { recursive: true, mode: 0o700 });
  }

  const db = new DatabaseSync(absPath, { readOnly: readonly });
  if (!readonly) {
    if (!isMemory) {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    db.exec(SCHEMA_SQL);
    const savedAnswerCols = new Set(
      db.prepare('PRAGMA table_info(saved_answers)').all().map(col => col.name)
    );
    if (!savedAnswerCols.has('scope')) {
      db.exec("ALTER TABLE saved_answers ADD COLUMN scope TEXT NOT NULL DEFAULT 'reusable'");
    }
    if (!savedAnswerCols.has('job_key')) {
      db.exec('ALTER TABLE saved_answers ADD COLUMN job_key TEXT');
    }
    if (!isMemory) {
      chmodSync(absPath, 0o600);
    }
  }

  function withImmediateTx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error if already rolled back
      }
      throw err;
    }
  }

  function getActiveBatch() {
    const row = db
      .prepare('SELECT id, limits_json, deferred_json, authorization, created_at FROM batches ORDER BY rowid DESC LIMIT 1')
      .get();
    if (!row) return null;
    return {
      id: row.id,
      limits: parseJson(row.limits_json, {}),
      deferred: parseJson(row.deferred_json, []),
      authorization: row.authorization,
      createdAt: row.created_at,
    };
  }

  function advanceBatch({ id, limits = {}, deferred = [], authorization }) {
    if (!id) throw new Error('advanceBatch requires id');
    if (!authorization) throw new Error('advanceBatch requires authorization');
    const createdAt = nowIso();
    db.prepare(
      `INSERT INTO batches (id, limits_json, deferred_json, authorization, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         limits_json = excluded.limits_json,
         deferred_json = excluded.deferred_json,
         authorization = excluded.authorization`
    ).run(id, JSON.stringify(limits), JSON.stringify(deferred), authorization, createdAt);
    return getActiveBatch();
  }

  function isKeyBlocked(key) {
    if (!key) return false;
    const blockingAttempts = db
      .prepare(
        `SELECT id, status, created_at FROM attempts
         WHERE key = ? AND status IN ('submitted', 'submit_intent', 'unconfirmed')
         ORDER BY created_at DESC`
      )
      .all(key);

    if (!blockingAttempts.length) return false;

    const reconByAttempt = db
      .prepare(
        `SELECT attempt_id, status_observed FROM reconciliations
         WHERE key = ?
         ORDER BY created_at DESC, rowid DESC`
      )
      .all(key);

    const latestByAttempt = new Map();
    for (const r of reconByAttempt) {
      if (!latestByAttempt.has(r.attempt_id)) {
        latestByAttempt.set(r.attempt_id, r.status_observed);
      }
    }

    for (const att of blockingAttempts) {
      const observed = latestByAttempt.get(att.id);
      if (!observed || !UNBLOCKING_RECONCILIATIONS.has(observed)) {
        return true;
      }
    }
    return false;
  }

  function claimAttempt({ site, key, sourceKey = null, batchId, id = randomUUID() }) {
    if (!site || !key) throw new Error('claimAttempt requires site and key');
    return withImmediateTx(() => {
      const active = getActiveBatch();
      if (!active) {
        throw new Error('No active batch configured');
      }
      if (batchId && batchId !== active.id) {
        throw new Error(`Batch mismatch: expected ${active.id}, got ${batchId}`);
      }
      if (Array.isArray(active.deferred) && active.deferred.includes(site)) {
        throw new Error(`Site ${site} is deferred in batch ${active.id}`);
      }
      const limit = active.limits?.[site];
      if (typeof limit === 'number') {
        const countRow = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM attempts
             WHERE site = ? AND batch_id = ? AND status IN ('submit_intent', 'submitted', 'unconfirmed')`
          )
          .get(site, active.id);
        if ((countRow?.cnt ?? 0) >= limit) {
          throw new Error(`Batch limit reached for site ${site} (${limit})`);
        }
      }
      if (isKeyBlocked(key)) {
        throw new Error(`Key ${key} is blocked by existing attempt`);
      }

      const ts = nowIso();
      db.prepare(
        `INSERT INTO attempts (id, key, source_key, site, batch_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'submit_intent', ?, ?)`
      ).run(id, key, sourceKey, site, active.id, ts, ts);

      return {
        id,
        key,
        sourceKey,
        site,
        batchId: active.id,
        status: 'submit_intent',
        createdAt: ts,
        updatedAt: ts,
      };
    });
  }

  function getAttempt(keyOrId) {
    if (!keyOrId) return null;
    const row = db
      .prepare('SELECT * FROM attempts WHERE id = ? OR key = ? ORDER BY created_at DESC LIMIT 1')
      .get(keyOrId, keyOrId);
    return row || null;
  }

  function updateAttempt(attemptId, { status, evidencePath = null, note = null }) {
    if (!attemptId || !status) throw new Error('updateAttempt requires attemptId and status');
    const ts = nowIso();
    const res = db
      .prepare(
        `UPDATE attempts
         SET status = ?,
             evidence_path = COALESCE(?, evidence_path),
             note = COALESCE(?, note),
             updated_at = ?
         WHERE id = ?`
      )
      .run(status, evidencePath, note, ts, attemptId);
    if (res.changes === 0) {
      throw new Error(`Attempt not found: ${attemptId}`);
    }
    return db.prepare('SELECT * FROM attempts WHERE id = ?').get(attemptId);
  }

  function recordReconciliation({
    id = randomUUID(),
    attemptId,
    key,
    statusObserved,
    evidencePath,
    note = null,
  }) {
    if (!attemptId || !key || !statusObserved || !evidencePath) {
      throw new Error('recordReconciliation requires attemptId, key, statusObserved, evidencePath');
    }
    const ts = nowIso();
    db.prepare(
      `INSERT INTO reconciliations (id, attempt_id, key, status_observed, evidence_path, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, attemptId, key, statusObserved, evidencePath, note, ts);
    return { id, attemptId, key, statusObserved, evidencePath, note, createdAt: ts };
  }

  function summarizeQueue() {
    const rows = db
      .prepare('SELECT site, status, COUNT(*) AS cnt FROM queue GROUP BY site, status')
      .all();
    const bySite = {};
    let total = 0;
    for (const r of rows) {
      total += r.cnt;
      if (!bySite[r.site]) bySite[r.site] = {};
      bySite[r.site][r.status] = r.cnt;
    }
    return { total, bySite };
  }

  function getSummary() {
    const perSiteRows = db
      .prepare('SELECT site, status, COUNT(*) AS cnt FROM attempts GROUP BY site, status')
      .all();
    const perSite = {};
    let totalAttempts = 0;
    let openSubmitIntents = 0;
    for (const r of perSiteRows) {
      totalAttempts += r.cnt;
      if (r.status === 'submit_intent') openSubmitIntents += r.cnt;
      if (!perSite[r.site]) perSite[r.site] = {};
      perSite[r.site][r.status] = r.cnt;
    }

    const distinctKeys = db.prepare('SELECT DISTINCT key FROM attempts').all();
    const blockedKeys = distinctKeys.map((r) => r.key).filter((k) => isKeyBlocked(k));

    return {
      activeBatch: getActiveBatch(),
      totalAttempts,
      openSubmitIntents,
      blockedKeys,
      perSite,
      queue: summarizeQueue(),
    };
  }

  function enqueueJobs(items = []) {
    return withImmediateTx(() => {
      const stmt = db.prepare(
        `INSERT INTO queue (
          key, site, url, title, company, tier, status, source,
          redirect_target_url, simplify_filled, autoapply_filled, extra_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          url = excluded.url,
          title = COALESCE(excluded.title, queue.title),
          company = COALESCE(excluded.company, queue.company),
          tier = COALESCE(excluded.tier, queue.tier),
          source = COALESCE(excluded.source, queue.source),
          redirect_target_url = COALESCE(excluded.redirect_target_url, queue.redirect_target_url),
          extra_json = COALESCE(excluded.extra_json, queue.extra_json),
          updated_at = excluded.updated_at`
      );
      const ts = nowIso();
      let count = 0;
      for (const item of items) {
        if (!item?.key || !item?.site || !item?.url) continue;
        stmt.run(
          item.key,
          item.site,
          item.url,
          item.title ?? null,
          item.company ?? null,
          item.tier ?? 1,
          item.status ?? 'queued',
          item.source ?? null,
          item.redirectTargetUrl ?? item.redirect_target_url ?? null,
          item.simplifyFilled ?? item.simplify_filled ?? 0,
          item.autoapplyFilled ?? item.autoapply_filled ?? 0,
          item.extra ? JSON.stringify(item.extra) : item.extra_json ?? null,
          ts
        );
        count++;
      }
      return count;
    });
  }

  function pickNextQueuedJobs({ site, limit = 10, includePreflightReady = false } = {}) {
    const statuses = includePreflightReady ? ['queued', 'preflight_ready'] : ['queued'];
    const placeholders = statuses.map(() => '?').join(',');
    const sql = site
      ? `SELECT * FROM queue WHERE site = ? AND status IN (${placeholders}) ORDER BY tier ASC, updated_at ASC`
      : `SELECT * FROM queue WHERE status IN (${placeholders}) ORDER BY tier ASC, updated_at ASC`;
    const params = site ? [site, ...statuses] : statuses;
    const rows = db.prepare(sql).all(...params);
    const picked = [];
    for (const row of rows) {
      if (isKeyBlocked(row.key)) continue;
      picked.push({
        ...row,
        extra: parseJson(row.extra_json, null),
      });
      if (picked.length >= limit) break;
    }
    return picked;
  }

  function updateQueueStatus(key, status, extra = null) {
    const ts = nowIso();
    const res = db
      .prepare(
        `UPDATE queue
         SET status = ?,
             extra_json = COALESCE(?, extra_json),
             updated_at = ?
         WHERE key = ?`
      )
      .run(status, extra ? JSON.stringify(extra) : null, ts, key);
    return res.changes > 0;
  }

  function upsertSavedAnswer({
    id = randomUUID(),
    site,
    question,
    controlType = 'text',
    values,
    groundedFactHash = null,
    source = 'user',
    scope = 'reusable',
    jobKey = null,
  }) {
    if (!site || !question) throw new Error('upsertSavedAnswer requires site and question');
    const norm = normalizeQuestion(question);
    const resolvedScope = scope === 'job_specific' ? 'job_specific' : 'reusable';
    const resolvedJobKey = resolvedScope === 'job_specific' ? (jobKey ? String(jobKey) : null) : null;
    const ts = nowIso();
    db.prepare(
      `INSERT INTO saved_answers (
        id, site, normalized_question, question, control_type,
        values_json, grounded_fact_hash, use_count, source, scope, job_key, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
      ON CONFLICT(site, normalized_question, control_type) DO UPDATE SET
        question = excluded.question,
        values_json = excluded.values_json,
        grounded_fact_hash = COALESCE(excluded.grounded_fact_hash, saved_answers.grounded_fact_hash),
        use_count = saved_answers.use_count + 1,
        source = excluded.source,
        scope = excluded.scope,
        job_key = excluded.job_key,
        updated_at = excluded.updated_at`
    ).run(
      id,
      site,
      norm,
      question,
      controlType,
      JSON.stringify(values),
      groundedFactHash,
      source,
      resolvedScope,
      resolvedJobKey,
      ts
    );
    return findSavedAnswer(question, { site, controlType, jobKey: resolvedJobKey });
  }

  function findSavedAnswer(question, { site, controlType = 'text', jobKey = null } = {}) {
    const norm = normalizeQuestion(question);
    const row = db
      .prepare(
        `SELECT * FROM saved_answers
         WHERE site = ? AND normalized_question = ? AND control_type = ?`
      )
      .get(site, norm, controlType);
    if (!row) return null;
    if (row.scope === 'job_specific' && (!jobKey || row.job_key !== String(jobKey))) {
      return null;
    }
    return {
      ...row,
      values: parseJson(row.values_json, []),
    };
  }

  function upsertSemanticCache({
    id = randomUUID(),
    purpose,
    site,
    normalizedQuestion,
    controlType,
    optionsSig = '',
    factId = null,
    factKeysHash = null,
    tier = 2,
    pinned = 0,
    expiresAt = null,
  }) {
    const ts = nowIso();
    db.prepare(
      `INSERT INTO semantic_cache (
        id, purpose, site, normalized_question, control_type, options_sig,
        fact_id, fact_keys_hash, success_count, override_count, tier, pinned, expires_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        fact_id = excluded.fact_id,
        fact_keys_hash = excluded.fact_keys_hash,
        success_count = semantic_cache.success_count + 1,
        tier = excluded.tier,
        pinned = excluded.pinned,
        expires_at = excluded.expires_at,
        updated_at = excluded.updated_at`
    ).run(
      id,
      purpose,
      site,
      normalizeQuestion(normalizedQuestion),
      controlType,
      optionsSig,
      factId,
      factKeysHash,
      tier,
      pinned ? 1 : 0,
      expiresAt,
      ts
    );
    return db.prepare('SELECT * FROM semantic_cache WHERE id = ?').get(id);
  }

  function lookupSemanticCache({
    purpose,
    site,
    normalizedQuestion,
    controlType,
    optionsSig = '',
    factKeysHash = null,
  }) {
    const norm = normalizeQuestion(normalizedQuestion);
    const row = db
      .prepare(
        `SELECT * FROM semantic_cache
         WHERE purpose = ? AND site = ? AND normalized_question = ?
           AND control_type = ? AND options_sig = ?
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(purpose, site, norm, controlType, optionsSig);
    if (!row) return null;
    if (factKeysHash && row.fact_keys_hash && row.fact_keys_hash !== factKeysHash) {
      return null;
    }
    if (row.expires_at && row.expires_at < nowIso()) {
      return null;
    }
    return row;
  }

  function demoteSemanticCache(id, _reason = 'demoted') {
    const ts = nowIso();
    const res = db
      .prepare(
        `UPDATE semantic_cache
         SET tier = MIN(3, tier + 1),
             override_count = override_count + 1,
             pinned = 0,
             updated_at = ?
         WHERE id = ?`
      )
      .run(ts, id);
    return res.changes > 0;
  }

  function upsertPlaybook({ site, version = 1, tier = 2, spec = {} }) {
    if (!site) throw new Error('upsertPlaybook requires site');
    const ts = nowIso();
    db.prepare(
      `INSERT INTO playbooks (site, version, tier, spec_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(site) DO UPDATE SET
         version = excluded.version,
         tier = excluded.tier,
         spec_json = excluded.spec_json,
         updated_at = excluded.updated_at`
    ).run(site, version, tier, JSON.stringify(spec), ts);
    return getPlaybook(site);
  }

  function getPlaybook(site) {
    const row = db.prepare('SELECT * FROM playbooks WHERE site = ?').get(site);
    if (!row) return null;
    return {
      ...row,
      spec: parseJson(row.spec_json, {}),
    };
  }

  function recordPlaybookOutcome(site, { ok, reason = null }) {
    const pb = getPlaybook(site);
    const ts = nowIso();
    if (!pb) {
      db.prepare(
        `INSERT INTO playbooks (site, version, tier, spec_json, success_streak, failure_count, demotion_reason, updated_at)
         VALUES (?, 1, ?, '{}', ?, ?, ?, ?)`
      ).run(site, ok ? 1 : 2, ok ? 1 : 0, ok ? 0 : 1, ok ? null : reason, ts);
      return getPlaybook(site);
    }
    if (ok) {
      db.prepare(
        `UPDATE playbooks
         SET success_streak = success_streak + 1,
             updated_at = ?
         WHERE site = ?`
      ).run(ts, site);
    } else {
      db.prepare(
        `UPDATE playbooks
         SET tier = MIN(3, tier + 1),
             success_streak = 0,
             failure_count = failure_count + 1,
             demotion_reason = COALESCE(?, demotion_reason),
             updated_at = ?
         WHERE site = ?`
      ).run(reason, ts, site);
    }
    return getPlaybook(site);
  }

  function recordCrystallizationEvent({
    ts = nowIso(),
    site,
    key = null,
    step,
    tierUsed,
    simplifyFilled = 0,
    autoapplyFilled = 0,
    llmCalls = 0,
    llmCostUsd = 0,
    readbackOk = 1,
    demoted = 0,
    elapsedMs = 0,
  }) {
    db.prepare(
      `INSERT INTO crystallization_events (
        ts, site, key, step, tier_used, simplify_filled, autoapply_filled,
        llm_calls, llm_cost_usd, readback_ok, demoted, elapsed_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      ts,
      site,
      key,
      step,
      tierUsed,
      simplifyFilled,
      autoapplyFilled,
      llmCalls,
      llmCostUsd,
      readbackOk ? 1 : 0,
      demoted ? 1 : 0,
      elapsedMs
    );
  }

  function getCrystallizationEconomics({ site = null, sinceTs = null } = {}) {
    const clauses = [];
    const params = [];
    if (site) {
      clauses.push('site = ?');
      params.push(site);
    }
    if (sinceTs) {
      clauses.push('ts >= ?');
      params.push(sinceTs);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM crystallization_events ${where} ORDER BY elapsed_ms ASC`)
      .all(...params);

    const total = rows.length;
    if (!total) {
      return {
        totalEvents: 0,
        tierShares: { tier1: 0, tier2: 0, tier3: 0 },
        simplifyShare: 0,
        autoapplyShare: 0,
        llmCallsTotal: 0,
        llmCostUsdTotal: 0,
        readbackIntegrityPct: 100,
        demotionCount: 0,
        medianElapsedMs: 0,
        p95ElapsedMs: 0,
      };
    }

    let t1 = 0;
    let t2 = 0;
    let t3 = 0;
    let simplifyTotal = 0;
    let autoapplyTotal = 0;
    let llmCallsTotal = 0;
    let llmCostUsdTotal = 0;
    let readbackOkCount = 0;
    let demotionCount = 0;
    const elapsed = [];

    for (const r of rows) {
      if (r.tier_used === 1) t1++;
      else if (r.tier_used === 2) t2++;
      else t3++;
      simplifyTotal += r.simplify_filled || 0;
      autoapplyTotal += r.autoapply_filled || 0;
      llmCallsTotal += r.llm_calls || 0;
      llmCostUsdTotal += r.llm_cost_usd || 0;
      if (r.readback_ok) readbackOkCount++;
      if (r.demoted) demotionCount++;
      elapsed.push(r.elapsed_ms || 0);
    }

    const totalFilled = simplifyTotal + autoapplyTotal;
    return {
      totalEvents: total,
      tierShares: {
        tier1: t1 / total,
        tier2: t2 / total,
        tier3: t3 / total,
      },
      simplifyShare: totalFilled ? simplifyTotal / totalFilled : 0,
      autoapplyShare: totalFilled ? autoapplyTotal / totalFilled : 0,
      llmCallsTotal,
      llmCostUsdTotal,
      readbackIntegrityPct: (readbackOkCount / total) * 100,
      demotionCount,
      medianElapsedMs: percentile(elapsed, 50),
      p95ElapsedMs: percentile(elapsed, 95),
    };
  }

  function close() {
    db.close();
  }

  return {
    db,
    advanceBatch,
    getActiveBatch,
    isKeyBlocked,
    claimAttempt,
    getAttempt,
    updateAttempt,
    recordReconciliation,
    getSummary,
    enqueueJobs,
    pickNextQueuedJobs,
    updateQueueStatus,
    summarizeQueue,
    upsertSavedAnswer,
    findSavedAnswer,
    upsertSemanticCache,
    lookupSemanticCache,
    demoteSemanticCache,
    upsertPlaybook,
    getPlaybook,
    recordPlaybookOutcome,
    recordCrystallizationEvent,
    getCrystallizationEconomics,
    close,
  };
}

/**
 * Losslessly migrate an existing pilot directory (`pilot-ledger.json` + `jobs.jsonl`)
 * into the SQLite store inside a single transaction.
 * Never modifies original files; creates a 0o400 backup of `pilot-ledger.json` if absent.
 */
export function migratePilotDirToSqlite(pilotDir, { dbPath } = {}) {
  const absDir = resolve(pilotDir);
  const ledgerPath = join(absDir, 'pilot-ledger.json');
  const jobsPath = join(absDir, 'jobs.jsonl');
  const targetDb = dbPath ? resolve(dbPath) : join(absDir, 'autoapply.db');
  const backupPath = join(absDir, 'pilot-ledger.json.pre-sqlite.bak');

  let backupCreated = false;
  if (existsSync(ledgerPath) && !existsSync(backupPath)) {
    copyFileSync(ledgerPath, backupPath);
    chmodSync(backupPath, 0o400);
    backupCreated = true;
  }

  const store = openAutoApplyStore(targetDb);
  const counts = {
    batches: 0,
    attempts: 0,
    reconciliations: 0,
    queue: 0,
    savedAnswers: 0,
    semanticCache: 0,
    metadata: 0,
  };

  try {
    store.db.exec('BEGIN IMMEDIATE');
    const ts = nowIso();

    if (existsSync(ledgerPath)) {
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      const batchList = [];
      if (Array.isArray(ledger.playwright_batch_history)) batchList.push(...ledger.playwright_batch_history);
      if (Array.isArray(ledger.batch_history)) batchList.push(...ledger.batch_history);
      if (ledger.playwright_batch) batchList.push(ledger.playwright_batch);
      if (ledger.active_batch) batchList.push(ledger.active_batch);

      const batchStmt = store.db.prepare(
        `INSERT OR IGNORE INTO batches (id, limits_json, deferred_json, authorization, created_at)
         VALUES (?, ?, ?, ?, ?)`
      );
      for (const b of batchList) {
        if (!b?.id) continue;
        const info = batchStmt.run(
          b.id,
          JSON.stringify(b.limits ?? {}),
          JSON.stringify(b.deferred ?? []),
          b.authorization ?? 'migrated',
          b.updated_at ?? b.created_at ?? ts
        );
        if (info.changes > 0) counts.batches++;
      }

      const attStmt = store.db.prepare(
        `INSERT OR IGNORE INTO attempts (id, key, source_key, site, batch_id, status, evidence_path, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const attemptRows = [
        ...(Array.isArray(ledger.playwright_attempts) ? ledger.playwright_attempts : []),
        ...(Array.isArray(ledger.attempts) ? ledger.attempts : []),
      ];
      for (const a of attemptRows) {
        if (!a?.id || !a?.key) continue;
        const created = a.created_at ?? a.started_at ?? a.updated_at ?? ts;
        const info = attStmt.run(
          a.id,
          a.key,
          a.source_key ?? null,
          a.site ?? 'unknown',
          a.batch_id ?? null,
          a.status ?? 'unconfirmed',
          a.evidence_path ?? a.evidencePath ?? null,
          a.note ?? null,
          created,
          a.updated_at ?? created
        );
        if (info.changes > 0) counts.attempts++;
      }

      const reconStmt = store.db.prepare(
        `INSERT OR IGNORE INTO reconciliations (id, attempt_id, key, status_observed, evidence_path, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const r of ledger.reconciliations ?? []) {
        const attemptId = r?.attempt_id ?? r?.attemptId;
        if (!attemptId || !r?.key) continue;
        const created = r.created_at ?? r.recorded_at ?? r.at ?? ts;
        const stableTs = r.created_at ?? r.recorded_at ?? r.at ?? '';
        const reconId = r.id ?? createHash('sha256')
          .update(`${attemptId}:${r.key}:${r.status_observed ?? r.statusObserved ?? ''}:${r.evidence_path ?? r.evidencePath ?? ''}:${stableTs}`)
          .digest('hex')
          .slice(0, 24);
        const info = reconStmt.run(
          reconId,
          attemptId,
          r.key,
          r.status_observed ?? r.statusObserved ?? 'unknown',
          r.evidence_path ?? r.evidencePath ?? '',
          r.note ?? null,
          created
        );
        if (info.changes > 0) counts.reconciliations++;
      }

      const ansStmt = store.db.prepare(
        `INSERT OR IGNORE INTO saved_answers (
          id, site, normalized_question, question, control_type,
          values_json, grounded_fact_hash, use_count, source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const sa of ledger.saved_form_answers ?? []) {
        if (!sa?.question) continue;
        const id = sa.id ?? createHash('sha256').update(`${sa.site || '*'}:${sa.question}`).digest('hex').slice(0, 16);
        const info = ansStmt.run(
          id,
          sa.site ?? '*',
          normalizeQuestion(sa.question),
          sa.question,
          sa.control_type ?? 'text',
          JSON.stringify(sa.values ?? (sa.answer != null ? [sa.answer] : [])),
          sa.grounded_fact_hash ?? null,
          sa.use_count ?? 1,
          sa.source ?? 'migrated',
          sa.updated_at ?? ts
        );
        if (info.changes > 0) counts.savedAnswers++;
      }

      const scStmt = store.db.prepare(
        `INSERT OR IGNORE INTO semantic_cache (
          id, purpose, site, normalized_question, control_type, options_sig,
          fact_id, fact_keys_hash, success_count, override_count, tier, pinned, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const rawCache = ledger.openrouter_cache;
      const cacheEntries = Array.isArray(rawCache)
        ? rawCache
        : (rawCache && typeof rawCache === 'object' ? Object.entries(rawCache).map(([k, v]) => ({ id: v?.id ?? k, ...v })) : []);
      for (const sc of cacheEntries) {
        if (!sc?.id) continue;
        const info = scStmt.run(
          sc.id,
          sc.purpose ?? 'form_field',
          sc.site ?? '*',
          normalizeQuestion(sc.normalized_question ?? sc.question ?? ''),
          sc.control_type ?? 'text',
          sc.options_sig ?? '',
          sc.fact_id ?? null,
          sc.fact_keys_hash ?? null,
          sc.success_count ?? 0,
          sc.override_count ?? 0,
          sc.tier ?? 2,
          sc.pinned ? 1 : 0,
          sc.expires_at ?? null,
          sc.updated_at ?? ts
        );
        if (info.changes > 0) counts.semanticCache++;
      }

      const metaStmt = store.db.prepare(
        `INSERT OR IGNORE INTO metadata (k, v_json, updated_at) VALUES (?, ?, ?)`
      );
      const topLevelMetaKeys = [
        'candidate', 'email', 'default_resume_path', 'default_resume_sha256',
        'candidate_facts', 'job_filters', 'sites', 'assisted_ats_queue',
        'redirect_lineage', 'shared_profile_resumes', 'pending_unknown_questions',
        'selector_drift', 'simplify_metrics', 'portal_rate_state', 'discovery',
      ];
      for (const k of topLevelMetaKeys) {
        if (ledger[k] !== undefined) {
          const info = metaStmt.run(k, JSON.stringify(ledger[k]), ts);
          if (info.changes > 0) counts.metadata++;
        }
      }
      if (ledger.metadata && typeof ledger.metadata === 'object') {
        for (const [k, v] of Object.entries(ledger.metadata)) {
          const info = metaStmt.run(k, JSON.stringify(v), ts);
          if (info.changes > 0) counts.metadata++;
        }
      }
    }

    if (existsSync(jobsPath)) {
      const lines = readFileSync(jobsPath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const qStmt = store.db.prepare(
        `INSERT OR IGNORE INTO queue (
          key, site, url, title, company, tier, status, source,
          redirect_target_url, simplify_filled, autoapply_filled, extra_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const line of lines) {
        const job = JSON.parse(line);
        if (!job?.key || !job?.site || !job?.url) continue;
        const info = qStmt.run(
          job.key,
          job.site,
          job.url,
          job.title ?? null,
          job.company ?? null,
          job.tier ?? 1,
          job.status ?? 'queued',
          job.source ?? null,
          job.redirect_target_url ?? null,
          job.simplify_filled ?? 0,
          job.autoapply_filled ?? 0,
          job.extra ? JSON.stringify(job.extra) : null,
          job.updated_at ?? ts
        );
        if (info.changes > 0) counts.queue++;
      }
    }

    store.db.exec('COMMIT');
  } catch (err) {
    try {
      store.db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  } finally {
    store.close();
  }

  return {
    status: 'migrated',
    db_path: targetDb,
    backup_path: existsSync(backupPath) ? backupPath : null,
    backup_created: backupCreated,
    counts,
  };
}
