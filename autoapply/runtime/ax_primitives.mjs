/**
 * Phase 2.1: Universal AX-Tree + 5-Primitive Residual Engine.
 *
 * Classifies interactive form controls across DOM, open Shadow DOM, and
 * accessible same-origin iframes into exactly one of 5 universal primitives:
 *   - text_number
 *   - choice
 *   - typeahead
 *   - file
 *   - gate
 *
 * Enforces strict 3-tier resolution (Type 1 deterministic/promoted -> Type 2
 * PII-scrubbed grounded LLM -> fail-closed unknownQuestions) and readback
 * verification.
 */

import {
  normalizeQuestionKey,
  resolveExtendedDeterministicFact,
  resolveExtendedOptionSelection,
  matchOptionValue,
} from '../form_answers.mjs';
import {
  computeFactKeysHash,
  computeOptionsSignature,
} from '../openrouter_cache.mjs';
import {
  runSimplifyFirstPass,
  buildFieldMatchKeys,
} from '../simplify_copilot.mjs';

export const PRIMITIVES = Object.freeze([
  'text_number',
  'choice',
  'typeahead',
  'file',
  'gate',
]);

export const SAFE_CONTEXT_KEYS = Object.freeze([
  'roleTitle',
  'company',
  'location',
  'experienceYears',
  'skills',
  'workMode',
  'noticePeriodDays',
  'currentCtcLpa',
  'expectedCtcLpa',
  'currency',
  'educationDegree',
  'graduationYear',
]);

const PROTECTED_FIELD_RE = /\b(?:eeo|equal\s*employment|gender|sex|race|ethnicity|hispanic|latino|veteran|disability|disabled|pronouns?|sexual\s*orientation|lgbtq|protected\s*class|password|passcode|otp|one[- ]time\s*(?:pin|code|password)|aadhaar|aadhar|pan\s*(?:card|number)|passport|ssn|social\s*security|consent|agree|agreement|terms|privacy|policy|gdpr|signature|sign\s*here|background\s*check|criminal|felony|conviction|drug\s*test)\b/i;

const GATE_TEXT_RE = /\b(?:captcha|turnstile|recaptcha|hcaptcha|verify\s+you\s+are\s+human|one[- ]time\s*(?:pin|code|password)|enter\s+otp|sign\s*in\s+to\s+continue|create\s+(?:an\s+)?account|log\s*in\s+required)\b/i;

/**
 * Determine whether a control descriptor is a protected/sensitive field that
 * must NEVER be sent to an external LLM.
 *
 * @param {object} descriptor
 * @returns {boolean}
 */
export function isProtectedField(descriptor = {}) {
  const type = String(descriptor.type || '').toLowerCase();
  if (type === 'password' || descriptor.primitive === 'gate') return true;
  const haystack = [
    descriptor.label,
    descriptor.name,
    descriptor.id,
    descriptor.placeholder,
    descriptor.autocomplete,
  ]
    .filter(Boolean)
    .join(' ');
  return PROTECTED_FIELD_RE.test(haystack);
}

/**
 * Classify a raw control descriptor into exactly one of the 5 primitives:
 * `text_number`, `choice`, `typeahead`, `file`, or `gate`.
 *
 * @param {object} raw
 * @returns {'text_number'|'choice'|'typeahead'|'file'|'gate'}
 */
