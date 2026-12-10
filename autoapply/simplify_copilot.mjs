import { SIMPLIFY_EXTENSION_ID, detectInstalledSimplifyExtension } from './browser_config.mjs';
import { probeSimplifyExtension } from './cdp_bridge.mjs';

export { SIMPLIFY_EXTENSION_ID, detectInstalledSimplifyExtension, probeSimplifyExtension };

export const SIMPLIFY_DEFAULT_TIMEOUT_MS = 4500;
export const SIMPLIFY_DEFAULT_SETTLE_MS = 90;
export const SIMPLIFY_DEFAULT_FIRST_CHANGE_MS = 450;
export const SIMPLIFY_DEFAULT_POLL_MS = 20;

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeSelectorArray(selectorOrList, fallback = ['form', 'main', 'body']) {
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

/**
 * Compute deterministic match keys for a form field so pre/post Simplify snapshots
 * align reliably with ATS field extraction even across re-renders.
 */
export function buildFieldMatchKeys(field) {
  const keys = [];
  const type = normalizeText(field?.type || 'text').toLowerCase();
  const idAttr = normalizeText(field?.idAttr || field?.id || '').toLowerCase();
  const nameAttr = normalizeText(field?.nameAttr || field?.name || '').toLowerCase();
  const label = normalizeText(field?.label || '').replace(/\s*\*\s*$/, '').toLowerCase();

  if (idAttr) keys.push(`id:${type}:${idAttr}`, `id:${idAttr}`);
  if (nameAttr) keys.push(`name:${type}:${nameAttr}`);
  if (label) keys.push(`label:${type}:${label}`);
  if (field?.fieldKey) keys.push(String(field.fieldKey));
  return [...new Set(keys)];
}

/**
 * Determine whether an extracted ATS field was validly filled by Simplify Copilot
 * and must NOT be overwritten by AutoApply.
 */
export function isFieldValidlyFilledBySimplify(field, simplifyPass) {
  if (!field || !simplifyPass || !simplifyPass.filledFieldKeys || simplifyPass.filledFieldKeys.size === 0) {
    return false;
  }
  if (field.isInvalid === true) return false;
  const currentVal = normalizeText(field.currentValue || '');
  if (!currentVal) return false;
  if (field.inputType === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(currentVal)) {
    return false;
  }
  const keys = buildFieldMatchKeys(field);
  return keys.some(k => simplifyPass.filledFieldKeys.has(k));
}

/**
 * Strip non-serializable internal Sets from a Simplify pass report so telemetry
 * is strictly PII-free and JSON-safe.
 */
export function toPublicSimplifyReport(pass) {
  if (!pass || typeof pass !== 'object') {
    return {
      enabled: false,
      detected: false,
      triggered: false,
      settled: false,
      status: 'disabled',
      location: null,
      filledCount: 0,
      filledFieldLabels: [],
      resumeFilledBySimplify: false,
      remainingCount: 0,
      totalFields: 0,
      elapsedMs: 0,
    };
  }
  const out = {
    enabled: Boolean(pass.enabled),
    detected: Boolean(pass.detected),
    triggered: Boolean(pass.triggered),
    settled: Boolean(pass.settled),
    status: String(pass.status || 'not_detected'),
    location: pass.location ?? null,
    filledCount: Number(pass.filledCount || 0),
    filledFieldLabels: Array.isArray(pass.filledFieldLabels) ? pass.filledFieldLabels.map(String) : [],
    resumeFilledBySimplify: Boolean(pass.resumeFilledBySimplify),
    remainingCount: Number(pass.remainingCount || 0),
    totalFields: Number(pass.totalFields || 0),
    elapsedMs: Math.max(0, Math.round(Number(pass.elapsedMs || 0))),
  };
  if (Array.isArray(pass.steps) && pass.steps.length > 0) {
    out.steps = pass.steps;
  }
  return out;
}

async function inspectSimplifyInDom(pageOrFrame) {
  return pageOrFrame.evaluate((extensionId) => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => {
      if (!el || el.nodeType !== 1) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const isEnabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const AUTOFILL_TEXT_RE = /\b(?:autofill\s+this\s+page|autofill\s+application|autofill\s+form|fill\s+this\s+page|autofill)\b/i;
    const AUTOFILL_EXCLUDE_RE = /\b(?:autofill\s+with\s+resume|disable|settings|history|feedback|edit|turn\s+off|logout|sign\s+out)\b/i;
    const LAUNCHER_TEXT_RE = /\b(?:simplify|open\s+simplify|copilot)\b/i;
    const CONTAINER_RE = /simplify/i;
    const IGNORED_CONTAINER_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'FORM', 'LABEL', 'SCRIPT', 'STYLE', 'META', 'LINK', 'NOSCRIPT']);

    const isSimplifyContainer = el => {
      if (!el || el.nodeType !== 1 || IGNORED_CONTAINER_TAGS.has(el.tagName)) return false;
      const tag = el.tagName.toLowerCase();
      if (tag.startsWith('simplify-')) return true;
      if (el.hasAttribute('data-simplify') || el.hasAttribute('data-simplify-copilot') || el.hasAttribute('data-simplify-root')) {
        return true;
      }
      const id = String(el.id || '');
      const cls = typeof el.className === 'string' ? el.className : '';
      if (CONTAINER_RE.test(id) || CONTAINER_RE.test(cls)) return true;
      if (tag === 'iframe') {
        const src = String(el.getAttribute('src') || '');
        const title = String(el.getAttribute('title') || '');
        if (src.includes(extensionId) || CONTAINER_RE.test(src) || CONTAINER_RE.test(title)) return true;
      }
      return false;
    };

    const isAutofillTrigger = el => {
      if (!el || el.nodeType !== 1 || !isVisible(el) || !isEnabled(el)) return false;
      const tag = el.tagName.toLowerCase();
      const role = String(el.getAttribute('role') || '').toLowerCase();
      const clickable = tag === 'button' || role === 'button' || tag === 'a' ||
        el.hasAttribute('data-simplify-autofill') || el.getAttribute('data-action') === 'autofill';
      if (!clickable) return false;
      if (el.hasAttribute('data-simplify-autofill') || el.getAttribute('data-action') === 'autofill') return true;
      const testId = String(el.getAttribute('data-testid') || '');
      if (/simplify.*autofill|autofill.*simplify/i.test(testId)) return true;
      const label = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '');
      if (!label || AUTOFILL_EXCLUDE_RE.test(label)) return false;
      return AUTOFILL_TEXT_RE.test(label);
    };

    const isLauncherTrigger = el => {
      if (!el || el.nodeType !== 1 || !isVisible(el) || !isEnabled(el)) return false;
      const tag = el.tagName.toLowerCase();
      const role = String(el.getAttribute('role') || '').toLowerCase();
      const clickable = tag === 'button' || role === 'button' ||
        el.hasAttribute('data-simplify-toggle') || el.getAttribute('data-action') === 'toggle';
      if (!clickable) return false;
      if (el.hasAttribute('data-simplify-toggle') || el.getAttribute('data-action') === 'toggle') return true;
      const label = norm(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent || '');
      return Boolean(label && LAUNCHER_TEXT_RE.test(label) && !AUTOFILL_TEXT_RE.test(label));
    };

    let detected = false;
    let location = null;
    let hasAutofillButton = false;
    let hasLauncher = false;
    let triggerLabel = null;
    let hasSimplifyIframe = false;

    const stack = [[document.documentElement || document, false, false, 0]];
    while (stack.length > 0) {
      const [node, inShadow, insideSimplify, shadowDepth] = stack.pop();
      if (!node || shadowDepth > 5) continue;
      const children = node.children ? [...node.children] : [];
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const el = children[i];
        const isContainer = isSimplifyContainer(el);
        const nowInside = insideSimplify || isContainer;
        if (isContainer) {
          detected = true;
          if (!location) location = inShadow ? 'shadow_dom' : 'light_dom';
          if (el.tagName === 'IFRAME') hasSimplifyIframe = true;
        }
        if (nowInside) {
          if (!hasAutofillButton && isAutofillTrigger(el)) {
            hasAutofillButton = true;
            location = inShadow ? 'shadow_dom' : 'light_dom';
            triggerLabel = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || 'Autofill');
          } else if (!hasLauncher && isLauncherTrigger(el)) {
            hasLauncher = true;
            if (!location) location = inShadow ? 'shadow_dom' : 'light_dom';
          }
        }
        if (el.children && el.children.length > 0) {
          stack.push([el, inShadow, nowInside, shadowDepth]);
        }
        if (el.shadowRoot && shadowDepth < 5) {
          if (isContainer) detected = true;
          stack.push([el.shadowRoot, true, nowInside, shadowDepth + 1]);
        }
      }
    }

    const overlayPresent = Boolean(
      detected ||
      document.querySelector(`[id*="simplify" i], [class*="simplify" i], [data-simplify], iframe[src*="simplify"], iframe[src*="${extensionId}"]`),
    );

    return {
      detected: detected || overlayPresent,
      overlayPresent,
      hasAutofillButton,
      hasLauncher,
      location: location || (overlayPresent ? 'light_dom' : null),
      triggerLabel,
      hasSimplifyIframe,
    };
  }, SIMPLIFY_EXTENSION_ID).catch(() => ({
    detected: false,
    overlayPresent: false,
    hasAutofillButton: false,
    hasLauncher: false,
    location: null,
    triggerLabel: null,
    hasSimplifyIframe: false,
  }));
}

