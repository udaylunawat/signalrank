import { basename } from 'node:path';
import {
  findSavedFormAnswer,
  matchOptionValue,
  resolveExtendedDeterministicFact,
  resolveExtendedOptionSelection,
} from '../form_answers.mjs';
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
import { classifyAtsDestination } from './hiringcafe.mjs';
import { resolveDeterministicFact, resolveOptionSelection } from './naukri.mjs';
import { runCooperativeSimplifyAutofill, shouldPreserveSimplifyValue } from './_simplify_bridge.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  normalize,
  detectHumanGate,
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
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    const count = await loc.count().catch(() => 0);
    if (count > 0) {
      if (!visible || await loc.isVisible().catch(() => false)) {
        return loc;
      }
    }
  }
  return page.locator(selectors[0] || 'body').first();
}

export async function resolveAtsDeterministicField(field, atsFacts) {
  const label = normalize(field.label).toLowerCase();
  const nameAttr = normalize(field.nameAttr).toLowerCase();
  const idAttr = normalize(field.idAttr).toLowerCase();
  const combined = `${label} ${nameAttr} ${idAttr}`;
  const isOptionControl = ['select', 'combobox', 'radio', 'toggle', 'checkbox'].includes(field.type);

  // Core ATS identity fields (explicitly deterministic)
  if (/\bfirst\s*name\b|\bfirst_name\b|\bgiven\s*name\b/i.test(combined) && atsFacts.first_name) {
    return { value: atsFacts.first_name, source: 'deterministic_ats:first_name' };
  }
  if (/\blast\s*name\b|\blast_name\b|\bsurname\b|\bfamily\s*name\b/i.test(combined) && atsFacts.last_name) {
    return { value: atsFacts.last_name, source: 'deterministic_ats:last_name' };
  }
  if ((/^(?:full\s*(?:legal\s*)?|legal\s*)?name\b/.test(label) || /(?:^|\b)(?:full_name|candidate_name|applicant_name)(?:\b|$)/i.test(nameAttr) || nameAttr === 'name') &&
      !/company|employer|school|university|college|org/i.test(combined) &&
      atsFacts.full_name) {
    return { value: atsFacts.full_name, source: 'deterministic_ats:full_name' };
  }
  if ((field.inputType === 'email' || /\b(?:e-?mail|email\s*address)\b/i.test(combined)) && atsFacts.email) {
    return { value: atsFacts.email, source: 'deterministic_ats:email' };
  }
  if (!isOptionControl && (field.inputType === 'tel' || /\b(?:phone|mobile|telephone)\b/i.test(combined)) && atsFacts.phone) {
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
  if (/\b(?:sponsor(?:ship)?|visa\s*sponsor(?:ship)?|require\s*.*sponsor)\b/i.test(label) && atsFacts.requires_sponsorship) {
    if (isOptionControl) {
      const opt = matchBestOption(field.options, atsFacts.requires_sponsorship);
      if (opt) return { value: opt, source: 'deterministic_ats:requires_sponsorship' };
    } else {
      return { value: atsFacts.requires_sponsorship, source: 'deterministic_ats:requires_sponsorship' };
    }
  }
  if (/\b(?:authorized\s+to\s+work|work\s+authorization|legally\s+authorized|eligible\s+to\s+work)\b/i.test(label) && atsFacts.work_authorization) {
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
  if (/\b(?:are\s+you\s+(?:currently\s+)?(?:located|based)\s+in|do\s+you\s+(?:currently\s+)?live\s+in)\b/i.test(label) &&
      atsFacts.city) {
    const cityToken = String(atsFacts.city).trim().toLowerCase();
    const cityAliases = new Set(cityToken ? [cityToken] : []);
    if (cityAliases.has('bengaluru') || cityAliases.has('bangalore')) {
      cityAliases.add('bengaluru');
      cityAliases.add('bangalore');
    }
    const compoundAndRe = /\band\b.*\b(?:willing|able|open|comfortable|relocat|on-?site|onsite|in-?office|in-?person|hybrid|commut|work\s+from)\b/i;
    const compoundAndOrRe = /\b(?:and|or)\b.*\b(?:willing|able|open|comfortable|relocat|on-?site|onsite|in-?office|in-?person|hybrid|commut|work\s+from)\b/i;
    const matchesCandidateCity = [...cityAliases].some(c => {
      const escaped = c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`, 'i').test(label);
    });
    if (matchesCandidateCity) {
      if (!compoundAndRe.test(label)) {
        if (isOptionControl) {
          const opt = matchYesNoOption(field.options, 'Yes');
          if (opt) return { value: opt, source: 'deterministic_ats:city_match' };
        } else {
          return { value: 'Yes', source: 'deterministic_ats:city_match' };
        }
      }
    } else if (!compoundAndOrRe.test(label) &&
        /\b(?:bengaluru|bangalore|mumbai|delhi|hyderabad|chennai|kolkata|noida|gurugram|gurgaon|pune|ahmedabad|jaipur|kochi|chandigarh|indore|new\s+york|san\s+francisco|london|singapore|dubai)\b/i.test(label)) {
      if (isOptionControl) {
        const opt = matchYesNoOption(field.options, 'No');
        if (opt) return { value: opt, source: 'deterministic_ats:city_mismatch' };
      } else {
        return { value: 'No', source: 'deterministic_ats:city_mismatch' };
      }
    }
  }
  if (/\b(?:on\s+a\s+notice\s+period|serving\s+(?:a\s+)?notice(?:\s+period)?|currently\s+on\s+notice)\b/i.test(label)) {
    const hasNoticeDays = atsFacts.notice_days != null && Number.isFinite(Number(atsFacts.notice_days));
    if (hasNoticeDays || atsFacts.last_working_day || atsFacts.notice_end_date) {
      const isOnNotice = (hasNoticeDays && Number(atsFacts.notice_days) > 0) ||
        Boolean(atsFacts.last_working_day || atsFacts.notice_end_date);
      const ans = isOnNotice ? 'Yes' : 'No';
      if (isOptionControl) {
        const opt = matchYesNoOption(field.options, ans);
        if (opt) return { value: opt, source: 'deterministic_ats:notice_period' };
      } else {
        return { value: ans, source: 'deterministic_ats:notice_period' };
      }
    }
  }
  if (!isOptionControl &&
      /\b(?:if\s+not\s+referred|if\s+none|if\s+not\s+applicable)\b.*\b(?:put|enter|write|type)\s+["']?n\/?a["']?/i.test(label) &&
      !atsFacts.referrer_name) {
    return { value: 'N/A', source: 'deterministic_ats:no_referrer_na' };
  }
  if (/\b(?:location|current\s*city|city\s*of\s*residence|where\s*are\s*you\s*based)\b/i.test(label) &&
      !/relocat/i.test(label) && atsFacts.city) {
    if (isOptionControl) {
      const opt = matchBestOption(field.options, atsFacts.city);
      if (opt) return { value: opt, source: 'deterministic_ats:city' };
      if (field.type === 'combobox' && !field.options?.length) {
        return { value: atsFacts.city, source: 'deterministic_ats:city' };
      }
    } else {
      return { value: atsFacts.city, source: 'deterministic_ats:city' };
    }
  }
  if ((/\b(?:how\s+did\s+you\s+(?:hear|learn|find\s+out)|where\s+did\s+you\s+hear|referral\s*source|application\s*source|job\s*source)\b/i.test(label) || /^source\b/i.test(label)) &&
      !/open\s*source|code|data|fund|income|name|email|referr(?:er|ed\s+by)/i.test(label)) {
    const preferredSources = ['HiringCafe', 'Job Board', 'Online Job Board', 'Website', 'Other'];
    if (isOptionControl) {
      for (const candidateOpt of preferredSources) {
        const opt = matchBestOption(field.options, candidateOpt);
        if (opt) return { value: opt, source: 'deterministic_ats:source' };
      }
    } else {
      return { value: 'HiringCafe', source: 'deterministic_ats:source' };
    }
  }
  if (!isOptionControl &&
      /\b(?:current|last|present)\b.*\b(?:compensation|ctc|salary|pay)\b/i.test(label) &&
      !/expected|expectation/i.test(label) &&
      atsFacts.current_ctc_lpa != null && String(atsFacts.current_ctc_lpa).trim() !== '') {
    const val = field.inputType === 'number'
      ? String(atsFacts.current_ctc_lpa).trim()
      : `${String(atsFacts.current_ctc_lpa).trim()} LPA`;
    return { value: val, source: 'deterministic_ats:current_ctc_lpa' };
  }
  if (!isOptionControl &&
      (/\b(?:expected|expectation|desired|target)\b.*\b(?:compensation|ctc|salary|pay)\b|\bcompensation\s+expectations?\b/i.test(label)) &&
      atsFacts.expected_ctc_lpa != null && String(atsFacts.expected_ctc_lpa).trim() !== '') {
    const val = field.inputType === 'number'
      ? String(atsFacts.expected_ctc_lpa).trim()
      : `${String(atsFacts.expected_ctc_lpa).trim()} LPA`;
    return { value: val, source: 'deterministic_ats:expected_ctc_lpa' };
  }
  if (/\bcountry(?:\s*\/\s*region)?\b/i.test(label) &&
      !/\b(?:code|citizen|birth|visa|authori[sz]|passport|tax|sponsor|legal|permit|eligib|relocat|previous|former)/i.test(label)) {
    const indianCities = /\b(pune|mumbai|bengaluru|bangalore|hyderabad|chennai|delhi|noida|gurugram|kolkata)\b/i;
    const countryVal = atsFacts.country
      || ((indianCities.test(String(atsFacts.city || '')) || String(atsFacts.phone || '').trim().startsWith('+91')) ? 'India' : null);
    if (countryVal) {
      if (isOptionControl) {
        const opt = matchBestOption(field.options, countryVal);
        if (opt) return { value: opt, source: 'deterministic_ats:country' };
      } else {
        return { value: countryVal, source: 'deterministic_ats:country' };
      }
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

    const isControlVisible = el => {
      if (isVisible(el)) return true;
      const t = el?.tagName?.toLowerCase() === 'input' ? (el.type || '').toLowerCase() : '';
      if (t === 'radio' || t === 'checkbox') {
        const wrapper = el.closest(
          'label, .ashby-application-form-input-radio-group-option, [class*="radio-group-option" i], [class*="radioOption" i], [class*="checkbox" i]',
        );
        return Boolean(wrapper && isVisible(wrapper));
      }
      return false;
    };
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
      const isGenericPlaceholder = s => /^(?:type your response|select\.{0,3}|choose\.{0,3}|--)$/i.test(s);
      if (ariaLabel && !isGenericPlaceholder(ariaLabel)) return ariaLabel;
      const findLabelIn = c => {
        if (!c) return '';
        const primary = [...c.querySelectorAll(
          '.application-label, .ashby-application-form-question-title, legend, label, [class*="question-title" i]',
        )].find(node => !node.closest('select'));
        if (primary && norm(primary.innerText)) return norm(primary.innerText);
        const secondary = [...c.querySelectorAll('.text, [class*="label" i]')].find(node => !node.closest('select'));
        return secondary ? norm(secondary.innerText) : '';
      };
      const nearestContainer = el.closest(
        '.ashby-application-form-field-entry, .application-question, li.application-question, [class*="application-question" i], .field, .form-group, fieldset, [class*="field" i], [class*="question" i]',
      );
      const nearestLbl = findLabelIn(nearestContainer);
      if (nearestLbl) return nearestLbl;
      const enclosingQuestion = el.closest(
        '.application-question, li.application-question, [class*="application-question" i], [class*="question" i]',
      );
      if (enclosingQuestion && enclosingQuestion !== nearestContainer) {
        const encLbl = findLabelIn(enclosingQuestion);
        if (encLbl) return encLbl;
      }
      return norm(el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '');
    };

    const isRequiredFor = (el, rawLabel) => {
      if (el.required || el.getAttribute('aria-required') === 'true') return true;
      if (/[*✱]\s*$/.test(rawLabel) || /\(required\)/i.test(rawLabel)) return true;
      const container = el.closest('.ashby-application-form-field-entry, .application-question, [class*="application-question" i], .field, fieldset');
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
        fields.push({
          fieldId,
          type: 'toggle',
          inputType: 'toggle',
          label: rawLabel.replace(/\s*[*✱]\s*$/, '').trim(),
          rawLabel,
          required: isRequiredFor(container, rawLabel),
          nameAttr: container.getAttribute('data-name') || '',
          idAttr: container.id || '',
          options: optionLabels,
          currentValue: '',
        });
      }
    }

    // 2. React-Select / custom comboboxes
    const comboboxes = [...root.querySelectorAll('[role="combobox"], input.select__input, .select__control input, button[aria-haspopup="listbox"], [data-automation-id="selectWidget"], [data-automation-id="multiSelectContainer"]')];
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
      fields.push({
        fieldId,
        type: 'combobox',
        inputType: 'combobox',
        label: rawLabel.replace(/\s*[*✱]\s*$/, '').trim(),
        rawLabel,
        required: isRequiredFor(cb, rawLabel),
        nameAttr: cb.getAttribute('name') || '',
        idAttr: cb.id || '',
        options: inlineOptions,
        currentValue: norm(cb.value || ''),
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
      if (!isControlVisible(el)) continue;

      if (inputType === 'radio') {
        const groupName = el.name || `anon_${seq}`;
        if (seenRadioNames.has(groupName)) continue;
        seenRadioNames.add(groupName);
        const radios = [...root.querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name)}"]`)].filter(isControlVisible);
        if (radios.length === 0) continue;
        const container = el.closest('fieldset, .application-question, .field, .ashby-application-form-field-entry, .form-group') || el.parentElement;
        const heading = container?.querySelector('.ashby-application-form-question-title, label[class*="question-title" i], legend, .application-label, h3, h4, p, label');
        const rawLabel = norm(heading?.innerText || el.name || '');
        const fieldId = `f_${++seq}`;
        const options = [];
        for (const r of radios) {
          r.setAttribute('data-autoapply-field', fieldId);
          const optLabel = norm(
            (r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)?.innerText) ||
            r.closest('label')?.innerText ||
            r.closest('.ashby-application-form-input-radio-group-option, [class*="radio-group-option" i], [class*="radioOption" i]')?.innerText ||
            r.parentElement?.querySelector('label')?.innerText ||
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
          label: rawLabel.replace(/\s*[*✱]\s*$/, '').trim(),
          rawLabel,
          required: radios.some(r => isRequiredFor(r, rawLabel)),
          nameAttr: el.name || '',
          idAttr: el.id || '',
          options,
          currentValue: checked ? norm(checked.getAttribute('data-autoapply-option') || checked.value) : '',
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
        const selectedLabel = selected && selected.value ? norm(selected.textContent) : '';
        fields.push({
          fieldId,
          type: 'select',
          inputType: 'select',
          label: rawLabel.replace(/\s*[*✱]\s*$/, '').trim(),
          rawLabel,
          required: isRequiredFor(el, rawLabel),
          nameAttr: el.name || '',
          idAttr: el.id || '',
          options,
          currentValue: selectedLabel,
        });
        continue;
      }

      if (inputType === 'checkbox') {
        fields.push({
          fieldId,
          type: 'checkbox',
          inputType: 'checkbox',
          label: rawLabel.replace(/\s*[*✱]\s*$/, '').trim(),
          rawLabel,
          required: isRequiredFor(el, rawLabel),
          nameAttr: el.name || '',
          idAttr: el.id || '',
          options: ['Yes', 'No'],
          currentValue: el.checked ? 'Yes' : '',
        });
        continue;
      }

      const isLocationAutocomplete = tag === 'input' && inputType === 'text' && Boolean(
        el.classList?.contains('location-input') ||
        el.getAttribute('data-qa') === 'location-input' ||
        el.closest('.application-field, .field, .form-group')?.querySelector('.dropdown-results'),
      );
      fields.push({
        fieldId,
        type: tag === 'textarea' ? 'textarea' : 'text',
        inputType,
        isLocationAutocomplete,
        label: rawLabel.replace(/\s*[*✱]\s*$/, '').trim(),
        rawLabel,
        required: isRequiredFor(el, rawLabel),
        nameAttr: el.name || '',
        idAttr: el.id || '',
        options: [],
        currentValue: norm(el.value || ''),
      });
    }

    return fields;
  }, { selectors: rootSelectors });
}

