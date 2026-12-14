import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  findSavedFormAnswer,
  matchOptionValue,
  resolveExtendedDeterministicFact,
  resolveExtendedOptionSelection,
} from '../form_answers.mjs';
import {
  lookupCrystallizedRule,
  resolveFieldsWithProgressiveCrystallization,
} from '../crystallizer.mjs';
import { mapUnfamiliar } from '../generic_autofill.mjs';
import { computeFactKeysHash } from '../openrouter_cache.mjs';
import {
  claimPilotAttempt,
  demoteCrystallizedRule,
  isAttemptKeyBlocked,
  recordCrystallizationOutcome,
  recordOpenRouterMappingHitsBatch,
  recordSavedFormAnswerUsesBatch,
  updatePilotAttempt,
  upsertAssistedAtsQueueItems,
  upsertCrystallizedRule,
  upsertOpenRouterMapping,
  upsertSavedFormAnswer,
} from '../pilot_guard.mjs';
import {
  detectSimplifyCopilot,
  isFieldValidlyFilledBySimplify,
  runSimplifyFirstPass,
  toPublicSimplifyReport,
} from '../simplify_copilot.mjs';
import { classifyAtsDestination } from './hiringcafe.mjs';
import { resolveDeterministicFact, resolveOptionSelection } from './naukri.mjs';
import { prepareTailoredResumeForJob } from '../resume_tailor.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  normalize,
  pauseForHumanGate,
  reviewedResume,
  validatePilotRun,
  writeAdapterEvidence,
} from './_shared.mjs';

const EEO_LABEL_RE = /\b(?:gender|sex|race|ethnicity|hispanic|latino|veteran|disability|disabilities|pronouns|sexual\s+orientation|lgbtq|self[- ]?identify|equal\s+employment|eeo|demographic)\b/i;
const DECLINE_OPTION_RE = /\b(?:decline|prefer\s+not|do\s+not\s+wish|don'?t\s+wish|choose\s+not|not\s+to\s+say|not\s+disclose)\b/i;
const LEGAL_CONSENT_RE = /\b(?:privacy\s+policy|terms\s+of\s+(?:use|service)|gdpr|consent|acknowledge|data\s+processing|candidate\s+privacy|agree\s+to\s+the)\b/i;
const ESSAY_LABEL_RE = /\b(?:why\s+do\s+you\s+want|cover\s+letter|why\s+(?:this\s+company|us|join|interested)|tell\s+us\s+about\s+yourself|motivation|personal\s+statement|additional\s+information|anything\s+else)\b/i;
const SENSITIVE_FIELD_RE = /\b(?:password|ssn|social\s+security|aadhaar|aadhar|pan\s+number|passport|bank\s+account|credit\s+card|phone|mobile)\b/i;

export function isEeoField(label) {
  return EEO_LABEL_RE.test(normalize(label));
}

export function isLegalConsentField(label) {
  return LEGAL_CONSENT_RE.test(normalize(label));
}

export function isEssayOrCoverLetterField(field) {
  const label = normalize(field?.label);
  if (ESSAY_LABEL_RE.test(label)) return true;
  if (field?.type === 'textarea' && !/\b(?:address|skills?|summary|experience|location)\b/i.test(label)) {
    return true;
  }
  return false;
}

export function splitCandidateName(fullName, facts = {}) {
  const full = normalize(fullName);
  const parts = full ? full.split(/\s+/) : [];
  const first = normalize(facts.first_name) || parts[0] || '';
  const last = normalize(facts.last_name) || (parts.length > 1 ? parts.slice(1).join(' ') : '');
  return { full_name: full, first_name: first, last_name: last };
}

export function buildAtsFacts(ledger) {
  const rawFacts = ledger?.candidate_facts && typeof ledger.candidate_facts === 'object'
    ? ledger.candidate_facts
    : {};
  const cutshort = ledger?.sites?.cutshort && typeof ledger.sites.cutshort === 'object'
    ? ledger.sites.cutshort
    : {};
  const { full_name, first_name, last_name } = splitCandidateName(ledger?.candidate, rawFacts);

  const merged = {
    ...rawFacts,
    name: full_name,
    full_name,
    first_name,
    last_name,
    email: normalize(rawFacts.email || ledger?.email || ''),
    phone: normalize(rawFacts.phone || rawFacts.mobile || ''),
    city: normalize(rawFacts.city || cutshort.current_city || ''),
    current_company: normalize(rawFacts.current_company || rawFacts.current_employer || ''),
    linkedin_url: normalize(rawFacts.linkedin_url || cutshort.linkedin_url || ''),
    github_url: normalize(rawFacts.github_url || ''),
    portfolio_url: normalize(rawFacts.portfolio_url || rawFacts.website_url || ''),
    college: normalize(rawFacts.college || cutshort.college || ''),
    work_authorization: normalize(rawFacts.work_authorization || ''),
    requires_sponsorship: normalize(rawFacts.requires_sponsorship || ''),
    eeo_default_decline: Boolean(rawFacts.eeo_default_decline),
  };

  // Provide clean scalar registry for zero-PII OpenRouter schema mapping (values never leave host).
  const openRouterRegistry = {};
  for (const [k, v] of Object.entries(merged)) {
    if (!/^[_a-z][a-z0-9_]{0,63}$/i.test(k)) continue;
    if (k === 'eeo_default_decline' || k === 'phone' || k === 'mobile') continue;
    if (v !== null && v !== undefined && v !== '' && ['string', 'number', 'boolean'].includes(typeof v)) {
      openRouterRegistry[k] = v;
    }
  }
  return { atsFacts: merged, openRouterRegistry };
}

function matchYesNoOption(options, rawValue) {
  const val = normalize(rawValue).toLowerCase();
  if (!val) return null;
  const isYes = /^(?:yes|true|y|1)$/i.test(val);
  const isNo = /^(?:no|false|n|0)$/i.test(val);
  if (!isYes && !isNo) return null;
  const target = isYes ? /^yes\b/i : /^no\b/i;
  return options.find(opt => target.test(normalize(opt))) || null;
}

export function matchBestOption(options, rawValue) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const val = normalize(rawValue);
  if (!val) return null;
  const strict = matchOptionValue(val, options);
  if (strict) return strict;
  const yesNo = matchYesNoOption(options, val);
  if (yesNo) return yesNo;
  return null;
}

export function isExplicitDraftApproval(review) {
  return Boolean(
    review &&
    review.abort !== true &&
    review.resolved !== false &&
    (review.approved === true || ['approve', 'submit'].includes(review.action)),
  );
}

