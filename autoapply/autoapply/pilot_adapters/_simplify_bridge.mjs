import { isEeoField, isLegalConsentField } from './_ats_engine.mjs';

const SENSITIVE_SIMPLIFY_RE = /\b(password|passcode|ssn|social security|tin|tax id|passport|driver'?s license|aadhaar|pan|bank|account number|routing|salary|ctc|compensation|notice period|expected.*pay)\b/i;

function normalizeValue(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizePhoneDigits(value) {
  const digits = String(value ?? '').replace(/\D+/g, '');
  return digits.length >= 7 ? digits : '';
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
    const CONTAINER_SELECTOR = '[id*="simplify" i], [class*="simplify" i], [data-simplify]';
    const CONTROL_SELECTOR = 'button, a, [role="button"], input[type="button"]';
    const FORBIDDEN_LABEL_RE = /\b(submit|next|continue|apply|register|sign\s*in|create\s*account)\b/i;
    const AUTOFILL_LABEL_RE = /\bautofill(?:\s+this\s+page)?\b/i;

    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') {
        return false;
      }
      return el.getClientRects().length > 0;
    };

    const isDisabled = (el) =>
      Boolean(el.disabled) ||
      el.getAttribute('aria-disabled') === 'true' ||
      el.hasAttribute('disabled');

    const getControlLabel = (el) =>
      (
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.value ||
        el.textContent ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();

    const isAutofillTrigger = (el) => {
      if (!el || el.nodeType !== 1 || isDisabled(el)) return false;
      const tag = el.tagName;
      const role = el.getAttribute('role') || '';
      const isControl =
        tag === 'BUTTON' ||
        tag === 'A' ||
        role === 'button' ||
        (tag === 'INPUT' && el.type === 'button');
      if (!isControl) return false;
      const label = getControlLabel(el);
      if (!label || FORBIDDEN_LABEL_RE.test(label)) return false;
      return AUTOFILL_LABEL_RE.test(label);
    };

    let detected = false;
    let hasTrigger = false;
    let location = null;
    let triggerText = null;

    const scanContainerControls = (container, inShadow) => {
      if (container.matches && container.matches(CONTROL_SELECTOR)) {
        if (isVisible(container) && isAutofillTrigger(container)) {
          detected = true;
          hasTrigger = true;
          location = inShadow ? 'shadow_dom' : (location || 'main_dom');
          if (!triggerText) triggerText = getControlLabel(container);
        }
      }
      if (!container.querySelectorAll) return;
      const controls = container.querySelectorAll(CONTROL_SELECTOR);
      for (const ctrl of controls) {
        if (isVisible(ctrl) && isAutofillTrigger(ctrl)) {
          detected = true;
          hasTrigger = true;
          location = inShadow ? 'shadow_dom' : (location || 'main_dom');
          if (!triggerText) triggerText = getControlLabel(ctrl);
          break;
        }
      }
    };

    const scanRoot = (root, inShadow, insideSimplifyContext) => {
      if (!root || !root.querySelectorAll) return;

      if (insideSimplifyContext) {
        scanContainerControls(root, inShadow);
      } else {
        const containers = root.querySelectorAll(CONTAINER_SELECTOR);
        for (const container of containers) {
          if (isVisible(container)) {
            detected = true;
            if (!location) location = inShadow ? 'shadow_dom' : 'main_dom';
          }
          scanContainerControls(container, inShadow);
        }
      }

      // Descend only into elements that actually have an open shadowRoot
      const all = root.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot) {
          const isHostSimplify =
            insideSimplifyContext ||
            (el.matches && el.matches(CONTAINER_SELECTOR)) ||
            /simplify/i.test(el.tagName || '');
          if (isHostSimplify && isVisible(el)) {
            detected = true;
            if (!location) location = 'shadow_dom';
          }
          scanRoot(el.shadowRoot, true, isHostSimplify);
        }
      }
    };

    scanRoot(document, false, false);
    return { detected, hasTrigger, location, triggerText };
  }).catch(() => ({ detected: false, hasTrigger: false, location: null, triggerText: null }));
}

/**
 * Cooperatively triggers Simplify Copilot autofill if present and configured.
 * Never clicks Submit/Next/Apply buttons.
 */
