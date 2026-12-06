import { basename } from 'node:path';
import { findSavedFormAnswer } from '../form_answers.mjs';
import { mapUnfamiliar } from '../generic_autofill.mjs';
import { computeFactKeysHash } from '../openrouter_cache.mjs';
import {
  claimPilotAttempt,
  recordOpenRouterMappingHit,
  recordSavedFormAnswerUse,
  updatePilotAttempt,
  upsertAssistedAtsQueueItems,
  upsertOpenRouterMapping,
  upsertSavedFormAnswer,
} from '../pilot_guard.mjs';
import {
  buildAtsFacts,
  defaultConfirmSubmission,
  extractAtsFormFields,
  isEeoField,
  isEssayOrCoverLetterField,
  isExplicitDraftApproval,
  isLegalConsentField,
  matchBestOption,
  resolveAtsDeterministicField,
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

const DECLINE_OPTION_RE = /\b(?:decline|prefer\s+not|do\s+not\s+wish|don'?t\s+wish|choose\s+not|not\s+to\s+say)\b/i;
const SENSITIVE_FIELD_RE = /\b(?:password|ssn|social\s+security|aadhaar|aadhar|pan\s+number|passport|bank\s+account|credit\s+card|phone|mobile)\b/i;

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

    await page.goto(command.jobUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.locator(
      '[data-automation-id="adventureButton"], [data-automation-id="autofillWithResume"], [data-automation-id="signInContent"], [data-automation-id="bottom-navigation-next-button"], input[data-automation-id="file-upload-input-ref"]',
    ).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => null);

    // Dismiss optional Workday cookie consent banner if present (non-blocking)
    const cookieBtn = page.locator('button[data-automation-id="legalNoticeAcceptButton"], button:has-text("Decline")').first();
    if (await cookieBtn.isVisible().catch(() => false)) {
      await cookieBtn.click().catch(() => null);
      await page.waitForTimeout(250);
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
    if (await isWorkdaySignInWall(page)) {
      if (typeof requestHandover !== 'function') {
        upsertAssistedAtsQueueItems(ledgerPath, [{
          key: job.key,
          source: 'workday',
          ats: 'workday',
          title: command.expectedTitle,
          apply_url: command.jobUrl,
          reason: 'workday_signin_requires_human_handover',
          status: 'manual_apply_recommended',
        }]);
        throw Error('Workday sign-in or account creation requires human handover; routed to assisted queue');
      }
      await pauseForHumanGate(page, {
        site,
        stage: 'workday_signin',
        jobUrl: command.jobUrl,
        requestHandover,
        rateGovernor,
        notReadyMessage: 'Workday sign-in remained active after resume',
      });
    }

    if (command.execute !== true) {
      return {
        status: 'ready',
        site,
        key: job.key,
        url: page.url(),
        ats_mode: atsMode,
        shared_profile_asset: false,
      };
    }

    const filledSummary = [];
    const skippedOptional = [];
    let resumeUpload = null;
    const maxSteps = 8;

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
        if (await fileInput.count() > 0) {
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
          await page.waitForTimeout(250);
        }
      }

      // Extract & resolve visible fields on current wizard step
      const fields = await extractAtsFormFields(page, { formSelector: 'main, form, body' });
      const pending = new Map();
      const unresolved = [];

      for (const field of fields) {
        if (isEeoField(field.label)) {
          const declineOpt = field.options.find(opt => DECLINE_OPTION_RE.test(opt));
          if (atsFacts.eeo_default_decline === true && declineOpt) {
            pending.set(field.fieldId, { value: declineOpt, source: 'eeo_policy:decline' });
          } else if (!field.required) {
            skippedOptional.push({ step, label: field.label, reason: 'optional_eeo_untouched' });
          } else {
            pending.set(field.fieldId, { needsHandover: true, reason: 'required_eeo_review' });
          }
          continue;
        }
        if (isLegalConsentField(field.label)) {
          if (field.required) {
            pending.set(field.fieldId, { needsHandover: true, reason: 'required_legal_consent' });
          } else {
            skippedOptional.push({ step, label: field.label, reason: 'optional_consent_untouched' });
          }
          continue;
        }
        if (isEssayOrCoverLetterField(field)) {
          const saved = findSavedFormAnswer(ledger.saved_form_answers, field.label, { site, controlType: 'text' });
          if (saved) {
            recordSavedFormAnswerUse(ledgerPath, saved.id, { alias: field.label });
            pending.set(field.fieldId, { value: saved.values[0], source: 'saved_qa:essay' });
          } else if (field.required) {
            pending.set(field.fieldId, { needsHandover: true, reason: 'required_essay_prompt' });
          } else {
            skippedOptional.push({ step, label: field.label, reason: 'optional_essay_skipped' });
          }
          continue;
        }

        const qaType = ['select', 'combobox', 'radio', 'toggle'].includes(field.type) ? 'radio' : field.type;
        const savedHit = findSavedFormAnswer(ledger.saved_form_answers, field.label, {
          site, controlType: qaType, optionLabels: field.options,
        });
        if (savedHit) {
          recordSavedFormAnswerUse(ledgerPath, savedHit.id, { alias: field.label });
          pending.set(field.fieldId, { value: savedHit.values[0], source: `saved_qa:${savedHit.matchType}` });
          continue;
        }

        const wdHit = resolveWorkdaySpecificFact(field, atsFacts);
        if (wdHit) {
          pending.set(field.fieldId, wdHit);
          continue;
        }

        const detHit = await resolveAtsDeterministicField(field, atsFacts);
        if (detHit) {
          pending.set(field.fieldId, detHit);
          continue;
        }
        unresolved.push(field);
      }

      if (unresolved.length > 0 && Object.keys(openRouterRegistry).length > 0) {
        const cacheEntries = Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [];
        const mapped = await mapUnfamiliar(
          unresolved.map(f => ({ id: f.fieldId, label: f.label, type: f.type === 'combobox' ? 'select' : f.type, options: f.options })),
          openRouterRegistry,
          {
            key: command.openRouterKey || process.env.OPENROUTER_API_KEY || '',
            fetcher: command.openRouterFetcher,
            modelId: command.openRouterModelId,
            cacheEntries,
            site,
            onCacheHit: (f, hit) => {
              if (hit?.entry?.id) recordOpenRouterMappingHit(ledgerPath, hit.entry.id, { alias: f.label });
            },
            onCacheStore: (f, info) => {
              upsertOpenRouterMapping(ledgerPath, {
                question: f.label,
                controlType: ['select', 'radio', 'checkbox', 'text'].includes(f.type) ? f.type : 'text',
                options: f.options,
                factId: info.factId,
                factKeysHash: info.factKeysHash || computeFactKeysHash(openRouterRegistry),
                site,
                purpose: info.purpose || 'facts',
                modelId: info.modelId,
              });
            },
          },
        );
        if (mapped?.status === 'passed' && mapped.mapping) {
          for (const field of unresolved) {
            const factId = mapped.mapping[field.fieldId];
            if (factId && Object.hasOwn(openRouterRegistry, factId)) {
              const rawVal = String(openRouterRegistry[factId]);
              const resolvedVal = ['select', 'combobox', 'radio', 'checkbox'].includes(field.type)
                ? (matchOption(field.options, rawVal) || rawVal)
                : rawVal;
              const fromCache = mapped.cache_hit_details?.some(d => d.fieldId === field.fieldId);
              pending.set(field.fieldId, {
                value: resolvedVal,
                source: fromCache ? `openrouter_cache:${factId}` : `openrouter:${factId}`,
              });
            }
          }
        }
      }

      for (const field of fields) {
        if (skippedOptional.some(s => s.step === step && s.label === field.label)) continue;
        let res = pending.get(field.fieldId);
        if (!res || res.needsHandover) {
          if (!field.required) {
            skippedOptional.push({ step, label: field.label, reason: 'optional_unresolved' });
            continue;
          }
          if (typeof requestHandover !== 'function') {
            throw Error(`Required Workday field could not be resolved: ${field.label}`);
          }
          const handoverControlType = ['select', 'combobox', 'radio', 'toggle'].includes(field.type)
            ? 'radio'
            : (field.type === 'checkbox' ? 'checkbox' : 'text');
          const allowAutoSave = !isEeoField(field.label) &&
            !isLegalConsentField(field.label) &&
            !isEssayOrCoverLetterField(field) &&
            !SENSITIVE_FIELD_RE.test(field.label);
          const reply = await requestHandover({
            kind: 'form_question',
            site,
            stage: `workday_step_${step}`,
            jobUrl: command.jobUrl,
            observedUrl: page.url(),
            questionText: field.label,
            controlType: handoverControlType,
            options: field.options,
            saveAnswer: allowAutoSave,
            reason: res?.reason || 'unknown_required_workday_field',
          });
          if (reply?.abort) throw Error(`Workday aborted during field handover: ${reply?.reason || 'user_aborted'}`);
          const provided = Array.isArray(reply?.values) && reply.values.length > 0
            ? reply.values[0]
            : (reply?.value ?? reply?.answer ?? '');
          if (!normalize(provided)) throw Error(`No value provided for required Workday field: ${field.label}`);
          if (allowAutoSave && reply?.saveAnswer !== false && reply?.saveToBank !== false) {
            upsertSavedFormAnswer(ledgerPath, {
              question: field.label,
              answer: normalize(provided),
              site,
              controlType: handoverControlType,
              source: reply?.source || 'handover',
            });
          }
          res = { value: normalize(provided), source: 'handover' };
        }
        const written = await fillWorkdayControl(page, field, res.value);
        filledSummary.push({
          step,
          label: field.label,
          type: field.type,
          source: res.source,
          value_preview: SENSITIVE_FIELD_RE.test(field.label) ? '[redacted]' : written,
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
          const onRes = r => {
            if (r.request().method() === 'POST') {
              submitHttpStatus = r.status();
              const hdrs = typeof r.headers === 'function' ? r.headers() : r.headers;
              submitRetryAfter = hdrs?.['retry-after'] ?? hdrs?.['Retry-After'] ?? null;
            }
          };
          page.on('response', onRes);
          try {
            await submitBtn.click();
            await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
            await page.waitForTimeout(350);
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
        await nextBtn.click();
        await page.waitForTimeout(250);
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