async function inspectSimplifyIframe(frame) {
  return frame.evaluate(() => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => {
      if (!el || el.nodeType !== 1) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const isEnabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const AUTOFILL_TEXT_RE = /\b(?:autofill\s+this\s+page|autofill\s+application|autofill\s+form|fill\s+this\s+page|autofill)\b/i;
    const AUTOFILL_EXCLUDE_RE = /\b(?:autofill\s+with\s+resume|disable|settings|history|feedback|edit)\b/i;
    const LAUNCHER_TEXT_RE = /\b(?:simplify|open\s+simplify|copilot)\b/i;

    const candidates = [...document.querySelectorAll('button, [role="button"], a, [data-simplify-autofill], [data-simplify-toggle]')];
    let hasAutofillButton = false;
    let hasLauncher = false;
    let triggerLabel = null;
    for (const el of candidates) {
      if (!isVisible(el) || !isEnabled(el)) continue;
      const label = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '');
      if (el.hasAttribute('data-simplify-autofill') || el.getAttribute('data-action') === 'autofill' ||
          (label && AUTOFILL_TEXT_RE.test(label) && !AUTOFILL_EXCLUDE_RE.test(label))) {
        hasAutofillButton = true;
        triggerLabel = label || 'Autofill';
        break;
      }
      if (el.hasAttribute('data-simplify-toggle') || el.getAttribute('data-action') === 'toggle' ||
          (label && LAUNCHER_TEXT_RE.test(label))) {
        hasLauncher = true;
      }
    }
    return { hasAutofillButton, hasLauncher, triggerLabel };
  }).catch(() => ({ hasAutofillButton: false, hasLauncher: false, triggerLabel: null }));
}