export function classifyControlPrimitive(raw = {}) {
  const tag = String(raw.tag || '').toLowerCase();
  const type = String(raw.type || '').toLowerCase();
  const role = String(raw.role || '').toLowerCase();
  const autocomplete = String(raw.ariaAutocomplete || raw.autocomplete || '').toLowerCase();
  const label = String(raw.label || '');
  const name = String(raw.name || '');

  // 1. Gate: password, OTP, CAPTCHA/Turnstile, login/account-creation walls
  if (
    raw.isGate ||
    type === 'password' ||
    GATE_TEXT_RE.test(`${label} ${name} ${raw.gateKind || ''}`)
  ) {
    return 'gate';
  }

  // 2. File: input[type="file"]
  if (tag === 'input' && type === 'file') {
    return 'file';
  }

  // 3. Typeahead: combobox, aria-autocomplete, or datalist [list]
  if (
    role === 'combobox' ||
    (autocomplete && autocomplete !== 'none' && tag !== 'select') ||
    Boolean(raw.hasListAttr)
  ) {
    return 'typeahead';
  }

  // 4. Choice: select (including hidden Select2), radio, checkbox, radiogroup, listbox
  if (
    tag === 'select' ||
    type === 'radio' ||
    type === 'checkbox' ||
    role === 'radiogroup' ||
    role === 'listbox' ||
    role === 'radio' ||
    role === 'checkbox' ||
    Boolean(raw.isSelect2)
  ) {
    return 'choice';
  }

  // 5. Default: text_number (text, email, tel, url, number, date, textarea, etc.)
  return 'text_number';
}

/**
 * Scrub PII (emails, phones, URLs, long digit sequences) from text before
 * sending to an external LLM.
 *
 * @param {string} text
 * @returns {string}
 */
export function scrubPii(text) {
  if (!text) return '';
  return String(text)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[EMAIL]')
    .replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/\b(?:\+?\d[\d\s\-()]{7,}\d)\b/g, '[PHONE]')
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[PAN]')
    .replace(/\b\d{4}\s?\d{4}\s?\d{4}\b/g, '[ID_NUM]');
}

/**
 * Extract only non-PII safe context keys from candidate facts.
 *
 * @param {object} facts
 * @returns {object}
 */
export function extractSafeContext(facts = {}) {
  const safe = {};
  for (const key of SAFE_CONTEXT_KEYS) {
    if (facts[key] !== undefined && facts[key] !== null && facts[key] !== '') {
      safe[key] = facts[key];
    }
  }
  return safe;
}

/**
 * Observe the current page surface across main DOM, open Shadow DOM, and
 * accessible same-origin iframes.
 *
 * @param {import('playwright').Page} page
 * @returns {Promise<{url: string, title: string, controls: Array, gates: Array, stats: object}>}
 */
