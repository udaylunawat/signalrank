import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as pilotGuard from './pilot_guard.mjs';
import { fillChoice, fillTextOrNumber, fillTypeahead } from './dom_primitives.mjs';

const FORBIDDEN_RECOVERY_RE = /\b(submit|apply|sign\s*in|log\s*in|create\s*account|register|verify|otp|captcha|turnstile|recaptcha|hcaptcha)\b/i;
const SENSITIVE_FIELD_RE = /\b(password|passcode|otp|ssn|social\s*security|pan\b|aadhaar|bank|account\s*number|ifsc|routing|dob|date\s*of\s*birth|gender|race|ethnicity|veteran|disability|lgbtq|sexual\s*orientation)\b/i;

const driftFailureCounts = new Map();

function normalize(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

function escapeRegex(s) {
  return String(s ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips emails, phone numbers, tokens, passwords, and explicit candidate PII from HTML/text.
 */
export function stripPiiFromText(text, piiValues = []) {
  let out = String(text ?? '');
  for (const raw of piiValues) {
    const val = normalize(raw);
    if (val.length >= 3) {
      out = out.replace(new RegExp(escapeRegex(val), 'gi'), '[REDACTED]');
    }
  }
  out = out
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9._-]+\.[A-Za-z0-9._-]+)\b/g, '[REDACTED_TOKEN]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, 'candidate@example.test')
    .replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, '+1-555-0100');
  return out;
}

