import { loadPlaybook } from './playbook_schema.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function extractHostname(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * Check whether `hostname` matches any pattern in `allowedHosts`.
 * Supports exact matches, `*` wildcard, and `*.domain.tld` subdomain wildcards.
 */
export function isHostAllowed(hostname, allowedHosts = []) {
  if (!hostname) return false;
  const normalized = hostname.toLowerCase();
  for (const pattern of allowedHosts) {
    const p = String(pattern || '').trim().toLowerCase();
    if (!p) continue;
    if (p === '*') return true;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1); // '.domain.tld'
      if (normalized.endsWith(suffix) && normalized.length > suffix.length) {
        return true;
      }
    } else if (normalized === p) {
      return true;
    }
  }
  return false;
}

async function safeGetPageText(page) {
  if (!page) return '';
  try {
    if (typeof page.textContent === 'function') {
      const txt = await page.textContent('body');
      return String(txt || '');
    }
    if (typeof page.content === 'function') {
      return String(await page.content());
    }
  } catch {
    // Ignore transient DOM read errors during preflight
  }
  return '';
}

async function safeGetPageUrl(page, fallbackUrl = '') {
  if (page && typeof page.url === 'function') {
    try {
      return String(page.url() || fallbackUrl || '');
    } catch {
      return String(fallbackUrl || '');
    }
  }
  return String(fallbackUrl || '');
}

function findMatchingPattern(text, patterns = []) {
  if (!text || !Array.isArray(patterns) || patterns.length === 0) return null;
  const lower = text.toLowerCase();
  for (const pat of patterns) {
    const p = String(pat || '').trim().toLowerCase();
    if (p && lower.includes(p)) return pat;
  }
  return null;
}

function emitCrystallizationEvent(store, payload) {
  if (!store || typeof store.recordCrystallizationEvent !== 'function') return;
  try {
    store.recordCrystallizationEvent(payload);
  } catch {
    // Telemetry must never crash the runner
  }
}

/**
 * Unified declarative playbook executor.
 */
