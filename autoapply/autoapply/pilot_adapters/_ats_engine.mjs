import { basename } from 'node:path';
import {
  findSavedFormAnswer,
  resolveExtendedDeterministicFact,
  resolveExtendedOptionSelection,
} from '../form_answers.mjs';
import { resolveFieldsWithProgressiveCrystallization } from '../crystallizer.mjs';
import * as pilotGuard from '../pilot_guard.mjs';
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
  extractAccessibleFormFields,
  fillChoice,
  fillTextOrNumber,
  fillTypeahead,
  matchBestOption,
  matchYesNoOption,
  normalizeSelectorList,
  openComboboxAndReadOptions,
  uploadFileVerified,
} from '../dom_primitives.mjs';
import { recoverDriftedControl } from '../self_heal.mjs';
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

export { matchBestOption, normalizeSelectorList };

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

export function isExplicitDraftApproval(review) {
  return Boolean(
    review &&
    review.abort !== true &&
    review.resolved !== false &&
    (review.approved === true || ['approve', 'submit'].includes(review.action)),
  );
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
 * Extract structured form controls from the active ATS page via Layer-1 AX/DOM extractor.
 */
export async function extractAtsFormFields(page, { formSelector = ['form', 'main', 'body'] } = {}) {
  return extractAccessibleFormFields(page, { formSelector });
}

export async function fillSingleAtsField(page, field, value) {
  const locator = page.locator(`[data-autoapply-field="${field.fieldId}"]`);
  if (field.type === 'text' || field.type === 'textarea') {
    if (field.type === 'text' && field.isLocationAutocomplete) {
      return fillTypeahead(page, locator, value, {
        label: field.label,
        isLocationAutocomplete: true,
        options: field.options,
      });
    }
    return fillTextOrNumber(page, locator, value, {
      inputType: field.inputType,
      label: field.label,
    });
  }
  if (field.type === 'combobox') {
    return fillTypeahead(page, locator, value, {
      label: field.label,
      options: field.options,
    });
  }
  if (['select', 'radio', 'toggle', 'checkbox'].includes(field.type)) {
    return fillChoice(page, locator, value, {
      type: field.type,
      label: field.label,
      options: field.options,
    });
  }
  throw Error(`Unsupported ATS control type: ${field.type}`);
}

const READBACK_INTEGRITY_TYPES = new Set(['text', 'textarea', 'select', 'combobox', 'radio', 'checkbox', 'toggle']);

async function detectExtensionOverlay(page) {
  return page.evaluate(() => Boolean(
    document.querySelector('[id*="simplify" i], [class*="simplify" i], [data-simplify]'),
  )).catch(() => false);
}

async function readCurrentFieldValues(page, records) {
  if (records.length === 0) return [];
  const payload = records.map(({ field }) => ({ fieldId: field.fieldId, type: field.type }));
  return page.evaluate((items) => {
    const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    return items.map((item) => {
      const els = [...document.querySelectorAll(`[data-autoapply-field="${CSS.escape(item.fieldId)}"]`)];
      if (els.length === 0) return { found: false, value: '', invalid: false, statefulToggle: false };
      const invalid = els.some((el) => el.getAttribute('aria-invalid') === 'true');
      if (item.type === 'text' || item.type === 'textarea') {
        return { found: true, value: norm(els[0].value), invalid };
      }
      if (item.type === 'select') {
        const opt = els[0].selectedOptions?.[0] || els[0].querySelector('option:checked');
        return { found: true, value: norm(opt?.textContent || ''), invalid };
      }
      if (item.type === 'combobox') {
        const container = els[0].closest('.select__control, [class*="select__control" i], [class*="select-container" i], [class*="combobox" i]') || els[0].parentElement;
        const singleVal = norm(container?.querySelector('.select__single-value, [class*="single-value" i], [class*="singleValue" i]')?.textContent || '');
        const multiVal = [...(container?.querySelectorAll('[class*="multi-value__label" i], [class*="multiValue" i]') || [])]
          .map((c) => norm(c.textContent))
          .filter(Boolean)
          .join(', ');
        let rawActual = singleVal || multiVal;
        if (!rawActual) {
          const placeholderEl = container?.querySelector('.select__placeholder, [class*="placeholder" i]');
          if (placeholderEl) {
            const st = getComputedStyle(placeholderEl);
            const r = placeholderEl.getBoundingClientRect();
            if (st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0) {
              return { found: true, value: '', invalid };
            }
          }
          rawActual = els[0].tagName === 'BUTTON' ? norm(els[0].textContent || '') : norm(els[0].value || '');
        }
        return { found: true, value: rawActual, invalid };
      }
      if (item.type === 'radio') {
        const checked = els.find((r) => Boolean(r.checked));
        return { found: true, value: checked ? norm(checked.getAttribute('data-autoapply-option') || checked.value) : '', invalid };
      }
      if (item.type === 'checkbox') {
        return { found: true, value: els[0].checked ? 'Yes' : 'No', invalid };
      }
      if (item.type === 'toggle') {
        const btns = [...els[0].querySelectorAll('button, [role="radio"]')];
        const statefulToggle = btns.some((b) =>
          b.hasAttribute('aria-pressed') || b.hasAttribute('aria-checked') || b.hasAttribute('aria-selected'),
        );
        const active = btns.find((b) =>
          b.getAttribute('aria-pressed') === 'true' ||
          b.getAttribute('aria-checked') === 'true' ||
          b.getAttribute('aria-selected') === 'true',
        );
        return { found: true, value: active ? norm(active.innerText) : '', invalid, statefulToggle };
      }
      return { found: true, value: '', invalid };
    });
  }, payload);
}

async function batchReadBackMatches(page, records) {
  if (records.length === 0) return [];
  const observed = await readCurrentFieldValues(page, records);
  return records.map(({ field, expectedValue }, idx) => {
    const obs = observed[idx];
    if (!obs?.found || obs.invalid) return false;
    const expected = normalize(expectedValue);
    const actual = normalize(obs.value);
    if (field.type === 'text' || field.type === 'textarea') return actual === expected;
    if (field.type === 'select' || field.type === 'radio') return actual.toLowerCase() === expected.toLowerCase();
    if (field.type === 'checkbox') {
      const shouldCheck = /^(?:yes|true|agree|accept|checked|1)$/i.test(expected);
      return (actual === 'Yes') === shouldCheck;
    }
    if (field.type === 'toggle') {
      if (!obs.statefulToggle) return true;
      return actual.toLowerCase() === expected.toLowerCase();
    }
    if (field.type === 'combobox') {
      if (!actual || /^(?:select(?:\.{3})?|choose(?:\.{3})?|--|please select|select one)$/i.test(actual)) return false;
      const actualLower = actual.toLowerCase();
      const expectedLower = expected.toLowerCase();
      return actualLower === expectedLower || actualLower.includes(expectedLower);
    }
    return true;
  });
}

export async function verifyAndRepairFilledFields(page, filledRecords, options = {}) {
  const {
    filler = fillSingleAtsField,
    ledgerPath = null,
    site = 'ats',
    host = '127.0.0.1',
    fixtureDir = null,
    piiValues = [],
    enableSelfHeal = true,
  } = options;
  const integrityRecords = filledRecords.filter(({ field }) => READBACK_INTEGRITY_TYPES.has(field?.type));
  if (integrityRecords.length === 0) return;

  const initialMatches = await batchReadBackMatches(page, integrityRecords);
  const failedRecords = integrityRecords.filter((_, idx) => !initialMatches[idx]);
  if (failedRecords.length === 0) return;

  for (const record of failedRecords) {
    try {
      await filler(page, record.field, record.expectedValue);
    } catch {
      // Repair attempt failed; will check readback & self-heal below
    }
  }
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => null);

  const reverifiedMatches = await batchReadBackMatches(page, failedRecords);
  for (let i = 0; i < failedRecords.length; i += 1) {
    if (reverifiedMatches[i]) continue;
    const record = failedRecords[i];
    if (ledgerPath && record.ruleId) {
      if (typeof pilotGuard.demoteCrystallizedRule === 'function') {
        pilotGuard.demoteCrystallizedRule(ledgerPath, record.ruleId, {
          reason: 'readback_failure',
          isUserOverride: false,
        });
      }
      if (typeof pilotGuard.recordCrystallizationOutcome === 'function') {
        pilotGuard.recordCrystallizationOutcome(ledgerPath, {
          ruleId: record.ruleId,
          site,
          tier: record.executionTier || 'type1',
          overridden: false,
          readbackFailed: true,
          llmCalls: 0,
          estimatedCostUsd: 0,
        });
      }
    }
    if (enableSelfHeal) {
      const stillAttached = await page.locator(`[data-autoapply-field="${record.field.fieldId}"]`).count().catch(() => 0) > 0;
      if (!stillAttached) {
        const heal = await recoverDriftedControl(page, record.field, record.expectedValue, {
          ledgerPath,
          site,
          host,
          fixtureDir,
          piiValues,
        });
        if (heal.recovered) continue;
      }
    }
    throw Error(`ATS pre-submit readback integrity failed on "${record.field.label}" (possible extension DOM race)`);
  }
}

