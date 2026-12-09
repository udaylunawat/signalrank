import { basename } from 'node:path';
import { matchOptionValue } from './form_answers.mjs';

const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const escapeRegex = (s) => String(s ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PLACEHOLDER_RE = /^(?:select(?:\.{3})?|choose(?:\.{3})?|--|please select|select one)$/i;
const YES_RE = /^(?:yes|true|agree|accept|checked|1)$/i;

export function normalizeSelectorList(selectorOrList, fallback = []) {
  if (Array.isArray(selectorOrList)) {
    const cleaned = selectorOrList.map((s) => String(s ?? '').trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : fallback;
  }
  if (typeof selectorOrList === 'string' && selectorOrList.trim()) {
    const parts = selectorOrList.split(',').map((s) => s.trim()).filter(Boolean);
    return parts.length > 0 ? parts : fallback;
  }
  return fallback;
}

export function matchYesNoOption(options, rawValue) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const val = normalize(rawValue).toLowerCase();
  if (!val) return null;
  const isYes = /^(?:yes|true|y|1)$/i.test(val);
  const isNo = /^(?:no|false|n|0)$/i.test(val);
  if (!isYes && !isNo) return null;
  const target = isYes ? /^yes\b/i : /^no\b/i;
  return options.find((opt) => target.test(normalize(opt))) || null;
}

export function matchBestOption(options, rawValue) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const val = normalize(rawValue);
  if (!val) return null;
  const strict = matchOptionValue(val, options);
  if (strict) return strict;
  return matchYesNoOption(options, val);
}

export async function openComboboxAndReadOptions(page, locator, { timeoutMs = 600 } = {}) {
  await locator.click({ force: true });
  const optSel = '[role="option"], .select__option, [class*="select__option"]';
  await page.locator(optSel).first().waitFor({ state: 'visible', timeout: timeoutMs }).catch(() => null);
  const options = await page.evaluate((sel) => {
    const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && el.getBoundingClientRect().height > 0;
    };
    return [...document.querySelectorAll(sel)].filter(isVisible).map((el) => norm(el.innerText)).filter(Boolean);
  }, optSel).catch(() => []);
  return [...new Set(options)];
}

/**
 * Layer-1 AX-tree + DOM form field extractor.
 * Tags each extracted control with `data-autoapply-field` (or `options.tagAttribute`).
 */
