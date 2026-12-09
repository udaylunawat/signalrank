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
    const FORBIDDEN_LABEL_RE = /\b(generate\s+with\s+ai|submit|next|continue|apply|register|sign\s*in|create\s*account|report|settings|collapse|resume\s*score|profile)\b/i;
    const AUTOFILL_THIS_PAGE_RE = /\bautofill\s+this\s+page\b/i;
    const AUTOFILL_LABEL_RE = /\bautofill\b/i;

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

    const getControlLabels = (el) =>
      [el.getAttribute('aria-label'), el.getAttribute('title'), el.value, el.textContent]
        .map((s) => String(s ?? '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);

    const getControlLabel = (el) => getControlLabels(el)[0] || '';

    const isNavTab = (el) => {
      if (!el) return false;
      if (el.getAttribute('role') === 'tab') return true;
      const parent = el.parentElement;
      if (!parent) return false;
      const parentRole = parent.getAttribute('role') || '';
      if (parentRole === 'tablist') return true;
      const siblings = Array.from(parent.children || []);
      const hasTabSiblings = siblings.some((sib) => {
        if (sib === el) return false;
        const sibLabel = getControlLabel(sib);
        return /\b(resume\s*score|profile)\b/i.test(sibLabel);
      });
      return hasTabSiblings;
    };

    const scoreAutofillTrigger = (el) => {
      if (!el || el.nodeType !== 1 || isDisabled(el)) return 0;
      const tag = el.tagName;
      const role = el.getAttribute('role') || '';
      const isControl =
        tag === 'BUTTON' ||
        tag === 'A' ||
        role === 'button' ||
        (tag === 'INPUT' && el.type === 'button');
      if (!isControl) return 0;
      const labels = getControlLabels(el);
      if (labels.length === 0 || labels.some((l) => FORBIDDEN_LABEL_RE.test(l))) return 0;
      const id = (el.id || '').toLowerCase();
      const testId = (el.getAttribute('data-testid') || '').toLowerCase();
      if (id === 'fill-button' || (testId.includes('autofill') && !isNavTab(el)) || labels.some((l) => AUTOFILL_THIS_PAGE_RE.test(l))) {
        return 3;
      }
      if (!labels.some((l) => AUTOFILL_LABEL_RE.test(l))) return 0;
      if (!isNavTab(el)) return 2;
      return 1;
    };

    let detected = false;
    let hasTrigger = false;
    let location = null;
    let triggerText = null;
    let bestScore = 0;

    const recordCandidate = (el, inShadow) => {
      if (!isVisible(el)) return;
      const score = scoreAutofillTrigger(el);
      if (score <= 0) return;
      detected = true;
      hasTrigger = true;
      if (score > bestScore) {
        bestScore = score;
        location = inShadow ? 'shadow_dom' : (location || 'main_dom');
        triggerText = getControlLabel(el);
      }
    };

    const scanContainerControls = (container, inShadow) => {
      if (container.matches && container.matches(CONTROL_SELECTOR)) {
        recordCandidate(container, inShadow);
      }
      if (!container.querySelectorAll) return;
      const controls = container.querySelectorAll(CONTROL_SELECTOR);
      for (const ctrl of controls) {
        recordCandidate(ctrl, inShadow);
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
    settleTimeoutMs = 4500,
    quietWindowMs = 200,
    preferWaitMs = 2000,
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
        const FORBIDDEN_LABEL_RE = /\b(generate\s+with\s+ai|submit|next|continue|apply|register|sign\s*in|create\s*account|report|settings|collapse|resume\s*score|profile)\b/i;
        const AUTOFILL_THIS_PAGE_RE = /\bautofill\s+this\s+page\b/i;
        const AUTOFILL_LABEL_RE = /\bautofill\b/i;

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

        const getControlLabels = (el) =>
          [el.getAttribute('aria-label'), el.getAttribute('title'), el.value, el.textContent]
            .map((s) => String(s ?? '').replace(/\s+/g, ' ').trim())
            .filter(Boolean);

        const getControlLabel = (el) => getControlLabels(el)[0] || '';

        const isNavTab = (el) => {
          if (!el) return false;
          if (el.getAttribute('role') === 'tab') return true;
          const parent = el.parentElement;
          if (!parent) return false;
          const parentRole = parent.getAttribute('role') || '';
          if (parentRole === 'tablist') return true;
          const siblings = Array.from(parent.children || []);
          return siblings.some((sib) => {
            if (sib === el) return false;
            return /\b(resume\s*score|profile)\b/i.test(getControlLabel(sib));
          });
        };

        const scoreAutofillTrigger = (el) => {
          if (!el || el.nodeType !== 1 || isDisabled(el)) return 0;
          const tag = el.tagName;
          const role = el.getAttribute('role') || '';
          const isControl =
            tag === 'BUTTON' ||
            tag === 'A' ||
            role === 'button' ||
            (tag === 'INPUT' && el.type === 'button');
          if (!isControl) return 0;
          const labels = getControlLabels(el);
          if (labels.length === 0 || labels.some((l) => FORBIDDEN_LABEL_RE.test(l))) return 0;
          const id = (el.id || '').toLowerCase();
          const testId = (el.getAttribute('data-testid') || '').toLowerCase();
          if (id === 'fill-button' || (testId.includes('autofill') && !isNavTab(el)) || labels.some((l) => AUTOFILL_THIS_PAGE_RE.test(l))) {
            return 3;
          }
          if (!labels.some((l) => AUTOFILL_LABEL_RE.test(l))) return 0;
          if (!isNavTab(el)) return 2;
          return 1;
        };

        const findTrigger = () => {
          let detected = false;
          let triggerEl = null;
          let triggerScore = 0;

          const recordCandidate = (el) => {
            if (!isVisible(el)) return;
            const score = scoreAutofillTrigger(el);
            if (score <= 0) return;
            detected = true;
            if (score > triggerScore) {
              triggerScore = score;
              triggerEl = el;
            }
          };

          const checkContainer = (container) => {
            if (container.matches && container.matches(CONTROL_SELECTOR)) {
              recordCandidate(container);
            }
            if (!container.querySelectorAll) return;
            const controls = container.querySelectorAll(CONTROL_SELECTOR);
            for (const ctrl of controls) {
              recordCandidate(ctrl);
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
              }
            }
          };

          scanRoot(document, false);
          return { detected, triggerEl, triggerScore };
        };

        const snapshotFormValues = () => {
          const out = {};
          const controls = document.querySelectorAll('input, textarea, select, [role="combobox"]');
          let idx = 0;
          for (const el of controls) {
            if (el.type === 'file' || el.type === 'hidden' || el.type === 'submit' || el.type === 'button') continue;
            const key = el.getAttribute('data-autoapply-field') || el.id || el.name || `idx_${idx++}`;
            if (el.type === 'checkbox' || el.type === 'radio') {
              if (el.checked) out[key] = el.value || 'checked';
            } else if (el.getAttribute('role') === 'combobox') {
              const val = (el.value || el.getAttribute('aria-valuetext') || el.textContent || '').replace(/\s+/g, ' ').trim();
              if (val) out[key] = val;
            } else {
              const val = (el.value || '').trim();
              if (val) out[key] = val;
            }
          }
          return out;
        };

        const findProfileRetryButton = () => {
          const isRetryBtn = (el) => {
            if (!el || el.nodeType !== 1 || isDisabled(el) || !isVisible(el)) return false;
            const id = (el.id || '').toLowerCase();
            if (id === 'profile-retry-button') return true;
            const labels = getControlLabels(el);
            return labels.some((l) => /\bretry\s+loading\s+profile\b/i.test(l));
          };
          const searchRetry = (root, insideSimplifyContext) => {
            if (!root || !root.querySelectorAll) return null;
            if (insideSimplifyContext) {
              for (const ctrl of root.querySelectorAll(CONTROL_SELECTOR)) {
                if (isRetryBtn(ctrl)) return ctrl;
              }
            } else {
              for (const container of root.querySelectorAll(CONTAINER_SELECTOR)) {
                if (container.shadowRoot) {
                  const found = searchRetry(container.shadowRoot, true);
                  if (found) return found;
                }
                for (const ctrl of container.querySelectorAll(CONTROL_SELECTOR)) {
                  if (isRetryBtn(ctrl)) return ctrl;
                }
              }
            }
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const hostMatch = (el.tagName || '').toLowerCase().includes('simplify') ||
                  (el.className && typeof el.className === 'string' && el.className.toLowerCase().includes('simplify'));
                const found = searchRetry(el.shadowRoot, insideSimplifyContext || hostMatch);
                if (found) return found;
              }
            }
            return null;
          };
          return searchRetry(document, false);
        };

        const findExpandButton = () => {
          const isAllowedExpand = (el) => {
            if (!el || el.nodeType !== 1 || isDisabled(el) || !isVisible(el)) return false;
            const tag = el.tagName;
            const role = el.getAttribute('role') || '';
            if (tag !== 'BUTTON' && role !== 'button') return false;
            const labels = getControlLabels(el);
            if (labels.some((l) => FORBIDDEN_LABEL_RE.test(l) || /\b(close|dismiss|hide|minimize|sign\s*out|log\s*out)\b/i.test(l))) return false;
            if (el.id === 'simplify-icon' || Boolean(el.querySelector('#simplify-icon'))) return true;
            return labels.some((l) => /\b(open|simplify)\b/i.test(l));
          };
          const searchRoot = (root, insideSimplifyContext) => {
            if (!root || !root.querySelectorAll) return null;
            if (insideSimplifyContext) {
              for (const ctrl of root.querySelectorAll(CONTROL_SELECTOR)) {
                if (isAllowedExpand(ctrl)) return ctrl;
              }
            } else {
              for (const container of root.querySelectorAll(CONTAINER_SELECTOR)) {
                if (container.shadowRoot) {
                  const found = searchRoot(container.shadowRoot, true);
                  if (found) return found;
                }
                for (const ctrl of container.querySelectorAll(CONTROL_SELECTOR)) {
                  if (isAllowedExpand(ctrl)) return ctrl;
                }
              }
            }
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const hostMatch = (el.tagName || '').toLowerCase().includes('simplify') ||
                  (el.className && typeof el.className === 'string' && el.className.toLowerCase().includes('simplify'));
                const found = searchRoot(el.shadowRoot, insideSimplifyContext || hostMatch);
                if (found) return found;
              }
            }
            return null;
          };
          return searchRoot(document, false);
        };

        const warnings = [];
        let { detected, triggerEl, triggerScore } = findTrigger();

        if (detected && !triggerEl) {
          const expandBtn = findExpandButton();
          if (expandBtn) {
            expandBtn.click();
            const deadline = performance.now() + 500;
            while (performance.now() < deadline) {
              await new Promise((r) => setTimeout(r, 40));
              const res = findTrigger();
              detected = res.detected;
              triggerEl = res.triggerEl;
              triggerScore = res.triggerScore;
              if (triggerEl) break;
            }
          }
        }

        if (runMode === 'prefer' && (!detected || !triggerEl)) {
          await new Promise((resolve) => {
            let done = false;
            let expandClicked = false;
            let retryClicked = false;
            const check = () => {
              let res = findTrigger();
              if (!res.triggerEl && !retryClicked) {
                const retryBtn = findProfileRetryButton();
                if (retryBtn) {
                  retryClicked = true;
                  try { retryBtn.click(); } catch {}
                  res = findTrigger();
                }
              }
              if (res.detected && !res.triggerEl && !expandClicked) {
                const expandBtn = findExpandButton();
                if (expandBtn) {
                  expandClicked = true;
                  try { expandBtn.click(); } catch {}
                  res = findTrigger();
                }
              }
              detected = res.detected;
              triggerEl = res.triggerEl;
              triggerScore = res.triggerScore;
              if (detected && triggerEl) finish();
            };
            const finish = () => {
              if (done) return;
              done = true;
              observer.disconnect();
              clearInterval(pollTimer);
              clearTimeout(timer);
              resolve();
            };
            const observer = new MutationObserver(check);
            const target = document.documentElement || document.body;
            if (target) {
              observer.observe(target, { childList: true, subtree: true, attributes: true });
            }
            const pollTimer = setInterval(check, 100);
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
        let usedTabFallbackWithoutAction = false;
        try {
          if (triggerScore === 1) {
            triggerEl.click();
            await new Promise((resolve) => {
              const start = Date.now();
              const poll = () => {
                const next = findTrigger();
                if (next.triggerEl && next.triggerScore >= 2) {
                  triggerEl = next.triggerEl;
                  triggerScore = next.triggerScore;
                  resolve();
                  return;
                }
                if (Date.now() - start >= 400) {
                  resolve();
                  return;
                }
                setTimeout(poll, 20);
              };
              setTimeout(poll, 20);
            });
            if (triggerScore >= 2) {
              triggerEl.click();
              lastActivity = Date.now();
              clicked = true;
            } else {
              usedTabFallbackWithoutAction = true;
              clicked = true;
            }
          } else {
            triggerEl.click();
            lastActivity = Date.now();
            clicked = true;
          }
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
          triggered: usedTabFallbackWithoutAction ? populatedSelectors.length > 0 : true,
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