export async function uploadIsolatedResume(page, resume, { resumeSelector = ['input[type="file"]'] } = {}) {
  const fileInput = await resolveFirstMatchingLocator(page, resumeSelector);
  await fileInput.waitFor({ state: 'attached', timeout: 15000 });
  const verified = await uploadFileVerified(page, fileInput, resume.path, {
    expectedSize: resume.buffer.length,
    resumeSelector,
    timeout: 5000,
  });
  return {
    fileName: verified.fileName,
    bytes: verified.bytes || resume.buffer.length,
    sha256: resume.sha256,
    shared_profile_asset: false,
    ...(verified.readback_mode === 'dom_filename_after_unmount' ? { readback_mode: verified.readback_mode } : {}),
  };
}

/**
 * M3: Snapshot filled field values for draft-mode user-edit observation.
 */
export function snapshotFilledFields(filledRecords = []) {
  return filledRecords.map((rec) => ({
    fieldId: rec.field.fieldId,
    label: rec.field.label,
    type: rec.field.type,
    expectedValue: normalize(rec.expectedValue),
    ruleId: rec.ruleId || null,
    executionTier: rec.executionTier || null,
    field: rec.field,
  }));
}

/**
 * M3: Compare current DOM values against a pre-review/draft snapshot.
 * Untouched fields count as positive evidence; user-edited fields demote the rule and save the correction.
 */