async function findSimplifyFrames(page) {
  const frames = typeof page.frames === 'function' ? page.frames() : [];
  const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : null;
  const matched = [];
  for (const frame of frames) {
    if (frame === mainFrame) continue;
    const url = String(frame.url?.() || '');
    const name = String(frame.name?.() || '');
    let isSimplify = url.includes(SIMPLIFY_EXTENSION_ID) || /simplify/i.test(url) || /simplify/i.test(name);
    if (!isSimplify) {
      try {
        const frameEl = await frame.frameElement();
        const meta = await frameEl.evaluate(el => ({
          id: el.id || '',
          title: el.getAttribute('title') || '',
          cls: typeof el.className === 'string' ? el.className : '',
          dataSimplify: el.hasAttribute('data-simplify') || el.hasAttribute('data-simplify-copilot'),
        })).catch(() => null);
        if (meta && (meta.dataSimplify || /simplify/i.test(`${meta.id} ${meta.title} ${meta.cls}`))) {
          isSimplify = true;
        }
      } catch {}
    }
    if (isSimplify) matched.push(frame);
  }
  return matched;
}

/**
 * Fast presence detection for Simplify Copilot across light DOM, open Shadow DOM, and iframes.
 */
export async function detectSimplifyCopilot(page) {
  const dom = await inspectSimplifyInDom(page);
  let detected = dom.detected;
  let hasAutofillButton = dom.hasAutofillButton;
  let hasLauncher = dom.hasLauncher;
  let location = dom.location;
  let triggerLabel = dom.triggerLabel;
  let matchedFrame = null;

  if (dom.hasSimplifyIframe || (!hasAutofillButton && typeof page.frames === 'function' && page.frames().length > 1)) {
    const simplifyFrames = await findSimplifyFrames(page);
    if (simplifyFrames.length > 0) {
      detected = true;
      for (const frame of simplifyFrames) {
        const info = await inspectSimplifyIframe(frame);
        if (info.hasAutofillButton) {
          hasAutofillButton = true;
          location = 'iframe';
          triggerLabel = info.triggerLabel;
          matchedFrame = frame;
          break;
        }
        if (info.hasLauncher && !hasLauncher) {
          hasLauncher = true;
          location = location || 'iframe';
          matchedFrame = frame;
        }
      }
    }
  }

  return {
    detected,
    overlayPresent: Boolean(detected || dom.overlayPresent),
    ready: Boolean(hasAutofillButton || hasLauncher),
    hasAutofillButton,
    hasLauncher,
    location,
    triggerLabel,
    passiveOverlayOnly: Boolean(detected && !hasAutofillButton && !hasLauncher),
    _frame: matchedFrame,
  };
}

/**
 * Capture a strictly PII-free snapshot of form field states (non-reversible value hashes + validity).
 */
