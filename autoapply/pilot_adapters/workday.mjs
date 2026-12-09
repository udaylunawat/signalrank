import { basename } from 'node:path';
import {
  claimPilotAttempt,
  updatePilotAttempt,
  upsertAssistedAtsQueueItems,
} from '../pilot_guard.mjs';
import {
  detectSimplifyCopilot,
  toPublicSimplifyReport,
} from '../simplify_copilot.mjs';
import {
  buildAtsFacts,
  defaultConfirmSubmission,
  fillAtsFieldsSimplifyFirst,
  isExplicitDraftApproval,
  matchBestOption,
} from './_ats_engine.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  normalize,
  pauseForHumanGate,
  reviewedResume,
  validatePilotRun,
  writeAdapterEvidence,
} from './_shared.mjs';

function matchOption(options, raw) {
  return matchBestOption(options, raw);
}

function resolveWorkdaySpecificFact(field, atsFacts) {
  const label = normalize(field.label).toLowerCase();
  const isOpt = ['select', 'combobox', 'radio', 'toggle', 'checkbox'].includes(field.type);

  if (/^city$/i.test(label) && atsFacts.city) {
    return { value: atsFacts.city, source: 'deterministic_workday:city' };
  }

  if (/\b(?:how\s+did\s+you\s+hear|source|referral\s+source)\b/i.test(label)) {
    const preferred = atsFacts.application_source || 'Job Board';
    if (isOpt) {
      const opt = matchOption(field.options, preferred)
        || matchOption(field.options, 'Company Website')
        || matchOption(field.options, 'Website')
        || matchOption(field.options, 'Other');
      if (opt) return { value: opt, source: 'deterministic_workday:source' };
    } else {
      return { value: preferred, source: 'deterministic_workday:source' };
    }
  }

  if (/\b(?:previously\s+worked|former\s+employee|worked\s+for\s+.*before)\b/i.test(label)) {
    const ans = atsFacts.previously_worked_here || 'No';
    if (isOpt) {
      const opt = matchOption(field.options, ans);
      if (opt) return { value: opt, source: 'deterministic_workday:former_employee' };
    } else {
      return { value: ans, source: 'deterministic_workday:former_employee' };
    }
  }

  return null;
}

async function isWorkdaySignInWall(page) {
  return page.evaluate(() => {
    const isVisible = el => Boolean(
      el && el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      getComputedStyle(el).display !== 'none',
    );
    const hasPassword = [...document.querySelectorAll('input[type="password"]')].some(isVisible);
    const hasSignInBlock = [...document.querySelectorAll(
      '[data-automation-id="signInContent"], [data-automation-id="createAccountLink"], [data-automation-id="signInSubmitButton"]',
    )].some(isVisible);
    const pathname = location.pathname || '/';
    return hasPassword || hasSignInBlock || /\/(?:login|signIn|createAccount)\b/i.test(pathname);
  }).catch(() => false);
}

async function fillWorkdayControl(page, field, value) {
  const locator = page.locator(`[data-autoapply-field="${field.fieldId}"]`);
  const valStr = normalize(value);

  if (field.type === 'text' || field.type === 'textarea') {
    await locator.first().fill(valStr);
    const readback = normalize(await locator.first().inputValue());
    if (readback !== valStr) throw Error(`Workday readback mismatch on "${field.label}"`);
    return readback;
  }
  if (field.type === 'select') {
    const match = matchOption(field.options, valStr) || valStr;
    await locator.first().selectOption({ label: match });
    const selected = normalize(await locator.first().locator('option:checked').innerText());
    if (selected.toLowerCase() !== match.toLowerCase()) throw Error(`Workday select mismatch on "${field.label}"`);
    return selected;
  }
  if (field.type === 'radio') {
    const match = matchOption(field.options, valStr) || valStr;
    for (const radio of await locator.all()) {
      const optLabel = normalize(await radio.getAttribute('data-autoapply-option'));
      if (optLabel.toLowerCase() === match.toLowerCase()) {
        await radio.check({ force: true });
        if (!await radio.isChecked()) throw Error(`Workday radio mismatch on "${field.label}"`);
        return match;
      }
    }
    throw Error(`Missing Workday radio option "${match}" for "${field.label}"`);
  }
  if (field.type === 'checkbox') {
    const shouldCheck = /^(?:yes|true|agree|accept|1)$/i.test(valStr);
    if (shouldCheck) {
      await locator.first().check({ force: true });
      return 'Yes';
    }
    await locator.first().uncheck({ force: true });
    return 'No';
  }
  if (field.type === 'combobox') {
    await locator.first().fill(valStr);
    await page.keyboard.press('Enter');
    return valStr;
  }
  throw Error(`Unsupported Workday control type: ${field.type}`);
}

