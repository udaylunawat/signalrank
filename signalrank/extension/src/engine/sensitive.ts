import type { FieldKind, SafetyBlocker } from "./types.ts";

const SENSITIVE_DEMOGRAPHIC_RE =
  /\b(?:eeo|equal\s*employment|gender|sex\b|sexual\s*orientation|lgbtq|race|ethnicity|hispanic|latino|caste|religion|religious|disability|disabled|veteran|protected\s*class|pronouns?)\b/i;

const SENSITIVE_IDENTITY_GOV_RE =
  /\b(?:dob|date\s*of\s*birth|birth\s*date|place\s*of\s*birth|birth\s*city|ssn|social\s*security|aadhaar|aadhar|pan\s*(?:card|number|no\.?)?|passport|driver'?s?\s*licen[cs]e|driving\s*licen[cs]e|bank\s*(?:account|details|name)|ifsc|routing\s*number|iban)\b/i;

const SENSITIVE_AUTH_RE =
  /\b(?:password|passcode|pin\s*code|otp|one[\s-]*time\s*(?:password|code)|verification\s*code|captcha|turnstile|recaptcha|hcaptcha)\b/i;

const SENSITIVE_LEGAL_CONSENT_RE =
  /\b(?:consent|agree(?:ment)?|terms(?:\s*(?:and|&)\s*conditions|\s*of\s*(?:use|service))?|privacy\s*policy|gdpr|acknowledg(?:e|ement)|signature|sign\s*here|certify|attest|declaration|background\s*check|drug\s*test|criminal|felony|conviction|non-?compete|nda)\b/i;

export function isSensitiveQuestion(text: string, kind?: FieldKind): boolean {
  const cleaned = String(text ?? "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return false;

  if (
    SENSITIVE_DEMOGRAPHIC_RE.test(cleaned) ||
    SENSITIVE_IDENTITY_GOV_RE.test(cleaned) ||
    SENSITIVE_AUTH_RE.test(cleaned) ||
    SENSITIVE_LEGAL_CONSENT_RE.test(cleaned)
  ) {
    return true;
  }

  // Checkboxes with "i confirm" / "i hereby" are legal attestations
  if (kind === "checkbox" && /\b(?:i\s+hereby|i\s+confirm|i\s+accept)\b/i.test(cleaned)) {
    return true;
  }

  return false;
}

export function detectSafetyBlocker(doc: Document): SafetyBlocker {
  // 1. CAPTCHA / Turnstile / reCAPTCHA / hCaptcha
  const captchaSelectors = [
    ".cf-turnstile",
    'iframe[src*="challenges.cloudflare.com"]',
    ".g-recaptcha",
    'iframe[src*="recaptcha"]',
    ".h-captcha",
    'iframe[src*="hcaptcha"]',
    '[data-sitekey]',
  ];
  for (const sel of captchaSelectors) {
    if (doc.querySelector(sel)) {
      return {
        blocked: true,
        reason: "captcha",
        detail: `Detected CAPTCHA widget (${sel})`,
      };
    }
  }

  // 2. OTP / Verification Code prompt
  const otpInputs = doc.querySelectorAll(
    'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[placeholder*="otp" i], input[placeholder*="verification code" i]'
  );
  if (otpInputs.length > 0) {
    return {
      blocked: true,
      reason: "otp",
      detail: "Detected OTP / verification code input",
    };
  }

  // 3. Login wall: password input present without application inputs
  const passwordInputs = doc.querySelectorAll('input[type="password"]');
  if (passwordInputs.length > 0) {
    const appInputs = doc.querySelectorAll(
      'input[type="file"], input[name*="resume" i], input[name*="linkedin" i], textarea'
    );
    if (appInputs.length === 0) {
      return {
        blocked: true,
        reason: "login_wall",
        detail: "Detected login form without application fields",
      };
    }
  }

  return { blocked: false };
}