export async function observeSurface(page) {
  const raw = await page.evaluate(() => {
    const results = [];
    const seen = new Set();
    let idxCounter = 0;

    function isVisible(el) {
      if (!el || el.nodeType !== 1) return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
      if (parseFloat(style.opacity || '1') === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }

    function hasVisibleSelect2Sibling(el) {
      if (!el || el.tagName?.toLowerCase() !== 'select') return false;
      const parent = el.parentElement;
      if (!parent) return false;
      const s2 = parent.querySelector('.select2-container, .select2');
      return Boolean(s2 && isVisible(s2));
    }

    function getLabelText(el, rootDoc) {
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();

      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const parts = labelledBy
          .split(/\s+/)
          .map((id) => rootDoc.getElementById(id)?.textContent?.trim())
          .filter(Boolean);
        if (parts.length) return parts.join(' ');
      }

      if (el.id) {
        const escId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(el.id) : el.id;
        const lbl = rootDoc.querySelector(`label[for="${escId}"]`);
        if (lbl && lbl.textContent?.trim()) return lbl.textContent.trim();
      }

      const parentLabel = el.closest('label');
      if (parentLabel && parentLabel.textContent?.trim()) {
        return parentLabel.textContent.trim().replace(/\s+/g, ' ');
      }

      const container = el.closest('.field, .form-group, .form-field, [data-field], tr, li, div');
      if (container) {
        const lbl = container.querySelector('label, .label, legend, [class*="label"]');
        if (lbl && lbl !== el && !lbl.contains(el) && lbl.textContent?.trim()) {
          return lbl.textContent.trim().replace(/\s+/g, ' ');
        }
      }

      return (el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '').trim();
    }

    function buildSelector(el) {
      if (el.id) {
        const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(el.id) : el.id;
        return `#${esc}`;
      }
      const name = el.getAttribute('name');
      const tag = el.tagName.toLowerCase();
      if (name) {
        return `${tag}[name="${name.replace(/"/g, '\\"')}"]`;
      }
      const aria = el.getAttribute('aria-label');
      if (aria) {
        return `${tag}[aria-label="${aria.replace(/"/g, '\\"')}"]`;
      }
      const attr = 'data-ax-idx';
      const val = String(idxCounter++);
      el.setAttribute(attr, val);
      return `[${attr}="${val}"]`;
    }

    function detectExistingFileAsset(el) {
      const container = el.closest('.field, .form-group, .form-field, div') || el.parentElement;
      if (!container) return false;
      const text = (container.textContent || '').toLowerCase();
      return /\.(pdf|docx?)\b/.test(text) || /\b(change|remove|update resume|uploaded)\b/.test(text);
    }

    function scanRoot(root, rootDoc, frameIndex) {
      if (!root) return;

      // Gate widgets (CAPTCHA / Turnstile)
      const gateEls = root.querySelectorAll(
        '.g-recaptcha, .h-captcha, .cf-turnstile, iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"]'
      );
      for (const g of gateEls) {
        if (seen.has(g)) continue;
        seen.add(g);
        if (!isVisible(g)) continue;
        results.push({
          isGate: true,
          gateKind: g.className || g.getAttribute('src') || 'captcha',
          tag: g.tagName.toLowerCase(),
          type: 'gate',
          role: g.getAttribute('role') || '',
          label: 'CAPTCHA / Verification Gate',
          name: g.getAttribute('name') || '',
          id: g.id || '',
          required: true,
          options: [],
          currentValue: '',
          filled: false,
          selector: buildSelector(g),
          frameIndex,
        });
      }

      const candidates = root.querySelectorAll(
        'input, select, textarea, [role="combobox"], [role="radiogroup"], [role="listbox"]'
      );

      for (const el of candidates) {
        if (seen.has(el)) continue;
        seen.add(el);

        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select-one' : 'text')).toLowerCase();
        if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset') continue;
        if (el.disabled) continue;

        const isSelect2 = hasVisibleSelect2Sibling(el);
        const visible = isVisible(el) || isSelect2;
        if (!visible) continue;

        const role = el.getAttribute('role') || '';
        const label = getLabelText(el, rootDoc);
        const name = el.getAttribute('name') || '';
        const required = el.required || el.getAttribute('aria-required') === 'true';

        let options = [];
        let currentValue = '';
        let filled = false;

        if (tag === 'select') {
          options = Array.from(el.options).map((o) => ({
            value: o.value,
            label: (o.textContent || '').trim(),
            selected: o.selected,
          }));
          currentValue = el.value || '';
          filled = Boolean(currentValue && currentValue.trim() !== '');
        } else if (type === 'radio') {
          const groupName = name;
          const groupEls = groupName
            ? Array.from(rootDoc.querySelectorAll(`input[type="radio"][name="${groupName.replace(/"/g, '\\"')}"]`))
            : [el];
          // Only emit once per radio group
          if (groupEls[0] !== el) continue;
          groupEls.forEach((r) => seen.add(r));
          options = groupEls.map((r) => ({
            value: r.value,
            label: getLabelText(r, rootDoc) || r.value,
            checked: r.checked,
          }));
          const checked = groupEls.find((r) => r.checked);
          currentValue = checked ? checked.value : '';
          filled = Boolean(checked);
        } else if (type === 'checkbox') {
          currentValue = el.checked ? 'true' : 'false';
          filled = Boolean(el.checked);
        } else if (type === 'file') {
          const hasExistingAsset = detectExistingFileAsset(el);
          const fileCount = el.files ? el.files.length : 0;
          currentValue = fileCount > 0 ? el.files[0].name : '';
          filled = fileCount > 0 || hasExistingAsset;
          results.push({
            tag,
            type,
            role,
            label,
            name,
            id: el.id || '',
            required,
            options: [],
            currentValue,
            filled,
            hasExistingAsset,
            selector: buildSelector(el),
            frameIndex,
          });
          continue;
        } else {
          currentValue = el.value ?? el.textContent ?? '';
          filled = Boolean(String(currentValue).trim() !== '');
        }

        results.push({
          tag,
          type,
          role,
          ariaAutocomplete: el.getAttribute('aria-autocomplete') || '',
          autocomplete: el.getAttribute('autocomplete') || '',
          hasListAttr: el.hasAttribute('list'),
          isSelect2,
          label,
          name,
          id: el.id || '',
          placeholder: el.getAttribute('placeholder') || '',
          required,
          options,
          currentValue,
          filled,
          selector: buildSelector(el),
          frameIndex,
        });
      }

      // Traverse open Shadow DOM
      const allEls = root.querySelectorAll('*');
      for (const el of allEls) {
        if (el.shadowRoot) {
          scanRoot(el.shadowRoot, rootDoc, frameIndex);
        }
      }
    }

    scanRoot(document, document, 0);

    // Traverse accessible same-origin iframes
    const iframes = document.querySelectorAll('iframe');
    let frameIdx = 1;
    for (const iframe of iframes) {
      try {
        const doc = iframe.contentDocument;
        if (doc) {
          scanRoot(doc, doc, frameIdx++);
        }
      } catch {
        // Cross-origin iframe: skip safely
      }
    }

    return {
      url: window.location.href,
      title: document.title || '',
      rawControls: results,
    };
  });

  const controls = (raw.rawControls || []).map((c, index) => {
    const primitive = classifyControlPrimitive(c);
    const key = normalizeQuestionKey(c.label || c.name || c.id || `ctrl_${index}`);
    const descriptor = {
      id: c.id || `ax_${index}`,
      key,
      primitive,
      tag: c.tag,
      type: c.type,
      role: c.role,
      label: c.label,
      name: c.name,
      required: Boolean(c.required),
      options: Array.isArray(c.options) ? c.options : [],
      currentValue: c.currentValue ?? '',
      filled: Boolean(c.filled),
      selector: c.selector,
      hasExistingAsset: Boolean(c.hasExistingAsset),
      frameIndex: c.frameIndex ?? 0,
      protectedField: false,
    };
    descriptor.protectedField = isProtectedField(descriptor);
    return descriptor;
  });

  const gates = controls.filter((c) => c.primitive === 'gate');
  return {
    url: raw.url,
    title: raw.title,
    controls,
    gates,
    stats: {
      total: controls.length,
      filled: controls.filter((c) => c.filled).length,
      unfilled: controls.filter((c) => !c.filled && c.primitive !== 'gate').length,
      gates: gates.length,
    },
  };
}

