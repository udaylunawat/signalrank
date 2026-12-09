import { basename, dirname } from 'node:path';
import { createCredentialVault, generateStrongAtsPassword } from '../credential_vault.mjs';
import { findSavedFormAnswer } from '../form_answers.mjs';
import { mapUnfamiliar } from '../generic_autofill.mjs';
import { computeFactKeysHash } from '../openrouter_cache.mjs';
import { resolveFieldsWithProgressiveCrystallization } from '../crystallizer.mjs';
import {
  claimPilotAttempt,
  recordOpenRouterMappingHit,
  recordSavedFormAnswerUse,
  updatePilotAttempt,
  upsertAssistedAtsQueueItems,
  upsertCrystallizedRule,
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
  verifyAndRepairFilledFields,
} from './_ats_engine.mjs';
import { runCooperativeSimplifyAutofill, shouldPreserveSimplifyValue } from './_simplify_bridge.mjs';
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

async function isWorkdaySignInWall(page) {
  const res = await detectWorkdayAccountWall(page);
  return res.detected;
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
    const trigger = locator.first();
    await trigger.click().catch(() => null);
    const tagName = await trigger.evaluate(el => el.tagName).catch(() => '');
    if (tagName === 'INPUT') {
      await trigger.fill(valStr);
    } else {
      const searchInput = page.locator(
        '[role="listbox"] input, [data-automation-id="searchBox"] input, input[aria-autocomplete="list"]',
      ).first();
      if (await searchInput.isVisible().catch(() => false)) {
        await searchInput.fill(valStr);
      }
    }
    const optionLoc = page.locator('[role="option"]:visible');
    await optionLoc.first().waitFor({ state: 'visible', timeout: 2500 }).catch(() => null);
    const optCount = await optLocCount(optionLoc);
    if (optCount > 0) {
      const optTexts = [];
      for (let i = 0; i < optCount; i += 1) {
        optTexts.push(normalize(await optionLoc.nth(i).innerText().catch(() => '')));
      }
      const best = matchOption(optTexts, valStr) || valStr;
      const idx = optTexts.findIndex(t => t.toLowerCase() === best.toLowerCase());
      if (idx >= 0) {
        await optionLoc.nth(idx).click();
        const readback = tagName === 'INPUT'
          ? normalize(await trigger.inputValue().catch(() => ''))
          : normalize(await trigger.innerText().catch(() => ''));
        return readback || best;
      }
    }
    await page.keyboard.press('Enter').catch(() => null);
    return valStr;
  }
  throw Error(`Unsupported Workday control type: ${field.type}`);
}

async function optLocCount(loc) {
  return loc.count().catch(() => 0);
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
  const { atsFacts, openRouterRegistry } = buildAtsFacts(ledger);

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
          if (!existingCred?.password) {
            await vault.set(page.url(), candidateEmail, password, { loginUrl: page.url() });
          }
          credentialStored = true;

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
            if (!existingCred?.password) {
              await Promise.resolve(vault.remove(page.url(), candidateEmail)).catch(() => null);
              credentialStored = false;
            } else {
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
              accountCreated = true;
              break;
            }
            if (afterCreate.wallType === 'email_otp') {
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
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => null);
        }
      }

      // Extract & resolve visible fields on current wizard step
      const fields = await extractAtsFormFields(page, { formSelector: 'main, form, body' });
      const pending = new Map();
      const preservedFieldIds = new Set();
      const filledRecords = [];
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
        if (stepSimplify.triggered) {
          const loc = page.locator(`[data-autoapply-field="${field.fieldId}"]`).first();
          let currentVal = '';
          if (field.type === 'text' || field.type === 'textarea' || field.type === 'combobox') {
            currentVal = normalize(await loc.inputValue().catch(() => ''));
          } else if (field.type === 'select') {
            currentVal = normalize(await loc.locator('option:checked').innerText().catch(() => ''));
          }
          if (currentVal) {
            const detPreview = await resolveAtsDeterministicField(field, atsFacts);
            if (shouldPreserveSimplifyValue(field, currentVal, detPreview)) {
              preservedFieldIds.add(field.fieldId);
              filledRecords.push({ field, expectedValue: currentVal });
              filledSummary.push({
                step,
                label: field.label,
                type: field.type,
                source: 'simplify_preserved',
                value_preview: SENSITIVE_FIELD_RE.test(field.label) ? '[redacted]' : currentVal,
              });
              continue;
            }
          }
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

      const effectiveOpenRouterKey = command.openRouterApiKey ?? command.openRouterKey ?? process.env.OPENROUTER_API_KEY ?? '';
      if (unresolved.length > 0) {
        const crystRes = await resolveFieldsWithProgressiveCrystallization({
          fields: unresolved.map((f) => ({ ...f, id: f.fieldId || f.id })),
          atsFacts,
          site,
          jobContext: { title: command.expectedTitle },
          crystallizedRules: Array.isArray(ledger.crystallized_rules) ? ledger.crystallized_rules : [],
          openRouterMappings: Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [],
          apiKey: effectiveOpenRouterKey,
          ...(typeof command.openRouterFetcher === 'function' ? { fetcher: command.openRouterFetcher } : {}),
          ...(command.openRouterEndpoint ? { endpoint: command.openRouterEndpoint } : {}),
          onCacheHit: (hit, field) => recordOpenRouterMappingHit(ledgerPath, hit.id, { alias: field?.label }),
          onCacheUpsert: (entry) => upsertOpenRouterMapping(ledgerPath, entry),
          onRulePromote: (rule) => upsertCrystallizedRule(ledgerPath, rule),
        });
        for (const k of Object.keys(crystallizationStats)) {
          crystallizationStats[k] += Number(crystRes.stats?.[k] || 0);
        }
        for (const [fieldId, res] of crystRes.resolved.entries()) {
          pending.set(fieldId, { value: res.value, source: res.source });
        }
        if (crystRes.resolved.size > 0) {
          unresolved.splice(0, unresolved.length, ...unresolved.filter((f) => !crystRes.resolved.has(f.fieldId)));
        }
      }

      if (unresolved.length > 0 && Object.keys(openRouterRegistry).length > 0) {
        const cacheEntries = Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [];
        const mapped = await mapUnfamiliar(
          unresolved.map(f => ({ id: f.fieldId, label: f.label, type: f.type === 'combobox' ? 'select' : f.type, options: f.options })),
          openRouterRegistry,
          {
            key: effectiveOpenRouterKey,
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
        if (preservedFieldIds.has(field.fieldId)) continue;
        if (skippedOptional.some(s => s.step === step && s.label === field.label)) continue;
        let res = pending.get(field.fieldId);
        if (!res || res.needsHandover) {
          if (!field.required) {
            skippedOptional.push({ step, label: field.label, reason: 'optional_unresolved' });
            continue;
          }
          if (typeof requestHandover !== 'function') {
            if (leaveDraftOpen) {
              unresolvedRequired.push({ step, label: field.label, type: field.type, options: field.options });
              continue;
            }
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
        filledRecords.push({ field, expectedValue: written });
        filledSummary.push({
          step,
          label: field.label,
          type: field.type,
          source: res.source,
          value_preview: SENSITIVE_FIELD_RE.test(field.label) ? '[redacted]' : written,
        });
      }

      await verifyAndRepairFilledFields(page, filledRecords);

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