/**
 * Guarded Workday (Tier-2) ATS adapter:
 * - Strictly refuses auto-account-creation / password filling; pauses in Dashboard Assistance Inbox
 *   for human sign-in/email verification, then automates the standardized 6-step Workday wizard.
 */
export async function run({
  context,
  page: existingPage = null,
  ledgerPath,
  command = {},
  requestHandover = null,
  rateGovernor = null,
}) {
  const site = 'workday';
  const atsMode = command.atsMode ?? 'draft';
  if (!['draft', 'submit'].includes(atsMode)) {
    throw Error(`Unsupported atsMode "${atsMode}"; expected "draft" or "submit"`);
  }

  const { ledger, job } = validatePilotRun(ledgerPath, site, command);
  const resume = reviewedResume(command);
  const { atsFacts, openRouterRegistry } = buildAtsFacts(ledger);

  const ownsPage = !existingPage;
  const page = existingPage ?? await context.newPage();
  page.setDefaultTimeout(20000);
  const detachTracker = command.trimTrackers === true ? await attachSafeTrackerTrimming(page) : null;
  const detachTelemetry = typeof rateGovernor?.attachResponseTelemetry === 'function'
    ? rateGovernor.attachResponseTelemetry(page, site)
    : null;

  try {
    if (typeof rateGovernor?.acquire === 'function') {
      await rateGovernor.acquire(site);
    }

    const reuseCurrent = command.useCurrentPage === true && Boolean(existingPage) && page.url() !== 'about:blank';
    if (!reuseCurrent) {
      await page.goto(command.jobUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    }
    await page.locator(
      '[data-automation-id="adventureButton"], [data-automation-id="autofillWithResume"], [data-automation-id="signInContent"], [data-automation-id="bottom-navigation-next-button"], input[data-automation-id="file-upload-input-ref"]',
    ).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => null);

    // Dismiss optional Workday cookie consent banner if present (non-blocking)
    const cookieBtn = page.locator('button[data-automation-id="legalNoticeAcceptButton"], button:has-text("Decline")').first();
    if (await cookieBtn.isVisible().catch(() => false)) {
      await cookieBtn.click().catch(() => null);
      await cookieBtn.waitFor({ state: 'hidden', timeout: 300 }).catch(() => null);
    }

    await assertPageJobSuitability(page, {
      site,
      expectedTitle: command.expectedTitle,
      ledger,
      command,
    });

    // Click Apply & "Autofill with Resume" entry if on the Workday job overview
    const applyBtn = page.locator('[data-automation-id="adventureButton"], a:has-text("Apply"), button:has-text("Apply")').first();
    if (await applyBtn.isVisible().catch(() => false)) {
      await applyBtn.click();
      await page.locator(
        '[data-automation-id="autofillWithResume"], [data-automation-id="applyManually"], [data-automation-id="signInContent"], input[type="password"]',
      ).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => null);
    }
    const autofillBtn = page.locator('[data-automation-id="autofillWithResume"], button:has-text("Autofill with Resume")').first();
    if (await autofillBtn.isVisible().catch(() => false)) {
      await autofillBtn.click();
      await page.locator(
        '[data-automation-id="signInContent"], input[type="password"], input[data-automation-id="file-upload-input-ref"], [data-automation-id="bottom-navigation-next-button"]',
      ).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => null);
    }

    // Mandatory human-in-the-loop Sign-In / Account-Creation gate (NEVER auto-register or fill passwords!)
    const allowAccountCreation = command.allowAccountCreation === true;
    if (await isWorkdaySignInWall(page)) {
      if (typeof requestHandover !== 'function') {
        upsertAssistedAtsQueueItems(ledgerPath, [{
          key: job.key,
          source: 'workday',
          ats: 'workday',
          title: command.expectedTitle,
          apply_url: command.jobUrl,
          reason: allowAccountCreation
            ? 'workday_account_creation_requires_human_handover'
            : 'workday_signin_requires_human_handover',
          status: 'manual_apply_recommended',
        }]);
        throw Error('Workday sign-in or account creation requires human handover; routed to assisted queue');
      }
      await pauseForHumanGate(page, {
        site,
        stage: allowAccountCreation ? 'workday_account_creation' : 'workday_signin',
        jobUrl: command.jobUrl,
        requestHandover,
        rateGovernor,
        notReadyMessage: 'Workday sign-in remained active after resume',
      });
    }

    if (command.execute !== true) {
      const simplifyCheck = command.simplifyFirst === false
        ? { detected: false, ready: false, location: null }
        : await detectSimplifyCopilot(page);
      return {
        status: 'ready',
        site,
        key: job.key,
        url: page.url(),
        ats_mode: atsMode,
        allow_account_creation: allowAccountCreation,
        shared_profile_asset: false,
        simplify_detected: simplifyCheck.detected,
        simplify_ready: simplifyCheck.ready,
        simplify: toPublicSimplifyReport({
          enabled: command.simplifyFirst !== false,
          detected: simplifyCheck.detected,
          triggered: false,
          settled: false,
          status: command.simplifyFirst === false ? 'disabled' : (simplifyCheck.detected ? 'detected_preflight' : 'not_detected'),
          location: simplifyCheck.location,
        }),
      };
    }

    const filledSummary = [];
    const skippedOptional = [];
    const simplifySteps = [];
    const allSimplifyLabels = new Set();
    const allUnknownQuestions = [];
    let totalSimplifyFilled = 0;
    let totalAutoApplyFilled = 0;
    let totalResidualCount = 0;
    let totalFieldsSeen = 0;
    let totalSimplifyElapsedMs = 0;
    let anySimplifyDetected = false;
    let anySimplifyTriggered = false;
    let anySimplifySettled = false;
    let anySimplifyResume = false;
    let simplifyLocation = null;
    let resumeUpload = null;
    const maxSteps = 8;

    const buildAggregatedTelemetry = () => {
      const enabled = command.simplifyFirst !== false;
      const status = !enabled
        ? 'disabled'
        : !anySimplifyDetected
          ? 'not_detected'
          : !anySimplifyTriggered
            ? 'no_autofill_trigger'
            : totalSimplifyFilled === 0
              ? 'no_changes'
              : totalAutoApplyFilled === 0 && skippedOptional.length === 0
                ? 'filled'
                : 'partial_fill';
      return {
        simplifyReport: toPublicSimplifyReport({
          enabled,
          detected: anySimplifyDetected,
          triggered: anySimplifyTriggered,
          settled: anySimplifySettled,
          status,
          location: simplifyLocation,
          filledCount: totalSimplifyFilled,
          filledFieldLabels: [...allSimplifyLabels],
          resumeFilledBySimplify: anySimplifyResume,
          remainingCount: Math.max(0, totalFieldsSeen - totalSimplifyFilled),
          totalFields: totalFieldsSeen,
          elapsedMs: totalSimplifyElapsedMs,
          steps: simplifySteps,
        }),
        autoapplyReport: {
          filledCount: totalAutoApplyFilled,
          residualCount: totalResidualCount,
          skippedOptionalCount: skippedOptional.length,
          unknownQuestions: allUnknownQuestions,
        },
      };
    };

    for (let step = 1; step <= maxSteps; step += 1) {
      await pauseForHumanGate(page, {
        site,
        stage: `workday_step_${step}`,
        jobUrl: command.jobUrl,
        requestHandover,
        rateGovernor,
      });

      // Upload isolated per-JD PDF on Resume step
      if (!resumeUpload) {
        const fileInput = page.locator('input[data-automation-id="file-upload-input-ref"], input[type="file"]').first();
        if (await fileInput.count() > 0 && await fileInput.isVisible().catch(() => true)) {
          await fileInput.setInputFiles(resume.path);
          const expectedName = basename(resume.path);
          const readback = await fileInput.evaluate(el => {
            const f = el.files?.[0];
            return f ? { name: f.name, size: f.size } : null;
          });
          if (!readback || readback.name !== expectedName || readback.size !== resume.buffer.length) {
            throw Error(`Workday resume upload readback mismatch (expected ${expectedName})`);
          }
          resumeUpload = {
            fileName: readback.name,
            bytes: readback.size,
            sha256: resume.sha256,
            shared_profile_asset: false,
          };
          const wdBusy = page.locator('[aria-busy="true"], [data-automation-id="loading"]').first();
          if (await wdBusy.isVisible().catch(() => false)) {
            await wdBusy.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => null);
          }
        }
      }

      // Re-invoke Simplify Copilot-first -> AutoApply residual on EACH Workday wizard step!
      const stepFill = await fillAtsFieldsSimplifyFirst({
        page,
        site,
        ledger,
        ledgerPath,
        atsFacts,
        openRouterRegistry,
        command,
        requestHandover,
        formSelector: ['main', 'form', 'body'],
        stage: `workday_step_${step}`,
        step,
        extraResolver: resolveWorkdaySpecificFact,
        fillControl: fillWorkdayControl,
      });

      filledSummary.push(...stepFill.filledSummary);
      skippedOptional.push(...stepFill.skippedOptional);
      allUnknownQuestions.push(...stepFill.autoapplyReport.unknownQuestions);
      totalSimplifyFilled += stepFill.simplifyReport.filledCount;
      totalAutoApplyFilled += stepFill.autoapplyReport.filledCount;
      totalResidualCount += stepFill.autoapplyReport.residualCount;
      totalFieldsSeen += stepFill.fields.length;
      totalSimplifyElapsedMs += stepFill.simplifyReport.elapsedMs;
      if (stepFill.simplifyReport.detected) anySimplifyDetected = true;
      if (stepFill.simplifyReport.triggered) anySimplifyTriggered = true;
      if (stepFill.simplifyReport.settled) anySimplifySettled = true;
      if (stepFill.simplifyReport.resumeFilledBySimplify) anySimplifyResume = true;
      if (stepFill.simplifyReport.location && !simplifyLocation) simplifyLocation = stepFill.simplifyReport.location;
      for (const lbl of stepFill.simplifyReport.filledFieldLabels) allSimplifyLabels.add(lbl);
      if (stepFill.fields.length > 0 || stepFill.simplifyReport.triggered) {
        simplifySteps.push({
          step,
          detected: stepFill.simplifyReport.detected,
          triggered: stepFill.simplifyReport.triggered,
          status: stepFill.simplifyReport.status,
          simplifyFilled: stepFill.simplifyReport.filledCount,
          autoapplyFilled: stepFill.autoapplyReport.filledCount,
          elapsedMs: stepFill.simplifyReport.elapsedMs,
        });
      }

      // Check whether this step is the final Review & Submit step (use :visible for multi-step DOMs)
      const submitBtn = page.locator(
        'button[data-automation-id="bottom-navigation-next-button"]:has-text("Submit"):visible, button[type="submit"]:has-text("Submit"):visible, button:has-text("Submit Application"):visible',
      ).first();
      const nextBtn = page.locator(
        'button[data-automation-id="bottom-navigation-next-button"]:not(:has-text("Submit")):visible, button:has-text("Save and Continue"):visible, button:has-text("Next"):visible',
      ).first();

      if (await submitBtn.isVisible().catch(() => false)) {
        const { simplifyReport, autoapplyReport } = buildAggregatedTelemetry();

        if (atsMode === 'draft') {
          if (typeof requestHandover !== 'function') {
            throw Error('Workday draft mode requires requestHandover for review_before_submit');
          }
          const review = await requestHandover({
            kind: 'review_before_submit',
            site,
            stage: 'review_before_submit',
            jobUrl: command.jobUrl,
            observedUrl: page.url(),
            expectedTitle: command.expectedTitle,
            resumeFileName: resumeUpload?.fileName || basename(resume.path),
            resumeSha256: resume.sha256,
            filledFields: filledSummary,
            skippedOptional,
            extensionOverlayDetected: anySimplifyDetected,
            simplify: simplifyReport,
            autoapply: autoapplyReport,
            instructions: 'Inspect the filled Workday application in Chrome, then click Approve & Submit or Abort.',
          });
          if (!isExplicitDraftApproval(review)) {
            return {
              status: 'draft_aborted',
              site,
              key: job.key,
              url: page.url(),
              ats_mode: atsMode,
              submitted: false,
              steps_completed: step,
              extension_overlay_detected: anySimplifyDetected,
              simplify: simplifyReport,
              autoapply: autoapplyReport,
              filled_fields: filledSummary,
              skipped_optional: skippedOptional,
              resume_upload: resumeUpload,
            };
          }
        }

        if (await submitBtn.isDisabled().catch(() => false)) {
          throw Error('Workday submit button is disabled before claim');
        }

        const attempt = claimPilotAttempt(ledgerPath, {
          site,
          jobUrl: command.jobUrl,
          sourceKey: command.sourceKey ?? command.source_key ?? undefined,
          resumePath: resume.path,
          resumeSha256: resume.sha256,
          batchId: command.batchId,
        });

        let submitHttpStatus = null;
        let submitRetryAfter = null;
        try {
          let resolvePostRes;
          const postResSeen = new Promise(r => { resolvePostRes = r; });
          const onRes = r => {
            if (r.request().method() === 'POST') {
              submitHttpStatus = r.status();
              const hdrs = typeof r.headers === 'function' ? r.headers() : r.headers;
              submitRetryAfter = hdrs?.['retry-after'] ?? hdrs?.['Retry-After'] ?? null;
              resolvePostRes();
            }
          };
          page.on('response', onRes);
          try {
            await submitBtn.click();
            await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
            await Promise.race([
              postResSeen,
              page.waitForFunction(() => Boolean(
                document.querySelector('[data-automation-id="congratulationsPopup"], [data-automation-id="applicationSubmitted"], [role="alert"], .error, [aria-invalid="true"]') ||
                /\b(?:thank\s+you\s+for\s+applying|application\s+(?:has\s+been\s+)?(?:submitted|received)|successfully\s+submitted)\b/i.test(document.body?.innerText || ''),
              ), null, { timeout: 350 }).catch(() => null),
            ]);
          } finally {
            page.off('response', onRes);
          }

          const baseConf = await defaultConfirmSubmission(page, { submitHttpStatus });
          const wdPopup = !baseConf.rejected_reason && await page.locator('[data-automation-id="congratulationsPopup"], [data-automation-id="applicationSubmitted"]')
            .first().isVisible().catch(() => false);
          const confirmation = { ...baseConf, confirmed: Boolean(baseConf.confirmed || wdPopup) };
          const finalStatus = confirmation.confirmed ? 'submitted' : 'unconfirmed';

          const evidencePath = writeAdapterEvidence(ledgerPath, site, attempt, {
            site,
            attempt_id: attempt.id,
            key: job.key,
            job_url: job.url,
            observed_url: page.url(),
            expected_title: command.expectedTitle,
            ats_mode: atsMode,
            status: finalStatus,
            steps_completed: step,
            extension_overlay_detected: anySimplifyDetected,
            simplify: simplifyReport,
            autoapply: autoapplyReport,
            resume_upload: resumeUpload,
            shared_profile_asset: false,
            filled_fields: filledSummary,
            skipped_optional: skippedOptional,
            confirmation,
            recorded_at: new Date().toISOString(),
          });
          updatePilotAttempt(ledgerPath, attempt.id, { status: finalStatus, evidencePath });
          if (submitHttpStatus !== null && typeof rateGovernor?.recordResponse === 'function') {
            rateGovernor.recordResponse(site, {
              status: submitHttpStatus,
              ...(submitRetryAfter != null ? { retryAfterHeader: submitRetryAfter } : {}),
            });
          }

          return {
            status: finalStatus,
            site,
            key: job.key,
            attemptId: attempt.id,
            evidencePath,
            ats_mode: atsMode,
            steps_completed: step,
            extension_overlay_detected: anySimplifyDetected,
            simplify: simplifyReport,
            autoapply: autoapplyReport,
            resume_upload: resumeUpload,
            filled_fields: filledSummary,
            skipped_optional: skippedOptional,
            confirmation,
          };
        } catch (postClaimErr) {
          const evidencePath = writeAdapterEvidence(ledgerPath, site, attempt, {
            site,
            attempt_id: attempt.id,
            key: job.key,
            job_url: job.url,
            observed_url: page.url(),
            expected_title: command.expectedTitle,
            ats_mode: atsMode,
            status: 'unconfirmed',
            error: postClaimErr?.message || String(postClaimErr),
            http_status: submitHttpStatus,
            steps_completed: step,
            extension_overlay_detected: anySimplifyDetected,
            simplify: simplifyReport,
            autoapply: autoapplyReport,
            resume_upload: resumeUpload,
            shared_profile_asset: false,
            filled_fields: filledSummary,
            skipped_optional: skippedOptional,
            recorded_at: new Date().toISOString(),
          });
          updatePilotAttempt(ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
          if (submitHttpStatus !== null && typeof rateGovernor?.recordResponse === 'function') {
            rateGovernor.recordResponse(site, {
              status: submitHttpStatus,
              ...(submitRetryAfter != null ? { retryAfterHeader: submitRetryAfter } : {}),
            });
          }
          throw postClaimErr;
        }
      }

      if (await nextBtn.isVisible().catch(() => false)) {
        const prevStepSig = await page.evaluate(() => {
          const h = document.querySelector('h1, h2, h3, [data-automation-id*="step" i]');
          const fields = document.querySelectorAll('input:not([type="hidden"]), select, textarea');
          const visibleIds = [];
          for (const el of fields) {
            if (el.offsetParent !== null) visibleIds.push(el.id || el.name || el.type);
          }
          return `${h?.innerText || ''}::${visibleIds.join(',')}`;
        }).catch(() => '');
        await nextBtn.click();
        await page.waitForFunction((prev) => {
          const h = document.querySelector('h1, h2, h3, [data-automation-id*="step" i]');
          const fields = document.querySelectorAll('input:not([type="hidden"]), select, textarea');
          const visibleIds = [];
          for (const el of fields) {
            if (el.offsetParent !== null) visibleIds.push(el.id || el.name || el.type);
          }
          const cur = `${h?.innerText || ''}::${visibleIds.join(',')}`;
          if (cur !== prev) return true;
          const sub = document.querySelector('button[data-automation-id="bottom-navigation-next-button"], button[type="submit"]');
          return Boolean(sub && /submit/i.test(sub.innerText || ''));
        }, prevStepSig, { timeout: 1500 }).catch(() => null);
        continue;
      }

      throw Error(`Workday wizard stalled on step ${step}: neither Next nor Submit button found`);
    }

    throw Error(`Workday wizard exceeded ${maxSteps} steps without reaching Submit`);
  } finally {
    if (typeof detachTelemetry === 'function') detachTelemetry();
    if (detachTracker) await detachTracker();
    if (ownsPage) await page.close().catch(() => null);
  }
}