export function normalizeSelectorList(selectorOrList, fallback = []) {
  if (Array.isArray(selectorOrList)) {
    const cleaned = selectorOrList.map(s => String(s ?? '').trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : fallback;
  }
  if (typeof selectorOrList === 'string' && selectorOrList.trim()) {
    const parts = selectorOrList.split(',').map(s => s.trim()).filter(Boolean);
    return parts.length > 0 ? parts : fallback;
  }
  return fallback;
}

export async function resolveFirstMatchingLocator(page, selectorOrList, { visible = false } = {}) {
  const selectors = normalizeSelectorList(selectorOrList);
  if (selectors.length === 0) return page.locator('body').first();
  if (selectors.length === 1) return page.locator(selectors[0]).first();
  const locators = selectors.map(sel => page.locator(sel).first());
  const counts = await Promise.all(locators.map(loc => loc.count().catch(() => 0)));
  for (let i = 0; i < locators.length; i += 1) {
    if (counts[i] > 0) {
      if (!visible || await locators[i].isVisible().catch(() => false)) {
        return locators[i];
      }
    }
  }
  return locators[0];
}

export async function resolveAtsDeterministicField(field, atsFacts) {
  const label = normalize(field.label).toLowerCase();
  const nameAttr = normalize(field.nameAttr).toLowerCase();
  const idAttr = normalize(field.idAttr).toLowerCase();
  const combined = `${label} ${nameAttr} ${idAttr}`;
  const isOptionControl = ['select', 'combobox', 'radio', 'toggle', 'checkbox'].includes(field.type);

  // Core ATS identity fields (explicitly deterministic)
  if (/\bfirst\s*name\b|\bfirst_name\b|\bgiven\s*name\b/i.test(combined) && !/\bpreferred\b/i.test(label) && atsFacts.first_name) {
    return { value: atsFacts.first_name, source: 'deterministic_ats:first_name' };
  }
  if (/\blast\s*name\b|\blast_name\b|\bsurname\b|\bfamily\s*name\b/i.test(combined) && atsFacts.last_name) {
    return { value: atsFacts.last_name, source: 'deterministic_ats:last_name' };
  }
  if ((/^(?:full\s*)?name\b/.test(label) || /(?:^|\b)(?:full_name|candidate_name|applicant_name)(?:\b|$)/i.test(nameAttr) || nameAttr === 'name') &&
      !/company|employer|school|university|college|org/i.test(combined) &&
      atsFacts.full_name) {
    return { value: atsFacts.full_name, source: 'deterministic_ats:full_name' };
  }
  if ((field.inputType === 'email' || /\b(?:e-?mail|email\s*address)\b/i.test(combined)) && atsFacts.email) {
    return { value: atsFacts.email, source: 'deterministic_ats:email' };
  }
  if ((field.inputType === 'tel' || /\b(?:phone|mobile|telephone)\b/i.test(combined)) && atsFacts.phone) {
    return { value: atsFacts.phone, source: 'deterministic_ats:phone' };
  }
  if (!isOptionControl &&
      /\b(?:current\s*company|current\s*employer|company\s*name|organization)\b|\borg\b/i.test(combined) &&
      !/why|about/i.test(label) && atsFacts.current_company) {
    return { value: atsFacts.current_company, source: 'deterministic_ats:current_company' };
  }
  if (/\blinkedin\b/i.test(combined) && atsFacts.linkedin_url) {
    return { value: atsFacts.linkedin_url, source: 'deterministic_ats:linkedin_url' };
  }
  if (/\bgithub\b/i.test(combined) && atsFacts.github_url) {
    return { value: atsFacts.github_url, source: 'deterministic_ats:github_url' };
  }
  if (/\b(?:portfolio|personal\s*website|website\s*url|other\s*website)\b/i.test(combined) && atsFacts.portfolio_url) {
    return { value: atsFacts.portfolio_url, source: 'deterministic_ats:portfolio_url' };
  }
  if (/\b(?:college|university|school|alma\s*mater)\b/i.test(combined) && atsFacts.college) {
    return { value: atsFacts.college, source: 'deterministic_ats:college' };
  }
  if (/\b(?:sponsor(?:ship)?|visa(?:\s*sponsor(?:ship)?)?|work\s*permit|right\s+to\s+work\s+support|require\s*.*sponsor)\b/i.test(label) && atsFacts.requires_sponsorship) {
    if (isOptionControl) {
      const opt = matchBestOption(field.options, atsFacts.requires_sponsorship);
      if (opt) return { value: opt, source: 'deterministic_ats:requires_sponsorship' };
    } else {
      return { value: atsFacts.requires_sponsorship, source: 'deterministic_ats:requires_sponsorship' };
    }
  }
  if (/\b(?:authorized\s+to\s+work|work\s+authorization|legally\s+authorized|eligible\s+to\s+work|legal\s+right\s+to\s+work)\b/i.test(label) && atsFacts.work_authorization) {
    if (isOptionControl) {
      const isNegatedAuth = /\b(?:not\s+authori[sz]ed|unauthori[sz]ed|no\s+work\s+authori[sz]ation)\b/i.test(atsFacts.work_authorization);
      const opt = matchBestOption(field.options, atsFacts.work_authorization)
        || (isNegatedAuth
          ? matchYesNoOption(field.options, 'No')
          : (/authori[sz]ed/i.test(atsFacts.work_authorization) ? matchYesNoOption(field.options, 'Yes') : null));
      if (opt) return { value: opt, source: 'deterministic_ats:work_authorization' };
    } else {
      return { value: atsFacts.work_authorization, source: 'deterministic_ats:work_authorization' };
    }
  }
  if (/\b(?:at\s+least\s+18|18\s+years?\s+(?:of\s+age|old)|over\s+(?:the\s+age\s+of\s+)?18|legal\s+(?:working\s+)?age)\b/i.test(label) &&
      Number.isFinite(Number(atsFacts.experience_years)) && Number(atsFacts.experience_years) >= 1) {
    if (isOptionControl) {
      const opt = matchYesNoOption(field.options, 'Yes');
      if (opt) return { value: opt, source: 'deterministic_ats:adult_age_18' };
    } else {
      return { value: 'Yes', source: 'deterministic_ats:adult_age_18' };
    }
  }
  if (/\b(?:location|current\s*city|city\s*of\s*residence|where\s*are\s*you\s*based)\b/i.test(label) &&
      !/relocat/i.test(label) && atsFacts.city) {
    if (isOptionControl) {
      const opt = matchBestOption(field.options, atsFacts.city);
      if (opt) return { value: opt, source: 'deterministic_ats:city' };
    } else {
      return { value: atsFacts.city, source: 'deterministic_ats:city' };
    }
  }

  // Fallback to shared deterministic Q&A resolvers (CTC, notice period, relocation, skill years, work mode)
  if (isOptionControl && Array.isArray(field.options) && field.options.length > 0) {
    const extOpt = resolveExtendedOptionSelection(field.label, field.options, atsFacts);
    if (extOpt?.length) return { value: extOpt[0], values: extOpt, source: 'deterministic_option' };
    const optSel = resolveOptionSelection(field.label, field.options, atsFacts);
    if (optSel?.length) return { value: optSel[0], values: optSel, source: 'deterministic_option' };
  }

  const extVal = resolveExtendedDeterministicFact(field.label, atsFacts);
  if (extVal != null) {
    if (isOptionControl) {
      const opt = matchBestOption(field.options, extVal);
      if (opt) return { value: opt, source: 'deterministic_extended' };
    } else {
      return { value: String(extVal), source: 'deterministic_extended' };
    }
  }

  const detVal = await resolveDeterministicFact(field.label, atsFacts);
  if (detVal != null) {
    if (isOptionControl) {
      const opt = matchBestOption(field.options, detVal);
      if (opt) return { value: opt, source: 'deterministic_fact' };
    } else {
      return { value: String(detVal), source: 'deterministic_fact' };
    }
  }

  return null;
}

/**
 * Inspect whether the current page is an employer account-creation or Tier-2 ATS wall.
 */
export async function detectAccountCreationWall(page, { site, expectedHost = null } = {}) {
  const currentUrl = page.url();
  let parsedUrl = null;
  try { parsedUrl = new URL(currentUrl); } catch {}
  const host = parsedUrl?.hostname?.toLowerCase() || '';
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);

  if (!isLoopback && parsedUrl) {
    const dest = classifyAtsDestination(currentUrl);
    if (dest.tier === 2 && dest.ats !== site) {
      return {
        detected: true,
        ats: dest.ats,
        reason: `redirected_to_tier2_ats:${dest.ats}`,
        url: currentUrl,
      };
    }
    if (expectedHost && host !== expectedHost.toLowerCase() && dest.ats !== site) {
      return {
        detected: true,
        ats: dest.ats || 'custom',
        reason: `unexpected_external_host:${host}`,
        url: currentUrl,
      };
    }
  }

  const domWall = await page.evaluate(() => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => Boolean(
      el && el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden' &&
      getComputedStyle(el).display !== 'none',
    );
    const hasPassword = [...document.querySelectorAll('input[type="password"]')].some(isVisible);
    const pathname = location.pathname || '/';
    const bodyText = norm(document.body?.innerText || '');
    const hasFileInput = document.querySelectorAll('input[type="file"]').length > 0;
    const isRegisterPath = /\/(?:register|sign[-_]?up|create[-_]?account|candidate[-_]?login|myworkday)\b/i.test(pathname);
    const hasCreateAccountCta = [...document.querySelectorAll('button, a, h1, h2, h3')]
      .filter(isVisible)
      .some(el => /\b(?:create\s+(?:an?\s+)?account|sign\s+up\s+to\s+apply|register\s+to\s+apply|sign\s+in\s+to\s+apply)\b/i.test(norm(el.innerText)));
    if (hasPassword || (isRegisterPath && !hasFileInput) || (hasCreateAccountCta && !hasFileInput)) {
      return {
        detected: true,
        reason: hasPassword
          ? 'visible_password_input_account_wall'
          : isRegisterPath
            ? `registration_path:${pathname}`
            : 'create_account_gate',
        snippet: bodyText.slice(0, 200),
      };
    }
    return { detected: false };
  }).catch(() => ({ detected: false }));

  if (domWall.detected) {
    return {
      detected: true,
      ats: 'account_wall',
      reason: domWall.reason,
      url: currentUrl,
    };
  }
  return { detected: false };
}

/**
 * Extract structured form controls from the active ATS page and tag each with `data-autoapply-field`.
 */
export async function extractAtsFormFields(page, { formSelector = ['form', 'main', 'body'] } = {}) {
  const rootSelectors = normalizeSelectorList(formSelector, ['form', 'main', 'body']);
  return page.evaluate(({ selectors }) => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    let root = null;
    for (const sel of selectors) {
      const found = document.querySelector(sel);
      if (found) {
        root = found;
        break;
      }
    }
    root = root || document.body;
    // Clear previous markers so re-extraction stays deterministic
    for (const old of document.querySelectorAll('[data-autoapply-field]')) {
      old.removeAttribute('data-autoapply-field');
    }

    const labelFor = el => {
      if (el.id) {
        const explicit = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (explicit) return norm(explicit.innerText);
      }
      const wrapped = el.closest('label');
      if (wrapped) {
        const clone = wrapped.cloneNode(true);
        for (const inp of clone.querySelectorAll('input, select, textarea, button')) inp.remove();
        const t = norm(clone.innerText);
        if (t) return t;
      }
      const ariaLabelledBy = el.getAttribute('aria-labelledby');
      if (ariaLabelledBy) {
        const parts = ariaLabelledBy.split(/\s+/).map(id => norm(document.getElementById(id)?.innerText)).filter(Boolean);
        if (parts.length) return parts.join(' ');
      }
      const ariaLabel = norm(el.getAttribute('aria-label'));
      if (ariaLabel) return ariaLabel;
      const container = el.closest(
        '.ashby-application-form-field-entry, .application-question, .field, .form-group, fieldset, [class*="field" i], [class*="question" i]',
      );
      if (container) {
        const lbl = container.querySelector(
          'label, legend, .ashby-application-form-question-title, .application-label, [class*="label" i], [class*="question-title" i]',
        );
        if (lbl) return norm(lbl.innerText);
      }
      return norm(el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '');
    };

    const isRequiredFor = (el, rawLabel) => {
      if (el.required || el.getAttribute('aria-required') === 'true') return true;
      if (/\*\s*$/.test(rawLabel) || /\(required\)/i.test(rawLabel)) return true;
      const container = el.closest('.ashby-application-form-field-entry, .application-question, .field, fieldset');
      if (container && container.querySelector('.required, [class*="required" i]')) {
        const reqText = norm(container.querySelector('.required, [class*="required" i]')?.innerText || '');
        if (!/optional/i.test(reqText)) return true;
      }
      return false;
    };

    const fields = [];
    let seq = 0;
    const seenRadioNames = new Set();
    const seenContainers = new Set();

    // 1. Ashby / ARIA Yes-No button toggle groups (e.g. .ashby-application-form-field-entry with Yes/No buttons)
    const toggleContainers = [...root.querySelectorAll('.ashby-application-form-field-entry, [role="radiogroup"], [data-field-type="boolean"]')];
    for (const container of toggleContainers) {
      if (!isVisible(container) || seenContainers.has(container)) continue;
      if (container.querySelector('input:not([type="hidden"]), select, textarea')) continue;
      const buttons = [...container.querySelectorAll('button[type="button"], button:not([type="submit"]), [role="radio"]')]
        .filter(isVisible);
      const optionLabels = buttons.map(b => norm(b.innerText)).filter(Boolean);
      if (buttons.length >= 2 && optionLabels.length >= 2) {
        const lblEl = container.querySelector('.ashby-application-form-question-title, label, legend, [class*="label" i]');
        const rawLabel = norm(lblEl?.innerText || container.getAttribute('aria-label') || '');
        if (!rawLabel) continue;
        const fieldId = `f_${++seq}`;
        container.setAttribute('data-autoapply-field', fieldId);
        seenContainers.add(container);
        const selectedToggle = buttons.find(b =>
          b.getAttribute('aria-pressed') === 'true' ||
          b.getAttribute('aria-checked') === 'true' ||
          b.dataset.selected === 'true' ||
          /\b(?:selected|active|checked)\b/i.test(String(b.className || '')),
        );
        fields.push({
          fieldId,
          type: 'toggle',
          inputType: 'toggle',
          label: rawLabel.replace(/\s*\*\s*$/, '').trim(),
          rawLabel,
          required: isRequiredFor(container, rawLabel),
          nameAttr: container.getAttribute('data-name') || '',
          idAttr: container.id || '',
          options: optionLabels,
          currentValue: selectedToggle ? norm(selectedToggle.innerText) : '',
          isInvalid: container.getAttribute('aria-invalid') === 'true',
        });
      }
    }

    // 2. React-Select / custom comboboxes
    const comboboxes = [...root.querySelectorAll('[role="combobox"], input.select__input, .select__control input')];
    for (const cb of comboboxes) {
      if (!isVisible(cb.closest('.select__control') || cb)) continue;
      const container = cb.closest('.select__control, .field, .ashby-application-form-field-entry, .form-group') || cb.parentElement;
      if (container && seenContainers.has(container)) continue;
      const rawLabel = labelFor(cb);
      if (!rawLabel) continue;
      const fieldId = `f_${++seq}`;
      cb.setAttribute('data-autoapply-field', fieldId);
      if (container) seenContainers.add(container);
      // Pre-read inline options if a linked listbox is already present in DOM
      const listId = cb.getAttribute('aria-controls') || cb.getAttribute('aria-owns');
      const listbox = listId ? document.getElementById(listId) : null;
      const inlineOptions = listbox
        ? [...listbox.querySelectorAll('[role="option"]')].map(o => norm(o.innerText)).filter(Boolean)
        : [];
      const singleValEl = container?.querySelector('.select__single-value, [class*="singleValue" i]');
      fields.push({
        fieldId,
        type: 'combobox',
        inputType: 'combobox',
        label: rawLabel.replace(/\s*\*\s*$/, '').trim(),
        rawLabel,
        required: isRequiredFor(cb, rawLabel),
        nameAttr: cb.getAttribute('name') || '',
        idAttr: cb.id || '',
        options: inlineOptions,
        currentValue: norm(cb.value || singleValEl?.innerText || ''),
        isInvalid: cb.getAttribute('aria-invalid') === 'true',
      });
    }

    // 3. Standard inputs, selects, textareas
    const elements = [...root.querySelectorAll('input, select, textarea')];
    for (const el of elements) {
      if (el.hasAttribute('data-autoapply-field')) continue;
      const tag = el.tagName.toLowerCase();
      const inputType = tag === 'input' ? (el.type || 'text').toLowerCase() : tag;
      if (['hidden', 'submit', 'button', 'image', 'reset', 'password'].includes(inputType)) continue;
      if (inputType === 'file') continue;
      if (el.disabled || el.readOnly) continue;
      if (el.getAttribute('role') === 'combobox') continue;
      if (!isVisible(el)) continue;

      if (inputType === 'radio') {
        const groupName = el.name || `anon_${seq}`;
        if (seenRadioNames.has(groupName)) continue;
        seenRadioNames.add(groupName);
        const radios = [...root.querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name)}"]`)].filter(isVisible);
        if (radios.length === 0) continue;
        const container = el.closest('fieldset, .application-question, .field, .ashby-application-form-field-entry, .form-group') || el.parentElement;
        const heading = container?.querySelector('legend, .application-label, .ashby-application-form-question-title, h3, h4, p, label');
        const rawLabel = norm(heading?.innerText || el.name || '');
        const fieldId = `f_${++seq}`;
        const options = [];
        for (const r of radios) {
          r.setAttribute('data-autoapply-field', fieldId);
          const optLabel = norm(
            (r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)?.innerText) ||
            r.closest('label')?.innerText ||
            r.value ||
            '',
          );
          r.setAttribute('data-autoapply-option', optLabel);
          if (optLabel) options.push(optLabel);
        }
        const checked = radios.find(r => r.checked);
        fields.push({
          fieldId,
          type: 'radio',
          inputType: 'radio',
          label: rawLabel.replace(/\s*\*\s*$/, '').trim(),
          rawLabel,
          required: radios.some(r => isRequiredFor(r, rawLabel)),
          nameAttr: el.name || '',
          idAttr: el.id || '',
          options,
          currentValue: checked ? norm(checked.getAttribute('data-autoapply-option') || checked.value) : '',
          isInvalid: radios.some(r => r.getAttribute('aria-invalid') === 'true'),
        });
        continue;
      }

      const rawLabel = labelFor(el);
      const fieldId = `f_${++seq}`;
      el.setAttribute('data-autoapply-field', fieldId);

      if (tag === 'select') {
        const options = [...el.options]
          .filter(o => !o.disabled && norm(o.textContent) && !/^(?:select|choose|--|please select)/i.test(norm(o.textContent)))
          .map(o => norm(o.textContent));
        const selected = el.selectedOptions?.[0];
        const selectedText = selected ? norm(selected.textContent) : '';
        const selectedLabel = selected && selected.value && !/^(?:select|choose|--|please select)/i.test(selectedText)
          ? selectedText
          : '';
        fields.push({
          fieldId,
          type: 'select',
          inputType: 'select',
          label: rawLabel.replace(/\s*\*\s*$/, '').trim(),
          rawLabel,
          required: isRequiredFor(el, rawLabel),
          nameAttr: el.name || '',
          idAttr: el.id || '',
          options,
          currentValue: selectedLabel,
          isInvalid: el.getAttribute('aria-invalid') === 'true' || (typeof el.checkValidity === 'function' && Boolean(selectedLabel) && !el.checkValidity()),
        });
        continue;
      }

      if (inputType === 'checkbox') {
        fields.push({
          fieldId,
          type: 'checkbox',
          inputType: 'checkbox',
          label: rawLabel.replace(/\s*\*\s*$/, '').trim(),
          rawLabel,
          required: isRequiredFor(el, rawLabel),
          nameAttr: el.name || '',
          idAttr: el.id || '',
          options: ['Yes', 'No'],
          currentValue: el.checked ? 'Yes' : '',
          isInvalid: el.getAttribute('aria-invalid') === 'true',
        });
        continue;
      }

      const currentTextVal = norm(el.value || '');
      fields.push({
        fieldId,
        type: tag === 'textarea' ? 'textarea' : 'text',
        inputType,
        label: rawLabel.replace(/\s*\*\s*$/, '').trim(),
        rawLabel,
        required: isRequiredFor(el, rawLabel),
        nameAttr: el.name || '',
        idAttr: el.id || '',
        options: [],
        currentValue: currentTextVal,
        isInvalid: el.getAttribute('aria-invalid') === 'true' ||
          (Boolean(currentTextVal) && typeof el.checkValidity === 'function' && !el.checkValidity()),
      });
    }

    return fields;
  }, { selectors: rootSelectors });
}

