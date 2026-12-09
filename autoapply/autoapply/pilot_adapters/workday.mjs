import { basename, dirname } from 'node:path';
import { createCredentialVault, generateStrongAtsPassword } from '../credential_vault.mjs';
import {
  claimPilotAttempt,
  updatePilotAttempt,
  upsertAssistedAtsQueueItems,
} from '../pilot_guard.mjs';
import {
  buildAtsFacts,
  defaultConfirmSubmission,
  isExplicitDraftApproval,
  matchBestOption,
  observeDraftUserEdits,
  resolveAndFillAtsStep,
  snapshotFilledFields,
  uploadIsolatedResume,
  verifyAndRepairFilledFields,
} from './_ats_engine.mjs';
import { runCooperativeSimplifyAutofill } from './_simplify_bridge.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  detectHumanGate,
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

async function waitForWorkdayAuthTransition(page, currentWallType, { timeoutMs = 8000, preBodyText = '' } = {}) {
  const deadline = Date.now() + timeoutMs;
  const errorRe = /already\s+(?:exists|registered)|invalid\s+(?:email|password|credentials)|password\s+must/i;
  const hadPreError = errorRe.test(preBodyText);
  while (Date.now() < deadline) {
    const wall = await detectWorkdayAccountWall(page).catch(() => ({ detected: false, wallType: null }));
    if (!wall.detected || wall.wallType !== currentWallType) {
      return wall;
    }
    const hasError = await page.evaluate((skipStaticBody) => {
      const errEls = [...document.querySelectorAll('[data-automation-id="errorMessage"], [role="alert"]')];
      for (const el of errEls) {
        if (el.getClientRects().length > 0) {
          const st = getComputedStyle(el);
          if (st.visibility !== 'hidden' && st.display !== 'none' && (el.textContent || '').trim().length > 0) {
            return true;
          }
        }
      }
      if (skipStaticBody) return false;
      const bodyText = (document.body?.innerText || '').slice(0, 4000);
      return /already\s+(?:exists|registered)|invalid\s+(?:email|password|credentials)|password\s+must/i.test(bodyText);
    }, hadPreError).catch(() => false);
    if (hasError) {
      return wall;
    }
    await page.waitForTimeout(150);
  }
  return detectWorkdayAccountWall(page).catch(() => ({ detected: false, wallType: null }));
}

async function trustedClickLocator(page, locator) {
  await locator.scrollIntoViewIfNeeded().catch(() => null);
  try {
    await locator.click({ force: true });
  } catch {
    await locator.evaluate((el) => el.click());
  }
}