export async function runPlaybook({
  page,
  context = {},
  site,
  job = {},
  ledger = null,
  store = null,
  command = {},
  axPrimitives = {},
  circuitBreaker = null,
  requestHandover = null,
  playbooksDir,
}) {
  const startedAt = Date.now();
  const playbook = loadPlaybook(site, { playbooksDir, store });
  const jobKey = job.key || job.url || `${site}:${job.id || 'unknown'}`;
  const targetUrl = await safeGetPageUrl(page, job.url || '');
  const hostname = extractHostname(targetUrl);

  let simplifyFilled = 0;
  let autoapplyFilled = 0;
  let llmCalls = 0;
  let llmCostUsd = 0;
  let readbackOk = true;
  let demoted = false;
  let currentStep = 'init';

  const recordRun = (step, overrides = {}) => {
    emitCrystallizationEvent(store, {
      site: playbook.site,
      key: jobKey,
      step,
      tierUsed: playbook.tier,
      simplifyFilled,
      autoapplyFilled,
      llmCalls,
      llmCostUsd,
      readbackOk: readbackOk ? 1 : 0,
      demoted: demoted ? 1 : 0,
      elapsedMs: Date.now() - startedAt,
      ...overrides,
    });
  };

  // Host allowlist check (loopback permitted only when command.allowLoopback is true)
  if (hostname) {
    const loopbackAllowed = Boolean(command.allowLoopback) && isLoopbackHost(hostname);
    if (!loopbackAllowed && !isHostAllowed(hostname, playbook.hosts)) {
      recordRun('host_allowlist_block', { readbackOk: 0 });
      return {
        ok: false,
        status: 'blocked_host_not_allowed',
        site: playbook.site,
        key: jobKey,
        hostname,
        claimed: false,
      };
    }
  }

  // 1. identity_check
  currentStep = 'identity_check';
  if (playbook.identity?.auth_required) {
    let authenticated = true;
    if (typeof axPrimitives.checkIdentity === 'function') {
      const idRes = await axPrimitives.checkIdentity({ page, playbook, context });
      authenticated = Boolean(idRes?.authenticated ?? idRes);
    } else if (
      page &&
      typeof page.locator === 'function' &&
      Array.isArray(playbook.identity.logged_in_selectors) &&
      playbook.identity.logged_in_selectors.length > 0
    ) {
      authenticated = false;
      for (const sel of playbook.identity.logged_in_selectors) {
        try {
          if ((await page.locator(sel).count()) > 0) {
            authenticated = true;
            break;
          }
        } catch {
          // continue checking selectors
        }
      }
    }

    if (!authenticated) {
      if (typeof requestHandover === 'function') {
        await requestHandover({ reason: 'auth_required', site: playbook.site, job, url: targetUrl });
      }
      recordRun(currentStep);
      return {
        ok: false,
        status: 'blocked_auth_required',
        site: playbook.site,
        key: jobKey,
        claimed: false,
      };
    }
  }

  // 2. preflight_gate_check
  currentStep = 'preflight_gate_check';
  const gateUrlMatch = findMatchingPattern(targetUrl, playbook.apply?.human_gate_urls);
  const pageText = await safeGetPageText(page);
  const rateLimitMatch = findMatchingPattern(pageText, playbook.apply?.rate_limit_patterns);
  if (rateLimitMatch) {
    recordRun(currentStep);
    return {
      ok: false,
      status: 'blocked_rate_limit',
      reason: rateLimitMatch,
      site: playbook.site,
      key: jobKey,
      claimed: false,
    };
  }

  const gateTextMatch = findMatchingPattern(pageText, playbook.apply?.human_gate_patterns);
  if (gateUrlMatch || gateTextMatch) {
    const reason = gateUrlMatch || gateTextMatch;
    if (typeof requestHandover === 'function') {
      await requestHandover({ reason: 'human_gate', detail: reason, site: playbook.site, job, url: targetUrl });
    }
    recordRun(currentStep);
    return {
      ok: false,
      status: 'blocked_human_gate',
      reason,
      site: playbook.site,
      key: jobKey,
      claimed: false,
    };
  }

  // 3. suitability_check
  currentStep = 'suitability_check';
  if (typeof axPrimitives.checkSuitability === 'function') {
    const suit = await axPrimitives.checkSuitability({ page, job, playbook, context });
    if (suit && suit.suitable === false) {
      recordRun(currentStep);
      return {
        ok: false,
        status: 'skipped_unsuitable',
        reason: suit.reason || 'unsuitable',
        site: playbook.site,
        key: jobKey,
        claimed: false,
      };
    }
  }

  // 4. simplify_first + resolveResidual + applyAndReadback
  currentStep = 'apply_and_readback';
  let unknownQuestions = [];
  try {
    if (typeof axPrimitives.observeSurface === 'function') {
      const surface = await axPrimitives.observeSurface(page);
      const prefilledCount = (surface?.controls || []).filter((c) => c.primitive !== 'gate' && c.filled).length;
      let residualControls = (surface?.controls || []).filter((c) => c.primitive !== 'gate' && !c.filled);
      if (playbook.apply?.simplify_first && command?.simplifyFirst !== false && typeof axPrimitives.runSimplifyFirst === 'function') {
        const simp = await axPrimitives.runSimplifyFirst(page, surface, { simplifyFirst: true });
        simplifyFilled = Number(simp?.simplify?.filledCount ?? simp?.filledCount ?? 0) || prefilledCount;
        if (Array.isArray(simp?.residualControls)) {
          residualControls = simp.residualControls;
        }
      } else {
        simplifyFilled = prefilledCount;
      }

      const candObj = ledger?.candidate && typeof ledger.candidate === 'object' ? ledger.candidate : {};
      const facts = {
        ...candObj,
        ...(ledger?.candidate_facts || {}),
        ...(typeof ledger?.candidate === 'string' && ledger.candidate ? { name: ledger.candidate, full_name: ledger.candidate } : {}),
        ...(candObj.name ? { name: candObj.name, full_name: candObj.name } : {}),
        ...(ledger?.email ? { email: ledger.email } : {}),
      };
      if (typeof axPrimitives.resolveResidual === 'function') {
        const res = await axPrimitives.resolveResidual(residualControls, {
          facts,
          store,
          site: playbook.site,
        });
        llmCalls = Number(res?.stats?.llmCalls ?? res?.llmCalls ?? 0);
        llmCostUsd = Number(res?.stats?.llmCostUsd ?? res?.llmCostUsd ?? 0);
        if (Array.isArray(res?.unknownQuestions)) {
          unknownQuestions = res.unknownQuestions;
        }
        const plan = (res?.resolved || []).map((item) => ({ control: item.control, value: item.value }));
        if (plan.length > 0 && typeof axPrimitives.applyAndReadback === 'function') {
          const rb = await axPrimitives.applyAndReadback(page, plan, {
            resumePath: command?.resumePath || ledger?.default_resume_path || null,
          });
          autoapplyFilled = Number(rb?.filledCount ?? 0);
          if (rb && rb.readbackOk === false) {
            readbackOk = false;
            if (circuitBreaker && typeof circuitBreaker.evaluateStepFailure === 'function') {
              await circuitBreaker.evaluateStepFailure({
                site: playbook.site,
                key: jobKey,
                step: currentStep,
                reason: rb.failureReason || 'readback_mismatch',
                currentTier: playbook.tier,
                selector: rb.selector || null,
                store,
                page,
              });
              demoted = true;
            }
            recordRun(currentStep, { readbackOk: 0, demoted: demoted ? 1 : 0 });
            return {
              ok: false,
              status: 'failed_readback',
              reason: rb.failureReason || 'readback_mismatch',
              site: playbook.site,
              key: jobKey,
              tier: playbook.tier,
              simplify_filled: simplifyFilled,
              autoapply_filled: autoapplyFilled,
              readbackOk: false,
              demoted,
              claimed: false,
            };
          }
        }
      }
    } else {
      if (playbook.apply?.simplify_first && typeof axPrimitives.runSimplifyFirst === 'function') {
        const simp = await axPrimitives.runSimplifyFirst({ page, job, playbook, context });
        simplifyFilled = Number(simp?.filledCount ?? 0);
      }

      if (typeof axPrimitives.resolveResidual === 'function') {
        const res = await axPrimitives.resolveResidual({ page, job, playbook, context });
        autoapplyFilled = Number(res?.filledCount ?? res?.autoapplyFilled ?? 0);
        llmCalls = Number(res?.llmCalls ?? 0);
        llmCostUsd = Number(res?.llmCostUsd ?? 0);
        if (Array.isArray(res?.unknownQuestions)) {
          unknownQuestions = res.unknownQuestions;
        }
      }

      if (typeof axPrimitives.applyAndReadback === 'function') {
        const rb = await axPrimitives.applyAndReadback({ page, job, playbook, context });
        if (rb && rb.readbackOk === false) {
          readbackOk = false;
          if (circuitBreaker && typeof circuitBreaker.evaluateStepFailure === 'function') {
            await circuitBreaker.evaluateStepFailure({
              site: playbook.site,
              key: jobKey,
              step: currentStep,
              reason: rb.failureReason || 'readback_failed',
              currentTier: playbook.tier,
              selector: rb.selector || null,
              store,
              page,
            });
            demoted = true;
          }
          recordRun(currentStep, { readbackOk: 0, demoted: demoted ? 1 : 0 });
          return {
            ok: false,
            status: 'failed_readback',
            reason: rb.failureReason || 'readback_failed',
            site: playbook.site,
            key: jobKey,
            tier: playbook.tier,
            simplify_filled: simplifyFilled,
            autoapply_filled: autoapplyFilled,
            readbackOk: false,
            demoted,
            claimed: false,
          };
        }
      }
    }
  } catch (err) {
    readbackOk = false;
    if (circuitBreaker && typeof circuitBreaker.evaluateStepFailure === 'function') {
      await circuitBreaker.evaluateStepFailure({
        site: playbook.site,
        step: currentStep,
        reason: err?.message || 'step_exception',
        store,
      });
      demoted = true;
    }
    recordRun(currentStep, { readbackOk: 0, demoted: demoted ? 1 : 0 });
    return {
      ok: false,
      status: 'failed_step_exception',
      reason: err?.message || 'step_exception',
      site: playbook.site,
      key: jobKey,
      readbackOk: false,
      demoted,
      claimed: false,
    };
  }

  // 5. write_gate (fail-closed)
  currentStep = 'write_gate';
  const writeBlockedReason = !command?.execute
    ? 'draft_mode'
    : !playbook.autonomous_submit_allowed
      ? 'autonomous_submit_disallowed'
      : unknownQuestions.length > 0
        ? 'unknown_questions'
        : !readbackOk
          ? 'readback_not_ok'
          : null;

  if (writeBlockedReason) {
    recordRun(currentStep);
    return {
      ok: writeBlockedReason === 'draft_mode',
      status: `blocked_${writeBlockedReason}`,
      site: playbook.site,
      key: jobKey,
      tier: playbook.tier,
      autonomous_submit_allowed: Boolean(playbook.autonomous_submit_allowed),
      simplify_filled: simplifyFilled,
      autoapply_filled: autoapplyFilled,
      unknownQuestions,
      readbackOk,
      claimed: false,
    };
  }

  // 6. claimAttempt
  currentStep = 'claim_attempt';
  let attempt = null;
  if (store && typeof store.claimAttempt === 'function') {
    attempt = store.claimAttempt({
      site: playbook.site,
      key: jobKey,
      sourceKey: job.sourceKey ?? null,
      batchId: command.batchId,
    });
  } else if (ledger && typeof ledger.claimAttempt === 'function') {
    attempt = ledger.claimAttempt({ site: playbook.site, key: jobKey });
  }

  // 7. submit
  currentStep = 'submit';
  let submitClicked = false;
  if (typeof axPrimitives.submitApplication === 'function') {
    await axPrimitives.submitApplication({ page, job, playbook, context });
    submitClicked = true;
  } else if (page && typeof page.locator === 'function') {
    const selectors = playbook.apply?.submit_button_selectors || [];
    for (const sel of selectors) {
      try {
        const loc = page.locator(sel);
        if ((await loc.count()) > 0) {
          await loc.first().click();
          submitClicked = true;
          break;
        }
      } catch {
        // try next selector
      }
    }
    if (!submitClicked && selectors.length > 0) {
      if (circuitBreaker && typeof circuitBreaker.evaluateStepFailure === 'function') {
        await circuitBreaker.evaluateStepFailure({
          site: playbook.site,
          key: jobKey,
          step: 'submit',
          reason: 'locator_miss',
          currentTier: playbook.tier,
          store,
          page,
        });
        demoted = true;
      }
      if (attempt?.id && store && typeof store.updateAttempt === 'function') {
        store.updateAttempt(attempt.id, { status: 'unconfirmed', note: 'submit_locator_miss' });
      }
      return {
        ok: false,
        status: 'unconfirmed',
        reason: 'locator_miss',
        site: playbook.site,
        key: jobKey,
        tier: playbook.tier,
        simplify_filled: simplifyFilled,
        autoapply_filled: autoapplyFilled,
        attemptId: attempt?.id || null,
        claimed: Boolean(attempt),
        readbackOk,
        demoted,
      };
    }
  }

  // 8. post_submit_proof
  currentStep = 'post_submit_proof';
  let confirmed = false;
  if (typeof axPrimitives.verifyPostSubmit === 'function') {
    const proof = await axPrimitives.verifyPostSubmit({ page, job, playbook, context });
    confirmed = Boolean(proof?.confirmed ?? proof);
  } else {
    const postUrl = await safeGetPageUrl(page, targetUrl);
    const postText = await safeGetPageText(page);
    confirmed = Boolean(
      findMatchingPattern(postUrl, playbook.apply?.confirmation_url_patterns) ||
        findMatchingPattern(postText, playbook.apply?.confirmation_text_patterns)
    );
  }

  // 9. updateAttempt('submitted' | 'unconfirmed')
  const finalStatus = confirmed ? 'submitted' : 'unconfirmed';
  if (attempt?.id && store && typeof store.updateAttempt === 'function') {
    store.updateAttempt(attempt.id, { status: finalStatus });
  }

  recordRun(finalStatus);
  return {
    ok: confirmed,
    status: finalStatus,
    site: playbook.site,
    key: jobKey,
    tier: playbook.tier,
    autonomous_submit_allowed: Boolean(playbook.autonomous_submit_allowed),
    simplify_filled: simplifyFilled,
    autoapply_filled: autoapplyFilled,
    attemptId: attempt?.id || null,
    claimed: Boolean(attempt),
    readbackOk,
    demoted,
  };
}