export async function snapshotFormFields(page, { formSelector = ['form', 'main', 'body'] } = {}) {
  const selectors = normalizeSelectorArray(formSelector);
  return page.evaluate(({ rootSelectors }) => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const fnv1a = str => {
      let hash = 0x811c9dc5;
      for (let i = 0; i < str.length; i += 1) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16).padStart(8, '0');
    };
    const isVisible = el => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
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
    const makeKey = (type, idAttr, nameAttr, label, idx) => {
      if (idAttr) return `id:${type}:${idAttr.toLowerCase()}`;
      if (nameAttr) return `name:${type}:${nameAttr.toLowerCase()}`;
      if (label) return `label:${type}:${label.toLowerCase()}`;
      return `idx:${type}:${idx}`;
    };

    let root = null;
    for (const sel of rootSelectors) {
      const found = document.querySelector(sel);
      if (found) {
        root = found;
        break;
      }
    }
    root = root || document.body;

    const fields = [];
    const seenRadioNames = new Set();
    const seenContainers = new Set();
    let idx = 0;

    // 1. Toggle button groups
    const toggleContainers = [...root.querySelectorAll('.ashby-application-form-field-entry, [role="radiogroup"], [data-field-type="boolean"]')];
    for (const container of toggleContainers) {
      if (!isVisible(container) || seenContainers.has(container)) continue;
      if (container.querySelector('input:not([type="hidden"]), select, textarea')) continue;
      const buttons = [...container.querySelectorAll('button[type="button"], button:not([type="submit"]), [role="radio"]')].filter(isVisible);
      if (buttons.length < 2) continue;
      const lblEl = container.querySelector('.ashby-application-form-question-title, label, legend, [class*="label" i]');
      const label = norm(lblEl?.innerText || container.getAttribute('aria-label') || '').replace(/\s*\*\s*$/, '').trim();
      if (!label) continue;
      seenContainers.add(container);
      const selectedBtn = buttons.find(b =>
        b.getAttribute('aria-pressed') === 'true' ||
        b.getAttribute('aria-checked') === 'true' ||
        b.dataset.selected === 'true' ||
        /\b(?:selected|active|checked)\b/i.test(String(b.className || '')),
      );
      const val = selectedBtn ? norm(selectedBtn.innerText) : '';
      const idAttr = container.id || '';
      const nameAttr = container.getAttribute('data-name') || '';
      fields.push({
        fieldKey: makeKey('toggle', idAttr, nameAttr, label, ++idx),
        type: 'toggle',
        label,
        idAttr,
        nameAttr,
        filled: Boolean(val),
        valid: Boolean(val) && container.getAttribute('aria-invalid') !== 'true',
        valueHash: val ? fnv1a(val.toLowerCase()) : '',
        fileCount: 0,
        markedBySimplify: container.getAttribute('data-simplify-filled') === 'true',
      });
    }

    // 2. Comboboxes
    const comboboxes = [...root.querySelectorAll('[role="combobox"], input.select__input, .select__control input')];
    for (const cb of comboboxes) {
      if (!isVisible(cb.closest('.select__control') || cb)) continue;
      const container = cb.closest('.select__control, .field, .ashby-application-form-field-entry, .form-group') || cb.parentElement;
      if (container && seenContainers.has(container)) continue;
      const label = labelFor(cb).replace(/\s*\*\s*$/, '').trim();
      if (!label) continue;
      if (container) seenContainers.add(container);
      const singleValEl = container?.querySelector('.select__single-value, [class*="singleValue" i]');
      const val = norm(cb.value || singleValEl?.innerText || '');
      const idAttr = cb.id || '';
      const nameAttr = cb.getAttribute('name') || '';
      const invalid = cb.getAttribute('aria-invalid') === 'true';
      fields.push({
        fieldKey: makeKey('combobox', idAttr, nameAttr, label, ++idx),
        type: 'combobox',
        label,
        idAttr,
        nameAttr,
        filled: Boolean(val),
        valid: Boolean(val) && !invalid,
        valueHash: val ? fnv1a(val.toLowerCase()) : '',
        fileCount: 0,
        markedBySimplify: cb.getAttribute('data-simplify-filled') === 'true',
      });
    }

    // 3. Standard controls + file inputs
    const elements = [...root.querySelectorAll('input, select, textarea')];
    let resumeHasFile = false;
    for (const el of elements) {
      const tag = el.tagName.toLowerCase();
      const inputType = tag === 'input' ? (el.type || 'text').toLowerCase() : tag;
      if (['hidden', 'submit', 'button', 'image', 'reset', 'password'].includes(inputType)) continue;
      if (el.disabled || el.readOnly) continue;
      if (el.getAttribute('role') === 'combobox') continue;

      if (inputType === 'file') {
        const fc = el.files?.length || 0;
        if (fc > 0) resumeHasFile = true;
        const label = labelFor(el).replace(/\s*\*\s*$/, '').trim() || 'Resume';
        fields.push({
          fieldKey: makeKey('file', el.id || '', el.name || '', label, ++idx),
          type: 'file',
          label,
          idAttr: el.id || '',
          nameAttr: el.name || '',
          filled: fc > 0,
          valid: fc > 0,
          valueHash: fc > 0 ? fnv1a(`file:${fc}:${el.files[0]?.size || 0}`) : '',
          fileCount: fc,
          markedBySimplify: el.getAttribute('data-simplify-filled') === 'true',
        });
        continue;
      }

      if (!isVisible(el)) continue;

      if (inputType === 'radio') {
        const groupName = el.name || `anon_${idx}`;
        if (seenRadioNames.has(groupName)) continue;
        seenRadioNames.add(groupName);
        const radios = [...root.querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name)}"]`)].filter(isVisible);
        if (radios.length === 0) continue;
        const container = el.closest('fieldset, .application-question, .field, .ashby-application-form-field-entry, .form-group') || el.parentElement;
        const heading = container?.querySelector('legend, .application-label, .ashby-application-form-question-title, h3, h4, p, label');
        const label = norm(heading?.innerText || el.name || '').replace(/\s*\*\s*$/, '').trim();
        const checked = radios.find(r => r.checked);
        const val = checked ? norm(
          (checked.id && document.querySelector(`label[for="${CSS.escape(checked.id)}"]`)?.innerText) ||
          checked.closest('label')?.innerText ||
          checked.value || '',
        ) : '';
        fields.push({
          fieldKey: makeKey('radio', el.id || '', el.name || '', label, ++idx),
          type: 'radio',
          label,
          idAttr: el.id || '',
          nameAttr: el.name || '',
          filled: Boolean(val),
          valid: Boolean(val) && !radios.some(r => r.getAttribute('aria-invalid') === 'true'),
          valueHash: val ? fnv1a(val.toLowerCase()) : '',
          fileCount: 0,
          markedBySimplify: radios.some(r => r.getAttribute('data-simplify-filled') === 'true'),
        });
        continue;
      }

      const label = labelFor(el).replace(/\s*\*\s*$/, '').trim();
      const idAttr = el.id || '';
      const nameAttr = el.name || '';
      const ariaInvalid = el.getAttribute('aria-invalid') === 'true';

      if (tag === 'select') {
        const selOpt = el.selectedOptions?.[0];
        const selText = selOpt ? norm(selOpt.textContent) : '';
        const isPlaceholder = !selOpt || !selOpt.value || /^(?:select|choose|--|please\s+select)/i.test(selText);
        const val = isPlaceholder ? '' : selText;
        fields.push({
          fieldKey: makeKey('select', idAttr, nameAttr, label, ++idx),
          type: 'select',
          label,
          idAttr,
          nameAttr,
          filled: Boolean(val),
          valid: Boolean(val) && !ariaInvalid && (typeof el.checkValidity !== 'function' || el.checkValidity()),
          valueHash: val ? fnv1a(val.toLowerCase()) : '',
          fileCount: 0,
          markedBySimplify: el.getAttribute('data-simplify-filled') === 'true',
        });
        continue;
      }

      if (inputType === 'checkbox') {
        const checked = Boolean(el.checked);
        fields.push({
          fieldKey: makeKey('checkbox', idAttr, nameAttr, label, ++idx),
          type: 'checkbox',
          label,
          idAttr,
          nameAttr,
          filled: checked,
          valid: checked && !ariaInvalid,
          valueHash: checked ? fnv1a('checked') : '',
          fileCount: 0,
          markedBySimplify: el.getAttribute('data-simplify-filled') === 'true',
        });
        continue;
      }

      const val = norm(el.value || '');
      const emailOk = inputType !== 'email' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val);
      const valid = Boolean(val) &&
        !ariaInvalid &&
        emailOk &&
        (typeof el.checkValidity !== 'function' || el.checkValidity());
      const fType = tag === 'textarea' ? 'textarea' : 'text';
      fields.push({
        fieldKey: makeKey(fType, idAttr, nameAttr, label, ++idx),
        type: fType,
        label,
        idAttr,
        nameAttr,
        filled: Boolean(val),
        valid,
        valueHash: val ? fnv1a(val) : '',
        fileCount: 0,
        markedBySimplify: el.getAttribute('data-simplify-filled') === 'true',
      });
    }

    const nonFile = fields.filter(f => f.type !== 'file');
    return {
      totalFields: nonFile.length,
      filledCount: nonFile.filter(f => f.filled && f.valid).length,
      resumeHasFile,
      fields,
    };
  }, { rootSelectors: selectors });
}