export async function extractAccessibleFormFields(page, options = {}) {
  const rootSelectors = normalizeSelectorList(options.formSelector, ['form', 'main', 'body']);
  const tagAttr = options.tagAttribute || 'data-autoapply-field';

  return page.evaluate(({ selectors, attr }) => {
    const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVisible = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const isControlVisible = (el) => {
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

    let root = null;
    for (const sel of selectors) {
      const found = document.querySelector(sel);
      if (found) {
        root = found;
        break;
      }
    }
    root = root || document.body;

    for (const old of document.querySelectorAll(`[${attr}]`)) {
      old.removeAttribute(attr);
    }

    const labelFor = (el) => {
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
        const parts = ariaLabelledBy.split(/\s+/).map((id) => norm(document.getElementById(id)?.innerText)).filter(Boolean);
        if (parts.length) return parts.join(' ');
      }
      const ariaLabel = norm(el.getAttribute('aria-label'));
      if (ariaLabel && !/^(?:type your response|select\.{0,3}|choose\.{0,3}|--)$/i.test(ariaLabel)) return ariaLabel;
      const findLabelIn = (c) => {
        if (!c) return '';
        const primary = [...c.querySelectorAll(
          '.application-label, .ashby-application-form-question-title, legend, label, [class*="question-title" i]',
        )].find((node) => !node.closest('select'));
        if (primary && norm(primary.innerText)) return norm(primary.innerText);
        const secondary = [...c.querySelectorAll('.text, [class*="label" i]')].find((node) => !node.closest('select'));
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

    // 1. ARIA / Ashby Yes-No button toggle groups
    const toggleContainers = [...root.querySelectorAll('.ashby-application-form-field-entry, [role="radiogroup"], [data-field-type="boolean"]')];
    for (const container of toggleContainers) {
      if (!isVisible(container) || seenContainers.has(container)) continue;
      if (container.querySelector('input:not([type="hidden"]), select, textarea')) continue;
      const buttons = [...container.querySelectorAll('button[type="button"], button:not([type="submit"]), [role="radio"]')].filter(isVisible);
      const optionLabels = buttons.map((b) => norm(b.innerText)).filter(Boolean);
      if (buttons.length >= 2 && optionLabels.length >= 2) {
        const lblEl = container.querySelector('.ashby-application-form-question-title, label, legend, [class*="label" i]');
        const rawLabel = norm(lblEl?.innerText || container.getAttribute('aria-label') || '');
        if (!rawLabel) continue;
        const fieldId = `f_${++seq}`;
        container.setAttribute(attr, fieldId);
        seenContainers.add(container);
        const activeBtn = buttons.find((b) => b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-checked') === 'true');
        fields.push({
          fieldId,
          type: 'toggle',
          inputType: 'toggle',
          axRole: container.getAttribute('role') || 'radiogroup',
          axName: rawLabel.replace(/\s*[*✱]\s*$/, '').trim(),
          label: rawLabel.replace(/\s*[*✱]\s*$/, '').trim(),
          rawLabel,
          required: isRequiredFor(container, rawLabel),
          nameAttr: container.getAttribute('data-name') || '',
          idAttr: container.id || '',
          options: optionLabels,
          currentValue: activeBtn ? norm(activeBtn.innerText) : '',
        });
      }
    }

    // 2. React-Select / custom comboboxes / Workday selectWidget
    const comboboxes = [...root.querySelectorAll('[role="combobox"], input.select__input, .select__control input, button[aria-haspopup="listbox"], [data-automation-id="selectWidget"], [data-automation-id="multiSelectContainer"]')];
    for (const cb of comboboxes) {
      if (!isVisible(cb.closest('.select__control') || cb)) continue;
      const container = cb.closest('.select__control, .field, .ashby-application-form-field-entry, .form-group') || cb.parentElement;
      if (container && seenContainers.has(container)) continue;
      const rawLabel = labelFor(cb);
      if (!rawLabel) continue;
      const fieldId = `f_${++seq}`;
      cb.setAttribute(attr, fieldId);
      if (container) seenContainers.add(container);
      const listId = cb.getAttribute('aria-controls') || cb.getAttribute('aria-owns');
      const listbox = listId ? document.getElementById(listId) : null;
      const inlineOptions = listbox
        ? [...listbox.querySelectorAll('[role="option"]')].map((o) => norm(o.innerText)).filter(Boolean)
        : [];
      const cleanLabel = rawLabel.replace(/\s*[*✱]\s*$/, '').trim();
      fields.push({
        fieldId,
        type: 'combobox',
        inputType: 'combobox',
        axRole: cb.getAttribute('role') || 'combobox',
        axName: cleanLabel,
        label: cleanLabel,
        rawLabel,
        required: isRequiredFor(cb, rawLabel),
        nameAttr: cb.getAttribute('name') || '',
        idAttr: cb.id || '',
        options: inlineOptions,
        currentValue: norm(cb.tagName === 'BUTTON' ? cb.textContent : (cb.value || '')),
      });
    }

    // 3. Standard inputs, selects, textareas
    const elements = [...root.querySelectorAll('input, select, textarea')];
    for (const el of elements) {
      if (el.hasAttribute(attr)) continue;
      const tag = el.tagName.toLowerCase();
      const inputType = tag === 'input' ? (el.type || 'text').toLowerCase() : tag;
      if (['hidden', 'submit', 'button', 'image', 'reset', 'password', 'file'].includes(inputType)) continue;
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
        const optLabels = [];
        for (const r of radios) {
          r.setAttribute(attr, fieldId);
          const optLabel = norm(
            (r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)?.innerText) ||
            r.closest('label')?.innerText ||
            r.closest('.ashby-application-form-input-radio-group-option, [class*="radio-group-option" i], [class*="radioOption" i]')?.innerText ||
            r.parentElement?.querySelector('label')?.innerText ||
            r.value ||
            '',
          );
          r.setAttribute('data-autoapply-option', optLabel);
          if (optLabel) optLabels.push(optLabel);
        }
        const checked = radios.find((r) => r.checked);
        const cleanLabel = rawLabel.replace(/\s*[*✱]\s*$/, '').trim();
        fields.push({
          fieldId,
          type: 'radio',
          inputType: 'radio',
          axRole: 'radiogroup',
          axName: cleanLabel,
          label: cleanLabel,
          rawLabel,
          required: radios.some((r) => isRequiredFor(r, rawLabel)),
          nameAttr: el.name || '',
          idAttr: el.id || '',
          options: optLabels,
          currentValue: checked ? norm(checked.getAttribute('data-autoapply-option') || checked.value) : '',
        });
        continue;
      }

      const rawLabel = labelFor(el);
      const cleanLabel = rawLabel.replace(/\s*[*✱]\s*$/, '').trim();
      const fieldId = `f_${++seq}`;
      el.setAttribute(attr, fieldId);

      if (tag === 'select') {
        const selectOpts = [...el.options]
          .filter((o) => !o.disabled && norm(o.textContent) && !/^(?:select|choose|--|please select)/i.test(norm(o.textContent)))
          .map((o) => norm(o.textContent));
        const selected = el.selectedOptions?.[0];
        const selectedLabel = selected && selected.value ? norm(selected.textContent) : '';
        fields.push({
          fieldId,
          type: 'select',
          inputType: 'select',
          axRole: 'combobox',
          axName: cleanLabel,
          label: cleanLabel,
          rawLabel,
          required: isRequiredFor(el, rawLabel),
          nameAttr: el.name || '',
          idAttr: el.id || '',
          options: selectOpts,
          currentValue: selectedLabel,
        });
        continue;
      }

      if (inputType === 'checkbox') {
        fields.push({
          fieldId,
          type: 'checkbox',
          inputType: 'checkbox',
          axRole: 'checkbox',
          axName: cleanLabel,
          label: cleanLabel,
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
        axRole: tag === 'textarea' ? 'textbox' : (inputType === 'number' ? 'spinbutton' : 'textbox'),
        axName: cleanLabel,
        label: cleanLabel,
        rawLabel,
        required: isRequiredFor(el, rawLabel),
        nameAttr: el.name || '',
        idAttr: el.id || '',
        options: [],
        currentValue: norm(el.value || ''),
      });
    }

    return fields;
  }, { selectors: rootSelectors, attr: tagAttr });
}

/**
 * Primitive 1: Text / Number input fill with unit stripping for type="number" and inputValue() readback.
 */
export async function fillTextOrNumber(page, locator, value, options = {}) {
  const valStr = normalize(value);
  const inputType = String(options.inputType || '').toLowerCase();
  const label = options.label || 'text field';
  const fillVal = inputType === 'number'
    ? (valStr.replace(/(?<=\d),(?=\d)/g, '').match(/-?\d+(?:\.\d+)?/)?.[0] ?? valStr)
    : valStr;

  const target = locator.first();
  await target.fill(fillVal);
  const readback = normalize(await target.inputValue());
  if (readback !== fillVal) {
    throw Error(`ATS field readback mismatch on "${label}" (expected "${fillVal}", got "${readback}")`);
  }
  return readback;
}

/**
 * Primitive 2: Choice control (<select>, <input type="radio">, <input type="checkbox">, ARIA button toggle).
 */
export async function fillChoice(page, locator, value, options = {}) {
  const valStr = normalize(value);
  const kind = String(options.type || options.inputType || 'select').toLowerCase();
  const label = options.label || 'choice field';
  const optList = Array.isArray(options.options) ? options.options : [];

  if (kind === 'select') {
    const match = matchBestOption(optList, valStr) || valStr;
    await locator.first().selectOption({ label: match });
    const selected = normalize(await locator.first().locator('option:checked').innerText());
    if (selected.toLowerCase() !== match.toLowerCase()) {
      throw Error(`ATS select readback mismatch on "${label}"`);
    }
    return selected;
  }

  if (kind === 'radio') {
    const match = matchBestOption(optList, valStr) || valStr;
    const optionAttr = options.optionAttr || 'data-autoapply-option';
    const allRadios = await locator.all();
    let chosen = null;
    for (const radio of allRadios) {
      const optLabel = normalize(await radio.getAttribute(optionAttr));
      if (optLabel.toLowerCase() === match.toLowerCase()) {
        if (chosen && optionAttr === 'data-co-option') throw Error(`Ambiguous radio option "${match}" for "${label}"`);
        chosen = radio;
        if (optionAttr !== 'data-co-option') break;
      }
    }
    if (!chosen) throw Error(`Missing radio option "${match}" for "${label}"`);
    await chosen.check({ force: true }).catch(() => null);
    if (!await chosen.isChecked()) {
      await chosen.evaluate((el) => {
        const explicitLabel = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
        const wrappedLabel = el.closest('label');
        const wrapper = el.closest('.ashby-application-form-input-radio-group-option, [class*="radio-group-option" i], [class*="radioOption" i]');
        const innerLabel = wrapper?.querySelector('label') || null;
        const target = explicitLabel || wrappedLabel || innerLabel || wrapper;
        if (target) target.click();
        if (!el.checked) el.click();
      }).catch(() => null);
    }
    if (!await chosen.isChecked()) throw Error(`ATS radio readback mismatch on "${label}"`);
    return match;
  }

  if (kind === 'checkbox') {
    const shouldCheck = YES_RE.test(valStr);
    const target = locator.first();
    if (shouldCheck) {
      await target.check({ force: true });
      if (!await target.isChecked()) throw Error(`ATS checkbox readback mismatch on "${label}"`);
      return 'Yes';
    }
    await target.uncheck({ force: true });
    if (await target.isChecked()) throw Error(`ATS checkbox uncheck readback mismatch on "${label}"`);
    return 'No';
  }

  if (kind === 'toggle') {
    const match = matchBestOption(optList, valStr) || valStr;
    const container = locator.first();
    const btn = container.locator('button, [role="radio"]').filter({
      hasText: new RegExp(`^\\s*${escapeRegex(match)}\\s*$`, 'i'),
    }).first();
    if (await btn.count() === 0) throw Error(`Missing toggle button "${match}" for "${label}"`);
    const hadStateAttrs = await container.evaluate((el) =>
      [...el.querySelectorAll('button, [role="radio"]')].some((b) =>
        b.hasAttribute('aria-pressed') || b.hasAttribute('aria-checked') || b.hasAttribute('aria-selected'),
      ),
    ).catch(() => false);
    await btn.click();
    if (hadStateAttrs) {
      const isActive = await btn.evaluate((b) =>
        b.getAttribute('aria-pressed') === 'true' ||
        b.getAttribute('aria-checked') === 'true' ||
        b.getAttribute('aria-selected') === 'true',
      ).catch(() => false);
      if (!isActive) throw Error(`ATS toggle readback mismatch on "${label}"`);
    }
    return match;
  }

  throw Error(`Unsupported choice control type: ${kind}`);
}

export async function readCommittedTypeaheadValue(locator) {
  return locator.first().evaluate((el) => {
    const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const container = el.closest('.select__control, [class*="select__control" i], [class*="select-container" i], [class*="combobox" i]') || el.parentElement;
    const singleVal = norm(container?.querySelector('.select__single-value, [class*="single-value" i], [class*="singleValue" i]')?.textContent || '');
    const multiVal = [...(container?.querySelectorAll('[class*="multi-value__label" i], [class*="multiValue" i]') || [])]
      .map((c) => norm(c.textContent))
      .filter(Boolean)
      .join(', ');
    if (singleVal || multiVal) return singleVal || multiVal;
    const placeholderEl = container?.querySelector('.select__placeholder, [class*="placeholder" i]');
    if (placeholderEl) {
      const st = getComputedStyle(placeholderEl);
      const r = placeholderEl.getBoundingClientRect();
      if (st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0) return '';
    }
    return el.tagName === 'BUTTON' ? norm(el.textContent || '') : norm(el.value || '');
  }).catch(() => '');
}

/**
 * Primitive 3: Unified typeahead / combobox / location-autocomplete primitive.
 * Never returns without verifying committed non-placeholder readback.
 */
export async function fillTypeahead(page, locator, value, options = {}) {
  const valStr = normalize(value);
  const label = options.label || 'combobox';
  const trigger = locator.first();
  const isLocation = Boolean(options.isLocationAutocomplete);
  const optList = Array.isArray(options.options) ? options.options : [];

  if (isLocation) {
    await trigger.click();
    await trigger.fill('');
    await trigger.pressSequentially(valStr, { delay: 30 });
    const primarySel = '.dropdown-results [class*="dropdown-location" i], .dropdown-container [role="option"], .dropdown-results li';
    const fallbackSel = '.dropdown-results div:not(:has(div))';
    await page.locator(`${primarySel}, ${fallbackSel}`).locator('visible=true').first()
      .waitFor({ state: 'visible', timeout: 2500 }).catch(() => null);
    let activeSel = primarySel;
    let visibleItems = await page.locator(primarySel).locator('visible=true').allInnerTexts().catch(() => []);
    if (visibleItems.map(normalize).filter(Boolean).length === 0) {
      activeSel = fallbackSel;
      visibleItems = await page.locator(fallbackSel).locator('visible=true').allInnerTexts().catch(() => []);
    }
    const cleaned = visibleItems.map(normalize).filter(Boolean);
    if (cleaned.length > 0) {
      const lowerVal = valStr.toLowerCase();
      const chosenText = cleaned.find((t) => t.toLowerCase().includes(lowerVal) && /\bindia\b/i.test(t)) ||
        cleaned.find((t) => t.toLowerCase().includes(lowerVal)) ||
        cleaned[0];
      const chosenLoc = page.locator(activeSel).locator('visible=true').filter({
        hasText: new RegExp(`^\\s*${escapeRegex(chosenText)}\\s*$`, 'i'),
      }).first();
      if (await chosenLoc.isVisible().catch(() => false)) {
        await chosenLoc.click();
        await page.waitForTimeout(50);
        const readback = normalize(await trigger.inputValue());
        if (!readback) throw Error(`ATS location autocomplete readback empty on "${label}"`);
        return readback;
      }
    }
    const readback = normalize(await trigger.inputValue());
    if (readback !== valStr) throw Error(`ATS field readback mismatch on "${label}"`);
    return readback;
  }

  const optionSel = '[role="option"], .select__option, [class*="select__option"]';
  const knownOptions = optList.length > 0 ? optList : await openComboboxAndReadOptions(page, trigger);
  const match = matchBestOption(knownOptions, valStr) || valStr;

  const exactOpt = page.locator(optionSel).filter({
    hasText: new RegExp(`^\\s*${escapeRegex(match)}\\s*$`, 'i'),
  }).first();
  if (!await exactOpt.isVisible().catch(() => false)) {
    await trigger.click({ force: true });
    await page.locator(optionSel).first().waitFor({ state: 'visible', timeout: 600 }).catch(() => null);
  }
  if (await exactOpt.isVisible().catch(() => false)) {
    await exactOpt.click();
    await page.waitForTimeout(50);
    const readback = await readCommittedTypeaheadValue(trigger);
    if (!readback || PLACEHOLDER_RE.test(readback)) {
      throw Error(`ATS combobox readback empty/placeholder on "${label}"`);
    }
    return readback;
  }

  // Type into trigger (if INPUT/TEXTAREA) or Workday/custom listbox search input.
  // For comma-separated values (e.g. "PRPCOE, Amravati University") or curated School catalogs,
  // fall back to the trailing institution segment and then "Other" before failing.
  const queryAttempts = [valStr];
  const commaParts = valStr.split(',').map((p) => p.trim()).filter(Boolean);
  if (commaParts.length >= 2) {
    const trailing = commaParts[commaParts.length - 1];
    if (trailing && !queryAttempts.includes(trailing)) queryAttempts.push(trailing);
  }
  if (/\b(?:school|college|university|institution)\b/i.test(label) && !queryAttempts.some((q) => /^other$/i.test(q))) {
    queryAttempts.push('Other');
  }

  const tagName = await trigger.evaluate((el) => el.tagName).catch(() => '');
  const inputTarget = (tagName === 'INPUT' || tagName === 'TEXTAREA')
    ? trigger
    : page.locator('[role="listbox"] input, [data-automation-id="searchBox"] input, input[aria-autocomplete="list"]').first();

  for (let i = 0; i < queryAttempts.length; i++) {
    const query = queryAttempts[i];
    await trigger.click({ force: true }).catch(() => null);
    if (await inputTarget.isVisible().catch(() => false)) {
      await inputTarget.fill('');
      await inputTarget.pressSequentially(query, { delay: 30 });
    }

    await page.locator(optionSel).locator('visible=true').first()
      .waitFor({ state: 'visible', timeout: i === 0 ? 3000 : 1200 }).catch(() => null);
    const visibleOpts = await page.locator(optionSel).evaluateAll((els) =>
      els
        .filter((el) => {
          const st = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
        })
        .map((el) => String(el.textContent ?? '').replace(/\s+/g, ' ').trim())
        .filter(Boolean),
    ).catch(() => []);

    if (visibleOpts.length > 0) {
      const lowerQuery = query.toLowerCase();
      const chosenText = matchBestOption(visibleOpts, query) ||
        visibleOpts.find((t) => t.toLowerCase().startsWith(lowerQuery)) ||
        visibleOpts.find((t) => t.toLowerCase().includes(lowerQuery)) ||
        null;
      if (chosenText) {
        const chosenLoc = page.locator(optionSel).locator('visible=true').filter({
          hasText: new RegExp(`^\\s*${escapeRegex(chosenText)}\\s*$`, 'i'),
        }).first();
        if (await chosenLoc.isVisible().catch(() => false)) {
          await chosenLoc.click();
          await page.waitForTimeout(50);
          const readback = await readCommittedTypeaheadValue(trigger);
          if (!readback || PLACEHOLDER_RE.test(readback)) {
            throw Error(`ATS combobox readback empty/placeholder on "${label}"`);
          }
          return readback;
        }
      }
    }
  }

  // Leave the combobox clean (no half-typed uncommitted text) before failing.
  if (await inputTarget.isVisible().catch(() => false)) {
    await inputTarget.fill('').catch(() => null);
  }
  await page.keyboard.press('Escape').catch(() => null);
  throw Error(`ATS typeahead failed to commit option "${valStr}" on "${label}"`);
}

/**
 * Primitive 4: File upload with pre-upload DOM pill snapshot and async unmount verification.
 */
export async function uploadFileVerified(page, locator, filePath, options = {}) {
  const expectedName = basename(filePath);
  const expectedSize = options.expectedSize ?? null;
  const selectorList = normalizeSelectorList(options.resumeSelector, ['input[type="file"]']);
  const timeout = options.timeout ?? 5000;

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

  await locator.setInputFiles(filePath);

  let readback = null;
  let detachedAfterUpload = false;
  if ((await locator.count().catch(() => 0)) === 0) {
    detachedAfterUpload = true;
  } else {
    try {
      readback = await locator.evaluate((el) => {
        const f = el.files?.[0];
        return f ? { name: f.name, size: f.size } : null;
      }, undefined, { timeout: 1500 });
    } catch (err) {
      if (/timeout|detached|not attached|Execution context was destroyed/i.test(String(err?.message || err || ''))) {
        detachedAfterUpload = true;
      } else {
        throw err;
      }
    }
  }

  if (readback && readback.name === expectedName && (expectedSize == null || readback.size === expectedSize)) {
    return { fileName: readback.name, bytes: readback.size, readback_mode: 'input_files' };
  }

  if (detachedAfterUpload || readback === null) {
    const domConfirmed = await page.waitForFunction(
      ({ name, size, pre, selectors }) => {
        const isVis = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
        for (const sel of selectors) {
          try {
            const inp = document.querySelector(sel);
            const f = inp?.files?.[0];
            if (f?.name === name && (size == null || f.size === size)) return true;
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
      { name: expectedName, size: expectedSize, pre: preUploadDom, selectors: selectorList },
      { timeout, polling: 100 },
    ).then(() => true).catch(() => false);
    if (domConfirmed) {
      return { fileName: expectedName, bytes: expectedSize ?? 0, readback_mode: 'dom_filename_after_unmount' };
    }
  }

  throw Error(`ATS resume upload readback mismatch (expected ${expectedName}${expectedSize != null ? ` ${expectedSize}B` : ''})`);
}

/**
 * Primitive 5: Unified gate detector (auth walls, full-page interstitials vs inline CAPTCHAs, submit readiness).
 */
export async function checkGate(page, options = {}) {
  const submitSelectors = normalizeSelectorList(options.submitSelector, ['button[type="submit"]', 'input[type="submit"]']);
  return page.evaluate((subSels) => {
    const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVis = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
    const bodyText = norm(document.body?.innerText || '').slice(0, 5000);
    const title = norm(document.title || '');

    const hasOtpInput = [...document.querySelectorAll('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="verification" i]')].some(isVis);
    const hasPassword = [...document.querySelectorAll('input[type="password"]')].some(isVis);
    const hasCreateForm = Boolean(document.querySelector('[data-automation-id="createAccountSubmitButton"], [data-automation-id="verifyPassword"]'));
    let authWall = null;
    if (hasOtpInput || /verify\s+your\s+email|verification\s+code|enter\s+code/i.test(bodyText)) authWall = 'email_otp';
    else if (hasCreateForm || /create\s+account/i.test(bodyText)) authWall = hasPassword ? 'create_account' : null;
    else if (hasPassword || /\bsign\s*in\b|\blog\s*in\b/i.test(title)) authWall = 'sign_in';

    const captchaEls = [...document.querySelectorAll('.g-recaptcha, .h-captcha, .cf-turnstile, iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i]')].filter(isVis);
    const formCount = document.querySelectorAll('form input:not([type="hidden"]), form textarea, form select').length;
    const isInterstitial = /just a moment|checking your browser|attention required|cloudflare/i.test(`${title} ${bodyText}`) && formCount < 3;
    const inlineCaptcha = captchaEls.length > 0 && !isInterstitial;

    let submitBtn = null;
    for (const sel of subSels) {
      const cand = [...document.querySelectorAll(sel)].find(isVis);
      if (cand) { submitBtn = cand; break; }
    }
    const validationErrors = [...document.querySelectorAll('[aria-invalid="true"], [role="alert"]')].filter(isVis).length;
    const submitReady = Boolean(submitBtn && !submitBtn.disabled && !isInterstitial && !authWall && validationErrors === 0);

    return {
      authWall,
      interstitial: isInterstitial,
      inlineCaptcha,
      submitReady,
      validationErrors,
    };
  }, submitSelectors).catch(() => ({
    authWall: null,
    interstitial: false,
    inlineCaptcha: false,
    submitReady: false,
    validationErrors: 0,
  }));
}