export async function runCooperativeSimplifyAutofill(
  page,
  {
    mode = 'auto',
    settleTimeoutMs = 3000,
    quietWindowMs = 120,
    preferWaitMs = 900,
  } = {},
) {
  const totalStart = Date.now();
  if (mode === 'off') {
    return {
      mode: 'off',
      detected: false,
      triggered: false,
      filledFieldCount: 0,
      populatedSelectors: [],
      warnings: [],
      timingMs: { detectMs: 0, settleMs: 0, totalMs: 0 },
    };
  }

  if (!page || typeof page.evaluate !== 'function') {
    return {
      mode,
      detected: false,
      triggered: false,
      filledFieldCount: 0,
      populatedSelectors: [],
      snapshotBefore: {},
      snapshotAfter: {},
      warnings: [],
      timingMs: { detectMs: 0, settleMs: 0, totalMs: Date.now() - totalStart },
    };
  }

  const result = await page
    .evaluate(
      async ({ mode: runMode, settleTimeoutMs: timeoutMs, quietWindowMs: quietMs, preferWaitMs: waitMs }) => {
        const t0 = performance.now();
        const CONTAINER_SELECTOR = '[id*="simplify" i], [class*="simplify" i], [data-simplify]';
        const CONTROL_SELECTOR = 'button, a, [role="button"], input[type="button"]';
        const FORBIDDEN_LABEL_RE = /\b(submit|next|continue|apply|register|sign\s*in|create\s*account)\b/i;
        const AUTOFILL_LABEL_RE = /\bautofill(?:\s+this\s+page)?\b/i;

        const isVisible = (el) => {
          if (!el || el.nodeType !== 1) return false;
          const style = getComputedStyle(el);
          if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') {
            return false;
          }
          return el.getClientRects().length > 0;
        };

        const isDisabled = (el) =>
          Boolean(el.disabled) ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.hasAttribute('disabled');

        const getControlLabel = (el) =>
          (
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            el.value ||
            el.textContent ||
            ''
          )
            .replace(/\s+/g, ' ')
            .trim();

        const isAutofillTrigger = (el) => {
          if (!el || el.nodeType !== 1 || isDisabled(el)) return false;
          const tag = el.tagName;
          const role = el.getAttribute('role') || '';
          const isControl =
            tag === 'BUTTON' ||
            tag === 'A' ||
            role === 'button' ||
            (tag === 'INPUT' && el.type === 'button');
          if (!isControl) return false;
          const label = getControlLabel(el);
          if (!label || FORBIDDEN_LABEL_RE.test(label)) return false;
          return AUTOFILL_LABEL_RE.test(label);
        };

        const findTrigger = () => {
          let detected = false;
          let triggerEl = null;

          const checkContainer = (container) => {
            if (container.matches && container.matches(CONTROL_SELECTOR)) {
              if (isVisible(container) && isAutofillTrigger(container)) {
                detected = true;
                if (!triggerEl) triggerEl = container;
              }
            }
            if (!container.querySelectorAll) return;
            const controls = container.querySelectorAll(CONTROL_SELECTOR);
            for (const ctrl of controls) {
              if (isVisible(ctrl) && isAutofillTrigger(ctrl)) {
                detected = true;
                if (!triggerEl) triggerEl = ctrl;
                return;
              }
            }
          };

          const scanRoot = (root, insideSimplifyContext) => {
            if (!root || !root.querySelectorAll) return;
            if (insideSimplifyContext) {
              checkContainer(root);
            } else {
              const containers = root.querySelectorAll(CONTAINER_SELECTOR);
              for (const container of containers) {
                if (isVisible(container)) detected = true;
                checkContainer(container);
                if (triggerEl) return;
              }
            }
            const all = root.querySelectorAll('*');
            for (const el of all) {
              if (el.shadowRoot) {
                const isHostSimplify =
                  insideSimplifyContext ||
                  (el.matches && el.matches(CONTAINER_SELECTOR)) ||
                  /simplify/i.test(el.tagName || '');
                if (isHostSimplify && isVisible(el)) detected = true;
                scanRoot(el.shadowRoot, isHostSimplify);
                if (triggerEl) return;
              }
            }
          };

          scanRoot(document, false);
          return { detected, triggerEl };
        };

        const snapshotFormValues = () => {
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
        };

        const warnings = [];
        let { detected, triggerEl } = findTrigger();

        if (runMode === 'prefer' && (!detected || !triggerEl)) {
          await new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              observer.disconnect();
              clearTimeout(timer);
              resolve();
            };
            const observer = new MutationObserver(() => {
              const res = findTrigger();
              detected = res.detected;
              triggerEl = res.triggerEl;
              if (detected && triggerEl) finish();
            });
            const target = document.body || document.documentElement;
            if (target) {
              observer.observe(target, { childList: true, subtree: true, attributes: true });
            }
            const timer = setTimeout(finish, waitMs);
          });
          if (!detected || !triggerEl) {
            warnings.push('Simplify Copilot requested (prefer mode) but no active autofill trigger was detected.');
          }
        }

        const detectMs = Math.round(performance.now() - t0);

        if (!detected || !triggerEl) {
          return {
            mode: runMode,
            detected,
            triggered: false,
            filledFieldCount: 0,
            populatedSelectors: [],
            snapshotBefore: {},
            snapshotAfter: {},
            warnings,
            timingMs: { detectMs, settleMs: 0, totalMs: Math.round(performance.now() - t0) },
          };
        }

        const snapshotBefore = snapshotFormValues();
        const settleStart = performance.now();

        // Set up MutationObserver + capture-phase input/change listeners BEFORE clicking
        // so programmatic React/Simplify .value + dispatchEvent(input/change) are caught.
        let lastActivity = Date.now();
        const markActivity = () => {
          lastActivity = Date.now();
        };

        const observer = new MutationObserver(markActivity);
        const target = document.body || document.documentElement;
        if (target) {
          observer.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });
        }
        document.addEventListener('input', markActivity, { capture: true, passive: true });
        document.addEventListener('change', markActivity, { capture: true, passive: true });

        let clicked = false;
        try {
          triggerEl.click();
          clicked = true;
        } catch {
          clicked = false;
        }

        if (!clicked) {
          observer.disconnect();
          document.removeEventListener('input', markActivity, { capture: true });
          document.removeEventListener('change', markActivity, { capture: true });
          warnings.push('Simplify Copilot detected, but clicking its autofill trigger failed.');
          return {
            mode: runMode,
            detected: true,
            triggered: false,
            filledFieldCount: 0,
            populatedSelectors: [],
            snapshotBefore,
            snapshotAfter: snapshotBefore,
            warnings,
            timingMs: { detectMs, settleMs: 0, totalMs: Math.round(performance.now() - t0) },
          };
        }

        await new Promise((resolve) => {
          const start = Date.now();
          const pollMs = Math.max(5, Math.min(25, quietMs));
          let prevSnapshotJson = JSON.stringify(snapshotFormValues());
          const check = () => {
            const now = Date.now();
            const curSnapshotJson = JSON.stringify(snapshotFormValues());
            if (curSnapshotJson !== prevSnapshotJson) {
              prevSnapshotJson = curSnapshotJson;
              lastActivity = now;
            }
            if (now - lastActivity >= quietMs || now - start >= timeoutMs) {
              observer.disconnect();
              document.removeEventListener('input', markActivity, { capture: true });
              document.removeEventListener('change', markActivity, { capture: true });
              resolve();
              return;
            }
            setTimeout(check, pollMs);
          };
          setTimeout(check, pollMs);
        });

        const settleMs = Math.round(performance.now() - settleStart);
        const snapshotAfter = snapshotFormValues();

        const populatedSelectors = [];
        for (const [key, val] of Object.entries(snapshotAfter)) {
          if (val && snapshotBefore[key] !== val) {
            populatedSelectors.push(key);
          }
        }

        return {
          mode: runMode,
          detected: true,
          triggered: true,
          filledFieldCount: populatedSelectors.length,
          populatedSelectors,
          snapshotBefore,
          snapshotAfter,
          warnings,
          timingMs: { detectMs, settleMs, totalMs: Math.round(performance.now() - t0) },
        };
      },
      { mode, settleTimeoutMs, quietWindowMs, preferWaitMs },
    )
    .catch(() => ({
      mode,
      detected: false,
      triggered: false,
      filledFieldCount: 0,
      populatedSelectors: [],
      snapshotBefore: {},
      snapshotAfter: {},
      warnings: [],
      timingMs: { detectMs: 0, settleMs: 0, totalMs: Date.now() - totalStart },
    }));

  return result;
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
      const isPhoneField =
        field?.type === 'tel' ||
        /\b(phone|mobile|tel|contact\s*number)\b/i.test(label);
      const PHONE_CHARS_RE = /^[+\d\s().-]+$/;
      if (isPhoneField && PHONE_CHARS_RE.test(expected) && PHONE_CHARS_RE.test(current)) {
        const expectedDigits = normalizePhoneDigits(expected);
        const currentDigits = normalizePhoneDigits(current);
        if (expectedDigits && currentDigits && expectedDigits === currentDigits) {
          return true;
        }
      }
      return false;
    }
  }

  return true;
}