/**
 * Run Simplify-first pass (if enabled), re-observe surface, and return only
 * unfilled non-gate residual controls.
 *
 * @param {import('playwright').Page} page
 * @param {object} surface
 * @param {object} [options]
 */
export async function runSimplifyFirst(
  page,
  surface,
  { simplifyFirst = true, simplifyRunner = null } = {}
) {
  if (simplifyFirst === false) {
    return {
      skipped: true,
      simplify: { filledCount: 0, filledFieldKeys: new Set() },
      surfaceAfter: surface,
      simplifyFilledKeys: new Set(),
      residualControls: (surface?.controls || []).filter(
        (c) => c.primitive !== 'gate' && !c.filled
      ),
    };
  }

  const simplify = simplifyRunner
    ? await simplifyRunner(page, surface)
    : await runSimplifyFirstPass(page);

  const surfaceAfter =
    page && typeof page.evaluate === 'function'
      ? await observeSurface(page)
      : surface;

  const simplifyFilledKeys = new Set(
    Array.from(simplify?.filledFieldKeys || []).map((k) => String(k).toLowerCase())
  );
  for (const lbl of simplify?.filledFieldLabels || []) {
    simplifyFilledKeys.add(normalizeQuestionKey(lbl));
  }

  const residualControls = (surfaceAfter?.controls || []).filter((ctrl) => {
    if (ctrl.primitive === 'gate') return false;
    if (ctrl.filled) return false;
    const keys = buildFieldMatchKeys({
      label: ctrl.label,
      name: ctrl.name,
      id: ctrl.id,
    });
    for (const k of keys) {
      if (simplifyFilledKeys.has(String(k).toLowerCase())) {
        return false;
      }
    }
    if (ctrl.key && simplifyFilledKeys.has(ctrl.key.toLowerCase())) {
      return false;
    }
    return true;
  });

  return {
    skipped: false,
    simplify,
    surfaceAfter,
    simplifyFilledKeys,
    residualControls,
  };
}