export function stripPiiFromHtml(html, piiValues = []) {
  const withoutScripts = String(html ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<input\b[^>]*>/gi, (tag) => (
      /\btype=["']?password["']?/i.test(tag)
        ? tag.replace(/\bvalue=(["'])[^"']*\1/gi, 'value=""')
        : tag
    ));
  return stripPiiFromText(withoutScripts, piiValues);
}

/**
 * Captures a PII-stripped HTML snapshot of the current page for offline Harness² loopback tests.
 */
export async function captureSanitizedLoopbackFixture(page, {
  outDir,
  site = 'ats',
  host = '127.0.0.1',
  fieldSignature = 'unknown',
  piiValues = [],
} = {}) {
  if (!outDir) throw Error('captureSanitizedLoopbackFixture requires outDir');
  mkdirSync(outDir, { recursive: true });
  const rawHtml = await page.evaluate(() => document.documentElement?.outerHTML || '').catch(() => '');
  const sanitizedHtml = stripPiiFromHtml(rawHtml, piiValues);
  const safeHost = String(host || '127.0.0.1').replace(/[^a-z0-9.-]/gi, '_');
  const safeSig = String(fieldSignature || 'field').replace(/[^a-z0-9_-]/gi, '_').slice(0, 40);
  const fileName = `${site}_${safeHost}_${safeSig}_${Date.now()}.html`;
  const fixturePath = join(outDir, fileName);
  writeFileSync(fixturePath, sanitizedHtml, { encoding: 'utf8', mode: 0o600 });
  return { fixturePath, bytes: Buffer.byteLength(sanitizedHtml, 'utf8'), sanitized: true };
}

function logDrift(ledgerPath, entry) {
  if (!ledgerPath) return;
  if (typeof pilotGuard.appendSelectorDriftLog === 'function') {
    pilotGuard.appendSelectorDriftLog(ledgerPath, entry);
  } else if (typeof pilotGuard.recordSelectorDrift === 'function') {
    pilotGuard.recordSelectorDrift(ledgerPath, {
      site: entry.site,
      host: entry.host,
      selector: entry.fieldSignature,
      reason: entry.reason,
      fixturePath: entry.fixturePath || null,
    });
  }
}

/**
 * Bounded PII-scrubbed Type 2 AX-subtree recovery when a Layer-1 primitive fails readback.
 * Strictly never clicks Submit, Auth, OTP, or CAPTCHA controls.
 */
export async function recoverDriftedControl(page, field, expectedValue, options = {}) {
  const {
    ledgerPath = null,
    site = 'ats',
    host = '127.0.0.1',
    fixtureDir = null,
    piiValues = [],
    recoveryResolver = null,
    forceCaptureFixture = false,
  } = options;

  const label = normalize(field?.label || '');
  const scrubbedLabel = stripPiiFromText(label, piiValues);
  const fieldSignature = `${field?.type || 'unknown'}:${scrubbedLabel.toLowerCase().slice(0, 60)}`;
  const driftKey = `${host}::${fieldSignature}`;

  if (FORBIDDEN_RECOVERY_RE.test(label) || SENSITIVE_FIELD_RE.test(label)) {
    logDrift(ledgerPath, {
      site,
      host,
      controlType: field?.type || 'unknown',
      fieldSignature,
      reason: 'recovery_blocked_sensitive_or_gate',
      fixturePath: null,
    });
    return { recovered: false, reason: 'blocked_sensitive_or_gate' };
  }

  // Locate candidate controls in the AX/DOM subtree matching the label, excluding forbidden controls
  const candidates = await page.evaluate(({ targetLabel }) => {
    const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isVis = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
    const forbiddenRe = /\b(submit|apply|sign\s*in|log\s*in|create\s*account|register|verify|otp|captcha|turnstile|recaptcha|hcaptcha)\b/i;
    const targetLower = targetLabel.toLowerCase();

    const els = [...document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="password"]), textarea, select, [role="combobox"], button[aria-haspopup="listbox"]')];
    const out = [];
    for (let i = 0; i < els.length; i += 1) {
      const el = els[i];
      if (!isVis(el) || el.disabled || el.readOnly) continue;
      const aria = norm(el.getAttribute('aria-label') || '');
      const ph = norm(el.getAttribute('placeholder') || '');
      const containerText = norm(el.closest('.field, .form-group, .application-question, .ashby-application-form-field-entry, label, fieldset')?.innerText || '').slice(0, 200);
      const combined = `${aria} ${ph} ${containerText}`.toLowerCase();
      if (forbiddenRe.test(aria) || forbiddenRe.test(norm(el.textContent || ''))) continue;
      if (targetLower && (combined.includes(targetLower) || aria.toLowerCase() === targetLower)) {
        el.setAttribute('data-autoapply-heal-idx', String(i));
        out.push({
          idx: i,
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('role') === 'combobox' ? 'combobox' : (el.tagName.toLowerCase() === 'select' ? 'select' : (el.type || el.tagName.toLowerCase())),
          aria,
        });
      }
    }
    return out;
  }, { targetLabel: label }).catch(() => []);

  let chosenIdx = candidates[0]?.idx ?? null;
  if (chosenIdx == null && typeof recoveryResolver === 'function' && candidates.length === 0) {
    const scrubbedLabel = stripPiiFromText(label, piiValues);
    const resolved = await recoveryResolver({ label: scrubbedLabel, type: field?.type, site }).catch(() => null);
    if (resolved?.selector) {
      const safeMatch = await page.locator(resolved.selector).first().evaluate((el) => {
        const text = `${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`;
        if (/\b(submit|apply|sign\s*in|log\s*in|create\s*account|register|verify|otp|captcha|turnstile|recaptcha|hcaptcha)\b/i.test(text)) return false;
        el.setAttribute('data-autoapply-heal-idx', 'custom');
        return true;
      }).catch(() => false);
      if (safeMatch) chosenIdx = 'custom';
    }
  }

  if (chosenIdx != null) {
    const healLoc = page.locator(`[data-autoapply-heal-idx="${chosenIdx}"]`);
    const candMeta = candidates.find((c) => c.idx === chosenIdx);
    const healType = candMeta?.type || field?.type || 'text';
    try {
      let written;
      if (healType === 'combobox') {
        written = await fillTypeahead(page, healLoc, expectedValue, { label, options: field?.options });
      } else if (['select', 'radio', 'checkbox', 'toggle'].includes(healType)) {
        written = await fillChoice(page, healLoc, expectedValue, { type: healType, label, options: field?.options });
      } else {
        written = await fillTextOrNumber(page, healLoc, expectedValue, { inputType: field?.inputType, label });
      }
      driftFailureCounts.set(driftKey, 0);
      logDrift(ledgerPath, {
        site,
        host,
        controlType: field?.type || healType,
        fieldSignature,
        reason: 'type2_ax_recovery_succeeded',
        fixturePath: null,
      });
      return { recovered: true, value: written, tier: 'type2' };
    } catch {
      // Fall through to failure + fixture capture
    }
  }

  const nextFails = (driftFailureCounts.get(driftKey) || 0) + 1;
  driftFailureCounts.set(driftKey, nextFails);

  let fixturePath = null;
  if (fixtureDir && (forceCaptureFixture || nextFails >= 2)) {
    const snap = await captureSanitizedLoopbackFixture(page, {
      outDir: fixtureDir,
      site,
      host,
      fieldSignature,
      piiValues,
    }).catch(() => null);
    fixturePath = snap?.fixturePath || null;
  }

  logDrift(ledgerPath, {
    site,
    host,
    controlType: field?.type || 'unknown',
    fieldSignature,
    reason: nextFails >= 2 ? 'repeated_type2_drift_failure' : 'type2_recovery_failed',
    fixturePath,
  });

  return { recovered: false, failures: nextFails, fixturePath, tier: 'type3' };
}
