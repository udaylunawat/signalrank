import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  canonicalJob, claimPilotAttempt, hashProfileIdentity, recordSharedProfileResumeUpload, updatePilotAttempt,
  upsertSavedFormAnswer,
} from '../pilot_guard.mjs';
import {
  findSavedFormAnswer,
  resolveCtcTextAnswer,
  resolveExtendedDeterministicFact,
  resolveExtendedOptionSelection,
} from '../form_answers.mjs';
import { prepareTailoredResumeForJob } from '../resume_tailor.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  getCachedIdentity,
  inspectExternalApplyControl,
  invalidateCachedIdentity,
  isHostAllowedForSite,
  pauseForHumanGate,
  resolveControlWithLadder,
  resolveExternalPortalRedirect,
  setCachedIdentity,
  shouldReuseSharedProfileResume,
  validatePilotRun,
} from './_shared.mjs';

const successMessage = 'Your application has been submitted successfully!';
const normalize = text => String(text).replace(/\s+/g, ' ').trim();

function reviewedResume(command) {
  const path = resolve(command.resumePath);
  if (!statSync(path).isFile() || !/\.pdf$/i.test(path)) {
    throw Error('Reviewed local PDF required');
  }
  const buffer = readFileSync(path);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  if (!buffer.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
      sha256 !== command.resumeSha256) throw Error('Reviewed resume hash mismatch');
  return { path, buffer, sha256 };
}

function resolveScreeningFact(questionText, facts = {}) {
  const q = normalize(questionText).toLowerCase();
  if (!q || !facts || typeof facts !== 'object') return null;
  const extended = resolveExtendedDeterministicFact(questionText, facts);
  if (extended != null) return extended;
  const ctcAnswer = resolveCtcTextAnswer(questionText, facts);
  if (ctcAnswer != null) return ctcAnswer;
  if (/\bnotice\s*period\b|\bhow\s*soon\s*can\s*you\s*join\b|\bserving\s*notice\b/i.test(q)) {
    if (/\bdays\b/i.test(q) && facts.notice_days != null) return String(facts.notice_days);
    if (facts.notice_period_label) return String(facts.notice_period_label);
    if (facts.notice_days != null) return String(facts.notice_days);
  }
  if (/\b(?:relocat(?:e|ion|ing)?|open to relocate|willing to relocate)\b/i.test(q) && facts.willing_to_relocate != null) {
    return String(facts.willing_to_relocate);
  }
  const expYears = facts.experience_years ?? facts.total_experience_years;
  if (/\b(?:total|overall|years?\s*of)\s*(?:years?\s*of\s*)?(?:professional\s*|work\s*|relevant\s*|it\s*)?experience\b/i.test(q) && expYears != null) {
    return String(expYears);
  }
  if (/\b(?:current\s*(?:city|location)|where\s*are\s*you\s*(?:located|based))\b/i.test(q) && facts.city) {
    return String(facts.city);
  }
  return null;
}

function resolveScreeningOptionSelection(questionText, optionLabels, facts = {}) {
  const extended = resolveExtendedOptionSelection(questionText, optionLabels, facts);
  if (extended != null) return extended;
  const q = normalize(questionText).toLowerCase();
  if (!q || !Array.isArray(optionLabels) || optionLabels.length === 0) return null;
  const normalizedOptions = optionLabels.map(o => normalize(o)).filter(Boolean);
  const hasYes = normalizedOptions.find(o => /^yes$/i.test(o));
  const hasNo = normalizedOptions.find(o => /^no$/i.test(o));
  if (hasYes && hasNo && /\b(?:relocat(?:e|ion|ing)?|open to relocate|willing to relocate)\b/i.test(q) && facts.willing_to_relocate != null) {
    const val = String(facts.willing_to_relocate).trim().toLowerCase();
    if (/^(?:yes|true|1|open|willing)$/i.test(val)) return [hasYes];
    if (/^(?:no|false|0|not)$/i.test(val)) return [hasNo];
  }
  if (/\bnotice\s*period\b|\bhow\s*soon\b/i.test(q)) {
    const candidates = [
      facts.notice_period_label,
      facts.notice_days != null ? `${facts.notice_days} days` : null,
      facts.notice_days != null ? String(facts.notice_days) : null,
    ].filter(Boolean);
    for (const c of candidates) {
      const low = String(c).toLowerCase();
      const exact = normalizedOptions.find(o => o.toLowerCase() === low);
      if (exact) return [exact];
    }
    for (const c of candidates) {
      const low = String(c).toLowerCase();
      const partial = normalizedOptions.find(o => o.toLowerCase().includes(low));
      if (partial) return [partial];
    }
  }
  return null;
}