async function clickSimplifyActionInDom(page, kind) {
  return page.evaluate(({ actionKind, extensionId }) => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => {
      if (!el || el.nodeType !== 1) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const isEnabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const AUTOFILL_TEXT_RE = /\b(?:autofill\s+this\s+page|autofill\s+application|autofill\s+form|fill\s+this\s+page|autofill)\b/i;
    const AUTOFILL_EXCLUDE_RE = /\b(?:autofill\s+with\s+resume|disable|settings|history|feedback|edit|turn\s+off|logout|sign\s+out)\b/i;
    const LAUNCHER_TEXT_RE = /\b(?:simplify|open\s+simplify|copilot)\b/i;
    const CONTAINER_RE = /simplify/i;
    const IGNORED_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'FORM', 'LABEL', 'SCRIPT', 'STYLE', 'META', 'LINK']);

    const isContainer = el => {
      if (!el || el.nodeType !== 1 || IGNORED_TAGS.has(el.tagName)) return false;
      const tag = el.tagName.toLowerCase();
      if (tag.startsWith('simplify-')) return true;
      if (el.hasAttribute('data-simplify') || el.hasAttribute('data-simplify-copilot') || el.hasAttribute('data-simplify-root')) return true;
      const id = String(el.id || '');
      const cls = typeof el.className === 'string' ? el.className : '';
      return CONTAINER_RE.test(id) || CONTAINER_RE.test(cls) ||
        (tag === 'iframe' && String(el.getAttribute('src') || '').includes(extensionId));
    };

    const matchesTarget = el => {
      if (!isVisible(el) || !isEnabled(el)) return false;
      const tag = el.tagName.toLowerCase();
      const role = String(el.getAttribute('role') || '').toLowerCase();
      const clickable = tag === 'button' || role === 'button' || tag === 'a' ||
        el.hasAttribute('data-simplify-autofill') || el.hasAttribute('data-simplify-toggle') ||
        el.getAttribute('data-action') === 'autofill' || el.getAttribute('data-action') === 'toggle';
      if (!clickable) return false;
      const label = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '');
      if (actionKind === 'autofill') {
        if (el.hasAttribute('data-simplify-autofill') || el.getAttribute('data-action') === 'autofill') return true;
        const testId = String(el.getAttribute('data-testid') || '');
        if (/simplify.*autofill|autofill.*simplify/i.test(testId)) return true;
        return Boolean(label && AUTOFILL_TEXT_RE.test(label) && !AUTOFILL_EXCLUDE_RE.test(label));
      }
      if (el.hasAttribute('data-simplify-toggle') || el.getAttribute('data-action') === 'toggle') return true;
      return Boolean(label && LAUNCHER_TEXT_RE.test(label) && !AUTOFILL_TEXT_RE.test(label));
    };

    const stack = [[document.documentElement || document, false, 0]];
    while (stack.length > 0) {
      const [node, insideSimplify, shadowDepth] = stack.pop();
      if (!node || shadowDepth > 5) continue;
      const children = node.children ? [...node.children] : [];
      for (let i = 0; i < children.length; i += 1) {
        const el = children[i];
        const nowInside = insideSimplify || isContainer(el);
        if (nowInside && matchesTarget(el)) {
          el.click();
          return true;
        }
        if (el.shadowRoot && shadowDepth < 5) {
          stack.push([el.shadowRoot, nowInside, shadowDepth + 1]);
        }
        if (el.children && el.children.length > 0) {
          stack.push([el, nowInside, shadowDepth]);
        }
      }
    }
    return false;
  }, { actionKind: kind, extensionId: SIMPLIFY_EXTENSION_ID }).catch(() => false);
}

async function clickSimplifyActionInFrame(frame, kind) {
  return frame.evaluate((actionKind) => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = el => {
      if (!el || el.nodeType !== 1) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const isEnabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const AUTOFILL_TEXT_RE = /\b(?:autofill\s+this\s+page|autofill\s+application|autofill\s+form|fill\s+this\s+page|autofill)\b/i;
    const AUTOFILL_EXCLUDE_RE = /\b(?:autofill\s+with\s+resume|disable|settings|history|feedback|edit)\b/i;
    const LAUNCHER_TEXT_RE = /\b(?:simplify|open\s+simplify|copilot)\b/i;

    const candidates = [...document.querySelectorAll('button, [role="button"], a, [data-simplify-autofill], [data-simplify-toggle]')];
    for (const el of candidates) {
      if (!isVisible(el) || !isEnabled(el)) continue;
      const label = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '');
      if (actionKind === 'autofill') {
        if (el.hasAttribute('data-simplify-autofill') || el.getAttribute('data-action') === 'autofill' ||
            (label && AUTOFILL_TEXT_RE.test(label) && !AUTOFILL_EXCLUDE_RE.test(label))) {
          el.click();
          return true;
        }
      } else if (el.hasAttribute('data-simplify-toggle') || el.getAttribute('data-action') === 'toggle' ||
          (label && LAUNCHER_TEXT_RE.test(label) && !AUTOFILL_TEXT_RE.test(label))) {
        el.click();
        return true;
      }
    }
    return false;
  }, kind).catch(() => false);
}