/**
 * Resolve residual unfilled non-gate controls using strict 3-tier resolution:
 *   - Protected fields: never sent to LLM; only saved_answers / deterministic facts.
 *   - Type 1 (0 tokens): saved_answers -> deterministic facts -> promoted semantic_cache (tier===1 && override_count===0).
 *   - Type 2 (bounded LLM): PII-scrubbed question/options + SAFE_CONTEXT_KEYS -> grounded validation.
 *   - Unresolvable: fail-closed into unknownQuestions[].
 *
 * @param {Array} controls
 * @param {object} [options]
 */
export async function resolveResidual(
  controls = [],
  {
    facts = {},
    store = null,
    site = '*',
    openRouterFn = null,
    factKeysHash = null,
  } = {}
) {
  const effectiveFactKeysHash = factKeysHash || computeFactKeysHash(facts);
  const resolved = [];
  const unknownQuestions = [];
  let tier1Count = 0;
  let tier2Count = 0;
  let llmCalls = 0;
  let llmCostUsd = 0;

  for (const ctrl of controls) {
    if (!ctrl || ctrl.primitive === 'gate' || ctrl.filled) continue;

    const optionLabels = (ctrl.options || []).map((o) =>
      typeof o === 'string' ? o : o.label || o.value || ''
    );
    const normalizedQuestion = normalizeQuestionKey(ctrl.label || ctrl.name || ctrl.id);
    const optionsSig = computeOptionsSignature(optionLabels);

    let answer = null;
    let tier = null;
    let source = null;

    // 1. Type 1: store.findSavedAnswer
    if (store && typeof store.findSavedAnswer === 'function') {
      const saved = store.findSavedAnswer(ctrl.label, {
        site,
        controlType: ctrl.primitive,
      });
      if (saved && saved.answer !== undefined && saved.answer !== null && saved.answer !== '') {
        answer = saved.answer;
        tier = 1;
        source = 'saved_answers';
      }
    }

    // 2. Type 1: deterministic facts / option selection
    if (answer === null) {
      if ((ctrl.primitive === 'choice' || ctrl.primitive === 'typeahead') && optionLabels.length > 0) {
        const optMatch = resolveExtendedOptionSelection(ctrl.label, optionLabels, facts);
        if (optMatch !== null && optMatch !== undefined && optMatch !== '') {
          answer = optMatch;
          tier = 1;
          source = 'deterministic_option';
        }
      } else {
        const det = resolveExtendedDeterministicFact(ctrl.label, facts);
        if (det !== null && det !== undefined && det !== '') {
          answer = det;
          tier = 1;
          source = 'deterministic_fact';
        } else {
          const hint = `${ctrl.label || ''} ${ctrl.name || ''} ${ctrl.id || ''} ${ctrl.type || ''}`.toLowerCase();
          if ((ctrl.type === 'email' || /\bemail\b/.test(hint)) && facts?.email) {
            answer = String(facts.email);
            tier = 1;
            source = 'deterministic_contact';
          } else if (/\bfull\s*name\b|\byour\s*name\b|^\s*name\b/.test(hint) && (facts?.full_name || facts?.name)) {
            answer = String(facts.full_name || facts.name);
            tier = 1;
            source = 'deterministic_contact';
          } else if (/\bfirst\s*name\b/.test(hint) && (facts?.first_name || facts?.name)) {
            answer = String(facts.first_name || String(facts.name).split(/\s+/)[0] || '');
            tier = 1;
            source = 'deterministic_contact';
          } else if (/\blast\s*name\b/.test(hint) && (facts?.last_name || facts?.name)) {
            const parts = String(facts.name || '').trim().split(/\s+/);
            answer = String(facts.last_name || (parts.length > 1 ? parts.slice(1).join(' ') : ''));
            if (answer) {
              tier = 1;
              source = 'deterministic_contact';
            } else {
              answer = null;
            }
          } else if ((ctrl.type === 'tel' || /\b(?:phone|mobile)\b/.test(hint)) && facts?.phone) {
            answer = String(facts.phone);
            tier = 1;
            source = 'deterministic_contact';
          } else if (/\blinkedin\b/.test(hint) && (facts?.linkedin_url || facts?.linkedin)) {
            answer = String(facts.linkedin_url || facts.linkedin);
            tier = 1;
            source = 'deterministic_contact';
          } else if (/\bgithub\b/.test(hint) && (facts?.github_url || facts?.github)) {
            answer = String(facts.github_url || facts.github);
            tier = 1;
            source = 'deterministic_contact';
          }
        }
      }
    }

    // 3. Type 1: promoted semantic_cache (strictly tier === 1 && override_count === 0)
    if (
      answer === null &&
      store &&
      typeof store.lookupSemanticCache === 'function'
    ) {
      const cached = store.lookupSemanticCache({
        purpose: 'form_field',
        site,
        normalizedQuestion,
        controlType: ctrl.primitive,
        optionsSig,
        factKeysHash: effectiveFactKeysHash,
      });
      if (
        cached &&
        cached.tier === 1 &&
        (cached.override_count ?? 0) === 0 &&
        cached.answer !== undefined &&
        cached.answer !== null &&
        cached.answer !== ''
      ) {
        answer = cached.answer;
        tier = 1;
        source = 'semantic_cache_t1';
      }
    }

    if (answer !== null) {
      tier1Count += 1;
      resolved.push({
        control: ctrl,
        value: answer,
        tier,
        source,
      });
      continue;
    }

    // Protected fields must NEVER be sent to openRouterFn
    if (ctrl.protectedField) {
      if (ctrl.required) {
        unknownQuestions.push({
          control: ctrl,
          label: ctrl.label,
          primitive: ctrl.primitive,
          reason: 'blockedProtected',
          blockedProtected: true,
        });
      }
      continue;
    }

    // 4. Type 2: bounded PII-scrubbed LLM resolution
    if (typeof openRouterFn === 'function') {
      const scrubbedPayload = {
        question: scrubPii(ctrl.label),
        primitive: ctrl.primitive,
        options: optionLabels.map((o) => scrubPii(o)),
        safeContext: extractSafeContext(facts),
      };
      llmCalls += 1;
      const llmRes = await openRouterFn(scrubbedPayload);
      if (llmRes && typeof llmRes.costUsd === 'number') {
        llmCostUsd += llmRes.costUsd;
      }

      const candidate = llmRes?.answer ?? llmRes?.value ?? null;
      if (candidate !== null && candidate !== undefined && String(candidate).trim() !== '') {
        let grounded = false;
        let finalVal = candidate;

        if ((ctrl.primitive === 'choice' || ctrl.primitive === 'typeahead') && optionLabels.length > 0) {
          const matched = matchOptionValue(String(candidate), optionLabels);
          if (matched) {
            finalVal = matched;
            grounded = true;
          }
        } else {
          grounded = true;
        }

        if (grounded) {
          tier2Count += 1;
          resolved.push({
            control: ctrl,
            value: finalVal,
            tier: 2,
            source: 'openrouter_t2',
          });
          continue;
        }
      }
    }

    // 5. Fail-closed: unresolvable
    unknownQuestions.push({
      control: ctrl,
      label: ctrl.label,
      primitive: ctrl.primitive,
      reason: 'unresolvable',
      blockedProtected: false,
    });
  }

  return {
    resolved,
    unknownQuestions,
    stats: {
      tier1Count,
      tier2Count,
      llmCalls,
      llmCostUsd,
    },
  };
}