async function completeHiristScreeningForm({
  page,
  ledger,
  ledgerPath,
  job,
  attempt,
  requestHandover,
}) {
  await page.waitForFunction(() => {
    const url = new URL(window.location.href);
    if (url.pathname === '/job/applied') return true;
    const text = document.body?.innerText || '';
    if (/successfully applied|application(?: has been)? submitted|you have applied/i.test(text)) return true;
    if (document.querySelector('input:not([type="hidden"]), textarea, select, [role="radiogroup"], [role="combobox"], [role="radio"], [aria-haspopup="listbox"]')) {
      return true;
    }
    const includeRe = /submit|apply|save\s*(?:&|and)\s*(?:apply|submit|continue)|confirm|proceed|continue|send|finish/i;
    const excludeRe = /\b(?:cancel|back|close|login|sign\s*in)\b/i;
    for (const el of document.querySelectorAll('button[type="submit"], input[type="submit"], button, [role="button"], a')) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const label = (el.tagName === 'INPUT' ? (el.value || el.getAttribute('value') || '') : (el.innerText || el.textContent || '')).replace(/\s+/g, ' ').trim();
      if (!label || excludeRe.test(label)) continue;
      if (includeRe.test(label)) return true;
    }
    return false;
  }, null, { timeout: 8000 }).catch(() => null);

  const controls = await page.evaluate(() => {
    const isVisible = el => {
      if (!el) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const isControlVisible = el => {
      if (isVisible(el)) return true;
      const tag = el.tagName?.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && (type === 'radio' || type === 'checkbox')) {
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (isVisible(lbl)) return true;
        }
        const parentLabel = el.closest('label');
        if (isVisible(parentLabel)) return true;
        if (isVisible(el.parentElement)) return true;
      }
      return false;
    };
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const labelFor = el => {
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const parts = labelledBy.split(/\s+/).map(id => norm(document.getElementById(id)?.innerText)).filter(Boolean);
        if (parts.length) return parts.join(' ');
      }
      if (el.id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl && norm(lbl.innerText)) return norm(lbl.innerText);
      }
      const parentLabel = el.closest('label');
      if (parentLabel && norm(parentLabel.innerText)) return norm(parentLabel.innerText);
      const aria = el.getAttribute('aria-label');
      if (aria && norm(aria)) return norm(aria);
      const container = el.closest('fieldset, .question, [class*="question" i], .form-group, [data-question], div');
      if (container) {
        const qEl = container.querySelector('legend, label, p, h1, h2, h3, h4, h5, .question-text, .question-label, [class*="question" i]');
        if (qEl && qEl !== el && !qEl.contains(el) && norm(qEl.innerText)) return norm(qEl.innerText);
      }
      let prev = el.previousElementSibling;
      while (prev) {
        if (/^(?:H[1-6]|P|LABEL|SPAN|DIV)$/.test(prev.tagName) && norm(prev.innerText)) {
          return norm(prev.innerText);
        }
        prev = prev.previousElementSibling;
      }
      return norm(el.getAttribute('placeholder') || el.name || '');
    };

    const items = [];
    const seenRadios = new Set();
    const allInputs = [...document.querySelectorAll('input, textarea, select')].filter(isControlVisible);
    for (const el of allInputs) {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || (tag === 'textarea' ? 'textarea' : tag)).toLowerCase();
      if (['hidden', 'submit', 'button', 'reset', 'file'].includes(type)) continue;
      if (type === 'radio') {
        const key = el.name || el.id || `radio_${items.length}`;
        if (seenRadios.has(key)) continue;
        seenRadios.add(key);
        const group = el.name
          ? [...document.querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name)}"]`)].filter(isControlVisible)
          : [el];
        const fieldset = el.closest('fieldset, .question, [class*="question" i], .form-group, [data-question], div');
        const qEl = fieldset?.querySelector('legend, p, h1, h2, h3, h4, h5, .question-text, .question-label, [class*="question" i]');
        const questionText = norm(qEl?.innerText || fieldset?.getAttribute('aria-label') || labelFor(el) || el.name || '');
        const options = group.map((r, idx) => {
          const rLabel = (r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)?.innerText)
            || r.closest('label')?.innerText
            || r.value
            || `Option ${idx + 1}`;
          return { label: norm(rLabel), value: r.value, checked: r.checked };
        });
        items.push({
          kind: 'radio',
          name: el.name || '',
          questionText,
          filled: options.some(o => o.checked),
          options: options.map(o => o.label),
        });
      } else if (tag === 'select') {
        const questionText = labelFor(el);
        const opts = [...el.options]
          .filter(o => o.value !== '' && !/^(?:select|choose|--)/i.test(norm(o.textContent)))
          .map(o => norm(o.textContent));
        const selectedOpt = el.selectedOptions?.[0];
        const filled = Boolean(el.value && selectedOpt && !/^(?:select|choose|--)/i.test(norm(selectedOpt.textContent)));
        items.push({
          kind: 'select',
          id: el.id || '',
          name: el.name || '',
          questionText,
          filled,
          options: opts,
        });
      } else if (type === 'checkbox') {
        const questionText = labelFor(el);
        items.push({
          kind: 'checkbox',
          id: el.id || '',
          name: el.name || '',
          questionText,
          filled: el.checked,
          options: [questionText],
        });
      } else {
        const questionText = labelFor(el);
        items.push({
          kind: 'text',
          id: el.id || '',
          name: el.name || '',
          questionText,
          filled: norm(el.value) !== '',
          options: [],
        });
      }
    }

    for (const rg of document.querySelectorAll('[role="radiogroup"]')) {
      if (!isVisible(rg)) continue;
      if (rg.querySelector('input[type="radio"]')) continue;
      const radios = [...rg.querySelectorAll('[role="radio"]')].filter(isVisible);
      if (radios.length === 0) continue;
      const questionText = labelFor(rg);
      const options = radios.map((r, idx) => ({
        label: norm(r.innerText || r.getAttribute('aria-label') || `Option ${idx + 1}`),
        checked: r.getAttribute('aria-checked') === 'true',
      }));
      items.push({
        kind: 'aria_radiogroup',
        id: rg.id || '',
        questionText,
        filled: options.some(o => o.checked),
        options: options.map(o => o.label),
      });
    }

    let comboboxIdx = 0;
    for (const cb of document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"]')) {
      if (!isVisible(cb)) continue;
      if (cb.tagName.toLowerCase() === 'select') continue;
      const questionText = labelFor(cb);
      const currentText = norm(cb.value ?? cb.innerText ?? '');
      const filled = Boolean(currentText && !/^(?:select|choose|--)/i.test(currentText));
      items.push({
        kind: 'combobox',
        id: cb.id || '',
        comboboxIndex: comboboxIdx,
        questionText,
        filled,
        options: [],
      });
      comboboxIdx += 1;
    }

    return items;
  });

  let filledCount = 0;
  for (const ctrl of controls) {
    if (ctrl.filled) continue;
    const controlType = ctrl.kind === 'select' ? 'select' : ctrl.kind === 'radio' ? 'radio' : ctrl.kind === 'checkbox' ? 'checkbox' : 'text';
    let answer = null;
    const saved = findSavedFormAnswer(ledger.saved_form_answers, ctrl.questionText, {
      site: 'hirist',
      controlType,
      optionLabels: ctrl.options,
    });
    if (saved?.values?.length) {
      answer = controlType === 'text' ? saved.values[0] : saved.values;
    } else if (controlType === 'text') {
      answer = resolveScreeningFact(ctrl.questionText, ledger.candidate_facts);
    } else {
      answer = resolveScreeningOptionSelection(ctrl.questionText, ctrl.options, ledger.candidate_facts);
    }

    if (answer == null || (Array.isArray(answer) && answer.length === 0) || String(answer).trim() === '') {
      if (typeof requestHandover === 'function') {
        const reply = await requestHandover({
          kind: 'unknown_question',
          site: 'hirist',
          stage: 'screening',
          attemptId: attempt.id,
          posting_id: job.posting_id,
          jobUrl: job.url,
          observedUrl: page.url(),
          question: ctrl.questionText,
          controlType,
          options: ctrl.options,
          reason: `Unknown Hirist screening question: ${ctrl.questionText}`,
          actionRequired: 'provide_screening_answer',
        });
        if (reply?.abort) {
          throw Error(`Hirist screening handover aborted: ${reply?.reason || 'user_aborted'}`);
        }
        const provided = Array.isArray(reply?.values) ? reply.values : (reply?.answer != null ? [String(reply.answer)] : []);
        if (provided.length === 0 || String(provided[0]).trim() === '') {
          throw Error(`unknown_screening_question:${ctrl.questionText}`);
        }
        answer = controlType === 'text' ? provided[0] : provided;
        if (reply?.saveAnswer !== false && !/\b(?:password|otp|aadhaar|pan\s*card|consent|agree)\b/i.test(ctrl.questionText)) {
          const saved = upsertSavedFormAnswer(ledgerPath, {
            site: 'hirist',
            questionText: ctrl.questionText,
            controlType,
            values: provided,
            source: 'handover',
          });
          if (!Array.isArray(ledger.saved_form_answers)) ledger.saved_form_answers = [];
          const idx = ledger.saved_form_answers.findIndex(item => item?.id === saved.id);
          if (idx >= 0) ledger.saved_form_answers[idx] = saved;
          else ledger.saved_form_answers.push(saved);
        }
      } else {
        throw Error(`unknown_screening_question:${ctrl.questionText}`);
      }
    }

    if (ctrl.kind === 'text') {
      const selector = ctrl.id
        ? `#${ctrl.id}`
        : ctrl.name
          ? `[name="${ctrl.name}"]`
          : null;
      const loc = selector
        ? page.locator(selector).filter({ visible: true }).first()
        : page.getByLabel(ctrl.questionText, { exact: false }).filter({ visible: true }).first();
      await loc.fill(String(answer));
      await loc.evaluate(el => {
        for (const type of ['input', 'change', 'blur']) el.dispatchEvent(new Event(type, { bubbles: true }));
      }).catch(() => {});
      filledCount += 1;
    } else if (ctrl.kind === 'select') {
      const targetLabel = Array.isArray(answer) ? answer[0] : String(answer);
      const selector = ctrl.id ? `#${ctrl.id}` : ctrl.name ? `select[name="${ctrl.name}"]` : 'select';
      const loc = page.locator(selector).filter({ visible: true }).first();
      await loc.selectOption({ label: targetLabel });
      await loc.evaluate(el => {
        for (const type of ['input', 'change', 'blur']) el.dispatchEvent(new Event(type, { bubbles: true }));
      }).catch(() => {});
      filledCount += 1;
    } else if (ctrl.kind === 'radio') {
      const targetLabel = Array.isArray(answer) ? answer[0] : String(answer);
      const radioGroup = ctrl.name
        ? page.locator(`input[type="radio"][name="${ctrl.name}"]`)
        : page.locator('input[type="radio"]');
      const count = await radioGroup.count();
      let clicked = false;
      for (let i = 0; i < count; i += 1) {
        const r = radioGroup.nth(i);
        const { rText, labelId } = await r.evaluate(el => {
          const lbl = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : el.closest('label');
          return {
            rText: (lbl?.innerText || el.value || '').replace(/\s+/g, ' ').trim(),
            labelId: el.id || '',
          };
        });
        if (rText.toLowerCase() === targetLabel.toLowerCase()) {
          if (labelId) {
            const lblLoc = page.locator(`label[for="${labelId}"]`).filter({ visible: true }).first();
            if (await lblLoc.count() > 0) {
              await lblLoc.click({ timeout: 2000 }).catch(() => {});
            }
          } else {
            await r.evaluate(el => {
              const lbl = el.closest('label');
              if (lbl) lbl.click();
            }).catch(() => {});
          }
          const isChecked = await r.isChecked().catch(() => false);
          if (!isChecked) {
            await r.check({ force: true, timeout: 2000 }).catch(async () => {
              await r.evaluate(el => {
                el.checked = true;
                el.click();
              });
            });
          }
          await r.evaluate(el => {
            for (const type of ['input', 'change', 'blur']) el.dispatchEvent(new Event(type, { bubbles: true }));
          }).catch(() => {});
          clicked = true;
          break;
        }
      }
      if (!clicked) {
        const fallbackRadio = page.getByLabel(targetLabel, { exact: false }).first();
        await fallbackRadio.check({ force: true });
        await fallbackRadio.evaluate(el => {
          for (const type of ['input', 'change', 'blur']) el.dispatchEvent(new Event(type, { bubbles: true }));
        }).catch(() => {});
      }
      filledCount += 1;
    } else if (ctrl.kind === 'aria_radiogroup') {
      const targetLabel = Array.isArray(answer) ? answer[0] : String(answer);
      const rg = ctrl.id ? page.locator(`#${ctrl.id}`) : page.locator('[role="radiogroup"]').first();
      const radios = rg.locator('[role="radio"]');
      const count = await radios.count();
      for (let i = 0; i < count; i += 1) {
        const r = radios.nth(i);
        const rText = (await r.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        if (rText.toLowerCase() === targetLabel.toLowerCase()) {
          await r.click({ timeout: 2000 });
          break;
        }
      }
      filledCount += 1;
    } else if (ctrl.kind === 'combobox') {
      const targetLabel = Array.isArray(answer) ? answer[0] : String(answer);
      const cb = ctrl.id
        ? page.locator(`#${ctrl.id}`)
        : page.locator('[role="combobox"], [aria-haspopup="listbox"]').nth(ctrl.comboboxIndex ?? 0);
      await cb.click({ timeout: 2500 });
      await page.locator('[role="option"]').first().waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
      const options = page.locator('[role="option"]');
      const optCount = await options.count();
      let picked = false;
      for (let i = 0; i < optCount; i += 1) {
        const opt = options.nth(i);
        const text = (await opt.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        if (text.toLowerCase() === targetLabel.toLowerCase()) {
          await opt.click({ timeout: 2000 });
          picked = true;
          break;
        }
      }
      if (!picked) {
        for (let i = 0; i < optCount; i += 1) {
          const opt = options.nth(i);
          const text = (await opt.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
          if (text.toLowerCase().includes(targetLabel.toLowerCase())) {
            await opt.click({ timeout: 2000 });
            picked = true;
            break;
          }
        }
      }
      if (await page.locator('[role="option"]').first().isVisible().catch(() => false)) {
        await page.keyboard.press('Escape').catch(() => {});
      }
      filledCount += 1;
    } else if (ctrl.kind === 'checkbox') {
      const selector = ctrl.id ? `#${ctrl.id}` : ctrl.name ? `input[type="checkbox"][name="${ctrl.name}"]` : 'input[type="checkbox"]';
      const loc = page.locator(selector).first();
      await loc.check({ force: true });
      await loc.evaluate(el => {
        for (const type of ['input', 'change', 'blur']) el.dispatchEvent(new Event(type, { bubbles: true }));
      }).catch(() => {});
      filledCount += 1;
    }
  }

  await page.evaluate(() => {
    window.scrollTo(0, document.body?.scrollHeight || 0);
  }).catch(() => {});
  await page.waitForFunction(() => {
    const url = new URL(window.location.href);
    if (url.pathname === '/job/applied') return true;
    const text = document.body?.innerText || '';
    if (/successfully applied|application(?: has been)? submitted|you have applied/i.test(text)) return true;
    const includeRe = /submit|apply|save\s*(?:&|and)\s*(?:apply|submit|continue)|confirm|proceed|continue|send|finish/i;
    const excludeRe = /\b(?:cancel|back|close|login|sign\s*in)\b/i;
    for (const el of document.querySelectorAll('button[type="submit"], input[type="submit"], button, [role="button"], a')) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const label = (el.tagName === 'INPUT' ? (el.value || el.getAttribute('value') || '') : (el.innerText || el.textContent || '')).replace(/\s+/g, ' ').trim();
      if (!label || excludeRe.test(label)) continue;
      if (/^(?:already )?applied$/i.test(label) || includeRe.test(label)) return true;
    }
    return false;
  }, null, { timeout: 5000 }).catch(() => null);

  const isAlreadyApplied = () => page.evaluate(() => {
    const url = new URL(window.location.href);
    if (url.pathname === '/job/applied') return true;
    const text = document.body?.innerText || '';
    if (/successfully applied|application(?: has been)? submitted|you have applied/i.test(text)) return true;
    return [...document.querySelectorAll('button, [role="button"]')].some(b => {
      const label = (b.innerText ?? '').trim();
      if (!/^(?:already )?applied$/i.test(label)) return false;
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  }).catch(() => false);
  if (await isAlreadyApplied()) return filledCount;

  const findSubmitIndex = selector => page.evaluate(sel => {
    const includeRe = /submit|apply|save\s*(?:&|and)\s*(?:apply|submit|continue)|confirm|proceed|continue|send|finish/i;
    const excludeRe = /\b(?:cancel|back|close|login|sign\s*in)\b/i;
    const candidates = [...document.querySelectorAll(sel)];
    for (let i = 0; i < candidates.length; i += 1) {
      const el = candidates[i];
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const label = (el.tagName === 'INPUT' ? (el.value || el.getAttribute('value') || '') : (el.innerText || el.textContent || '')).replace(/\s+/g, ' ').trim();
      if (!label || excludeRe.test(label)) continue;
      if (includeRe.test(label)) return i;
    }
    return -1;
  }, selector);

  const primarySelector = 'button[type="submit"], input[type="submit"], button, [role="button"]';
  const submitIndex = await findSubmitIndex(primarySelector);
  if (submitIndex >= 0) {
    const submitBtn = page.locator(primarySelector).nth(submitIndex);
    await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
    try {
      await submitBtn.click({ timeout: 2500, noWaitAfter: true });
    } catch {
      await submitBtn.evaluate(el => el.click());
    }
    return filledCount;
  }

  const anchorIndex = await findSubmitIndex('a');
  if (anchorIndex >= 0) {
    const submitAnchor = page.locator('a').nth(anchorIndex);
    await submitAnchor.scrollIntoViewIfNeeded().catch(() => {});
    try {
      await submitAnchor.click({ timeout: 2500, noWaitAfter: true });
    } catch {
      await submitAnchor.evaluate(el => el.click());
    }
    return filledCount;
  }

  const fallbackBtn = page.locator('button[type="submit"], input[type="submit"]').filter({ visible: true }).first();
  if (await fallbackBtn.count() === 0) {
    if (await isAlreadyApplied()) return filledCount;
    const hasDisabledSubmit = await page.evaluate(() => {
      const includeRe = /submit|apply|save\s*(?:&|and)\s*(?:apply|submit|continue)|confirm|proceed|continue|send|finish/i;
      const excludeRe = /\b(?:cancel|back|close|login|sign\s*in)\b/i;
      for (const el of document.querySelectorAll('button[type="submit"], input[type="submit"], button, [role="button"], a')) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (!(el.disabled || el.getAttribute('aria-disabled') === 'true')) continue;
        const label = (el.tagName === 'INPUT' ? (el.value || el.getAttribute('value') || '') : (el.innerText || el.textContent || '')).replace(/\s+/g, ' ').trim();
        if (!label || excludeRe.test(label)) continue;
        if (includeRe.test(label)) return true;
      }
      return false;
    }).catch(() => false);
    if (hasDisabledSubmit) {
      const unfilled = controls.filter(c => !c.filled).map(c => c.questionText).filter(Boolean);
      throw Error(`hirist_screening_submit_disabled:unfilled=${unfilled.join('|') || 'unknown'}`);
    }
    throw Error('hirist_screening_submit_button_missing');
  }
  await fallbackBtn.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
  try {
    await fallbackBtn.click({ timeout: 2500, noWaitAfter: true });
  } catch {
    await fallbackBtn.evaluate(el => el.click(), null, { timeout: 1500 }).catch(() => null);
  }
  return filledCount;
}

const HIRIST_APPLY_TIERS = [
  {
    name: 'role-button-Apply-exact',
    locator: page => page.getByRole('button', { name: 'Apply', exact: true }).filter({ visible: true }),
  },
  {
    name: 'button-hasText-Apply',
    locator: page => page.locator('button, [role="button"]').filter({ hasText: /^Apply$/i }).filter({ visible: true }),
  },
  {
    name: 'button-hasText-ApplyNow',
    locator: page => page.locator('button, [role="button"]').filter({ hasText: /^Apply(?:\s*Now)?$/i }).filter({ visible: true }),
  },
];

const HIRIST_CLOSED_RE = /already applied|application (?:has been )?submitted|job (?:expired|closed|no longer available|no longer accepting)|no longer accepting applications|position (?:is )?(?:closed|filled)/i;

function normalizeHiristTitle(value) {
  return String(value ?? '')
    .replace(/^[^-\n]{1,60}\s+-\s+/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesHiristTitle(expectedTitle, actualTitle) {
  const expected = normalizeHiristTitle(expectedTitle);
  const actual = normalizeHiristTitle(actualTitle);
  if (!expected || !actual) return false;
  if (expected === actual) return true;
  if (expected.length >= 6 && actual.includes(expected)) return true;
  if (actual.length >= 6 && expected.includes(actual)) return true;
  const expectedTokens = expected.split(' ').filter(t => t.length >= 3 && /^[a-z0-9]+$/i.test(t));
  if (expectedTokens.length === 0) return false;
  const actualTokenSet = new Set(actual.split(' ').filter(Boolean));
  const matched = expectedTokens.filter(t => actualTokenSet.has(t) || actual.includes(t)).length;
  return matched / expectedTokens.length >= 0.6;
}

async function verifyJob(page, job, expectedTitle, { ledgerPath = null, allowLoopback = false } = {}) {
  if (canonicalJob('hirist', page.url()).key !== job.key) {
    throw Error('Hirist posting identity changed');
  }
  const firstH1 = page.locator('h1').filter({ visible: true }).first();
  await firstH1.waitFor({ state: 'visible', timeout: 10000 }).catch(() => null);
  const exactHeading = page.getByRole('heading', { name: expectedTitle, exact: true, level: 1 });
  const exactCount = await exactHeading.count();
  if (exactCount > 1) throw Error('Ambiguous Hirist posting title');
  if (exactCount !== 1) {
    const visibleH1s = await page.locator('h1').filter({ visible: true }).allInnerTexts().catch(() => []);
    if (!visibleH1s.some(text => matchesHiristTitle(expectedTitle, text))) {
      throw Error('Hirist posting title mismatch');
    }
  }
  const body = normalize(await page.locator('body').innerText());
  if (HIRIST_CLOSED_RE.test(body)) {
    throw Error('Posting is already applied, unavailable or uncertain');
  }
  const applied = page.getByRole('button', { name: /^(?:already )?applied$/i }).filter({ visible: true });
  if (await applied.count() > 0) {
    throw Error('Posting already shows Applied');
  }
  const externalPreview = await inspectExternalApplyControl(page, {
    sourceSite: 'hirist',
    allowLoopback,
  });
  const primary = page.getByRole('button', { name: 'Apply', exact: true }).filter({ visible: true });
  if (await primary.count() > 2) throw Error('Unqualified Hirist Apply controls');
  if (externalPreview.found &&
      await page.locator('button, [role="button"]').filter({ hasText: /^Apply(?:\s*Now)?$/i }).filter({ visible: true }).count() === 0) {
    return { mode: 'external_redirect', locator: null, externalPreview };
  }
  const resolved = await resolveControlWithLadder(page, {
    site: 'hirist',
    controlName: 'apply_button',
    tiers: HIRIST_APPLY_TIERS,
    ledgerPath,
    url: page.url(),
  });
  return { mode: 'native', locator: resolved.locator, externalPreview: null };
}

async function historyRow(page, title, postingId) {
  const handle = await page.waitForFunction(({ expectedTitle, expectedId }) => {
    const norm = text => String(text).replace(/\s+/g, ' ').trim();
    const selector = 'tr,[role="row"],[class*="job-card"],[class*="jobCard"],' +
      '[class*="job-row"],[class*="jobRow"],[class*="job-wrapper"],' +
      '[class*="jobWrapper"],[class*="applied-job"],[class*="appliedJob"],' +
      '.MuiGrid-container:has([data-testid="applied-desktop-job-title"])';
    const matches = [...document.querySelectorAll(selector)].filter(node => {
      if (!node.getClientRects().length || getComputedStyle(node).visibility === 'hidden') return false;
      const text = norm(node.textContent);
      if (text.length > 1500 || text.split(expectedTitle).length !== 2 ||
          text.split('Applied/Sent').length !== 2) return false;
      const links = [...node.querySelectorAll('a[href*="/j/"]')];
      return !links.length || links.every(link => {
        try { return new URL(link.href).pathname.endsWith(`-${expectedId}`); }
        catch { return false; }
      });
    });
    const smallest = matches.filter(node => !matches.some(other => other !== node && node.contains(other)));
    return smallest.length === 1 ? { text: norm(smallest[0].textContent) } : false;
  }, { expectedTitle: title, expectedId: postingId }, { timeout: 1800 });
  try { return await handle.jsonValue(); }
  finally { await handle.dispose(); }
}

function writeEvidence(ledgerPath, attempt, evidence) {
  const path = join(dirname(resolve(ledgerPath)), `hirist-${attempt.id}-${evidence.status}-evidence.json`);
  writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return path;
}

export async function run({
  context,
  page: reusedPage = null,
  ledgerPath,
  capture,
  benchmark,
  command,
  requestHandover,
  rateGovernor = null,
}) {
  const { ledger, job } = validatePilotRun(ledgerPath, 'hirist', command);
  let resume = reviewedResume(command);
  const ownPage = !reusedPage;
  const page = reusedPage ?? await context.newPage();
  if (ownPage) page.setDefaultTimeout(15000);
  const unsubscribeRate = rateGovernor?.attachResponseTelemetry?.(page, 'hirist') ?? null;
  if (command.trimTrackers === true) {
    await attachSafeTrackerTrimming(page);
  }
  let attempt;
  let handoffOwnsPage = false;
  const hiristOrigin = new URL(job.url).origin;
  const resolvedGates = [];
  const recordGates = res => {
    if (res?.gates?.length) resolvedGates.push(...res.gates);
    return res;
  };
  const evidence = { site: 'hirist', posting_id: job.posting_id, job_url: job.url,
    title: command.expectedTitle, resume_sha256: resume.sha256 };

  const runIdentityVerification = async () => {
    await benchmark.measure('hirist.identity_verification', async () => {
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await page.goto(`${hiristOrigin}/myprofile`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'identity_verification',
        jobUrl: job.url,
        expectedPathPrefix: '/myprofile',
        requestHandover,
        reloadUrl: `${hiristOrigin}/myprofile`,
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      await page.waitForFunction(({ name, email }) => {
        const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        return text.includes(name) && text.split(/\s+/).includes(email);
      }, { name: ledger.candidate, email: ledger.email }, { timeout: 30000 });
      const url = new URL(page.url());
      if (!isHostAllowedForSite('hirist', url.hostname) || url.pathname !== '/myprofile') {
        throw Error('Hirist login or setup is required');
      }
      setCachedIdentity(context, 'hirist', { candidate: ledger.candidate, email: ledger.email });
    }, { category: 'setup' });
    evidence.profile_capture = await capture(page, 'hirist-profile-verified');
  };

  try {
    await rateGovernor?.acquire?.('hirist');
    const cachedIdentity = command.forceProfileCheck !== true
      ? getCachedIdentity(context, 'hirist')
      : null;
    if (cachedIdentity) {
      evidence.identity_cached = true;
    } else {
      await runIdentityVerification();
    }

    let needsIdentityFallback = false;
    let verifiedJob = null;
    const allowLoopback = command.allowLoopbackTargets === true;
    await benchmark.measure('hirist.job_preflight', async () => {
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const gateRes = recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'job_preflight',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      if (gateRes?.triggered && cachedIdentity) {
        invalidateCachedIdentity(context, 'hirist');
        needsIdentityFallback = true;
        return;
      }
      verifiedJob = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
    });
    if (needsIdentityFallback) {
      await runIdentityVerification();
      await benchmark.measure('hirist.job_preflight_recheck', async () => {
        await rateGovernor?.waitIfCoolingDown?.('hirist');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        verifiedJob = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
      });
    }
    evidence.suitability = await assertPageJobSuitability(page, {
      site: 'hirist', expectedTitle: command.expectedTitle, ledger, command,
    });
    const tailoredOutcome = await prepareTailoredResumeForJob({
      page,
      site: 'hirist',
      jobKey: job.key,
      jobTitle: command.expectedTitle,
      ledgerPath,
      ledger,
      command,
      baseResume: resume,
    });
    resume = tailoredOutcome.resume;
    evidence.tailored_resume = tailoredOutcome.tailored_resume;
    evidence.resume_sha256 = resume.sha256;
    evidence.job_capture = await capture(page, 'hirist-job-preflight');

    if (verifiedJob?.mode === 'external_redirect') {
      const preview = verifiedJob.externalPreview;
      if (preview?.staticUrl && preview.destination?.valid) {
        evidence.external_redirect_preview = {
          target_url: preview.destination.canonicalUrl || preview.destination.applyUrl,
          ats_site: preview.destination.ats,
          portal_type: preview.destination.portalType,
          tier: preview.destination.tier,
          canonical_key: preview.destination.canonicalKey,
        };
      }
      if (command.allowExternalRedirect === true) {
        const handoff = await benchmark.measure('hirist.external_redirect_handoff', () => resolveExternalPortalRedirect({
          context,
          page,
          sourceSite: 'hirist',
          job,
          expectedTitle: command.expectedTitle,
          preview,
          allowLoopback,
          followClick: command.followExternalRedirect !== false,
          clickStaticExternalLink: command.clickStaticExternalLink === true,
          timeoutMs: command.externalRedirectTimeoutMs ?? 12000,
          evidence,
          requestHandover,
          rateGovernor,
        }));
        if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
        if (handoff.targetPage === page && ownPage) handoffOwnsPage = true;
        return handoff;
      }
      if (command.execute !== true) {
        if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
        return {
          status: 'ready',
          job,
          apply_mode: 'external_redirect',
          ...(evidence.external_redirect_preview ? { external_redirect_preview: evidence.external_redirect_preview } : {}),
          evidence,
        };
      }
      throw Error('Hirist external company portal redirect requires allowExternalRedirect: true');
    }

    if (command.execute !== true) {
      if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
      return { status: 'ready', job, evidence };
    }

    const accountHash = hashProfileIdentity(ledger.email);
    await benchmark.measure('hirist.resume_upload', async () => {
      if (shouldReuseSharedProfileResume(ledger, 'hirist', resume.sha256, command, { accountHash })) {
        evidence.resume_upload = {
          confirmed: true,
          skipped: true,
          reason: 'unchanged_shared_profile_resume',
          bytes: resume.buffer.length,
          resume_sha256: resume.sha256,
          shared_profile_asset: true,
        };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await page.goto(`${hiristOrigin}/registration/addPersonalDetails`, {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'resume_upload',
        jobUrl: job.url,
        expectedPathPrefix: '/registration/',
        requestHandover,
        reloadUrl: `${hiristOrigin}/registration/addPersonalDetails`,
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      await page.waitForFunction(
        expectedName => document.querySelector('input[name="name"]')?.value?.includes(expectedName),
        ledger.candidate,
        { timeout: 30000 },
      );
      const file = page.locator('input[type="file"][accept*=".pdf"]');
      await file.waitFor({ state: 'attached', timeout: 30000 });
      if (await file.count() !== 1) throw Error('Ambiguous Hirist resume upload');
      await file.setInputFiles({ name: basename(resume.path), mimeType: 'application/pdf', buffer: resume.buffer });
      await page.getByText('Your resume has been uploaded successfully!', { exact: false })
        .waitFor({ state: 'visible', timeout: 30000 });
      const selected = await file.evaluate(input => [...input.files].map(item => ({ name: item.name, size: item.size })));
      if (selected.length !== 1 || selected[0].size !== resume.buffer.length ||
          selected[0].name !== basename(resume.path)) throw Error('Resume upload readback mismatch');
      recordSharedProfileResumeUpload(ledgerPath, 'hirist', {
        resumeSha256: resume.sha256,
        fileName: basename(resume.path),
        accountHash,
      });
      evidence.resume_upload = {
        confirmed: true,
        skipped: false,
        bytes: selected[0].size,
        resume_sha256: resume.sha256,
        shared_profile_asset: true,
      };
    });
    if (!evidence.resume_upload?.skipped) {
      evidence.resume_capture = await capture(page, 'hirist-resume-uploaded');
    }
    let apply;
    await benchmark.measure('hirist.final_job_validation', async () => {
      if (!evidence.resume_upload?.skipped) {
        await rateGovernor?.waitIfCoolingDown?.('hirist');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      recordGates(await pauseForHumanGate(page, {
        site: 'hirist',
        stage: 'final_job_validation',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Hirist login or setup is required',
        rateGovernor,
      }));
      const fresh = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
      if (fresh.mode !== 'native' || !fresh.locator) {
        throw Error('Hirist posting switched away from native Apply');
      }
      apply = fresh.locator;
    });
    if (!apply) {
      const fresh = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
      if (fresh.mode !== 'native' || !fresh.locator) {
        throw Error('Hirist posting switched away from native Apply');
      }
      apply = fresh.locator;
    }
    attempt = claimPilotAttempt(ledgerPath, {
      site: 'hirist', jobUrl: job.url, resumePath: resume.path,
      resumeSha256: resume.sha256, batchId: command.batchId,
    });
    evidence.attempt_id = attempt.id;
    await benchmark.measure('hirist.submit_to_confirmation', async () => {
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await apply.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => null);
      const clickApply = async () => {
        const beforeUrl = page.url();
        try {
          await apply.click({ timeout: 500, noWaitAfter: true });
        } catch {
          if (page.url() !== beforeUrl) return;
          try {
            await apply.click({ force: true, timeout: 500, noWaitAfter: true });
          } catch {
            if (page.url() !== beforeUrl) return;
            await apply.evaluate(el => {
              el.scrollIntoView({ block: 'center', inline: 'center' });
              el.click();
            }, null, { timeout: 1500 }).catch(() => null);
          }
        }
      };
      await Promise.all([
        page.waitForFunction(({ postingId }) => {
          const url = new URL(location.href);
          if (url.pathname === '/job/applied' && url.searchParams.get('jobId') === postingId) return 'applied_url';
          if (new RegExp(`^/job/${postingId}/screening/?$`, 'i').test(url.pathname)) return 'screening_url';
          const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
          if (/successfully applied|application(?: has been)? submitted|you have applied/i.test(text)) return 'confirmed_text';
          const appliedBtn = [...document.querySelectorAll('button, [role="button"]')]
            .find(b => /^(?:already )?applied$/i.test((b.innerText ?? '').trim()) &&
              (b.offsetParent !== null || b.getBoundingClientRect().height > 0));
          if (appliedBtn) return 'applied_button';
          return false;
        }, { postingId: job.posting_id }, { timeout: 30000 }),
        clickApply(),
      ]);
      if (/\/screening\/?$/i.test(new URL(page.url()).pathname)) {
        evidence.screening_detected = true;
        evidence.screening_url = page.url();
        if (command.allowScreeningAutoFill === true) {
          evidence.screening_filled_count = await completeHiristScreeningForm({
            page,
            ledger,
            ledgerPath,
            job,
            attempt,
            requestHandover,
          });
        } else if (command.handoverScreening === true && typeof requestHandover === 'function') {
          const reply = await requestHandover({
            kind: 'screening_form',
            site: 'hirist',
            stage: 'screening',
            attemptId: attempt.id,
            posting_id: job.posting_id,
            jobUrl: job.url,
            observedUrl: page.url(),
            reason: 'Hirist job redirected to recruiter screening questionnaire',
            instructions: 'Complete and submit the Hirist screening questions in Chrome, then click Resume.',
            actionRequired: 'complete_in_browser_and_resume',
          });
          if (reply?.abort) {
            throw Error(`Hirist screening handover aborted: ${reply?.reason || 'user_aborted'}`);
          }
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
          if (/\/screening\/?$/i.test(new URL(page.url()).pathname)) {
            throw Error('Hirist job remained on recruiter screening questionnaire after resume');
          }
        } else {
          throw Error('Hirist job redirected to recruiter screening questionnaire; explicit screening answers required');
        }
      }
      const confirmedByText = await page.getByText(successMessage, { exact: false }).isVisible().catch(() => false);
      if (!confirmedByText) {
        const confirmedAlt = await page.waitForFunction(() => {
          const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
          if (/successfully applied|application(?: has been)? submitted|you have applied/i.test(text)) return true;
          return [...document.querySelectorAll('button, [role="button"]')]
            .some(b => /^(?:already )?applied$/i.test((b.innerText ?? '').trim()) &&
              (b.offsetParent !== null || b.getBoundingClientRect().height > 0));
        }, null, { timeout: 10000 }).catch(() => null);
        if (!confirmedAlt) {
          throw Error('Timed out waiting for Hirist application confirmation');
        }
      }
      evidence.confirmation = { url: page.url(), text: successMessage, observed_at: new Date().toISOString() };
      rateGovernor?.recordSuccess?.('hirist');
    });
    evidence.confirmation_capture = await capture(page, 'hirist-submitted-confirmation');
    await benchmark.measure('hirist.history_reconciliation', async () => {
      if (command.deferHistoryReconciliation === true &&
          new URL(page.url()).pathname === '/job/applied' &&
          evidence.confirmation?.text === successMessage) {
        evidence.history = { deferred_to_batch_end: true, confirmed_url: page.url() };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('hirist');
      await page.goto(`${hiristOrigin}/applied-jobs`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      try {
        evidence.history = { url: page.url(), ...await historyRow(page, command.expectedTitle, job.posting_id) };
      } catch {
        // /applied-jobs can lag indexing; verify the posting itself reflects Applied state.
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.getByRole('button', { name: /^Applied$/i }).filter({ visible: true }).first()
          .waitFor({ state: 'visible', timeout: 20000 });
        evidence.history = { url: page.url(), reconciled_via: 'job_page_applied_button' };
      }
    });
    evidence.history_capture = await capture(page, 'hirist-applied-history');
    if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
    evidence.status = 'submitted';
    const evidencePath = writeEvidence(ledgerPath, attempt, evidence);
    updatePilotAttempt(ledgerPath, attempt.id, { status: 'submitted', evidencePath });
    return { status: 'submitted', attemptId: attempt.id, job, evidencePath };
  } catch (error) {
    if (attempt) {
      evidence.failure_capture = await capture(page, 'hirist-failure').catch(() => null);
      evidence.status = 'unconfirmed';
      evidence.error_type = error.name;
      const msg = String(error?.message ?? '');
      evidence.failure_reason = /screening/i.test(msg)
        ? 'screening_required'
        : /timed out|timeout/i.test(msg) || error?.name === 'TimeoutError'
          ? 'confirmation_timeout'
          : /login|auth|otp/i.test(msg)
            ? 'auth_required'
            : 'unconfirmed_error';
      evidence.observed_url = page.url();
      evidence.failed_at = new Date().toISOString();
      const evidencePath = writeEvidence(ledgerPath, attempt, evidence);
      updatePilotAttempt(ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
    }
    throw error;
  } finally {
    unsubscribeRate?.();
    if (ownPage && !handoffOwnsPage) await page.close().catch(() => null);
  }
}
