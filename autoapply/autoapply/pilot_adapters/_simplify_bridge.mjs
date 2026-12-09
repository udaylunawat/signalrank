import { isEeoField, isLegalConsentField } from './_ats_engine.mjs';

const SENSITIVE_SIMPLIFY_RE = /\b(password|passcode|ssn|social security|tin|tax id|passport|driver'?s license|aadhaar|pan|bank|account number|routing|salary|ctc|compensation|notice period|expected.*pay)\b/i;

function normalizeValue(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Inspects both the main document and accessible open Shadow DOM roots
 * for Simplify Copilot extension containers and autofill triggers.
 */
export async function detectSimplifyCopilot(page) {
  if (!page || typeof page.evaluate !== 'function') {
    return { detected: false, hasTrigger: false, location: null, triggerText: null };
  }
  return page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') {
        return false;
      }
      return el.getClientRects().length > 0;
    };

    const isSimplifyContainer = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const id = typeof el.id === 'string' ? el.id : '';
      const cls = typeof el.className === 'string' ? el.className : '';
      return /simplify/i.test(id) || /simplify/i.test(cls) || el.hasAttribute('data-simplify');
    };

    const isAutofillTrigger = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      const role = el.getAttribute('role') || '';
      const isControl = tag === 'BUTTON' || tag === 'A' || role === 'button' || (tag === 'INPUT' && el.type === 'button');
      if (!isControl) return false;
      const label = (
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.value ||
        el.textContent ||
        ''
      ).replace(/\s+/g, ' ').trim();
      if (!label) return false;
      // Never match Submit/Next/Apply buttons
      if (/\b(submit|next|continue|apply|register|sign\s*in|create\s*account)\b/i.test(label)) {
        return false;
      }
      return /\bautofill(?:\s+this\s+page)?\b/i.test(label);
    };

    let detected = false;
    let hasTrigger = false;
    let location = null;
    let triggerText = null;

    const scanRoot = (root, inShadow, insideSimplifyContext) => {
      const elements = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (const el of elements) {
        const isContainer = isSimplifyContainer(el);
        const nowInsideSimplify = insideSimplifyContext || isContainer;
        if (isContainer && isVisible(el)) {
          detected = true;
          if (!location) location = inShadow ? 'shadow_dom' : 'main_dom';
        }
        if (nowInsideSimplify && isVisible(el) && isAutofillTrigger(el)) {
          detected = true;
          hasTrigger = true;
          location = inShadow ? 'shadow_dom' : (location || 'main_dom');
          if (!triggerText) {
            triggerText = (
              el.getAttribute('aria-label') ||
              el.getAttribute('title') ||
              el.value ||
              el.textContent ||
              ''
            ).replace(/\s+/g, ' ').trim();
          }
        }
        if (el.shadowRoot) {
          scanRoot(el.shadowRoot, true, nowInsideSimplify);
        }
      }
    };

    scanRoot(document, false, false);
    return { detected, hasTrigger, location, triggerText };
  }).catch(() => ({ detected: false, hasTrigger: false, location: null, triggerText: null }));
}

async function snapshotFormValues(page) {
  return page.evaluate(() => {
    const out = {};
    const controls = document.querySelectorAll('input, textarea, select');
    let idx = 0;
    for (const el of controls) {
      if (el.type === 'file' || el.type === 'hidden' || el.type === 'submit' || el.type === 'button') continue;
      const key = el.getAttribute('data-autoapply-field') || el.id || el.name || `idx_${idx++}`;
      if (el.type === 'checkbox' || el.type === 'radio') {
        if (el.checked) out[key] = el.value || 'checked';
      } else {
        const val = (el.value || '').trim();
        if (val) out[key] = val;
      }
    }
    return out;
  }).catch(() => ({}));
}

async function clickSimplifyTriggerInDom(page) {
  return page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false;
      return el.getClientRects().length > 0;
    };
    const isSimplifyContainer = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const id = typeof el.id === 'string' ? el.id : '';
      const cls = typeof el.className === 'string' ? el.className : '';
      return /simplify/i.test(id) || /simplify/i.test(cls) || el.hasAttribute('data-simplify');
    };
    const isAutofillTrigger = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      const role = el.getAttribute('role') || '';
      const isControl = tag === 'BUTTON' || tag === 'A' || role === 'button' || (tag === 'INPUT' && el.type === 'button');
      if (!isControl) return false;
      const label = (
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.value ||
        el.textContent ||
        ''
      ).replace(/\s+/g, ' ').trim();
      if (!label || /\b(submit|next|continue|apply|register|sign\s*in|create\s*account)\b/i.test(label)) {
        return false;
      }
      return /\bautofill(?:\s+this\s+page)?\b/i.test(label);
    };

    const findAndClick = (root, insideSimplifyContext) => {
      const elements = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (const el of elements) {
        const nowInside = insideSimplifyContext || isSimplifyContainer(el);
        if (nowInside && isVisible(el) && isAutofillTrigger(el)) {
          el.click();
          return true;
        }
        if (el.shadowRoot && findAndClick(el.shadowRoot, nowInside)) {
          return true;
        }
      }
      return false;
    };

    return findAndClick(document, false);
  }).catch(() => false);
}