export async function observeDraftUserEdits(page, snapshot = [], { ledgerPath = null, site = 'ats' } = {}) {
  if (!Array.isArray(snapshot) || snapshot.length === 0) {
    return { agreedCount: 0, overriddenCount: 0, overrides: [] };
  }
  const observed = await readCurrentFieldValues(page, snapshot);
  let agreedCount = 0;
  let overriddenCount = 0;
  const overrides = [];

  for (let i = 0; i < snapshot.length; i += 1) {
    const snap = snapshot[i];
    const obs = observed[i];
    if (!obs?.found) continue;
    const actual = normalize(obs.value);
    const expected = normalize(snap.expectedValue);
    const matches = snap.type === 'text' || snap.type === 'textarea'
      ? actual === expected
      : actual.toLowerCase() === expected.toLowerCase() || (snap.type === 'combobox' && actual.toLowerCase().includes(expected.toLowerCase()));

    if (matches) {
      agreedCount += 1;
      if (ledgerPath && snap.ruleId && typeof pilotGuard.recordCrystallizationOutcome === 'function') {
        pilotGuard.recordCrystallizationOutcome(ledgerPath, {
          ruleId: snap.ruleId,
          site,
          tier: snap.executionTier || 'type1',
          overridden: false,
          readbackFailed: false,
          llmCalls: 0,
          estimatedCostUsd: 0,
        });
      }
    } else if (actual) {
      overriddenCount += 1;
      overrides.push({
        fieldId: snap.fieldId,
        label: snap.label,
        expectedValue: expected,
        userValue: actual,
        ruleId: snap.ruleId,
      });
      if (ledgerPath && snap.ruleId) {
        let demoted = false;
        if (typeof pilotGuard.demoteCrystallizedRule === 'function') {
          demoted = Boolean(pilotGuard.demoteCrystallizedRule(ledgerPath, snap.ruleId, {
            reason: 'user_override',
            isUserOverride: true,
          }));
        }
        if (typeof pilotGuard.recordCrystallizationOutcome === 'function') {
          pilotGuard.recordCrystallizationOutcome(ledgerPath, {
            ruleId: snap.ruleId,
            site,
            tier: snap.executionTier || 'type1',
            overridden: !demoted,
            readbackFailed: false,
            llmCalls: 0,
            estimatedCostUsd: 0,
          });
        }
      }
      const allowAutoSave = !isEeoField(snap.label) &&
        !isLegalConsentField(snap.label) &&
        !isEssayOrCoverLetterField(snap.field) &&
        !SENSITIVE_FIELD_RE.test(snap.label);
      if (ledgerPath && allowAutoSave) {
        const controlType = ['select', 'combobox', 'radio', 'toggle'].includes(snap.type)
          ? 'radio'
          : (snap.type === 'checkbox' ? 'checkbox' : 'text');
        upsertSavedFormAnswer(ledgerPath, {
          question: snap.label,
          answer: actual,
          site,
          controlType,
          source: 'user_draft_override',
        });
      }
    }
  }

  return { agreedCount, overriddenCount, overrides };
}