/**
 * Execute resolved plan against the page and perform DOM readback + inline
 * validation error detection.
 *
 * @param {import('playwright').Page} page
 * @param {Array|object} resolvedPlan
 * @param {object} [options]
 */
export async function applyAndReadback(
  page,
  resolvedPlan,
  { resumePath = null } = {}
) {
  const items = Array.isArray(resolvedPlan)
    ? resolvedPlan
    : resolvedPlan?.resolved || [];

  let filledCount = 0;
  const mismatches = [];

  for (const item of items) {
    const ctrl = item.control || item;
    const value = item.value;
    if (!ctrl || !ctrl.selector) continue;

    const locator = page.locator(ctrl.selector).first();

    if (ctrl.primitive === 'text_number') {
      await locator.fill(String(value));
      await locator.evaluate((el) => {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      });
      const actual = await locator.inputValue().catch(() => '');
      if (String(actual).trim() !== String(value).trim()) {
        mismatches.push({
          selector: ctrl.selector,
          label: ctrl.label,
          expected: String(value),
          actual: String(actual),
        });
      } else {
        filledCount += 1;
      }
    } else if (ctrl.primitive === 'choice') {
      if (ctrl.type === 'radio') {
        const target = page
          .locator(`input[type="radio"][name="${ctrl.name}"][value="${String(value)}"]`)
          .first();
        if (await target.count()) {
          await target.check({ force: true });
        } else {
          await locator.check({ force: true });
        }
        filledCount += 1;
      } else if (ctrl.type === 'checkbox') {
        const shouldCheck = value === true || String(value).toLowerCase() === 'true' || String(value).toLowerCase() === 'yes';
        if (shouldCheck) {
          await locator.check({ force: true });
        } else {
          await locator.uncheck({ force: true });
        }
        filledCount += 1;
      } else if (ctrl.tag === 'select') {
        await locator.selectOption({ label: String(value) }, { force: true }).catch(async () => {
          await locator.selectOption(String(value), { force: true });
        });
        await locator.evaluate((el) => {
          el.dispatchEvent(new Event('change', { bubbles: true }));
        });
        const actual = await locator.inputValue().catch(() => '');
        if (!actual) {
          mismatches.push({
            selector: ctrl.selector,
            label: ctrl.label,
            expected: String(value),
            actual: '',
          });
        } else {
          filledCount += 1;
        }
      }
    } else if (ctrl.primitive === 'typeahead') {
      await locator.fill(String(value));
      await locator.evaluate((el) => {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const opt = page.locator(`[role="option"]:has-text("${String(value)}")`).first();
      if (await opt.count().catch(() => 0)) {
        await opt.click();
      } else {
        await locator.press('Enter').catch(() => {});
      }
      const actual = await locator.inputValue().catch(() => '');
      if (String(actual).trim() === '') {
        mismatches.push({
          selector: ctrl.selector,
          label: ctrl.label,
          expected: String(value),
          actual: '',
        });
      } else {
        filledCount += 1;
      }
    } else if (ctrl.primitive === 'file') {
      const fileToUpload = resumePath || value;
      if (fileToUpload) {
        await locator.setInputFiles(String(fileToUpload));
        const fileName = await locator.evaluate((el) => el.files?.[0]?.name || '').catch(() => '');
        if (!fileName) {
          mismatches.push({
            selector: ctrl.selector,
            label: ctrl.label,
            expected: String(fileToUpload),
            actual: '',
          });
        } else {
          filledCount += 1;
        }
      }
    }
  }

  const validationErrors = await page.evaluate(() => {
    const errs = [];
    const nodes = document.querySelectorAll('[aria-invalid="true"], .error, .invalid-feedback');
    for (const n of nodes) {
      const style = window.getComputedStyle(n);
      if (style && style.display !== 'none' && style.visibility !== 'hidden') {
        const text = (n.textContent || n.getAttribute('aria-label') || '').trim();
        if (text) errs.push(text);
      }
    }
    return errs;
  });

  return {
    filledCount,
    readbackOk: mismatches.length === 0 && validationErrors.length === 0,
    mismatches,
    validationErrors,
  };
}