async function waitForDomQuietWindow(page, { quietWindowMs = 600, settleTimeoutMs = 4500 } = {}) {
  return page.evaluate(({ quietMs, timeoutMs }) => {
    return new Promise((resolve) => {
      const start = Date.now();
      let lastMutation = Date.now();
      let settled = false;

      const observer = new MutationObserver(() => {
        lastMutation = Date.now();
      });

      if (document.body) {
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }

      const check = () => {
        if (settled) return;
        const now = Date.now();
        if (now - lastMutation >= quietMs || now - start >= timeoutMs) {
          settled = true;
          observer.disconnect();
          resolve(true);
          return;
        }
        setTimeout(check, Math.min(100, quietMs));
      };

      setTimeout(check, Math.min(100, quietMs));
    });
  }, { quietMs: quietWindowMs, timeoutMs: settleTimeoutMs }).catch(() => false);
}

/**
 * Cooperatively triggers Simplify Copilot autofill if present and configured.
 * Never clicks Submit/Next/Apply buttons.
 */
export async function runCooperativeSimplifyAutofill(
  page,
  { mode = 'auto', settleTimeoutMs = 4500, quietWindowMs = 600 } = {},
) {
  if (mode === 'off') {
    return {
      mode: 'off',
      detected: false,
      triggered: false,
      filledFieldCount: 0,
      populatedSelectors: [],
      warnings: [],
    };
  }

  const warnings = [];
  let detection = await detectSimplifyCopilot(page);

  if (mode === 'prefer' && (!detection.detected || !detection.hasTrigger)) {
    const deadline = Date.now() + 1200;
    while (Date.now() < deadline) {
      await page.waitForTimeout(200).catch(() => null);
      detection = await detectSimplifyCopilot(page);
      if (detection.detected && detection.hasTrigger) break;
    }
    if (!detection.detected || !detection.hasTrigger) {
      warnings.push('Simplify Copilot requested (prefer mode) but no active autofill trigger was detected.');
    }
  }

  if (!detection.detected || !detection.hasTrigger) {
    return {
      mode,
      detected: detection.detected,
      triggered: false,
      filledFieldCount: 0,
      populatedSelectors: [],
      snapshotBefore: {},
      snapshotAfter: {},
      warnings,
    };
  }

  const snapshotBefore = await snapshotFormValues(page);
  const clicked = await clickSimplifyTriggerInDom(page);
  if (!clicked) {
    warnings.push('Simplify Copilot detected, but clicking its autofill trigger failed.');
    return {
      mode,
      detected: true,
      triggered: false,
      filledFieldCount: 0,
      populatedSelectors: [],
      snapshotBefore,
      snapshotAfter: snapshotBefore,
      warnings,
    };
  }

  await waitForDomQuietWindow(page, { quietWindowMs, settleTimeoutMs });
  const snapshotAfter = await snapshotFormValues(page);

  const populatedSelectors = [];
  for (const [key, val] of Object.entries(snapshotAfter)) {
    if (val && snapshotBefore[key] !== val) {
      populatedSelectors.push(key);
    }
  }

  return {
    mode,
    detected: true,
    triggered: true,
    filledFieldCount: populatedSelectors.length,
    populatedSelectors,
    snapshotBefore,
    snapshotAfter,
    warnings,
  };
}

/**
 * Cooperation contract: preserve a non-empty, valid, non-sensitive Simplify-filled value
 * that does NOT conflict with hard candidate facts.
 */
export function shouldPreserveSimplifyValue(field, currentValue, deterministicResolution) {
  const current = normalizeValue(currentValue);
  if (!current) return false;

  const label = String(field?.label || '');
  if (
    SENSITIVE_SIMPLIFY_RE.test(label) ||
    isEeoField(label) ||
    isLegalConsentField(label) ||
    field?.type === 'password'
  ) {
    return false;
  }

  if (
    deterministicResolution &&
    (
      deterministicResolution.source === 'candidate_facts' ||
      deterministicResolution.source === 'ledger_fact' ||
      String(deterministicResolution.source || '').startsWith('deterministic')
    ) &&
    deterministicResolution.value !== undefined &&
    deterministicResolution.value !== null
  ) {
    const expected = normalizeValue(deterministicResolution.value);
    if (expected && expected.toLowerCase() !== current.toLowerCase()) {
      return false;
    }
  }

  return true;
}