/**
 * Shared per-step ATS field extraction, 3-tier resolution, filling, and handover.
 * Used by both Tier-1 ATS adapters (Greenhouse/Lever/Ashby) and Workday multi-step wizard.
 */
export async function resolveAndFillAtsStep({
  page,
  site,
  command,
  ledger,
  ledgerPath,
  atsFacts,
  simplifyResult = {},
  formSelector = ['form', 'main', 'body'],
  step = null,
  leaveDraftOpen = false,
  requestHandover = null,
  extraResolver = null,
  filler = fillSingleAtsField,
}) {
  const fields = await extractAtsFormFields(page, { formSelector });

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
  const skippedFieldIds = new Set();
  const unresolvedRequired = [];
  const unresolvedForOpenRouter = [];
  const pendingResolutions = new Map();
  const preservedFieldIds = new Set();

  const recordSkip = (field, reason) => {
    if (skippedFieldIds.has(field.fieldId)) return;
    skippedFieldIds.add(field.fieldId);
    skippedOptional.push({
      ...(step != null ? { step } : {}),
      fieldId: field.fieldId,
      label: field.label,
      reason,
    });
  };

  for (const field of fields) {
    if (isEeoField(field.label)) {
      const declineOpt = field.options.find(opt => DECLINE_OPTION_RE.test(opt));
      if (atsFacts.eeo_default_decline === true && declineOpt) {
        pendingResolutions.set(field.fieldId, { value: declineOpt, source: 'eeo_policy:decline' });
      } else if (!field.required) {
        recordSkip(field, 'optional_eeo_untouched');
      } else {
        pendingResolutions.set(field.fieldId, { needsHandover: true, reason: 'required_eeo_review' });
      }
      continue;
    }

    if (isLegalConsentField(field.label)) {
      if (field.required) {
        pendingResolutions.set(field.fieldId, { needsHandover: true, reason: 'required_legal_consent' });
      } else {
        recordSkip(field, 'optional_consent_untouched');
      }
      continue;
    }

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
        recordSkip(field, 'optional_essay_skipped');
      }
      continue;
    }

    if (simplifyResult?.triggered) {
      const loc = page.locator(`[data-autoapply-field="${field.fieldId}"]`).first();
      let currentVal = '';
      if (field.type === 'text' || field.type === 'textarea' || field.type === 'combobox') {
        currentVal = normalize(await loc.inputValue().catch(() => ''));
      } else if (field.type === 'select') {
        currentVal = normalize(await loc.locator('option:checked').innerText().catch(() => ''));
      }
      if (currentVal) {
        const detPreview = (typeof extraResolver === 'function' ? extraResolver(field, atsFacts) : null)
          || await resolveAtsDeterministicField(field, atsFacts);
        if (shouldPreserveSimplifyValue(field, currentVal, detPreview)) {
          preservedFieldIds.add(field.fieldId);
          filledRecords.push({ field, expectedValue: currentVal });
          filledSummary.push({
            ...(step != null ? { step } : {}),
            label: field.label,
            type: field.type,
            source: 'simplify_preserved',
            value_preview: SENSITIVE_FIELD_RE.test(field.label) ? '[redacted]' : currentVal,
          });
          continue;
        }
      }
    }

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

    if (typeof extraResolver === 'function') {
      const extraHit = extraResolver(field, atsFacts);
      if (extraHit) {
        pendingResolutions.set(field.fieldId, extraHit);
        continue;
      }
    }

    const detHit = await resolveAtsDeterministicField(field, atsFacts);
    if (detHit) {
      pendingResolutions.set(field.fieldId, detHit);
      continue;
    }

    unresolvedForOpenRouter.push(field);
  }

  // Tier 3: Progressive OpenRouter Crystallization (crystallized rules -> warm cache -> grounded LLM)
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
      onRulePromote: (rule) => {
        const saved = upsertCrystallizedRule(ledgerPath, rule);
        if (ledgerPath && typeof pilotGuard.recordCrystallizationOutcome === 'function') {
          pilotGuard.recordCrystallizationOutcome(ledgerPath, { site, promoted: true });
        }
        return saved;
      },
      onShadowResult: ({ ruleId, agreed } = {}) => {
        if (ruleId && typeof pilotGuard.recordCrystallizationOutcome === 'function') {
          pilotGuard.recordCrystallizationOutcome(ledgerPath, {
            ruleId,
            site,
            tier: 'type1',
            agreed: Boolean(agreed),
            overridden: false,
            readbackFailed: false,
            llmCalls: 0,
            estimatedCostUsd: 0,
          });
        }
        if (!agreed && ruleId && typeof pilotGuard.demoteCrystallizedRule === 'function') {
          pilotGuard.demoteCrystallizedRule(ledgerPath, ruleId, {
            reason: 'shadow_divergence',
            isUserOverride: false,
          });
        }
      },
    });
    crystallizationStats = crystRes.stats;
    if (ledgerPath && typeof pilotGuard.recordCrystallizationOutcome === 'function') {
      const llmCalls = Number(crystRes.telemetry?.llmCalls ?? crystRes.stats?.llm_calls ?? 0);
      const estimatedCostUsd = Number(crystRes.telemetry?.estimatedCostUsd ?? 0);
      if (llmCalls > 0) {
        pilotGuard.recordCrystallizationOutcome(ledgerPath, {
          site,
          tier: 'type2',
          overridden: false,
          readbackFailed: false,
          llmCalls,
          estimatedCostUsd,
        });
      }
    }
    for (const [fieldId, res] of crystRes.resolved.entries()) {
      const resolvedSource = res.source === 'openrouter_cache' && res.groundedFactKeys?.length === 1
        ? `openrouter_cache:${res.groundedFactKeys[0]}`
        : res.source;
      pendingResolutions.set(fieldId, {
        value: res.value,
        source: resolvedSource,
        ruleId: res.ruleId || null,
        executionTier: res.executionTier || null,
      });
      if (ledgerPath && res.ruleId && !res.ruleId.startsWith?.('shadow') && typeof pilotGuard.recordCrystallizationOutcome === 'function') {
        pilotGuard.recordCrystallizationOutcome(ledgerPath, {
          ruleId: res.ruleId,
          site,
          tier: res.executionTier || 'type2',
          overridden: false,
          readbackFailed: false,
          llmCalls: 0,
          estimatedCostUsd: 0,
        });
      }
    }
  }

  for (const field of fields) {
    if (preservedFieldIds.has(field.fieldId) || skippedFieldIds.has(field.fieldId)) continue;

    let res = pendingResolutions.get(field.fieldId);
    if (!res || res.needsHandover) {
      if (!field.required) {
        recordSkip(field, 'optional_unresolved');
        continue;
      }
      if (typeof requestHandover !== 'function') {
        if (leaveDraftOpen) {
          unresolvedRequired.push({ ...(step != null ? { step } : {}), label: field.label, type: field.type, options: field.options });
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
        stage: step != null ? `workday_step_${step}` : 'ats_form',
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

    let written;
    try {
      written = await filler(page, field, res.value);
    } catch (fillErr) {
      if (!field.required) {
        const failedLoc = page.locator(`[data-autoapply-field="${field.fieldId}"]`).first();
        await failedLoc.fill('').catch(() => null);
        await page.keyboard.press('Escape').catch(() => null);
        recordSkip(field, 'optional_fill_failed');
        continue;
      }
      throw fillErr;
    }
    filledRecords.push({
      field,
      expectedValue: written,
      ruleId: res.ruleId || null,
      executionTier: res.executionTier || null,
    });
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
    filledSummary,
    filledRecords,
    skippedOptional,
    unresolvedRequired,
    crystallizationStats,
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
  const leaveDraftOpen = command.leaveDraftOpen === true;
  if (leaveDraftOpen && atsMode !== 'draft') {
    throw Error('leaveDraftOpen is only valid when atsMode === "draft"');
  }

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

    // 6. Extract visible form fields & resolve via 3 tiers
    const {
      filledSummary,
      filledRecords,
      skippedOptional,
      unresolvedRequired,
      crystallizationStats,
    } = await resolveAndFillAtsStep({
      page,
      site,
      command,
      ledger,
      ledgerPath,
      atsFacts,
      simplifyResult,
      formSelector: hooks.formSelector,
      leaveDraftOpen,
      requestHandover,
    });

    // 7. Standard resume upload (after fill for Greenhouse/Ashby; deferred in draft mode until explicit approval)
    if (atsMode !== 'draft' && !resumeUpload) {
      resumeUpload = await uploadIsolatedResume(page, resume, { resumeSelector: hooks.resumeSelector });
      if (typeof hooks.afterResumeUpload === 'function') {
        await hooks.afterResumeUpload(page, { resume });
      }
    }

    // 8. Pre-draft / pre-submit extension overlay detection & readback integrity pass
    let extensionOverlayDetected = simplifyResult?.detected ? true : await detectExtensionOverlay(page);
    const healContext = {
      ledgerPath,
      site,
      host: (() => { try { return new URL(command.jobUrl).hostname; } catch { return '127.0.0.1'; } })(),
      fixtureDir: command.fixtureDir || null,
      piiValues: [atsFacts.full_name, atsFacts.email, atsFacts.phone].filter(Boolean),
    };
    await verifyAndRepairFilledFields(page, filledRecords, healContext);

    // 9. Draft-before-submit review gate (fail-closed: requires explicit approval)
    if (atsMode === 'draft') {
      if (leaveDraftOpen) {
        resumeUpload = await uploadIsolatedResume(page, resume, { resumeSelector: hooks.resumeSelector });
        if (typeof hooks.afterResumeUpload === 'function') {
          await hooks.afterResumeUpload(page, { resume });
        }
        await verifyAndRepairFilledFields(page, filledRecords, healContext);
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
          draft_snapshot: snapshotFilledFields(filledRecords),
        };
      }
      if (typeof requestHandover !== 'function') {
        throw Error('Draft mode requires requestHandover for review_before_submit confirmation');
      }
      const draftSnapshot = snapshotFilledFields(filledRecords);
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
      const obs = await observeDraftUserEdits(page, draftSnapshot, { ledgerPath, site });
      for (const ov of obs.overrides) {
        const rec = filledRecords.find((r) => r.field?.fieldId === ov.fieldId);
        if (rec) {
          rec.expectedValue = ov.userValue;
          rec.ruleId = null;
        }
      }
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
        await verifyAndRepairFilledFields(page, filledRecords, healContext);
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
    await verifyAndRepairFilledFields(page, filledRecords, healContext);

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
          { timeout: 1000 },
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