async function openComboboxAndReadOptions(page, locator) {
  await locator.click({ force: true });
  await page.waitForFunction(() => (
    [...document.querySelectorAll('[role="option"], .select__option, [class*="select__option"]')]
      .some(el => {
        const st = getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden' && el.getBoundingClientRect().height > 0;
      })
  ), null, { timeout: 600 }).catch(() => null);
  const options = await page.evaluate(() => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => {
      if (!el) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && el.getBoundingClientRect().height > 0;
    };
    return [...document.querySelectorAll('[role="option"], .select__option, [class*="select__option"]')]
      .filter(isVisible)
      .map(el => norm(el.innerText))
      .filter(Boolean);
  });
  return [...new Set(options)];
}

export async function fillSingleAtsField(page, field, value, { deferExtensionRace = false } = {}) {
  const locator = page.locator(`[data-autoapply-field="${field.fieldId}"]`);
  const valStr = normalize(value);

  if (field.type === 'text' || field.type === 'textarea') {
    const fillVal = (field.type === 'text' && field.inputType === 'number')
      ? (valStr.replace(/(?<=\d),(?=\d)/g, '').match(/-?\d+(?:\.\d+)?/)?.[0] ?? valStr)
      : valStr;
    await locator.first().fill(fillVal);
    let readback = normalize(await locator.first().inputValue());
    if (readback !== fillVal) {
      if (deferExtensionRace) {
        // An async browser extension overlay may have overwritten the field mid-fill;
        // defer repair & fail-closed verification to verifyAndRepairFilledFields.
        return fillVal;
      }
      await locator.first().fill(fillVal);
      readback = normalize(await locator.first().inputValue());
      if (readback !== fillVal) {
        throw Error(`ATS field readback mismatch on "${field.label}"`);
      }
    }
    return readback;
  }

  if (field.type === 'select') {
    const loc = locator.first();
    const match = matchBestOption(field.options, valStr) || valStr;
    const isAriaHidden = await loc.getAttribute('aria-hidden').catch(() => null) === 'true';
    const isVis = !isAriaHidden && await loc.isVisible().catch(() => false);
    if (isVis) {
      await loc.selectOption({ label: match });
      const selected = normalize(await loc.locator('option:checked').innerText());
      if (selected.toLowerCase() !== match.toLowerCase()) {
        throw Error(`ATS select readback mismatch on "${field.label}"`);
      }
      return selected;
    }
    // Hidden <select> (e.g. Select2 / aria-hidden="true" / tabindex="-1"):
    // Never burn 20s waiting for visibility; force-select with short timeout + dispatch change event.
    try {
      await loc.selectOption({ label: match }, { force: true, timeout: 1500 });
      await loc.evaluate(el => {
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }).catch(() => {});
      const selected = normalize(await loc.evaluate(el => el.options[el.selectedIndex]?.textContent || '').catch(() => ''));
      if (selected.toLowerCase() === match.toLowerCase()) {
        return selected;
      }
      if (!field.required) return '';
      throw Error(`ATS select readback mismatch on "${field.label}"`);
    } catch (err) {
      if (!field.required) return '';
      throw err;
    }
  }

  if (field.type === 'combobox') {
    const trigger = locator.first();
    const optionSel = '[role="option"], .select__option, [class*="select__option"], [data-automation-id="promptOption"], [role="listbox"] li';
    const options = field.options.length > 0 ? field.options : await openComboboxAndReadOptions(page, trigger);
    const match = matchBestOption(options, valStr) || valStr;
    // Ensure menu is open, then click exact-matching option (never substring match)
    const exactRe = new RegExp(`^\\s*${match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
    const optLoc = page.locator(optionSel).filter({ hasText: exactRe }).first();
    if (!await optLoc.isVisible().catch(() => false)) {
      await trigger.click({ force: true });
      await page.locator(optionSel).first().waitFor({ state: 'visible', timeout: 600 }).catch(() => null);
    }
    if (await optLoc.isVisible().catch(() => false)) {
      await optLoc.click();
      return match;
    }

    // Async typeahead fallback: try full value, trailing comma-segment (e.g. "PRPCOE, Amravati University" -> "Amravati University"),
    // and "Other" for curated school/institution catalogs before failing.
    const queryAttempts = [valStr];
    const commaParts = valStr.split(',').map(p => p.trim()).filter(Boolean);
    if (commaParts.length >= 2) {
      const trailing = commaParts[commaParts.length - 1];
      if (trailing && !queryAttempts.includes(trailing)) queryAttempts.push(trailing);
    }
    if (/\b(?:school|college|university|institution)\b/i.test(field.label || '') && !queryAttempts.some(q => /^other$/i.test(q))) {
      queryAttempts.push('Other');
    }

    for (const query of queryAttempts) {
      await trigger.fill(query).catch(() => null);
      await page.locator(optionSel).locator('visible=true').first().waitFor({ state: 'visible', timeout: 2500 }).catch(() => null);
      const visibleOpts = await page.locator(optionSel).evaluateAll(els =>
        els
          .filter(el => {
            const st = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          })
          .map(el => String(el.textContent ?? '').replace(/\s+/g, ' ').trim())
          .filter(Boolean),
      ).catch(() => []);
      if (visibleOpts.length > 0) {
        const lowerQuery = query.toLowerCase();
        const chosenText = matchBestOption(visibleOpts, query) ||
          visibleOpts.find(t => t.toLowerCase().startsWith(lowerQuery)) ||
          visibleOpts.find(t => t.toLowerCase().includes(lowerQuery)) ||
          null;
        if (chosenText) {
          const chosenRe = new RegExp(`^\\s*${chosenText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
          const chosenLoc = page.locator(optionSel).locator('visible=true').filter({ hasText: chosenRe }).first();
          if (await chosenLoc.isVisible().catch(() => false)) {
            await chosenLoc.click();
            await page.waitForTimeout(35);
            return chosenText;
          }
        }
      }
    }

    // Fallback: press Enter only if the input itself holds a committed non-placeholder value
    await trigger.fill(match).catch(() => null);
    await page.keyboard.press('Enter').catch(() => null);
    const committedVal = normalize(await trigger.inputValue().catch(() => ''));
    if (committedVal && !/^(?:select(?:\.{3})?|choose|--)$/i.test(committedVal)) {
      return committedVal;
    }
    // Leave combobox clean (no half-typed uncommitted text) before failing
    await trigger.fill('').catch(() => null);
    await page.keyboard.press('Escape').catch(() => null);
    throw Error(`ATS typeahead failed to commit option "${valStr}" on "${field.label}"`);
  }

  if (field.type === 'radio') {
    const match = matchBestOption(field.options, valStr) || valStr;
    const allRadios = await locator.all();
    let chosen = null;
    for (const radio of allRadios) {
      const optLabel = normalize(await radio.getAttribute('data-autoapply-option'));
      if (optLabel.toLowerCase() === match.toLowerCase()) {
        chosen = radio;
        break;
      }
    }
    if (!chosen) throw Error(`Missing radio option "${match}" for "${field.label}"`);
    await chosen.check({ force: true });
    if (!await chosen.isChecked()) throw Error(`ATS radio readback mismatch on "${field.label}"`);
    return match;
  }

  if (field.type === 'toggle') {
    const match = matchBestOption(field.options, valStr) || valStr;
    const btn = locator.first().locator('button, [role="radio"]').filter({ hasText: new RegExp(`^\\s*${match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') }).first();
    if (await btn.count() === 0) throw Error(`Missing toggle button "${match}" for "${field.label}"`);
    await btn.click();
    return match;
  }

  if (field.type === 'checkbox') {
    const shouldCheck = /^(?:yes|true|agree|accept|checked|1)$/i.test(valStr);
    if (shouldCheck) {
      await locator.first().check({ force: true });
      if (!await locator.first().isChecked()) throw Error(`ATS checkbox readback mismatch on "${field.label}"`);
      return 'Yes';
    }
    await locator.first().uncheck({ force: true });
    return 'No';
  }

  throw Error(`Unsupported ATS control type: ${field.type}`);
}

const READBACK_INTEGRITY_TYPES = new Set(['text', 'textarea', 'select', 'combobox', 'radio', 'checkbox']);

async function detectExtensionOverlay(page) {
  return page.evaluate(() => Boolean(
    document.querySelector('[id*="simplify" i], [class*="simplify" i], [data-simplify]'),
  )).catch(() => false);
}

async function readBackFieldMatches(page, field, expectedValue) {
  const locator = page.locator(`[data-autoapply-field="${field.fieldId}"]`);
  const valStr = normalize(expectedValue);

  if (field.type === 'text' || field.type === 'textarea') {
    const readback = normalize(await locator.first().inputValue());
    return readback === valStr;
  }
  if (field.type === 'select') {
    const selected = normalize(await locator.first().locator('option:checked').innerText());
    return selected.toLowerCase() === valStr.toLowerCase();
  }
  if (field.type === 'combobox') {
    return locator.first().evaluate((el, expected) => {
      const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
      const container = el.closest('.select__control, [class*="select__control" i], [class*="select-container" i], [class*="combobox" i]') || el.parentElement;
      const singleVal = norm(container?.querySelector('.select__single-value, [class*="single-value" i], [class*="singleValue" i]')?.textContent || '');
      const multiVal = [...(container?.querySelectorAll('[class*="multi-value__label" i], [class*="multiValue" i]') || [])]
        .map(c => norm(c.textContent))
        .filter(Boolean)
        .join(', ');
      let rawActual = singleVal || multiVal;
      if (!rawActual) {
        const placeholderEl = container?.querySelector('.select__placeholder, [class*="placeholder" i]');
        if (placeholderEl) {
          const st = getComputedStyle(placeholderEl);
          const r = placeholderEl.getBoundingClientRect();
          if (st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0) return false;
        }
        rawActual = el.tagName === 'BUTTON' ? norm(el.textContent || '') : norm(el.value || '');
      }
      if (!rawActual || /^(?:select(?:\.{3})?|choose|--)$/i.test(rawActual)) return false;
      const a = rawActual.toLowerCase();
      const e = expected.toLowerCase();
      return a === e || a.includes(e) || e.includes(a);
    }, valStr).catch(() => false);
  }
  if (field.type === 'radio') {
    const allRadios = await locator.all();
    for (const radio of allRadios) {
      const optLabel = normalize(await radio.getAttribute('data-autoapply-option'));
      if (optLabel.toLowerCase() === valStr.toLowerCase()) {
        return radio.isChecked();
      }
    }
    return false;
  }
  if (field.type === 'checkbox') {
    const shouldCheck = /^(?:yes|true|agree|accept|checked|1)$/i.test(valStr);
    return (await locator.first().isChecked()) === shouldCheck;
  }
  return true;
}

async function batchCheckReadbackMismatches(page, records) {
  const specs = [];
  for (let i = 0; i < records.length; i += 1) {
    const { field, expectedValue } = records[i];
    if (!READBACK_INTEGRITY_TYPES.has(field.type)) continue;
    specs.push({
      idx: i,
      fieldId: field.fieldId,
      type: field.type,
      expectedValue: normalize(expectedValue),
    });
  }
  if (specs.length === 0) return [];
  return page.evaluate((items) => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const mismatches = [];
    for (const item of items) {
      const sel = `[data-autoapply-field="${CSS.escape(item.fieldId)}"]`;
      if (item.type === 'text' || item.type === 'textarea') {
        const el = document.querySelector(sel);
        if (!el || norm(el.value) !== item.expectedValue) mismatches.push(item.idx);
      } else if (item.type === 'select') {
        const el = document.querySelector(sel);
        const opt = el?.selectedOptions?.[0];
        const selected = norm(opt?.innerText || opt?.textContent || '');
        if (!el || selected.toLowerCase() !== item.expectedValue.toLowerCase()) mismatches.push(item.idx);
      } else if (item.type === 'combobox') {
        const el = document.querySelector(sel);
        if (!el) {
          mismatches.push(item.idx);
          continue;
        }
        const container = el.closest('.select__control, [class*="select__control" i], [class*="select-container" i], [class*="combobox" i]') || el.parentElement;
        const singleVal = norm(container?.querySelector('.select__single-value, [class*="single-value" i], [class*="singleValue" i]')?.textContent || '');
        const multiVal = [...(container?.querySelectorAll('[class*="multi-value__label" i], [class*="multiValue" i]') || [])]
          .map(c => norm(c.textContent))
          .filter(Boolean)
          .join(', ');
        let rawActual = singleVal || multiVal;
        if (!rawActual) {
          const placeholderEl = container?.querySelector('.select__placeholder, [class*="placeholder" i]');
          if (placeholderEl) {
            const st = getComputedStyle(placeholderEl);
            const r = placeholderEl.getBoundingClientRect();
            if (st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0) {
              mismatches.push(item.idx);
              continue;
            }
          }
          rawActual = el.tagName === 'BUTTON' ? norm(el.textContent || '') : norm(el.value || '');
        }
        if (!rawActual || /^(?:select(?:\.{3})?|choose|--)$/i.test(rawActual)) {
          mismatches.push(item.idx);
          continue;
        }
        const actualLower = rawActual.toLowerCase();
        const expectedLower = item.expectedValue.toLowerCase();
        if (actualLower !== expectedLower && !actualLower.includes(expectedLower) && !expectedLower.includes(actualLower)) {
          mismatches.push(item.idx);
        }
      } else if (item.type === 'radio') {
        const radios = document.querySelectorAll(sel);
        let ok = false;
        const targetLower = item.expectedValue.toLowerCase();
        for (const r of radios) {
          const optLabel = norm(r.getAttribute('data-autoapply-option'));
          if (optLabel.toLowerCase() === targetLower) {
            ok = Boolean(r.checked);
            break;
          }
        }
        if (!ok) mismatches.push(item.idx);
      } else if (item.type === 'checkbox') {
        const el = document.querySelector(sel);
        const shouldCheck = /^(?:yes|true|agree|accept|checked|1)$/i.test(item.expectedValue);
        if (!el || Boolean(el.checked) !== shouldCheck) mismatches.push(item.idx);
      }
    }
    return mismatches;
  }, specs);
}

async function verifyAndRepairFilledFields(page, filledRecords) {
  if (!Array.isArray(filledRecords) || filledRecords.length === 0) return;
  const mismatchedIndices = await batchCheckReadbackMismatches(page, filledRecords);
  if (mismatchedIndices.length === 0) return;

  for (const idx of mismatchedIndices) {
    const { field, expectedValue } = filledRecords[idx];
    // Extension or DOM-race overwrote the field mid-fill: re-apply once, let DOM settle briefly, and re-verify.
    await fillSingleAtsField(page, field, expectedValue);
    await page.waitForTimeout(25);
    const reverified = await readBackFieldMatches(page, field, expectedValue);
    if (!reverified) {
      throw Error(`ATS pre-submit readback integrity failed on "${field.label}" (possible extension DOM race)`);
    }
  }
}

async function uploadIsolatedResume(page, resume, { resumeSelector = ['input[type="file"]'], timeout = 5000 } = {}) {
  const selectorList = Array.isArray(resumeSelector) ? resumeSelector : [resumeSelector];
  const fileInput = await resolveFirstMatchingLocator(page, selectorList);
  await fileInput.waitFor({ state: 'attached', timeout: 15000 });

  const expectedName = basename(resume.path);
  const preUploadDom = await page.evaluate((name) => {
    const isVis = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
    const baseNoExt = name.replace(/\.[^.]+$/, '');
    const isGeneric = /^(?:resume|cv|document|file|upload)$/i.test(baseNoExt);
    const bodyText = (document.body?.innerText || '').toLowerCase();
    const pillSel = 'button[aria-label*="remove" i], button[aria-label*="delete" i], [data-testid*="remove" i], .uploaded-file, [class*="uploaded-file" i], [class*="file-pill" i]';
    return {
      hadExactName: bodyText.includes(name.toLowerCase()),
      hadBaseNoExt: !isGeneric && baseNoExt.length >= 4 && bodyText.includes(baseNoExt.toLowerCase()),
      visiblePills: [...document.querySelectorAll(pillSel)].filter(isVis).length,
    };
  }, expectedName).catch(() => ({ hadExactName: false, hadBaseNoExt: false, visiblePills: 0 }));

  await fileInput.setInputFiles(resume.path);

  let readback = null;
  let detachedAfterUpload = false;
  if ((await fileInput.count().catch(() => 0)) === 0) {
    detachedAfterUpload = true;
  } else {
    try {
      readback = await fileInput.evaluate(el => {
        const file = el.files?.[0];
        return file ? { name: file.name, size: file.size } : null;
      }, undefined, { timeout: 1500 });
    } catch (err) {
      if (/timeout|detached|not attached|Execution context was destroyed/i.test(String(err?.message || err || ''))) {
        detachedAfterUpload = true;
      } else {
        throw err;
      }
    }
  }

  if (readback && readback.name === expectedName && readback.size === resume.buffer.length) {
    return {
      fileName: readback.name,
      bytes: readback.size,
      sha256: resume.sha256,
      shared_profile_asset: false,
      readback_mode: 'input_files',
    };
  }

  // Handle Greenhouse / React async S3 uploads where <input type="file"> unmounts or resets after upload
  if (detachedAfterUpload || readback === null) {
    const domConfirmed = await page.waitForFunction(
      ({ name, size, pre, selectors }) => {
        const isVis = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
        for (const sel of selectors) {
          try {
            const inp = document.querySelector(sel);
            const f = inp?.files?.[0];
            if (f?.name === name && f.size === size) return true;
          } catch {}
        }
        const baseNoExt = name.replace(/\.[^.]+$/, '');
        const isGeneric = /^(?:resume|cv|document|file|upload)$/i.test(baseNoExt);
        const bodyText = (document.body?.innerText || '').toLowerCase();
        if (!pre.hadExactName && bodyText.includes(name.toLowerCase())) return true;
        if (!isGeneric && baseNoExt.length >= 4 && !pre.hadBaseNoExt && bodyText.includes(baseNoExt.toLowerCase())) return true;
        const pillSel = 'button[aria-label*="remove" i], button[aria-label*="delete" i], [data-testid*="remove" i], .uploaded-file, [class*="uploaded-file" i], [class*="file-pill" i]';
        return [...document.querySelectorAll(pillSel)].filter(isVis).length > pre.visiblePills;
      },
      { name: expectedName, size: resume.buffer.length, pre: preUploadDom, selectors: selectorList },
      { timeout, polling: 100 },
    ).then(() => true).catch(() => false);
    if (domConfirmed) {
      return {
        fileName: expectedName,
        bytes: resume.buffer.length,
        sha256: resume.sha256,
        shared_profile_asset: false,
        readback_mode: 'dom_filename_after_unmount',
      };
    }
  }

  throw Error(`ATS resume upload readback mismatch (expected ${expectedName} ${resume.buffer.length}B)`);
}

const TIER2_ASSISTED_ATS = new Set([
  'icims',
  'taleo',
  'successfactors',
  'smartrecruiters',
  'bamboohr',
  'workable',
]);

/**
 * Shared Simplify Copilot-first -> AutoApply residual form-filling pass.
 * Used by Tier-1 ATS adapters (Greenhouse, Lever, Ashby), multi-step Workday,
 * and Tier-2/generic external company portals.
 */
export async function fillAtsFieldsSimplifyFirst({
  page,
  site,
  ledger,
  ledgerPath,
  atsFacts,
  openRouterRegistry,
  command = {},
  requestHandover = null,
  formSelector = ['form', 'main', 'body'],
  stage = 'ats_form',
  step = null,
  extraResolver = null,
  fillControl = fillSingleAtsField,
  allowUnresolvedInAssisted = false,
}) {
  const simplifyEnabled = command.simplifyFirst !== false;
  const simplifyPass = await runSimplifyFirstPass(page, {
    enabled: simplifyEnabled,
    formSelector,
    ...(command.simplifyTimeoutMs != null ? { timeoutMs: command.simplifyTimeoutMs } : {}),
    ...(command.simplifySettleMs != null ? { settleQuietMs: command.simplifySettleMs } : {}),
  });

  const fields = await extractAtsFormFields(page, { formSelector });
  const simplifyHandledIds = new Set();
  const filledSummary = [];
  const filledRecords = [];
  const skippedOptional = [];
  const unresolvedRequired = [];
  const unknownQuestions = [];
  const unresolvedForOpenRouter = [];
  const pendingResolutions = new Map();
  const pendingSavedAnswerUses = [];
  const pendingOpenRouterHits = [];
  let simplifyFilledCount = 0;
  let autoapplyFilledCount = 0;

  const PLACEHOLDER_IDENTITY_RE = /^(?:user|candidate|applicant|first|last|firstname|lastname|first\s*name|last\s*name|name|surname|unknown|n\/a|na|none|null|undefined|placeholder|example|demo|admin|guest|-+)$/i;
  const isCoreIdentityField = (field) => {
    const label = normalize(field.label).toLowerCase();
    const nameAttr = normalize(field.nameAttr).toLowerCase();
    const idAttr = normalize(field.idAttr).toLowerCase();
    const combined = `${label} ${nameAttr} ${idAttr}`;
    if (/\bfirst\s*name\b|\bfirst_name\b|\bgiven\s*name\b/i.test(combined) && !/\bpreferred\b/i.test(label)) {
      return Boolean(atsFacts.first_name);
    }
    if (/\blast\s*name\b|\blast_name\b|\bsurname\b|\bfamily\s*name\b/i.test(combined)) {
      return Boolean(atsFacts.last_name);
    }
    if ((/^(?:full\s*)?name\b/.test(label) || /(?:^|\b)(?:full_name|candidate_name|applicant_name)(?:\b|$)/i.test(nameAttr) || nameAttr === 'name') &&
        !/company|employer|school|university|college|org|preferred/i.test(combined)) {
      return Boolean(atsFacts.full_name);
    }
    return false;
  };

  for (const field of fields) {
    if (isFieldValidlyFilledBySimplify(field, simplifyPass)) {
      // Reject garbage/placeholder pre-fills (e.g. Simplify/parser writing Last Name = "User") so AutoApply repairs them.
      const currentVal = normalize(field.currentValue ?? field.value ?? '');
      if (isCoreIdentityField(field) && PLACEHOLDER_IDENTITY_RE.test(currentVal)) {
        continue;
      }
      simplifyHandledIds.add(field.fieldId);
      simplifyFilledCount += 1;
      filledSummary.push({
        ...(step != null ? { step } : {}),
        label: field.label,
        type: field.type,
        source: 'simplify_copilot',
        value_preview: '[simplify_filled]',
      });
    }
  }

  // Pre-open only residual comboboxes with empty inline options so Simplify's selections are untouched
  for (const field of fields) {
    if (simplifyHandledIds.has(field.fieldId)) continue;
    if (field.type === 'combobox' && field.options.length === 0) {
      const loc = page.locator(`[data-autoapply-field="${field.fieldId}"]`).first();
      field.options = await openComboboxAndReadOptions(page, loc);
      await page.keyboard.press('Escape').catch(() => null);
    }
  }

  for (const field of fields) {
    if (simplifyHandledIds.has(field.fieldId)) continue;

    // Policy Gate A: Optional / Voluntary EEO fields
    if (isEeoField(field.label)) {
      const declineOpt = field.options.find(opt => DECLINE_OPTION_RE.test(opt));
      if (atsFacts.eeo_default_decline === true && declineOpt) {
        pendingResolutions.set(field.fieldId, { value: declineOpt, source: 'eeo_policy:decline' });
      } else if (!field.required) {
        skippedOptional.push({ ...(step != null ? { step } : {}), label: field.label, reason: 'optional_eeo_untouched' });
      } else {
        pendingResolutions.set(field.fieldId, { needsHandover: true, reason: 'required_eeo_review' });
      }
      continue;
    }

    // Policy Gate B: Legal / GDPR consent checkboxes (never auto-check from cross-employer saved answers)
    if (isLegalConsentField(field.label)) {
      if (field.required) {
        pendingResolutions.set(field.fieldId, { needsHandover: true, reason: 'required_legal_consent' });
      } else {
        skippedOptional.push({ ...(step != null ? { step } : {}), label: field.label, reason: 'optional_consent_untouched' });
      }
      continue;
    }

    // Policy Gate C: Essay / cover letter fields (never fabricate!)
    if (isEssayOrCoverLetterField(field)) {
      const savedEssay = findSavedFormAnswer(ledger.saved_form_answers, field.label, {
        site,
        controlType: 'text',
      });
      if (savedEssay) {
        pendingSavedAnswerUses.push({ id: savedEssay.id, alias: field.label });
        pendingResolutions.set(field.fieldId, { value: savedEssay.values[0], source: 'saved_qa:essay' });
      } else if (field.required) {
        pendingResolutions.set(field.fieldId, { needsHandover: true, reason: 'required_essay_prompt' });
      } else {
        skippedOptional.push({ ...(step != null ? { step } : {}), label: field.label, reason: 'optional_essay_skipped' });
      }
      continue;
    }

    // Tier 1: Saved Q&A Bank
    const qaControlType = ['select', 'combobox', 'radio', 'toggle'].includes(field.type)
      ? 'radio'
      : (field.type === 'checkbox' ? 'checkbox' : 'text');
    const savedHit = findSavedFormAnswer(ledger.saved_form_answers, field.label, {
      site,
      controlType: qaControlType,
      optionLabels: field.options,
    });
    if (savedHit) {
      pendingSavedAnswerUses.push({ id: savedHit.id, alias: field.label });
      pendingResolutions.set(field.fieldId, { value: savedHit.values[0], source: `saved_qa:${savedHit.matchType}` });
      continue;
    }

    // Adapter-specific deterministic hook (e.g. Workday source / former-employee fields)
    if (typeof extraResolver === 'function') {
      const extraHit = await extraResolver(field, atsFacts);
      if (extraHit) {
        pendingResolutions.set(field.fieldId, extraHit);
        continue;
      }
    }

    // Tier 2: Deterministic ATS Facts
    const detHit = await resolveAtsDeterministicField(field, atsFacts);
    if (detHit) {
      pendingResolutions.set(field.fieldId, detHit);
      continue;
    }

    unresolvedForOpenRouter.push(field);
  }

  // Tier 2.5: Zero-token crystallized rules (Type 1) before OpenRouter cache / LLM
  const crystallizedRules = Array.isArray(ledger.crystallized_rules) ? ledger.crystallized_rules : [];
  const remainingAfterCrystallized = [];
  for (const field of unresolvedForOpenRouter) {
    if (crystallizedRules.length > 0) {
      const crystHit = lookupCrystallizedRule(crystallizedRules, field, {
        site,
        atsFacts,
        options: field.options,
      });
      if (crystHit?.resolvedValue) {
        pendingResolutions.set(field.fieldId, {
          value: crystHit.resolvedValue,
          source: `crystallized_rule:${crystHit.rule?.id || 'type1'}`,
          crystallizedRuleId: crystHit.rule?.id || null,
        });
        if (ledgerPath) {
          try { recordCrystallizationOutcome(ledgerPath, { site, tier: 'type1', ruleId: crystHit.rule?.id || null }); } catch {}
        }
        continue;
      }
    }
    remainingAfterCrystallized.push(field);
  }

  // Tier 3: Zero-PII OpenRouter Semantic Cache (works offline when cached, or calls OpenRouter if key provided)
  if (remainingAfterCrystallized.length > 0 && Object.keys(openRouterRegistry).length > 0) {
    const cacheEntries = Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [];
    const mapped = await mapUnfamiliar(
      remainingAfterCrystallized.map(f => ({
        id: f.fieldId,
        label: f.label,
        type: f.type === 'combobox' || f.type === 'toggle' ? 'select' : f.type,
        options: f.options,
      })),
      openRouterRegistry,
      {
        key: command.openRouterApiKey ?? command.openRouterKey ?? process.env.OPENROUTER_API_KEY ?? '',
        fetcher: command.openRouterFetcher,
        modelId: command.openRouterModelId,
        statePath: command.openRouterStatePath ?? (ledgerPath ? join(dirname(ledgerPath), 'openrouter-cooldown.json') : undefined),
        cacheEntries,
        site,
        onCacheHit: (f, hit) => {
          if (hit?.entry?.id) {
            pendingOpenRouterHits.push({ id: hit.entry.id, alias: f.label });
          }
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
      for (const field of remainingAfterCrystallized) {
        const factId = mapped.mapping[field.fieldId];
        if (factId && Object.hasOwn(openRouterRegistry, factId)) {
          const rawVal = openRouterRegistry[factId];
          const isOpt = ['select', 'combobox', 'radio', 'toggle', 'checkbox'].includes(field.type);
          const resolvedVal = isOpt ? matchBestOption(field.options, rawVal) : String(rawVal);
          if (resolvedVal) {
            const fromCache = mapped.cache_hit_details?.some(d => d.fieldId === field.fieldId);
            pendingResolutions.set(field.fieldId, {
              value: resolvedVal,
              source: fromCache ? `openrouter_cache:${factId}` : `openrouter:${factId}`,
            });
          }
        }
      }
    }
  }

  // Tier 3.5: Progressive OpenRouter Crystallization for still-unresolved option/fact fields (grounded, shadow-mode aware)
  const stillUnresolved = remainingAfterCrystallized.filter(f => !pendingResolutions.has(f.fieldId));
  const effectiveOpenRouterKey = command.openRouterApiKey ?? command.openRouterKey ?? process.env.OPENROUTER_API_KEY ?? '';
  if (stillUnresolved.length > 0 && (effectiveOpenRouterKey || typeof command.openRouterFetcher === 'function') && command.progressiveCrystallization !== false) {
    try {
      const crystRes = await resolveFieldsWithProgressiveCrystallization({
        fields: stillUnresolved.map(f => ({ ...f, id: f.fieldId || f.id })),
        atsFacts,
        site,
        jobContext: { title: command.expectedTitle },
        crystallizedRules,
        openRouterMappings: Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [],
        apiKey: effectiveOpenRouterKey,
        ...(typeof command.openRouterFetcher === 'function' ? { fetcher: command.openRouterFetcher } : {}),
        ...(command.openRouterEndpoint ? { endpoint: command.openRouterEndpoint } : {}),
        onCacheHit: (hit, field) => {
          if (hit?.id) pendingOpenRouterHits.push({ id: hit.id, alias: field?.label });
        },
        onCacheUpsert: (entry) => {
          if (ledgerPath) upsertOpenRouterMapping(ledgerPath, entry);
        },
        onRulePromote: (rule) => {
          if (!ledgerPath) return;
          upsertCrystallizedRule(ledgerPath, rule);
          try { recordCrystallizationOutcome(ledgerPath, { site, promoted: true }); } catch {}
        },
        onShadowOutcome: ({ ruleId, agreed }) => {
          if (ledgerPath) {
            try { recordCrystallizationOutcome(ledgerPath, { site, ruleId, agreed }); } catch {}
          }
        },
      });
      if (crystRes?.resolutions && typeof crystRes.resolutions === 'object') {
        for (const field of stillUnresolved) {
          const hit = crystRes.resolutions[field.fieldId];
          if (hit?.value) {
            pendingResolutions.set(field.fieldId, {
              value: hit.value,
              source: hit.source || 'crystallizer',
              crystallizedRuleId: hit.ruleId || null,
            });
          }
        }
      }
    } catch {}
  }

  if (ledgerPath && pendingSavedAnswerUses.length > 0) {
    try { recordSavedFormAnswerUsesBatch(ledgerPath, pendingSavedAnswerUses); } catch {}
  }
  if (ledgerPath && pendingOpenRouterHits.length > 0) {
    try { recordOpenRouterMappingHitsBatch(ledgerPath, pendingOpenRouterHits); } catch {}
  }

  const deferExtensionRace = Boolean(simplifyPass.detected);

  // Tier 4: Fill residual resolved fields & handover unresolved required fields
  for (const field of fields) {
    if (simplifyHandledIds.has(field.fieldId)) continue;
    if (skippedOptional.some(s => (step == null || s.step === step) && s.label === field.label)) continue;

    let res = pendingResolutions.get(field.fieldId);
    if (!res || res.needsHandover) {
      if (!field.required) {
        skippedOptional.push({ ...(step != null ? { step } : {}), label: field.label, reason: 'optional_unresolved' });
        continue;
      }
      unknownQuestions.push(field.label);
      if (typeof requestHandover !== 'function') {
        if (allowUnresolvedInAssisted) {
          unresolvedRequired.push({
            ...(step != null ? { step } : {}),
            label: field.label,
            type: field.type,
            reason: res?.reason || 'unknown_required_field',
          });
          continue;
        }
        throw Error(`Required ${site === 'workday' ? 'Workday' : 'ATS'} field could not be resolved: ${field.label}`);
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
        stage,
        jobUrl: command.jobUrl,
        observedUrl: page.url(),
        questionText: field.label,
        controlType: handoverControlType,
        options: field.options,
        saveAnswer: allowAutoSave,
        reason: res?.reason || `unknown_required_${site}_field`,
        instructions: `Provide an answer for required field "${field.label}".`,
      });
      if (reply?.abort) {
        throw Error(`${site} application aborted during field handover: ${reply?.reason || 'user_aborted'}`);
      }
      const provided = Array.isArray(reply?.values) && reply.values.length > 0
        ? reply.values[0]
        : (reply?.value ?? reply?.answer ?? '');
      if (!normalize(provided)) {
        throw Error(`No value provided for required ${site === 'workday' ? 'Workday' : 'ATS'} field: ${field.label}`);
      }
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

    let written;
    try {
      written = fillControl === fillSingleAtsField
        ? await fillSingleAtsField(page, field, res.value, { deferExtensionRace })
        : await fillControl(page, field, res.value);
    } catch (fillErr) {
      if (!field.required) {
        const failedLoc = page.locator(`[data-autoapply-field="${field.fieldId}"]`).first();
        await failedLoc.fill('').catch(() => null);
        await page.keyboard.press('Escape').catch(() => null);
        skippedOptional.push({ ...(step != null ? { step } : {}), label: field.label, reason: 'optional_fill_failed' });
        continue;
      }
      throw fillErr;
    }
    autoapplyFilledCount += 1;
    filledRecords.push({ field, expectedValue: written });
    filledSummary.push({
      ...(step != null ? { step } : {}),
      label: field.label,
      type: field.type,
      source: res.source,
      value_preview: SENSITIVE_FIELD_RE.test(field.label) ? '[redacted]' : written,
    });
  }

  return {
    fields,
    simplifyPass,
    simplifyReport: toPublicSimplifyReport(simplifyPass),
    filledSummary,
    filledRecords,
    skippedOptional,
    unresolvedRequired,
    autoapplyReport: {
      filledCount: autoapplyFilledCount,
      residualCount: Math.max(0, fields.length - simplifyFilledCount),
      skippedOptionalCount: skippedOptional.length,
      unknownQuestions,
    },
  };
}

/**
 * Shared guarded runner for Tier-1 ATS adapters (Greenhouse, Lever, Ashby).
 */
export async function runTier1AtsApplication({
  site,
  context,
  page: existingPage = null,
  ledgerPath,
  capture = null,
  benchmark = null,
  command = {},
  requestHandover = null,
  rateGovernor = null,
  hooks = {},
}) {
  const atsMode = command.atsMode ?? 'draft';
  if (!['draft', 'submit'].includes(atsMode)) {
    throw Error(`Unsupported atsMode "${atsMode}"; expected "draft" or "submit"`);
  }

  const { ledger, job } = validatePilotRun(ledgerPath, site, command);
  const baseResume = reviewedResume(command);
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

    const startUrl = typeof hooks.prepareUrl === 'function' ? hooks.prepareUrl(command.jobUrl) : command.jobUrl;
    const reuseCurrent = command.useCurrentPage === true && Boolean(existingPage) && page.url() !== 'about:blank';
    if (!reuseCurrent) {
      await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForFunction(
        () => document.readyState !== 'loading' && Boolean(document.body && (
          document.querySelector('form, input, select, textarea, button, a, h1, h2') ||
          (document.body.innerText || '').trim().length > 0
        )),
        null,
        { timeout: 2500 },
      ).catch(() => null);
    }

    // 1. Refuse employer account-creation / Workday walls immediately (zero auto-registration!)
    const wall = await detectAccountCreationWall(page, { site, expectedHost: hooks.expectedHost });
    if (wall.detected) {
      upsertAssistedAtsQueueItems(ledgerPath, [{
        key: job.key,
        source: site,
        ats: wall.ats || 'account_wall',
        title: command.expectedTitle,
        apply_url: wall.url || command.jobUrl,
        reason: wall.reason || 'account_creation_wall',
        status: 'manual_apply_recommended',
      }]);
      throw Error(`Account creation or Tier-2 ATS wall detected (${wall.reason}); routed to assisted queue`);
    }

    // 2. Human gate check (CAPTCHA / reCAPTCHA / hCaptcha / Cloudflare Turnstile)
    const preGate = await pauseForHumanGate(page, {
      site,
      stage: 'pre_fill',
      jobUrl: command.jobUrl,
      requestHandover,
      rateGovernor,
    });

    // 3. Adapter-specific preparation (e.g. click Apply tab on Ashby/Greenhouse or navigate to /apply on Lever)
    if (typeof hooks.prepareForm === 'function') {
      const preparedChanged = await hooks.prepareForm(page, { command });

      // Only re-check account wall & human gate when prepareForm actually navigated or clicked a tab/button
      if (preparedChanged !== false) {
        const postOpenWall = await detectAccountCreationWall(page, { site, expectedHost: hooks.expectedHost });
        if (postOpenWall.detected) {
          upsertAssistedAtsQueueItems(ledgerPath, [{
            key: job.key,
            source: site,
            ats: postOpenWall.ats || 'account_wall',
            title: command.expectedTitle,
            apply_url: postOpenWall.url || command.jobUrl,
            reason: postOpenWall.reason || 'account_creation_wall',
            status: 'manual_apply_recommended',
          }]);
          throw Error(`Account creation or Tier-2 ATS wall detected (${postOpenWall.reason}); routed to assisted queue`);
        }

        await pauseForHumanGate(page, {
          site,
          stage: 'form_ready',
          jobUrl: command.jobUrl,
          requestHandover,
          rateGovernor,
        });
      }
    }

    // 4. Suitability gate (min salary / excluded company / title / contract / experience)
    await assertPageJobSuitability(page, {
      site,
      expectedTitle: command.expectedTitle,
      ledger,
      command,
    });

    // 4b. JD-tailored resume generation (falls back cleanly to baseResume if JD/profile unavailable)
    const { resume, tailored_resume: tailoredResumeMeta } = await prepareTailoredResumeForJob({
      page,
      site,
      jobKey: job.key,
      jobTitle: command.expectedTitle,
      ledgerPath,
      ledger,
      command,
      baseResume,
    });

    // Dry-run preflight stops before modifying any form control or uploading
    if (command.execute !== true) {
      const [fields, simplifyCheck] = await Promise.all([
        extractAtsFormFields(page, { formSelector: hooks.formSelector }),
        command.simplifyFirst === false
          ? Promise.resolve({ detected: false, ready: false, location: null })
          : detectSimplifyCopilot(page),
      ]);
      const fileLoc = await resolveFirstMatchingLocator(page, hooks.resumeSelector || ['input[type="file"]']);
      const fileCount = await fileLoc.count().catch(() => 0);
      return {
        status: 'ready',
        site,
        key: job.key,
        url: page.url(),
        ats_mode: atsMode,
        fields_detected: fields.length,
        resume_input_detected: fileCount > 0,
        shared_profile_asset: false,
        tailored_resume: tailoredResumeMeta,
        pre_gate_triggered: preGate.triggered,
        simplify_detected: simplifyCheck.detected,
        simplify_ready: simplifyCheck.ready,
        simplify: toPublicSimplifyReport({
          enabled: command.simplifyFirst !== false,
          detected: simplifyCheck.detected,
          triggered: false,
          settled: false,
          status: command.simplifyFirst === false ? 'disabled' : (simplifyCheck.detected ? 'detected_preflight' : 'not_detected'),
          location: simplifyCheck.location,
          totalFields: fields.length,
          remainingCount: fields.length,
        }),
      };
    }

    // 5. Resume upload ordering: Lever uploads BEFORE filling in submit mode so auto-parser cannot overwrite verified facts.
    // In draft mode, defer resume upload until AFTER explicit review_before_submit approval (P0-2).
    let resumeUpload = null;
    if (atsMode !== 'draft' && hooks.uploadBeforeFill === true) {
      resumeUpload = await uploadIsolatedResume(page, resume, { resumeSelector: hooks.resumeSelector });
      if (typeof hooks.afterResumeUpload === 'function') {
        await hooks.afterResumeUpload(page, { resume });
      }
    }

    // 6. Simplify Copilot-first -> AutoApply residual fill pass
    const fillResult = await fillAtsFieldsSimplifyFirst({
      page,
      site,
      ledger,
      ledgerPath,
      atsFacts,
      openRouterRegistry,
      command,
      requestHandover,
      formSelector: hooks.formSelector,
      stage: 'ats_form',
    });
    const {
      simplifyPass,
      simplifyReport,
      autoapplyReport,
      filledSummary,
      filledRecords,
      skippedOptional,
    } = fillResult;

    // 7. Standard resume upload (after fill for Greenhouse/Ashby; deferred in draft mode until explicit approval)
    if (atsMode !== 'draft' && !resumeUpload) {
      resumeUpload = await uploadIsolatedResume(page, resume, { resumeSelector: hooks.resumeSelector });
      if (typeof hooks.afterResumeUpload === 'function') {
        await hooks.afterResumeUpload(page, { resume });
      }
    }

    // 8. Pre-draft / pre-submit extension overlay detection & readback integrity pass
    let extensionOverlayDetected = Boolean(simplifyPass.detected || await detectExtensionOverlay(page));
    await verifyAndRepairFilledFields(page, filledRecords);

    // 9. Draft-before-submit review gate (fail-closed: requires explicit approval)
    if (atsMode === 'draft') {
      if (typeof requestHandover !== 'function') {
        throw Error('Draft mode requires requestHandover for review_before_submit confirmation');
      }
      const review = await requestHandover({
        kind: 'review_before_submit',
        site,
        stage: 'review_before_submit',
        jobUrl: command.jobUrl,
        observedUrl: page.url(),
        expectedTitle: command.expectedTitle,
        resumeFileName: resumeUpload?.fileName || basename(resume.path),
        resumeSha256: resumeUpload?.sha256 || resume.sha256,
        tailoredResume: tailoredResumeMeta,
        filledFields: filledSummary,
        skippedOptional,
        extensionOverlayDetected,
        simplify: simplifyReport,
        autoapply: autoapplyReport,
        reason: 'Draft ATS form filled; awaiting explicit user approval before clicking Submit.',
        instructions: 'Inspect the filled ATS form in Chrome, then click Approve & Submit or Abort.',
      });
      if (!isExplicitDraftApproval(review)) {
        return {
          status: 'draft_aborted',
          site,
          key: job.key,
          url: page.url(),
          ats_mode: atsMode,
          submitted: false,
          extension_overlay_detected: extensionOverlayDetected,
          simplify: simplifyReport,
          autoapply: autoapplyReport,
          filled_fields: filledSummary,
          skipped_optional: skippedOptional,
          resume_upload: resumeUpload,
          tailored_resume: tailoredResumeMeta,
        };
      }
      // Upload isolated resume ONLY after explicit approval, then repair any auto-parser overwrite
      if (!resumeUpload) {
        resumeUpload = await uploadIsolatedResume(page, resume, { resumeSelector: hooks.resumeSelector });
        if (typeof hooks.afterResumeUpload === 'function') {
          await hooks.afterResumeUpload(page, { resume });
        }
        await verifyAndRepairFilledFields(page, filledRecords);
      }
    }

    // 10. Re-check human gate & submit button readiness immediately before claiming attempt
    await pauseForHumanGate(page, {
      site,
      stage: 'pre_submit',
      jobUrl: command.jobUrl,
      requestHandover,
      rateGovernor,
    });
    extensionOverlayDetected = extensionOverlayDetected || await detectExtensionOverlay(page);
    if (extensionOverlayDetected && filledRecords.length > 0) {
      // Allow any async extension mid-fill overwrite to surface before final pre-submit readback repair
      await page.waitForTimeout(35);
    }
    await verifyAndRepairFilledFields(page, filledRecords);

    const submitBtn = typeof hooks.submitLocator === 'function'
      ? await hooks.submitLocator(page)
      : await resolveFirstMatchingLocator(page, ['button[type="submit"]', 'input[type="submit"]'], { visible: true });
    await submitBtn.waitFor({ state: 'visible', timeout: 10000 });
    if (await submitBtn.isDisabled().catch(() => false)) {
      throw Error(`${site} submit button is disabled before claim`);
    }

    // 11. Atomic ledger claim (one executor per attempt)
    const attempt = claimPilotAttempt(ledgerPath, {
      site,
      jobUrl: command.jobUrl,
      sourceKey: command.sourceKey ?? command.source_key ?? undefined,
      resumePath: resume.path,
      resumeSha256: resume.sha256,
      batchId: command.batchId,
    });

    // 12. Submit and observe HTTP response + confirmation receipt (never orphan submit_intent on exception)
    let submitHttpStatus = null;
    let submitRetryAfter = null;
    try {
      let resolvePostResponse;
      const postResponseSeen = new Promise(r => { resolvePostResponse = r; });
      const onSubmitResponse = res => {
        if (res.request().method() === 'POST') {
          submitHttpStatus = res.status();
          const hdrs = typeof res.headers === 'function' ? res.headers() : res.headers;
          submitRetryAfter = hdrs?.['retry-after'] ?? hdrs?.['Retry-After'] ?? null;
          resolvePostResponse();
        }
      };
      page.on('response', onSubmitResponse);
      try {
        await submitBtn.click();
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
        // Event-driven settle: wake immediately once POST response lands + confirmation/error/gate renders (capped at 350ms)
        await Promise.race([
          postResponseSeen,
          page.waitForFunction(() => {
            const p = location.pathname || '/';
            if (/\/(?:confirmation|thanks|thank-you|submitted)\b/i.test(p)) return true;
            const txt = (document.body?.innerText || '');
            if (/\b(?:thank\s+you\s+for\s+applying|application\s+(?:has\s+been\s+)?(?:submitted|received)|we\s+have\s+received\s+your\s+application|successfully\s+submitted|successfully\s+applied)\b/i.test(txt)) return true;
            if (document.querySelector('[role="alert"], .error, .field-error, .form-error, .invalid-feedback, [aria-invalid="true"], iframe[src*="turnstile"], iframe[src*="recaptcha"], .cf-turnstile, .g-recaptcha')) return true;
            return false;
          }, null, { timeout: 350 }).catch(() => null),
        ]);
      } finally {
        page.off('response', onSubmitResponse);
      }

      // Check if submit triggered a CAPTCHA/Turnstile challenge
      await pauseForHumanGate(page, {
        site,
        stage: 'post_submit',
        jobUrl: command.jobUrl,
        requestHandover,
        rateGovernor,
      });

      const confirmation = typeof hooks.confirmSubmission === 'function'
        ? await hooks.confirmSubmission(page, { submitHttpStatus })
        : await defaultConfirmSubmission(page, { submitHttpStatus });

      const finalStatus = confirmation.confirmed ? 'submitted' : 'unconfirmed';
      const evidence = {
        site,
        attempt_id: attempt.id,
        key: job.key,
        job_url: job.url,
        observed_url: page.url(),
        expected_title: command.expectedTitle,
        ats_mode: atsMode,
        status: finalStatus,
        extension_overlay_detected: extensionOverlayDetected,
        simplify: simplifyReport,
        autoapply: autoapplyReport,
        resume_upload: resumeUpload,
        tailored_resume: tailoredResumeMeta,
        shared_profile_asset: false,
        filled_fields: filledSummary,
        skipped_optional: skippedOptional,
        confirmation,
        recorded_at: new Date().toISOString(),
      };
      const evidencePath = writeAdapterEvidence(ledgerPath, site, attempt, evidence);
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
        extension_overlay_detected: extensionOverlayDetected,
        simplify: simplifyReport,
        autoapply: autoapplyReport,
        resume_upload: resumeUpload,
        tailored_resume: tailoredResumeMeta,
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
        extension_overlay_detected: extensionOverlayDetected,
        simplify: simplifyReport,
        autoapply: autoapplyReport,
        resume_upload: resumeUpload,
        tailored_resume: tailoredResumeMeta,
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
  } finally {
    if (typeof detachTelemetry === 'function') detachTelemetry();
    if (detachTracker) await detachTracker();
    if (ownsPage) await page.close().catch(() => null);
  }
}

function buildExternalPortalKey(ats, parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase();
  const pathDigest = createHash('sha256')
    .update(`${host}${parsedUrl.pathname.replace(/\/+$/, '')}`)
    .digest('hex')
    .slice(0, 12);
  return `${ats}:${host}:${pathDigest}`;
}

async function prepareGenericPortalForm(page) {
  const hasVisibleInputs = await page.evaluate(() => {
    const isVisible = el => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    return [...document.querySelectorAll('form input:not([type="hidden"]):not([type="submit"]):not([type="button"]), form select, form textarea')]
      .some(isVisible);
  }).catch(() => false);
  if (hasVisibleInputs) return;

  const applyCta = page.locator(
    'button:has-text("Apply Now"), button:has-text("Apply for this job"), button:has-text("Apply"), a:has-text("Apply Now"), a:has-text("Apply for this job")',
  ).first();
  if (await applyCta.isVisible().catch(() => false)) {
    await applyCta.click().catch(() => null);
    await page.locator('form input:not([type="hidden"]), form textarea, form select').first()
      .waitFor({ state: 'visible', timeout: 6000 }).catch(() => null);
  }
}

/**
 * Guarded Simplify-first -> AutoApply residual pre-fill runner for Tier-2 ATS
 * (iCIMS, Taleo, SuccessFactors, SmartRecruiters, BambooHR, Workable) and
 * generic external company career portals (including Naukri external redirects).
 *
 * SAFETY INVARIANT: Strictly draft/assisted-only. NEVER clicks Submit autonomously
 * and NEVER creates accounts or uploads resumes before explicit user review.
 */
export async function runExternalPortalAutofill({
  context,
  page: existingPage = null,
  ledgerPath,
  capture = null,
  benchmark = null,
  command = {},
  requestHandover = null,
  rateGovernor = null,
}) {
  if (typeof command?.jobUrl !== 'string' || !command.jobUrl.trim()) {
    throw Error('External portal autofill requires command.jobUrl');
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(command.jobUrl.trim());
  } catch {
    throw Error(`Invalid external portal URL: "${command.jobUrl}"`);
  }
  const host = parsedUrl.hostname.toLowerCase();
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
  if (parsedUrl.username || parsedUrl.password) {
    throw Error('Credential-bearing URLs are forbidden');
  }
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLoopback)) {
    throw Error(`Unsupported external portal protocol "${parsedUrl.protocol}"`);
  }

  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  if (typeof ledger.candidate !== 'string' || !ledger.candidate.trim() ||
      typeof ledger.email !== 'string' || !ledger.email.trim()) {
    throw Error('Verified candidate identity is required in the pilot ledger');
  }

  const dest = classifyAtsDestination(parsedUrl.toString());
  const requestedAts = normalize(command.ats || command.site || '').toLowerCase();
  const ats = TIER2_ASSISTED_ATS.has(requestedAts)
    ? requestedAts
    : (TIER2_ASSISTED_ATS.has(dest.ats) ? dest.ats : 'company_portal');
  const site = ats;
  const key = buildExternalPortalKey(ats, parsedUrl);
  const sourceKey = command.sourceKey ?? command.source_key ?? null;

  if (isAttemptKeyBlocked(ledger, key) || (sourceKey && isAttemptKeyBlocked(ledger, sourceKey))) {
    throw Error(`External portal application "${sourceKey || key}" was already attempted or is blocked in ledger`);
  }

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
      await page.goto(parsedUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForFunction(
        () => document.readyState !== 'loading' && Boolean(document.body && (
          document.querySelector('form, input, select, textarea, button, a, h1, h2') ||
          (document.body.innerText || '').trim().length > 0
        )),
        null,
        { timeout: 2500 },
      ).catch(() => null);
    }

    // Human gate check (CAPTCHA / Turnstile / OTP / Login) — never bypassed
    const preGate = await pauseForHumanGate(page, {
      site,
      stage: 'pre_fill',
      jobUrl: parsedUrl.toString(),
      requestHandover,
      rateGovernor,
    });

    // If landing on a JD page with 0 visible form fields, click "Apply Now" / "Apply" once before Simplify-first
    const initialFieldCount = await page.locator('input:not([type="hidden"]), textarea, select').count().catch(() => 0);
    if (initialFieldCount === 0) {
      const applyTrigger = page.locator(
        'button, a, [role="button"]',
      ).filter({ hasText: /^\s*(?:apply(?:\s+now|\s+for\s+this\s+job|\s+online)?)\s*$/i }).first();
      const triggerVisible = await applyTrigger.isVisible({ timeout: 800 }).catch(() => false);
      if (triggerVisible) {
        await applyTrigger.click({ noWaitAfter: true, timeout: 3000 }).catch(() => null);
        await page.waitForFunction(
          () => document.querySelectorAll('input:not([type="hidden"]), textarea, select').length > 0 ||
            /sign\s*in|log\s*in|create\s*account/i.test(document.body?.innerText || ''),
          null,
          { timeout: 2500 },
        ).catch(() => null);
      }
    }

    await prepareGenericPortalForm(page);

    await pauseForHumanGate(page, {
      site,
      stage: 'form_ready',
      jobUrl: parsedUrl.toString(),
      requestHandover,
      rateGovernor,
    });

    // If account creation wall still blocks after form prep and no handover resolved it, route to assisted queue
    const wall = await detectAccountCreationWall(page, { site });
    if (wall.detected && wall.ats === 'account_wall') {
      upsertAssistedAtsQueueItems(ledgerPath, [{
        key: sourceKey || key,
        source: command.sourceSite || site,
        ats,
        title: command.expectedTitle || '',
        apply_url: page.url(),
        reason: wall.reason || 'account_creation_wall',
        status: 'manual_apply_recommended',
      }]);
      return {
        status: 'assisted_queue',
        site,
        ats,
        tier: 2,
        autonomous_submit_allowed: false,
        submitted: false,
        key,
        source_key: sourceKey,
        url: page.url(),
        ats_mode: 'draft',
        reason: wall.reason || 'account_creation_wall',
        simplify: toPublicSimplifyReport({ enabled: command.simplifyFirst !== false, status: 'not_detected' }),
        autoapply: { filledCount: 0, residualCount: 0, skippedOptionalCount: 0, unknownQuestions: [] },
        filled_fields: [],
        skipped_optional: [],
        resume_upload: null,
      };
    }

    if (command.expectedTitle) {
      await assertPageJobSuitability(page, {
        site,
        expectedTitle: command.expectedTitle,
        ledger,
        command,
      });
    }

    // Prepare JD-tailored resume PDF for assisted review (Tier-2 never auto-uploads before user review)
    const baseResume = command?.resumePath ? (() => { try { return reviewedResume(command); } catch { return null; } })() : null;
    const { tailored_resume: tailoredResumeMeta } = await prepareTailoredResumeForJob({
      page,
      site,
      jobKey: sourceKey || key,
      jobTitle: command.expectedTitle || '',
      ledgerPath,
      ledger,
      command,
      baseResume,
    });

    // Dry-run preflight
    if (command.execute !== true) {
      const [fields, simplifyCheck] = await Promise.all([
        extractAtsFormFields(page, { formSelector: ['form', 'main', 'body'] }),
        command.simplifyFirst === false
          ? Promise.resolve({ detected: false, ready: false, location: null })
          : detectSimplifyCopilot(page),
      ]);
      const fileCount = await page.locator('input[type="file"]').count().catch(() => 0);
      return {
        status: 'ready',
        site,
        ats,
        tier: 2,
        autonomous_submit_allowed: false,
        submitted: false,
        key,
        source_key: sourceKey,
        url: page.url(),
        ats_mode: 'draft',
        fields_detected: fields.length,
        resume_input_detected: fileCount > 0,
        pre_gate_triggered: preGate.triggered,
        simplify_detected: simplifyCheck.detected,
        simplify_ready: simplifyCheck.ready,
        simplify: toPublicSimplifyReport({
          enabled: command.simplifyFirst !== false,
          detected: simplifyCheck.detected,
          triggered: false,
          settled: false,
          status: command.simplifyFirst === false ? 'disabled' : (simplifyCheck.detected ? 'detected_preflight' : 'not_detected'),
          location: simplifyCheck.location,
          totalFields: fields.length,
          remainingCount: fields.length,
        }),
        autoapply: {
          filledCount: 0,
          residualCount: fields.length,
          skippedOptionalCount: 0,
          unknownQuestions: [],
        },
      };
    }

    // Execute assisted pre-fill: Simplify Copilot First -> AutoApply Residual (NEVER submits!)
    const fillResult = await fillAtsFieldsSimplifyFirst({
      page,
      site,
      ledger,
      ledgerPath,
      atsFacts,
      openRouterRegistry,
      command,
      requestHandover,
      formSelector: ['form', 'main', 'body'],
      stage: 'external_portal_prefill',
      allowUnresolvedInAssisted: true,
    });

    const {
      simplifyPass,
      simplifyReport,
      autoapplyReport,
      filledSummary,
      filledRecords,
      skippedOptional,
      unresolvedRequired,
    } = fillResult;

    const extensionOverlayDetected = Boolean(simplifyPass.detected || await detectExtensionOverlay(page));
    await verifyAndRepairFilledFields(page, filledRecords);

    // Record assisted queue entry for human review (strictly PII-free)
    upsertAssistedAtsQueueItems(ledgerPath, [{
      key: sourceKey || key,
      source: command.sourceSite || site,
      ats,
      title: command.expectedTitle || '',
      apply_url: page.url(),
      reason: unresolvedRequired.length > 0
        ? `prefilled_with_${unresolvedRequired.length}_remaining_required`
        : 'prefilled_ready_for_human_review',
      status: 'manual_apply_recommended',
    }]);

    const totalFieldsCount = Number(simplifyReport?.totalFields ?? 0);
    const skipHandoverWait = command.nonBlockingAssisted === true || totalFieldsCount === 0;

    // Pause for human review in Chrome — NEVER click Submit autonomously on Tier-2 / generic portals!
    if (!skipHandoverWait && typeof requestHandover === 'function') {
      const review = await requestHandover({
        kind: 'review_before_submit',
        site,
        ats,
        tier: 2,
        autonomousSubmitAllowed: false,
        stage: 'review_before_submit',
        jobUrl: parsedUrl.toString(),
        observedUrl: page.url(),
        expectedTitle: command.expectedTitle || '',
        filledFields: filledSummary,
        skippedOptional,
        unresolvedRequired,
        extensionOverlayDetected,
        simplify: simplifyReport,
        autoapply: autoapplyReport,
        tailoredResume: tailoredResumeMeta,
        reason: 'External company portal pre-filled (draft/assisted-only); manual review & submission required.',
        instructions: 'Review the pre-filled form in Chrome, attach resume if needed, and submit manually.',
      });
      if (review?.abort === true || review?.action === 'abort') {
        return {
          status: 'draft_aborted',
          site,
          ats,
          tier: 2,
          autonomous_submit_allowed: false,
          submitted: false,
          key,
          source_key: sourceKey,
          url: page.url(),
          ats_mode: 'draft',
          extension_overlay_detected: extensionOverlayDetected,
          simplify: simplifyReport,
          autoapply: autoapplyReport,
          filled_fields: filledSummary,
          skipped_optional: skippedOptional,
          unresolved_required: unresolvedRequired,
          resume_upload: null,
          tailored_resume: tailoredResumeMeta,
        };
      }
    }

    return {
      status: 'draft_ready_for_review',
      site,
      ats,
      tier: 2,
      autonomous_submit_allowed: false,
      submitted: false,
      key,
      source_key: sourceKey,
      url: page.url(),
      ats_mode: 'draft',
      extension_overlay_detected: extensionOverlayDetected,
      simplify: simplifyReport,
      autoapply: autoapplyReport,
      filled_fields: filledSummary,
      skipped_optional: skippedOptional,
      unresolved_required: unresolvedRequired,
      resume_upload: null,
    };
  } finally {
    if (typeof detachTelemetry === 'function') detachTelemetry();
    if (detachTracker) await detachTracker();
    if (ownsPage) await page.close().catch(() => null);
  }
}

export async function defaultConfirmSubmission(page, { submitHttpStatus = null, waitMs = 6000 } = {}) {
  const readSnapshot = async () => page.evaluate(() => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const errorEls = [...document.querySelectorAll(
      '[role="alert"], .error, .field-error, .form-error, .invalid-feedback, [aria-invalid="true"]',
    )].filter(isVisible);
    const errorTexts = errorEls
      .map(el => norm(el.innerText || el.getAttribute('aria-errormessage') || ''))
      .filter(Boolean);
    const hasInvalidInput = [...document.querySelectorAll('input[aria-invalid="true"], select[aria-invalid="true"], textarea[aria-invalid="true"]')]
      .some(isVisible);
    return {
      url: location.href,
      pathname: location.pathname || '/',
      text: norm(document.body?.innerText || '').slice(0, 6000),
      validationError: errorTexts[0] || (hasInvalidInput ? 'invalid_form_field' : null),
    };
  }).catch(() => ({ url: page.url(), pathname: '', text: '', validationError: null }));

  if (submitHttpStatus !== null && submitHttpStatus >= 400) {
    const snapshot = await readSnapshot();
    return {
      confirmed: false,
      text_confirmed: false,
      url_confirmed: false,
      http_status: submitHttpStatus,
      rejected_reason: `http_status_${submitHttpStatus}`,
      observed_url: snapshot.url,
    };
  }

  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  const evaluateOutcome = snapshot => {
    if (snapshot.validationError) {
      return {
        confirmed: false,
        text_confirmed: false,
        url_confirmed: false,
        http_status: submitHttpStatus,
        rejected_reason: 'form_validation_error',
        validation_error: snapshot.validationError,
        observed_url: snapshot.url,
      };
    }
    const textConfirmed = /\b(?:(?:thank\s+you|thanks?)\s+for\s+applying|application\s+(?:(?:has\s+been|was)\s+)?(?:successfully\s+)?(?:submitted|received)|we(?:'ve|\s+have)\s+received\s+your\s+application|successfully\s+submitted|successfully\s+applied)\b/i.test(snapshot.text);
    const urlConfirmed = /\/(?:confirmation|thanks|thank-you|submitted)\b/i.test(snapshot.pathname);
    if (textConfirmed || urlConfirmed) {
      return {
        confirmed: true,
        text_confirmed: textConfirmed,
        url_confirmed: urlConfirmed,
        http_status: submitHttpStatus,
        observed_url: snapshot.url,
      };
    }
    return null;
  };

  let snapshot = await readSnapshot();
  const immediate = evaluateOutcome(snapshot);
  if (immediate) return immediate;

  const remaining = deadline - Date.now();
  if (remaining > 0) {
    // Mutation-driven wait wakes in <1ms as soon as confirmation text, URL, or validation error renders
    await page.waitForFunction(() => {
      const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
      const isVisible = el => {
        if (!el) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      if (/\/(?:confirmation|thanks|thank-you|submitted)\b/i.test(location.pathname || '/')) return true;
      const text = norm(document.body?.innerText || '').slice(0, 6000);
      if (/\b(?:(?:thank\s+you|thanks?)\s+for\s+applying|application\s+(?:(?:has\s+been|was)\s+)?(?:successfully\s+)?(?:submitted|received)|we(?:'ve|\s+have)\s+received\s+your\s+application|successfully\s+submitted|successfully\s+applied)\b/i.test(text)) return true;
      const errEls = document.querySelectorAll('[role="alert"], .error, .field-error, .form-error, .invalid-feedback, [aria-invalid="true"]');
      for (const el of errEls) {
        if (isVisible(el)) return true;
      }
      return false;
    }, null, { timeout: remaining }).catch(() => null);
    snapshot = await readSnapshot();
    const afterWait = evaluateOutcome(snapshot);
    if (afterWait) return afterWait;
  }

  return {
    confirmed: false,
    text_confirmed: false,
    url_confirmed: false,
    http_status: submitHttpStatus,
    observed_url: snapshot.url,
  };
}