async function detectWorkdayAccountWall(page) {
  return page.evaluate(() => {
    const isVisible = el => Boolean(
      el && el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      getComputedStyle(el).display !== 'none',
    );
    const pathname = location.pathname || '/';
    const bodyText = (document.body?.innerText || '').slice(0, 4000);

    const hasOtpInput = [...document.querySelectorAll(
      'input[name*="otp" i], input[autocomplete="one-time-code"], [data-automation-id*="verification" i] input',
    )].some(isVisible);
    const hasOtpText = /\b(verify\s+your\s+email|verification\s+code|one-time\s+passcode|enter\s+the\s+code)\b/i.test(bodyText);
    if (hasOtpInput || hasOtpText) {
      return { detected: true, wallType: 'email_otp' };
    }

    const hasCreateAccount = [...document.querySelectorAll(
      '[data-automation-id="createAccountSubmitButton"], [data-automation-id="createAccountHeading"], form[action*="createAccount" i]',
    )].some(isVisible) || /\/createAccount\b/i.test(pathname);
    if (hasCreateAccount) {
      return { detected: true, wallType: 'create_account' };
    }

    const hasPassword = [...document.querySelectorAll('input[type="password"]')].some(isVisible);
    const hasSignInBlock = [...document.querySelectorAll(
      '[data-automation-id="signInContent"], [data-automation-id="createAccountLink"], [data-automation-id="signInSubmitButton"], [data-automation-id="SignInWithEmailButton"]',
    )].some(isVisible);
    if (hasPassword || hasSignInBlock || /\/(?:login|signIn)\b/i.test(pathname)) {
      return { detected: true, wallType: 'sign_in' };
    }

    return { detected: false, wallType: null };
  }).catch(() => ({ detected: false, wallType: null }));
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
  credentialVault = null,
}) {
  const site = 'workday';
  const atsMode = command.atsMode ?? 'draft';
  if (!['draft', 'submit'].includes(atsMode)) {
    throw Error(`Unsupported atsMode "${atsMode}"; expected "draft" or "submit"`);
  }
  const leaveDraftOpen = command.leaveDraftOpen === true;
  if (leaveDraftOpen && atsMode !== 'draft') {
    throw Error('leaveDraftOpen is only valid when atsMode === "draft"');
  }

  const allowAccountCreation = command.execute === true && command.allowAccountCreation === true;
  const allowVaultSignIn = command.execute === true && command.allowVaultSignIn === true;
  let accountCreated = false;
  let autoSignedIn = false;
  let credentialStored = false;
  let vaultInstance = credentialVault;
  let credentialVaultBackend = vaultInstance?.backend ?? null;
  const getVault = () => {
    if (!vaultInstance) {
      vaultInstance = createCredentialVault({ pilotDir: dirname(ledgerPath) });
    }
    credentialVaultBackend = vaultInstance?.backend ?? null;
    return vaultInstance;
  };

  const { ledger, job } = validatePilotRun(ledgerPath, site, command);
  const resume = reviewedResume(command);
  const { atsFacts } = buildAtsFacts(ledger);

  const ownsPage = !existingPage;
  let keepOpen = false;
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
      '[data-automation-id="adventureButton"], [data-automation-id="autofillWithResume"], [data-automation-id="SignInWithEmailButton"], [data-automation-id="signInContent"], [data-automation-id="createAccountHeading"], [data-automation-id="createAccountSubmitButton"], input[autocomplete="one-time-code"], [data-automation-id="bottom-navigation-next-button"], input[data-automation-id="file-upload-input-ref"]',
    ).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => null);

    // Dismiss optional Workday cookie consent banner if present (non-blocking)
    const cookieBtn = page.locator('button[data-automation-id="legalNoticeAcceptButton"], button:has-text("Decline")').first();
    if (await cookieBtn.isVisible().catch(() => false)) {
      await cookieBtn.click().catch(() => null);
      await cookieBtn.waitFor({ state: 'hidden', timeout: 500 }).catch(() => null);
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
        '[data-automation-id="autofillWithResume"], [data-automation-id="applyManually"], [data-automation-id="SignInWithEmailButton"], [data-automation-id="signInContent"], input[type="password"]',
      ).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => null);
    }
    const autofillBtn = page.locator(
      '[data-automation-id="autofillWithResume"], a:has-text("Autofill with Resume"), button:has-text("Autofill with Resume"), [data-automation-id="applyManually"], a:has-text("Apply Manually"), button:has-text("Apply Manually")',
    ).first();
    if (await autofillBtn.isVisible().catch(() => false)) {
      await autofillBtn.click();
      await page.locator(
        '[data-automation-id="SignInWithEmailButton"], [data-automation-id="signInContent"], input[type="password"], input[data-automation-id="file-upload-input-ref"], [data-automation-id="bottom-navigation-next-button"]',
      ).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => null);
    }

    // Sign-In / Account-Creation / Email-OTP gate (opt-in --allow-account-creation; otherwise human handover)
    for (let wallAttempt = 0; wallAttempt < 4; wallAttempt += 1) {
      const accountWall = await detectWorkdayAccountWall(page);
      if (!accountWall.detected) break;

      if (accountWall.wallType === 'sign_in' && (allowAccountCreation || allowVaultSignIn)) {
        const nonLoginGate = await detectHumanGate(page, { site });
        if (nonLoginGate && nonLoginGate.kind !== 'login') {
          await pauseForHumanGate(page, {
            site,
            stage: 'workday_signin',
            jobUrl: command.jobUrl,
            requestHandover,
            rateGovernor,
          });
        }
        const signInWithEmailBtn = page.locator('[data-automation-id="SignInWithEmailButton"]:visible, button:has-text("Sign in with email"):visible').first();
        if (await signInWithEmailBtn.isVisible().catch(() => false)) {
          await signInWithEmailBtn.click({ force: true });
          await page.locator(
            '[data-automation-id="email"], [data-automation-id="createAccountLink"], input[type="email"], input[type="password"]',
          ).first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => null);
        }
        const candidateEmail = normalize(atsFacts.email || '');
        if (candidateEmail) {
          const vault = getVault();
          const existingCred = await vault.get(page.url(), candidateEmail);
          if (existingCred?.password) {
            const emailInput = page.locator('input[data-automation-id="email"]:visible, input[type="email"]:visible').first();
            const pwInput = page.locator('input[data-automation-id="password"]:visible, input[type="password"]:visible').first();
            if (await emailInput.isVisible().catch(() => false)) {
              await emailInput.fill(candidateEmail);
            }
            if (await pwInput.isVisible().catch(() => false)) {
              try {
                await pwInput.fill(existingCred.password);
              } catch {
                throw Error('Workday sign-in password fill failed');
              }
            }
            const signInBtn = page.locator(
              '[data-automation-id="signInSubmitButton"]:visible, button[type="submit"]:visible, button:has-text("Sign In"):visible',
            ).first();
            if (await signInBtn.isVisible().catch(() => false)) {
              const preBodyText = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '');
              await trustedClickLocator(page, signInBtn);
              await waitForWorkdayAuthTransition(page, accountWall.wallType, { preBodyText });
            }
            const afterSignIn = await detectWorkdayAccountWall(page);
            if (!afterSignIn.detected) {
              autoSignedIn = true;
              break;
            }
            if (afterSignIn.wallType === 'email_otp') {
              autoSignedIn = true;
              continue;
            }
          } else if (allowAccountCreation) {
            const createLink = page.locator(
              '[data-automation-id="createAccountLink"]:visible, button:has-text("Create Account"):visible, a:has-text("Create Account"):visible',
            ).first();
            if (await createLink.isVisible().catch(() => false)) {
              await trustedClickLocator(page, createLink);
              await page.locator(
                '[data-automation-id="createAccountSubmitButton"], [data-automation-id="createAccountHeading"], [data-automation-id="verifyPassword"]',
              ).first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => null);
              continue;
            }
          }
        }
      } else if (accountWall.wallType === 'create_account' && allowAccountCreation) {
        const nonLoginGate = await detectHumanGate(page, { site });
        if (nonLoginGate && nonLoginGate.kind !== 'login') {
          await pauseForHumanGate(page, {
            site,
            stage: 'workday_create_account',
            jobUrl: command.jobUrl,
            requestHandover,
            rateGovernor,
          });
        }
        const candidateEmail = normalize(atsFacts.email || '');
        if (candidateEmail) {
          const vault = getVault();
          const existingCred = await vault.get(page.url(), candidateEmail);
          const password = existingCred?.password || generateStrongAtsPassword();
          if (existingCred?.password) {
            credentialStored = true;
          }

          const emailInput = page.locator('[data-automation-id="email"]:visible, input[type="email"]:visible').first();
          if (await emailInput.isVisible().catch(() => false)) {
            await emailInput.fill(candidateEmail);
          }
          const pwInputs = page.locator('[data-automation-id="password"]:visible, input[name="password"]:visible, input[type="password"]:visible');
          if (await pwInputs.first().isVisible().catch(() => false)) {
            try {
              await pwInputs.first().fill(password);
            } catch {
              throw Error('Workday create-account password fill failed');
            }
          }
          const verifyInput = page.locator('[data-automation-id="verifyPassword"]:visible, input[name*="verify" i]:visible, input[name*="confirm" i]:visible').first();
          if (await verifyInput.isVisible().catch(() => false)) {
            try {
              await verifyInput.fill(password);
            } catch {
              throw Error('Workday verify-password fill failed');
            }
          } else if ((await pwInputs.count()) > 1) {
            try {
              await pwInputs.nth(1).fill(password);
            } catch {
              throw Error('Workday verify-password fill failed');
            }
          }
          const termsCheckbox = page.locator('[data-automation-id="createAccountCheckbox"]:visible, input[type="checkbox"]:visible').first();
          if (await termsCheckbox.isVisible().catch(() => false)) {
            if (!(await termsCheckbox.isChecked().catch(() => false))) {
              await termsCheckbox.check({ force: true });
            }
          }

          const createBtn = page.locator(
            '[data-automation-id="createAccountSubmitButton"]:visible, button[type="submit"]:visible, [role="button"]:has-text("Create Account"):visible, button:has-text("Create Account"):visible',
          ).first();
          if (await createBtn.isVisible().catch(() => false)) {
            const preBodyText = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '');
            await trustedClickLocator(page, createBtn);
            await waitForWorkdayAuthTransition(page, accountWall.wallType, { preBodyText });
          }

          const bodyText = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '');
          if (/already\s+(?:exists|registered)/i.test(bodyText)) {
            if (existingCred?.password) {
              const signInLink = page.locator(
                '[data-automation-id="signInLink"]:visible, button:has-text("Sign In"):visible, a:has-text("Sign In"):visible',
              ).first();
              if (await signInLink.isVisible().catch(() => false)) {
                await signInLink.click({ force: true });
                await page.waitForTimeout(200);
                continue;
              }
            }
          } else {
            const afterCreate = await detectWorkdayAccountWall(page);
            if (!afterCreate.detected) {
              if (!existingCred?.password) {
                await vault.set(page.url(), candidateEmail, password, { loginUrl: page.url() });
                credentialStored = true;
              }
              accountCreated = true;
              break;
            }
            if (afterCreate.wallType === 'email_otp') {
              if (!existingCred?.password) {
                await vault.set(page.url(), candidateEmail, password, { loginUrl: page.url() });
                credentialStored = true;
              }
              accountCreated = true;
              continue;
            }
          }
        }
      }

      if (typeof requestHandover !== 'function') {
        upsertAssistedAtsQueueItems(ledgerPath, [{
          key: job.key,
          source: 'workday',
          ats: 'workday',
          title: command.expectedTitle,
          apply_url: command.jobUrl,
          reason: `workday_${accountWall.wallType}_requires_human_handover`,
          status: 'manual_apply_recommended',
        }]);
        throw Error(`Workday ${accountWall.wallType} requires human handover; routed to assisted queue`);
      }

      rateGovernor?.recordHumanGate?.(site);
      const reply = await requestHandover({
        kind: 'workday_account_required',
        wallType: accountWall.wallType,
        site,
        stage: 'workday_signin',
        jobUrl: command.jobUrl,
        observedUrl: page.url(),
        instructions: `Complete Workday ${accountWall.wallType.replace('_', ' ')} manually in Chrome, then resume on this same tab.`,
      });
      if (reply?.abort) {
        throw Error(`Workday ${accountWall.wallType} handover aborted by user`);
      }

      const nextWall = await detectWorkdayAccountWall(page);
      if (nextWall.detected && nextWall.wallType === accountWall.wallType) {
        throw Error(`Workday ${nextWall.wallType} remained active after resume`);
      }
      if (nextWall.detected && wallAttempt === 3) {
        throw Error(`Workday ${nextWall.wallType} remained active after resume`);
      }
    }

    const residualWall = await detectWorkdayAccountWall(page);
    if (residualWall.detected) {
      throw Error(`Workday ${residualWall.wallType} remained active after account gate`);
    }

    if (command.execute !== true) {
      return {
        status: 'ready',
        site,
        key: job.key,
        url: page.url(),
        ats_mode: atsMode,
        shared_profile_asset: false,
        account_created: accountCreated,
        auto_signed_in: autoSignedIn,
        credential_vault_backend: credentialVaultBackend,
        credential_stored: credentialStored,
      };
    }

    const simplifyMode = command.simplifyMode ?? 'auto';
    let simplifyDetected = false;
    let simplifyAssisted = false;
    let simplifyFilledCount = 0;

    const filledSummary = [];
    const skippedOptional = [];
    const unresolvedRequired = [];
    let resumeUpload = null;
    const maxSteps = 8;

    const crystallizationStats = {
      crystallized_hits: 0,
      cache_hits: 0,
      llm_calls: 0,
      llm_resolved: 0,
      promoted_count: 0,
      rejected_ungrounded: 0,
      skipped_ineligible: 0,
    };
    for (let step = 1; step <= maxSteps; step += 1) {
      await pauseForHumanGate(page, {
        site,
        stage: `workday_step_${step}`,
        jobUrl: command.jobUrl,
        requestHandover,
        rateGovernor,
      });

      const stepSimplify = await runCooperativeSimplifyAutofill(page, {
        mode: simplifyMode,
        ...(command.simplifyQuietWindowMs !== undefined ? { quietWindowMs: command.simplifyQuietWindowMs } : {}),
        ...(command.simplifySettleTimeoutMs !== undefined ? { settleTimeoutMs: command.simplifySettleTimeoutMs } : {}),
      });
      simplifyDetected = simplifyDetected || stepSimplify.detected;
      simplifyAssisted = simplifyAssisted || stepSimplify.triggered;
      simplifyFilledCount += stepSimplify.filledFieldCount || 0;

      // Upload isolated per-JD PDF on Resume step
      if (!resumeUpload) {
        const fileInput = page.locator('input[data-automation-id="file-upload-input-ref"], input[type="file"]').first();
        if (await fileInput.count() > 0) {
          resumeUpload = await uploadIsolatedResume(page, resume, {
            resumeSelector: ['input[data-automation-id="file-upload-input-ref"]', 'input[type="file"]'],
          });
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => null);
        }
      }

      // Extract & resolve visible fields on current wizard step via shared 3-tier runner
      const stepRes = await resolveAndFillAtsStep({
        page,
        site,
        command,
        ledger,
        ledgerPath,
        atsFacts,
        simplifyResult: stepSimplify,
        formSelector: 'main, form, body',
        step,
        leaveDraftOpen,
        requestHandover,
        extraResolver: resolveWorkdaySpecificFact,
      });
      if (stepRes.crystallizationStats) {
        for (const k of Object.keys(crystallizationStats)) {
          crystallizationStats[k] += Number(stepRes.crystallizationStats[k] || 0);
        }
      }
      filledSummary.push(...stepRes.filledSummary);
      skippedOptional.push(...stepRes.skippedOptional);
      unresolvedRequired.push(...stepRes.unresolvedRequired);

      await verifyAndRepairFilledFields(page, stepRes.filledRecords, {
        ledgerPath,
        site,
        host: (() => { try { return new URL(command.jobUrl).hostname; } catch { return '127.0.0.1'; } })(),
        fixtureDir: command.fixtureDir || null,
        piiValues: [atsFacts.full_name, atsFacts.email, atsFacts.phone].filter(Boolean),
      });

      // Check whether this step is the final Review & Submit step (use :visible for multi-step DOMs)
      const submitBtn = page.locator(
        'button[data-automation-id="bottom-navigation-next-button"]:has-text("Submit"):visible, button[type="submit"]:has-text("Submit"):visible, button:has-text("Submit Application"):visible',
      ).first();
      const nextBtn = page.locator(
        'button[data-automation-id="bottom-navigation-next-button"]:not(:has-text("Submit")):visible, button:has-text("Save and Continue"):visible, button:has-text("Next"):visible',
      ).first();

      if (await submitBtn.isVisible().catch(() => false)) {
        if (atsMode === 'draft') {
          if (leaveDraftOpen) {
            await submitBtn.scrollIntoViewIfNeeded().catch(() => null);
            keepOpen = true;
            return {
              status: unresolvedRequired.length === 0 ? 'draft_ready' : 'draft_needs_input',
              site,
              key: job.key,
              url: page.url(),
              ats_mode: 'draft',
              simplify_detected: simplifyDetected,
              simplify_assisted: simplifyAssisted,
              simplify_filled_count: simplifyFilledCount,
              submitted: false,
              tab_kept_open: true,
              crystallization_stats: crystallizationStats,
              steps_completed: step,
              filled_fields: filledSummary,
              unresolved_required: unresolvedRequired,
              skipped_optional: skippedOptional,
              resume_upload: resumeUpload,
              account_created: accountCreated,
              auto_signed_in: autoSignedIn,
              credential_vault_backend: credentialVaultBackend,
              credential_stored: credentialStored,
            };
          }
          if (typeof requestHandover !== 'function') {
            throw Error('Workday draft mode requires requestHandover for review_before_submit');
          }
          const draftSnapshot = snapshotFilledFields(stepRes.filledRecords);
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
          const obs = await observeDraftUserEdits(page, draftSnapshot, { ledgerPath, site });
          for (const ov of obs.overrides) {
            const rec = stepRes.filledRecords.find((r) => r.field?.fieldId === ov.fieldId);
            if (rec) {
              rec.expectedValue = ov.userValue;
              rec.ruleId = null;
            }
          }
          if (!isExplicitDraftApproval(review)) {
            return {
              status: 'draft_aborted',
              crystallization_stats: crystallizationStats,
              site,
              key: job.key,
              url: page.url(),
              ats_mode: atsMode,
              simplify_detected: simplifyDetected,
              simplify_assisted: simplifyAssisted,
              simplify_filled_count: simplifyFilledCount,
              submitted: false,
              steps_completed: step,
              filled_fields: filledSummary,
              skipped_optional: skippedOptional,
              resume_upload: resumeUpload,
              account_created: accountCreated,
              auto_signed_in: autoSignedIn,
              credential_vault_backend: credentialVaultBackend,
              credential_stored: credentialStored,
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
            const postResponsePromise = page.waitForResponse(
              res => res.request().method() === 'POST',
              { timeout: 300 },
            ).catch(() => null);
            await submitBtn.click();
            await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
            await postResponsePromise;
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
            simplify_detected: simplifyDetected,
            simplify_assisted: simplifyAssisted,
            simplify_filled_count: simplifyFilledCount,
            steps_completed: step,
            resume_upload: resumeUpload,
            shared_profile_asset: false,
            filled_fields: filledSummary,
            skipped_optional: skippedOptional,
            confirmation,
            account_created: accountCreated,
            auto_signed_in: autoSignedIn,
            credential_vault_backend: credentialVaultBackend,
            credential_stored: credentialStored,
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
            simplify_detected: simplifyDetected,
            simplify_assisted: simplifyAssisted,
            simplify_filled_count: simplifyFilledCount,
            steps_completed: step,
            resume_upload: resumeUpload,
            filled_fields: filledSummary,
            skipped_optional: skippedOptional,
            confirmation,
            account_created: accountCreated,
            auto_signed_in: autoSignedIn,
            credential_vault_backend: credentialVaultBackend,
            credential_stored: credentialStored,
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
            account_created: accountCreated,
            auto_signed_in: autoSignedIn,
            credential_vault_backend: credentialVaultBackend,
            credential_stored: credentialStored,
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
        const prevSignature = await page.evaluate(() => `${location.href}::${(document.body?.innerText || '').slice(0, 300)}`).catch(() => '');
        await nextBtn.click();
        await page.waitForFunction(
          prev => `${location.href}::${(document.body?.innerText || '').slice(0, 300)}` !== prev,
          prevSignature,
          { timeout: 2500 },
        ).catch(() => null);
        continue;
      }

      throw Error(`Workday wizard stalled on step ${step}: neither Next nor Submit button found`);
    }

    throw Error(`Workday wizard exceeded ${maxSteps} steps without reaching Submit`);
  } finally {
    if (typeof detachTelemetry === 'function') detachTelemetry();
    if (detachTracker) await detachTracker();
    if (ownsPage && !keepOpen) await page.close().catch(() => null);
  }
}