async function openComboboxAndReadOptions(page, locator) {
  await locator.click({ force: true });
  await page.locator('[role="option"], .select__option, [class*="select__option"]').first().waitFor({ state: 'visible', timeout: 600 }).catch(() => null);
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

async function fillSingleAtsField(page, field, value) {
  const locator = page.locator(`[data-autoapply-field="${field.fieldId}"]`);
  const valStr = normalize(value);

  if (field.type === 'text' || field.type === 'textarea') {
    const fillVal = (field.type === 'text' && field.inputType === 'number')
      ? (valStr.replace(/(?<=\d),(?=\d)/g, '').match(/-?\d+(?:\.\d+)?/)?.[0] ?? valStr)
      : valStr;
    if (field.type === 'text' && field.isLocationAutocomplete) {
      const inp = locator.first();
      await inp.click();
      await inp.fill('');
      await inp.pressSequentially(fillVal, { delay: 30 });
      const primarySuggestionSel = '.dropdown-results [class*="dropdown-location" i], .dropdown-container [role="option"], .dropdown-results li';
      const fallbackSuggestionSel = '.dropdown-results div:not(:has(div))';
      await page.locator(`${primarySuggestionSel}, ${fallbackSuggestionSel}`).locator('visible=true').first().waitFor({ state: 'visible', timeout: 2500 }).catch(() => null);
      let activeSuggestionSel = primarySuggestionSel;
      let visibleItems = await page.locator(primarySuggestionSel).locator('visible=true').allInnerTexts().catch(() => []);
      if (visibleItems.map(t => normalize(t)).filter(Boolean).length === 0) {
        activeSuggestionSel = fallbackSuggestionSel;
        visibleItems = await page.locator(fallbackSuggestionSel).locator('visible=true').allInnerTexts().catch(() => []);
      }
      const cleaned = visibleItems.map(t => normalize(t)).filter(Boolean);
      if (cleaned.length > 0) {
        const lowerVal = fillVal.toLowerCase();
        const chosenText = cleaned.find(t => t.toLowerCase().includes(lowerVal) && /\bindia\b/i.test(t)) ||
          cleaned.find(t => t.toLowerCase().includes(lowerVal)) ||
          cleaned[0];
        const chosenRe = new RegExp(`^\\s*${chosenText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
        const chosenLoc = page.locator(activeSuggestionSel).locator('visible=true').filter({ hasText: chosenRe }).first();
        if (await chosenLoc.isVisible().catch(() => false)) {
          await chosenLoc.click();
          await page.waitForTimeout(50);
          const readback = normalize(await inp.inputValue());
          if (!readback) throw Error(`ATS location autocomplete readback empty on "${field.label}"`);
          return readback;
        }
      }
      const readback = normalize(await inp.inputValue());
      if (readback !== fillVal) {
        throw Error(`ATS field readback mismatch on "${field.label}"`);
      }
      return readback;
    }
    await locator.first().fill(fillVal);
    const readback = normalize(await locator.first().inputValue());
    if (readback !== fillVal) {
      throw Error(`ATS field readback mismatch on "${field.label}"`);
    }
    return readback;
  }

  if (field.type === 'select') {
    const match = matchBestOption(field.options, valStr) || valStr;
    await locator.first().selectOption({ label: match });
    const selected = normalize(await locator.first().locator('option:checked').innerText());
    if (selected.toLowerCase() !== match.toLowerCase()) {
      throw Error(`ATS select readback mismatch on "${field.label}"`);
    }
    return selected;
  }

  if (field.type === 'combobox') {
    const optionSel = '[role="option"], .select__option, [class*="select__option"]';
    const options = field.options.length > 0 ? field.options : await openComboboxAndReadOptions(page, locator.first());
    const match = matchBestOption(options, valStr) || valStr;
    // Ensure menu is open, then click exact-matching option (never substring match)
    const exactRe = new RegExp(`^\\s*${match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
    const optLoc = page.locator(optionSel).filter({ hasText: exactRe }).first();
    if (!await optLoc.isVisible().catch(() => false)) {
      await locator.first().click({ force: true });
      await page.locator(optionSel).first().waitFor({ state: 'visible', timeout: 600 }).catch(() => null);
    }
    if (await optLoc.isVisible().catch(() => false)) {
      await optLoc.click();
      return match;
    }
    await locator.first().click({ force: true });
    await locator.first().fill('');
    await locator.first().pressSequentially(valStr, { delay: 35 });
    await page.locator(optionSel).locator('visible=true').first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => null);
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
      const lowerVal = valStr.toLowerCase();
      const chosenText = matchBestOption(visibleOpts, valStr) ||
        visibleOpts.find(t => t.toLowerCase().startsWith(lowerVal)) ||
        visibleOpts.find(t => t.toLowerCase().includes(lowerVal)) ||
        null;
      if (chosenText) {
        const chosenRe = new RegExp(`^\\s*${chosenText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
        const chosenLoc = page.locator(optionSel).locator('visible=true').filter({ hasText: chosenRe }).first();
        if (await chosenLoc.isVisible().catch(() => false)) {
          await chosenLoc.click();
          await page.waitForTimeout(50);
          return chosenText;
        }
      }
    }
    await page.keyboard.press('Enter');
    return match;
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
    await chosen.check({ force: true }).catch(() => null);
    if (!await chosen.isChecked()) {
      await chosen.evaluate(el => {
        const explicitLabel = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
        const wrappedLabel = el.closest('label');
        const wrapper = el.closest('.ashby-application-form-input-radio-group-option, [class*="radio-group-option" i], [class*="radioOption" i]');
        const innerLabel = wrapper?.querySelector('label') || null;
        const target = explicitLabel || wrappedLabel || innerLabel || wrapper;
        if (target) target.click();
      }).catch(() => null);
    }
    if (!await chosen.isChecked()) {
      await chosen.evaluate(el => {
        const wrapper = el.closest('.ashby-application-form-input-radio-group-option, [class*="radio-group-option" i], [class*="radioOption" i]');
        if (wrapper) wrapper.click();
        if (!el.checked) el.click();
      }).catch(() => null);
    }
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

async function batchReadBackMatches(page, records) {
  if (records.length === 0) return [];
  const payload = records.map(({ field, expectedValue }) => ({
    fieldId: field.fieldId,
    type: field.type,
    expectedValue: normalize(expectedValue),
  }));
  return page.evaluate(items => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    return items.map(item => {
      const els = [...document.querySelectorAll(`[data-autoapply-field="${CSS.escape(item.fieldId)}"]`)];
      if (els.length === 0) return false;
      if (item.type === 'text' || item.type === 'textarea') {
        return norm(els[0].value) === item.expectedValue;
      }
      if (item.type === 'select') {
        const opt = els[0].selectedOptions?.[0] || els[0].querySelector('option:checked');
        return norm(opt?.textContent || '').toLowerCase() === item.expectedValue.toLowerCase();
      }
      if (item.type === 'combobox') {
        const container = els[0].closest('.select__control, [class*="select__control" i], [class*="select-container" i], [class*="combobox" i]') || els[0].parentElement;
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
              return false;
            }
          }
          rawActual = els[0].tagName === 'BUTTON' ? norm(els[0].textContent || '') : norm(els[0].value || '');
        }
        if (!rawActual || /^(?:select(?:\.{3})?|choose|--)$/i.test(rawActual)) return false;
        const actualLower = rawActual.toLowerCase();
        const expectedLower = item.expectedValue.toLowerCase();
        return actualLower === expectedLower || actualLower.includes(expectedLower) || expectedLower.includes(actualLower);
      }
      if (item.type === 'radio') {
        const target = item.expectedValue.toLowerCase();
        const match = els.find(r => norm(r.getAttribute('data-autoapply-option')).toLowerCase() === target);
        return match ? Boolean(match.checked) : false;
      }
      if (item.type === 'checkbox') {
        const shouldCheck = /^(?:yes|true|agree|accept|checked|1)$/i.test(item.expectedValue);
        return Boolean(els[0].checked) === shouldCheck;
      }
      return true;
    });
  }, payload);
}

export async function verifyAndRepairFilledFields(page, filledRecords) {
  const integrityRecords = filledRecords.filter(({ field }) => READBACK_INTEGRITY_TYPES.has(field?.type));
  if (integrityRecords.length === 0) return;

  const initialMatches = await batchReadBackMatches(page, integrityRecords);
  const failedRecords = integrityRecords.filter((_, idx) => !initialMatches[idx]);
  if (failedRecords.length === 0) return;

  // Extension or DOM-race overwrote field(s) mid-fill: re-apply once, let DOM settle via rAF, and re-verify in one batch.
  for (const { field, expectedValue } of failedRecords) {
    await fillSingleAtsField(page, field, expectedValue);
  }
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => null);

  const reverifiedMatches = await batchReadBackMatches(page, failedRecords);
  const firstStillFailingIdx = reverifiedMatches.findIndex(ok => !ok);
  if (firstStillFailingIdx !== -1) {
    const failedField = failedRecords[firstStillFailingIdx].field;
    throw Error(`ATS pre-submit readback integrity failed on "${failedField.label}" (possible extension DOM race)`);
  }
}

async function uploadIsolatedResume(page, resume, { resumeSelector = ['input[type="file"]'] } = {}) {
  const fileInput = await resolveFirstMatchingLocator(page, resumeSelector);
  await fileInput.waitFor({ state: 'attached', timeout: 15000 });
  const expectedName = basename(resume.path);
  const preUploadDom = await page.evaluate((name) => {
    const isVis = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
    const baseNoExt = name.replace(/\.[^.]+$/, '');
    const isGeneric = /^(?:resume|cv|document|file|upload)$/i.test(baseNoExt);
    const bodyText = (document.body?.innerText || '').toLowerCase();
    const pillSelector = 'button[aria-label*="remove" i], button[aria-label*="delete" i], [data-testid*="remove" i], .uploaded-file, [class*="uploaded-file" i], [class*="file-pill" i]';
    const visiblePills = [...document.querySelectorAll(pillSelector)].filter(isVis).length;
    return {
      hadExactName: bodyText.includes(name.toLowerCase()),
      hadBaseNoExt: !isGeneric && baseNoExt.length >= 4 && bodyText.includes(baseNoExt.toLowerCase()),
      visiblePills,
    };
  }, expectedName).catch(() => ({ hadExactName: false, hadBaseNoExt: false, visiblePills: 0 }));

  await fileInput.setInputFiles(resume.path);

  let readback = null;
  let detachedAfterUpload = false;
  if ((await fileInput.count().catch(() => 0)) === 0) {
    detachedAfterUpload = true;
  } else {
    try {
      readback = await fileInput.evaluate((el) => {
        const file = el.files?.[0];
        return file ? { name: file.name, size: file.size } : null;
      }, undefined, { timeout: 1500 });
    } catch (err) {
      const msg = String(err?.message || err || '');
      if (/timeout|detached|not attached|Execution context was destroyed/i.test(msg)) {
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
    };
  }

  if (detachedAfterUpload || readback === null) {
    const domConfirmed = await page.waitForFunction(
      ({ name, expectedSize, pre, selectorList }) => {
        const isVis = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
        for (const sel of selectorList) {
          try {
            const inp = document.querySelector(sel);
            if (inp && inp.files?.[0]?.name === name && inp.files?.[0]?.size === expectedSize) return true;
          } catch {}
        }
        const baseNoExt = name.replace(/\.[^.]+$/, '');
        const isGeneric = /^(?:resume|cv|document|file|upload)$/i.test(baseNoExt);
        const bodyText = (document.body?.innerText || '').toLowerCase();
        if (!pre.hadExactName && bodyText.includes(name.toLowerCase())) {
          return true;
        }
        if (!isGeneric && baseNoExt.length >= 4 && !pre.hadBaseNoExt && bodyText.includes(baseNoExt.toLowerCase())) {
          return true;
        }
        const pillSelector = 'button[aria-label*="remove" i], button[aria-label*="delete" i], [data-testid*="remove" i], .uploaded-file, [class*="uploaded-file" i], [class*="file-pill" i]';
        const visiblePills = [...document.querySelectorAll(pillSelector)].filter(isVis).length;
        return visiblePills > pre.visiblePills;
      },
      { name: expectedName, expectedSize: resume.buffer.length, pre: preUploadDom, selectorList: Array.isArray(resumeSelector) ? resumeSelector : [resumeSelector] },
      { timeout: 5000, polling: 100 },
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
  const leaveDraftOpen = command.leaveDraftOpen === true;
  if (leaveDraftOpen && atsMode !== 'draft') {
    throw Error('leaveDraftOpen is only valid when atsMode === "draft"');
  }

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

    const startUrl = typeof hooks.prepareUrl === 'function' ? hooks.prepareUrl(command.jobUrl) : command.jobUrl;
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.locator('form, input, textarea, select, [role="combobox"], [data-automation-id], button').first().waitFor({ state: 'attached', timeout: 2500 }).catch(() => null);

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
    let inlineCaptchaPresent = false;
    let preGate = { triggered: false };
    const allowInlineCaptchaDraft = async () => {
      if (!(leaveDraftOpen && atsMode === 'draft')) return false;
      const gate = await detectHumanGate(page, { site });
      if (!gate || gate.kind !== 'captcha') return false;
      const hasOpenForm = await page.evaluate(() => {
        if (/just a moment|attention required|checking your browser/i.test(document.title || '')) {
          return false;
        }
        const isVisible = (el) => {
          const style = window.getComputedStyle(el);
          return el.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const visiblePasswords = Array.from(document.querySelectorAll('input[type="password"]')).some(isVisible);
        if (visiblePasswords) return false;
        const inputs = Array.from(
          document.querySelectorAll('form input:not([type="hidden"]):not([type="password"]):not([type="submit"]):not([type="button"]), form textarea, form select'),
        );
        return inputs.filter(isVisible).length >= 2;
      }).catch(() => false);
      if (!hasOpenForm) return false;
      inlineCaptchaPresent = true;
      return true;
    };

    if (!(await allowInlineCaptchaDraft())) {
      preGate = await pauseForHumanGate(page, {
        site,
        stage: 'pre_fill',
        jobUrl: command.jobUrl,
        requestHandover,
        rateGovernor,
      });
    }

    // 3. Adapter-specific preparation (e.g. click Apply tab on Ashby/Greenhouse or navigate to /apply on Lever)
    if (typeof hooks.prepareForm === 'function') {
      await hooks.prepareForm(page, { command });
    }

    // Re-check account wall & human gate after opening application form/tab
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

    if (!(await allowInlineCaptchaDraft())) {
      await pauseForHumanGate(page, {
        site,
        stage: 'form_ready',
        jobUrl: command.jobUrl,
        requestHandover,
        rateGovernor,
      });
    }

    // 4. Suitability gate (min salary / excluded company / title / contract / experience)
    await assertPageJobSuitability(page, {
      site,
      expectedTitle: command.expectedTitle,
      ledger,
      command,
    });

    // Dry-run preflight stops before modifying any form control or uploading
    if (command.execute !== true) {
      const fields = await extractAtsFormFields(page, { formSelector: hooks.formSelector });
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
        pre_gate_triggered: preGate.triggered,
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

    // 5.5 Cooperative Simplify Copilot autofill (auto/prefer/off) before deterministic gap-filling
    const simplifyMode = command.simplifyMode ?? 'auto';
    const simplifyResult = await runCooperativeSimplifyAutofill(page, {
      mode: simplifyMode,
      ...(command.simplifyQuietWindowMs !== undefined ? { quietWindowMs: command.simplifyQuietWindowMs } : {}),
      ...(command.simplifySettleTimeoutMs !== undefined ? { settleTimeoutMs: command.simplifySettleTimeoutMs } : {}),
    });

    // 6. Extract visible form fields & resolve via 4 tiers
    const fields = await extractAtsFormFields(page, { formSelector: hooks.formSelector });

    // Pre-open any comboboxes with empty inline options so option matching can see them
    for (const field of fields) {
      if (field.type === 'combobox' && field.options.length === 0) {
        const loc = page.locator(`[data-autoapply-field="${field.fieldId}"]`).first();
        field.options = await openComboboxAndReadOptions(page, loc);
        await page.keyboard.press('Escape').catch(() => null);
      }
    }

    const filledSummary = [];
    const filledRecords = [];
    const skippedOptional = [];
    const unresolvedRequired = [];
    const unresolvedForOpenRouter = [];
    const pendingResolutions = new Map();
    const preservedFieldIds = new Set();

    for (const field of fields) {
      // Policy Gate A: Optional / Voluntary EEO fields
      if (isEeoField(field.label)) {
        const declineOpt = field.options.find(opt => DECLINE_OPTION_RE.test(opt));
        if (atsFacts.eeo_default_decline === true && declineOpt) {
          pendingResolutions.set(field.fieldId, { value: declineOpt, source: 'eeo_policy:decline' });
        } else if (!field.required) {
          skippedOptional.push({ label: field.label, reason: 'optional_eeo_untouched' });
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
          skippedOptional.push({ label: field.label, reason: 'optional_consent_untouched' });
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
          recordSavedFormAnswerUse(ledgerPath, savedEssay.id, { alias: field.label });
          pendingResolutions.set(field.fieldId, { value: savedEssay.values[0], source: 'saved_qa:essay' });
        } else if (field.required) {
          pendingResolutions.set(field.fieldId, { needsHandover: true, reason: 'required_essay_prompt' });
        } else {
          skippedOptional.push({ label: field.label, reason: 'optional_essay_skipped' });
        }
        continue;
      }

      // Cooperative Simplify Copilot preservation: keep valid non-conflicting Simplify-filled values
      if (simplifyResult.triggered) {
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
              label: field.label,
              type: field.type,
              source: 'simplify_preserved',
              value_preview: SENSITIVE_FIELD_RE.test(field.label) ? '[redacted]' : currentVal,
            });
            continue;
          }
        }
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
        recordSavedFormAnswerUse(ledgerPath, savedHit.id, { alias: field.label });
        pendingResolutions.set(field.fieldId, { value: savedHit.values[0], source: `saved_qa:${savedHit.matchType}` });
        continue;
      }

      // Tier 2: Deterministic ATS Facts
      const detHit = await resolveAtsDeterministicField(field, atsFacts);
      if (detHit) {
        pendingResolutions.set(field.fieldId, detHit);
        continue;
      }

      unresolvedForOpenRouter.push(field);
    }

    // Tier 3A: Progressive OpenRouter Crystallization (crystallized rules -> warm cache -> grounded LLM)
    const effectiveOpenRouterKey = command.openRouterApiKey ?? command.openRouterKey ?? process.env.OPENROUTER_API_KEY ?? '';
    let crystallizationStats = null;
    if (unresolvedForOpenRouter.length > 0) {
      const crystRes = await resolveFieldsWithProgressiveCrystallization({
        fields: unresolvedForOpenRouter.map((f) => ({ ...f, id: f.fieldId || f.id })),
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
      crystallizationStats = crystRes.stats;
      for (const [fieldId, res] of crystRes.resolved.entries()) {
        const resolvedSource = res.source === 'openrouter_cache' && res.groundedFactKeys?.length === 1
          ? `openrouter_cache:${res.groundedFactKeys[0]}`
          : res.source;
        pendingResolutions.set(fieldId, { value: res.value, source: resolvedSource });
      }
      if (crystRes.resolved.size > 0) {
        unresolvedForOpenRouter.splice(
          0,
          unresolvedForOpenRouter.length,
          ...unresolvedForOpenRouter.filter((f) => !crystRes.resolved.has(f.fieldId)),
        );
      }
    }

    // Tier 3B: Zero-PII OpenRouter Semantic Cache (works offline when cached, or calls OpenRouter if key provided)
    if (unresolvedForOpenRouter.length > 0 && Object.keys(openRouterRegistry).length > 0) {
      const cacheEntries = Array.isArray(ledger.openrouter_fact_map_cache) ? ledger.openrouter_fact_map_cache : [];
      const mapped = await mapUnfamiliar(
        unresolvedForOpenRouter.map(f => ({
          id: f.fieldId,
          label: f.label,
          type: f.type === 'combobox' || f.type === 'toggle' ? 'select' : f.type,
          options: f.options,
        })),
        openRouterRegistry,
        {
          key: effectiveOpenRouterKey,
          fetcher: command.openRouterFetcher,
          modelId: command.openRouterModelId,
          cacheEntries,
          site,
          onCacheHit: (f, hit) => {
            if (hit?.entry?.id) {
              recordOpenRouterMappingHit(ledgerPath, hit.entry.id, { alias: f.label });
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
        for (const field of unresolvedForOpenRouter) {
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

    // Tier 4: Fill resolved fields & handover unresolved required fields
    for (const field of fields) {
      if (preservedFieldIds.has(field.fieldId)) continue;
      if (skippedOptional.some(s => s.label === field.label)) continue;

      let res = pendingResolutions.get(field.fieldId);
      if (!res || res.needsHandover) {
        if (!field.required) {
          skippedOptional.push({ label: field.label, reason: 'optional_unresolved' });
          continue;
        }
        if (typeof requestHandover !== 'function') {
          if (leaveDraftOpen) {
            unresolvedRequired.push({ label: field.label, type: field.type, options: field.options });
            continue;
          }
          throw Error(`Required ATS field could not be resolved: ${field.label}`);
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
          stage: 'ats_form',
          jobUrl: command.jobUrl,
          observedUrl: page.url(),
          questionText: field.label,
          controlType: handoverControlType,
          options: field.options,
          saveAnswer: allowAutoSave,
          reason: res?.reason || 'unknown_required_ats_field',
          instructions: `Provide an answer for required field "${field.label}".`,
        });
        if (reply?.abort) {
          throw Error(`${site} application aborted during field handover: ${reply?.reason || 'user_aborted'}`);
        }
        const provided = Array.isArray(reply?.values) && reply.values.length > 0
          ? reply.values[0]
          : (reply?.value ?? reply?.answer ?? '');
        if (!normalize(provided)) {
          throw Error(`No value provided for required ATS field: ${field.label}`);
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

      const written = await fillSingleAtsField(page, field, res.value);
      filledRecords.push({ field, expectedValue: written });
      filledSummary.push({
        label: field.label,
        type: field.type,
        source: res.source,
        value_preview: SENSITIVE_FIELD_RE.test(field.label) ? '[redacted]' : written,
      });
    }

    // 7. Standard resume upload (after fill for Greenhouse/Ashby; deferred in draft mode until explicit approval)
    if (atsMode !== 'draft' && !resumeUpload) {
      resumeUpload = await uploadIsolatedResume(page, resume, { resumeSelector: hooks.resumeSelector });
      if (typeof hooks.afterResumeUpload === 'function') {
        await hooks.afterResumeUpload(page, { resume });
      }
    }

    // 8. Pre-draft / pre-submit extension overlay detection & readback integrity pass
    let extensionOverlayDetected = simplifyResult?.detected ? true : await detectExtensionOverlay(page);
    await verifyAndRepairFilledFields(page, filledRecords);

    // 9. Draft-before-submit review gate (fail-closed: requires explicit approval)
    if (atsMode === 'draft') {
      if (leaveDraftOpen) {
        resumeUpload = await uploadIsolatedResume(page, resume, { resumeSelector: hooks.resumeSelector });
        if (typeof hooks.afterResumeUpload === 'function') {
          await hooks.afterResumeUpload(page, { resume });
        }
        await verifyAndRepairFilledFields(page, filledRecords);
        const submitBtn = typeof hooks.submitLocator === 'function'
          ? await hooks.submitLocator(page)
          : await resolveFirstMatchingLocator(page, ['button[type="submit"]', 'input[type="submit"]'], { visible: true });
        if (submitBtn) {
          await submitBtn.scrollIntoViewIfNeeded().catch(() => null);
        }
        keepOpen = true;
        return {
          status: unresolvedRequired.length === 0 ? 'draft_ready' : 'draft_needs_input',
          site,
          key: job.key,
          url: page.url(),
          ats_mode: 'draft',
          submitted: false,
          tab_kept_open: true,
          inline_captcha_present: inlineCaptchaPresent,
          extension_overlay_detected: extensionOverlayDetected,
          simplify_detected: Boolean(simplifyResult?.detected || extensionOverlayDetected),
          simplify_assisted: Boolean(simplifyResult?.triggered),
          simplify_filled_count: Number(simplifyResult?.filledFieldCount || 0),
          deterministic_filled_count: filledSummary.length,
          filled_fields: filledSummary,
          unresolved_required: unresolvedRequired,
          skipped_optional: skippedOptional,
          resume_upload: resumeUpload,
          crystallization_stats: crystallizationStats,
        };
      }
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
        filledFields: filledSummary,
        skippedOptional,
        extensionOverlayDetected,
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
          simplify_detected: Boolean(simplifyResult?.detected || extensionOverlayDetected),
          simplify_assisted: Boolean(simplifyResult?.triggered),
          simplify_filled_count: Number(simplifyResult?.filledFieldCount || 0),
          filled_fields: filledSummary,
          skipped_optional: skippedOptional,
          resume_upload: resumeUpload,
          crystallization_stats: crystallizationStats,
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
      const onSubmitResponse = res => {
        if (res.request().method() === 'POST') {
          submitHttpStatus = res.status();
          const hdrs = typeof res.headers === 'function' ? res.headers() : res.headers;
          submitRetryAfter = hdrs?.['retry-after'] ?? hdrs?.['Retry-After'] ?? null;
        }
      };
      page.on('response', onSubmitResponse);
      try {
        const postResponsePromise = page.waitForResponse(
          res => res.request().method() === 'POST',
          { timeout: 300 },
        ).catch(() => null);
        await submitBtn.click();
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
        await postResponsePromise;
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
        simplify_detected: Boolean(simplifyResult?.detected || extensionOverlayDetected),
        simplify_assisted: Boolean(simplifyResult?.triggered),
        simplify_filled_count: Number(simplifyResult?.filledFieldCount || 0),
        resume_upload: resumeUpload,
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
        simplify_detected: Boolean(simplifyResult?.detected || extensionOverlayDetected),
        simplify_assisted: Boolean(simplifyResult?.triggered),
        simplify_filled_count: Number(simplifyResult?.filledFieldCount || 0),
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
        extension_overlay_detected: extensionOverlayDetected,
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
  } finally {
    if (typeof detachTelemetry === 'function') detachTelemetry();
    if (detachTracker) await detachTracker();
    if (ownsPage && !keepOpen) await page.close().catch(() => null);
  }
}

export async function defaultConfirmSubmission(page, { submitHttpStatus = null, waitMs = 3000 } = {}) {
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
      text: norm(document.body?.innerText || '').slice(0, 1500),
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
  let snapshot = await readSnapshot();
  while (true) {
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
    const textConfirmed = /\b(?:thank\s+you\s+for\s+applying|application\s+(?:has\s+been\s+)?(?:submitted|received)|we\s+have\s+received\s+your\s+application|successfully\s+submitted|successfully\s+applied)\b/i.test(snapshot.text);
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
    if (Date.now() >= deadline) {
      return {
        confirmed: false,
        text_confirmed: false,
        url_confirmed: false,
        http_status: submitHttpStatus,
        observed_url: snapshot.url,
      };
    }
    const remainingMs = Math.max(1, deadline - Date.now());
    await page.evaluate(ms => new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        observer?.disconnect();
        clearTimeout(timer);
        resolve();
      };
      const observer = typeof MutationObserver !== 'undefined' && document.body
        ? new MutationObserver(() => done())
        : null;
      if (observer) {
        observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
      }
      const timer = setTimeout(done, Math.min(25, ms));
    }), remainingMs).catch(() => page.waitForTimeout(Math.min(25, remainingMs)));
    snapshot = await readSnapshot();
  }
}