async function installActivityObserver(page, formSelectors) {
  await page.evaluate(({ rootSelectors }) => {
    let root = null;
    for (const sel of rootSelectors) {
      const found = document.querySelector(sel);
      if (found) {
        root = found;
        break;
      }
    }
    root = root || document.body;

    // Clean any prior tracker
    if (window.__autoapplySimplifyMonitor?.cleanup) {
      try { window.__autoapplySimplifyMonitor.cleanup(); } catch {}
    }

    const state = {
      events: 0,
      lastEventAt: 0,
    };
    const bump = () => {
      state.events += 1;
      state.lastEventAt = performance.now();
    };
    const onInput = () => bump();
    const onChange = () => bump();
    root.addEventListener('input', onInput, true);
    root.addEventListener('change', onChange, true);

    const observer = new MutationObserver(mutations => {
      for (const m of mutations) {
        if (m.type === 'attributes' || m.type === 'childList') {
          bump();
          break;
        }
      }
    });
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['value', 'checked', 'selected', 'aria-checked', 'aria-pressed', 'aria-selected', 'aria-invalid', 'data-simplify-filled', 'class'],
    });

    window.__autoapplySimplifyMonitor = {
      state,
      cleanup() {
        observer.disconnect();
        root.removeEventListener('input', onInput, true);
        root.removeEventListener('change', onChange, true);
        delete window.__autoapplySimplifyMonitor;
      },
    };
  }, { rootSelectors: formSelectors }).catch(() => null);
}

async function cleanupActivityObserver(page) {
  await page.evaluate(() => {
    if (window.__autoapplySimplifyMonitor?.cleanup) {
      try { window.__autoapplySimplifyMonitor.cleanup(); } catch {}
    }
  }).catch(() => null);
}

async function readSettleProbe(page, formSelectors) {
  return page.evaluate(({ rootSelectors }) => {
    const fnv1a = str => {
      let hash = 0x811c9dc5;
      for (let i = 0; i < str.length; i += 1) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16).padStart(8, '0');
    };
    let root = null;
    for (const sel of rootSelectors) {
      const found = document.querySelector(sel);
      if (found) {
        root = found;
        break;
      }
    }
    root = root || document.body;

    // Lightweight form values digest (PII-free hash only)
    const parts = [];
    for (const el of root.querySelectorAll('input, select, textarea')) {
      const tag = el.tagName.toLowerCase();
      const t = tag === 'input' ? (el.type || 'text').toLowerCase() : tag;
      if (['hidden', 'submit', 'button', 'image', 'reset', 'password'].includes(t)) continue;
      if (t === 'file') {
        parts.push(`f:${el.files?.length || 0}:${el.files?.[0]?.size || 0}`);
      } else if (t === 'checkbox' || t === 'radio') {
        parts.push(`${t}:${el.checked ? 1 : 0}`);
      } else {
        parts.push(`${t}:${fnv1a(String(el.value || '').trim())}`);
      }
    }
    for (const btn of root.querySelectorAll('[role="radiogroup"] button, .ashby-application-form-field-entry button, [data-field-type="boolean"] button')) {
      const pressed = btn.getAttribute('aria-pressed') === 'true' ||
        btn.getAttribute('aria-checked') === 'true' ||
        btn.dataset.selected === 'true' ||
        /\b(?:selected|active|checked)\b/i.test(String(btn.className || ''));
      if (pressed) parts.push(`t:${fnv1a(String(btn.innerText || '').trim())}`);
    }

    // Check Simplify widget busy/done status across light + open shadow DOM (tree walk)
    let isBusy = false;
    let isDone = false;
    const statusStack = [[document.documentElement || document, false, 0]];
    while (statusStack.length > 0) {
      const [node, insideSimplify, shadowDepth] = statusStack.pop();
      if (!node || shadowDepth > 5) continue;
      const children = node.children ? [...node.children] : [];
      for (let i = 0; i < children.length; i += 1) {
        const el = children[i];
        const tag = el.tagName.toLowerCase();
        const isSim = insideSimplify || tag.startsWith('simplify-') ||
          el.hasAttribute('data-simplify') || el.hasAttribute('data-simplify-copilot') ||
          /simplify/i.test(`${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`);
        if (isSim) {
          const stAttr = String(el.getAttribute('data-simplify-status') || '').toLowerCase();
          if (stAttr === 'filling' || stAttr === 'loading' || el.getAttribute('aria-busy') === 'true') {
            isBusy = true;
          } else if (stAttr === 'done' || stAttr === 'complete' || stAttr === 'completed') {
            isDone = true;
          }
        }
        if (el.shadowRoot && shadowDepth < 5) {
          statusStack.push([el.shadowRoot, isSim, shadowDepth + 1]);
        }
        if (el.children && el.children.length > 0) {
          statusStack.push([el, isSim, shadowDepth]);
        }
      }
    }

    const mon = window.__autoapplySimplifyMonitor?.state;
    return {
      digest: fnv1a(parts.join('|')),
      events: mon ? mon.events : 0,
      isBusy,
      isDone,
    };
  }, { rootSelectors: formSelectors }).catch(() => ({
    digest: '',
    events: 0,
    isBusy: false,
    isDone: false,
  }));
}

/**
 * Execute the Simplify Copilot-first pass on an application page (or single Workday step):
 * 1. Fast presence detection across Light DOM, Shadow DOM, and iframes.
 * 2. Capture PII-free pre-fill field snapshot.
 * 3. Expand launcher if minimized and trigger Simplify's "Autofill this page" action.
 * 4. Dynamically wait for DOM mutations / field value changes to settle (no wasteful fixed sleep).
 * 5. Capture post-fill snapshot and compute exact PII-free set of Simplify-filled fields.
 */
export async function runSimplifyFirstPass(page, {
  enabled = true,
  formSelector = ['form', 'main', 'body'],
  timeoutMs = SIMPLIFY_DEFAULT_TIMEOUT_MS,
  settleQuietMs = SIMPLIFY_DEFAULT_SETTLE_MS,
  firstChangeTimeoutMs = SIMPLIFY_DEFAULT_FIRST_CHANGE_MS,
  pollIntervalMs = SIMPLIFY_DEFAULT_POLL_MS,
  launcherWaitMs = 500,
} = {}) {
  const startedAt = performance.now();
  const selectors = normalizeSelectorArray(formSelector);

  const emptyResult = (overrides = {}) => ({
    enabled,
    detected: false,
    triggered: false,
    settled: false,
    status: 'not_detected',
    location: null,
    filledCount: 0,
    filledFieldLabels: [],
    filledFieldKeys: new Set(),
    resumeFilledBySimplify: false,
    remainingCount: 0,
    totalFields: 0,
    elapsedMs: Math.round(performance.now() - startedAt),
    ...overrides,
  });

  if (!enabled) {
    return emptyResult({ enabled: false, status: 'disabled' });
  }

  let detection = await detectSimplifyCopilot(page);
  if (!detection.detected) {
    return emptyResult({ status: 'not_detected' });
  }

  // Expand minimized Simplify launcher if no autofill button is visible yet
  if (!detection.hasAutofillButton && detection.hasLauncher) {
    const clickedLauncher = detection.location === 'iframe' && detection._frame
      ? await clickSimplifyActionInFrame(detection._frame, 'launcher')
      : await clickSimplifyActionInDom(page, 'launcher');
    if (clickedLauncher) {
      // Immediate check first (synchronous click handlers expand within same turn)
      detection = await detectSimplifyCopilot(page);
      if (!detection.hasAutofillButton) {
        const expandWait = Math.max(80, launcherWaitMs);
        await page.waitForFunction(() => {
          const checkRoot = (root, depth) => {
            if (!root || depth > 5) return false;
            const els = root.querySelectorAll
              ? root.querySelectorAll('button, [role="button"], a, [data-simplify-autofill], [data-action="autofill"]')
              : [];
            for (const el of els) {
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              if (el.hasAttribute('data-simplify-autofill') || el.getAttribute('data-action') === 'autofill') return true;
              const txt = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
              if (/\b(?:autofill\s+this\s+page|autofill\s+application|autofill\s+form|fill\s+this\s+page|autofill)\b/i.test(txt) &&
                  !/\b(?:autofill\s+with\s+resume|disable|settings)\b/i.test(txt)) return true;
            }
            const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
            for (const node of all) {
              if (node.shadowRoot && checkRoot(node.shadowRoot, depth + 1)) return true;
            }
            return false;
          };
          return checkRoot(document, 0);
        }, null, { timeout: expandWait }).catch(() => null);
        detection = await detectSimplifyCopilot(page);
      }
    }
  }

  if (!detection.hasAutofillButton) {
    return emptyResult({
      detected: true,
      location: detection.location,
      status: 'no_autofill_trigger',
    });
  }

  const preSnapshot = await snapshotFormFields(page, { formSelector: selectors });
  const hasUnfilledFileInput = preSnapshot.fields.some(f => f.type === 'file' && !f.filled);
  if (preSnapshot.totalFields === 0 && !hasUnfilledFileInput) {
    return emptyResult({
      detected: true,
      location: detection.location,
      status: 'no_fields',
      totalFields: 0,
      remainingCount: 0,
    });
  }
  const preByKey = new Map(preSnapshot.fields.map(f => [f.fieldKey, f]));

  await installActivityObserver(page, selectors);
  let triggered = false;
  let settled = false;

  try {
    const initialProbe = await readSettleProbe(page, selectors);
    triggered = detection.location === 'iframe' && detection._frame
      ? await clickSimplifyActionInFrame(detection._frame, 'autofill')
      : await clickSimplifyActionInDom(page, 'autofill');

    if (!triggered) {
      return emptyResult({
        detected: true,
        triggered: false,
        location: detection.location,
        status: 'trigger_failed',
        totalFields: preSnapshot.totalFields,
        remainingCount: Math.max(0, preSnapshot.totalFields - preSnapshot.filledCount),
      });
    }

    // Dynamic settling inside the browser in ONE single evaluate() call (zero IPC polling chatter):
    // watches MutationObserver + input/change events + shadow-DOM Simplify status and resolves immediately on settle.
    const effectiveTimeout = Math.max(150, Number(timeoutMs) || SIMPLIFY_DEFAULT_TIMEOUT_MS);
    const effectiveSettleQuiet = Math.max(35, Number(settleQuietMs) || SIMPLIFY_DEFAULT_SETTLE_MS);
    const effectiveFirstChange = Math.min(
      Math.max(120, Number(firstChangeTimeoutMs) || SIMPLIFY_DEFAULT_FIRST_CHANGE_MS),
      effectiveTimeout,
    );
    const stepMs = Math.max(15, Math.min(40, Number(pollIntervalMs) || SIMPLIFY_DEFAULT_POLL_MS));

    const settleResult = await page.evaluate(({
      rootSelectors,
      initDigest,
      initEvents,
      hardTimeoutMs,
      settleQuiet,
      firstChangeTimeout,
      tickMs,
    }) => new Promise(resolveSettle => {
      const fnv1a = str => {
        let hash = 0x811c9dc5;
        for (let i = 0; i < str.length; i += 1) {
          hash ^= str.charCodeAt(i);
          hash = Math.imul(hash, 0x01000193);
        }
        return (hash >>> 0).toString(16).padStart(8, '0');
      };
      let root = null;
      for (const sel of rootSelectors) {
        const found = document.querySelector(sel);
        if (found) { root = found; break; }
      }
      root = root || document.body;

      const sample = () => {
        const parts = [];
        for (const el of root.querySelectorAll('input, select, textarea')) {
          const tag = el.tagName.toLowerCase();
          const t = tag === 'input' ? (el.type || 'text').toLowerCase() : tag;
          if (['hidden', 'submit', 'button', 'image', 'reset', 'password'].includes(t)) continue;
          if (t === 'file') parts.push(`f:${el.files?.length || 0}:${el.files?.[0]?.size || 0}`);
          else if (t === 'checkbox' || t === 'radio') parts.push(`${t}:${el.checked ? 1 : 0}`);
          else parts.push(`${t}:${fnv1a(String(el.value || '').trim())}`);
        }
        for (const btn of root.querySelectorAll('[role="radiogroup"] button, .ashby-application-form-field-entry button, [data-field-type="boolean"] button')) {
          const pressed = btn.getAttribute('aria-pressed') === 'true' ||
            btn.getAttribute('aria-checked') === 'true' ||
            btn.dataset.selected === 'true' ||
            /\b(?:selected|active|checked)\b/i.test(String(btn.className || ''));
          if (pressed) parts.push(`t:${fnv1a(String(btn.innerText || '').trim())}`);
        }
        let isBusy = false;
        let isDone = false;
        const statusStack = [[document.documentElement || document, false, 0]];
        while (statusStack.length > 0) {
          const [node, insideSim, depth] = statusStack.pop();
          if (!node || depth > 5) continue;
          const children = node.children;
          if (!children) continue;
          for (let i = 0; i < children.length; i += 1) {
            const el = children[i];
            const tag = el.tagName.toLowerCase();
            const isSim = insideSim || tag.startsWith('simplify-') ||
              el.hasAttribute('data-simplify') || el.hasAttribute('data-simplify-copilot') ||
              /simplify/i.test(`${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`);
            if (isSim) {
              const stAttr = String(el.getAttribute('data-simplify-status') || '').toLowerCase();
              if (stAttr === 'filling' || stAttr === 'loading' || el.getAttribute('aria-busy') === 'true') {
                isBusy = true;
              } else if (stAttr === 'done' || stAttr === 'complete' || stAttr === 'completed') {
                isDone = true;
              }
            }
            if (el.shadowRoot && depth < 5) statusStack.push([el.shadowRoot, isSim, depth + 1]);
            if (el.children && el.children.length > 0) statusStack.push([el, isSim, depth]);
          }
        }
        const mon = window.__autoapplySimplifyMonitor?.state;
        return { digest: fnv1a(parts.join('|')), events: mon ? mon.events : 0, isBusy, isDone };
      };

      const start = performance.now();
      let lastDigest = initDigest;
      let lastEvents = initEvents;
      let sawActivity = false;
      let lastActivityAt = start;
      let finished = false;
      let timerId = null;

      const done = val => {
        if (finished) return;
        finished = true;
        if (timerId !== null) clearTimeout(timerId);
        resolveSettle(val);
      };

      const check = () => {
        const now = performance.now();
        const p = sample();
        if (p.digest !== lastDigest || p.events !== lastEvents) {
          lastDigest = p.digest;
          lastEvents = p.events;
          sawActivity = true;
          lastActivityAt = now;
        }
        if (p.isDone && !p.isBusy) {
          if (now - lastActivityAt >= Math.min(20, settleQuiet)) {
            return done(true);
          }
        }
        if (sawActivity && !p.isBusy && (now - lastActivityAt >= settleQuiet)) {
          return done(true);
        }
        if (!sawActivity && !p.isBusy && (now - start >= firstChangeTimeout)) {
          return done(false);
        }
        if (now - start >= hardTimeoutMs) {
          return done(sawActivity);
        }
        timerId = setTimeout(check, tickMs);
      };

      // Check on next tick/microtask so synchronous Simplify click handlers settle in <20ms
      timerId = setTimeout(check, Math.min(15, tickMs));
    }), {
      rootSelectors: selectors,
      initDigest: initialProbe.digest,
      initEvents: initialProbe.events,
      hardTimeoutMs: effectiveTimeout,
      settleQuiet: effectiveSettleQuiet,
      firstChangeTimeout: effectiveFirstChange,
      tickMs: stepMs,
    }).catch(() => false);
    settled = Boolean(
      settleResult === true ||
      settleResult?.settled === true ||
      (settleResult?.isDone === true && !settleResult?.isBusy),
    );
  } finally {
    await cleanupActivityObserver(page);
  }

  const postSnapshot = await snapshotFormFields(page, { formSelector: selectors });
  const filledFieldKeys = new Set();
  const filledFieldLabels = [];
  let filledCount = 0;
  let resumeFilledBySimplify = Boolean(postSnapshot.resumeHasFile && !preSnapshot.resumeHasFile);

  for (const postField of postSnapshot.fields) {
    if (postField.type === 'file') {
      const preFile = preByKey.get(postField.fieldKey);
      if (postField.fileCount > (preFile?.fileCount || 0)) {
        resumeFilledBySimplify = true;
      }
      continue;
    }
    if (!postField.filled || !postField.valid) continue;
    const preField = preByKey.get(postField.fieldKey);
    const changed = !preField || !preField.filled || preField.valueHash !== postField.valueHash;
    if (changed || postField.markedBySimplify) {
      filledCount += 1;
      for (const k of buildFieldMatchKeys(postField)) {
        filledFieldKeys.add(k);
      }
      if (postField.label) filledFieldLabels.push(postField.label);
    }
  }

  const remainingCount = Math.max(0, postSnapshot.totalFields - postSnapshot.filledCount);
  const status = filledCount === 0
    ? 'no_changes'
    : remainingCount === 0
      ? 'filled'
      : 'partial_fill';

  return {
    enabled: true,
    detected: true,
    triggered: true,
    settled,
    status,
    location: detection.location,
    filledCount,
    filledFieldLabels: [...new Set(filledFieldLabels)],
    filledFieldKeys,
    resumeFilledBySimplify,
    remainingCount,
    totalFields: postSnapshot.totalFields,
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}
