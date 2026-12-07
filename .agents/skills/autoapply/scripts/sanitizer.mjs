import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const SYNTHETIC_EMAIL_RE = /@example\.(?:invalid|test|localhost)\b/i;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_RE = /(?:\+?\d[\d\s().-]{8,}\d)/g;
const SECRET_PATTERNS = [
  { kind: 'openrouter_key', re: /\bsk-or-v1-[A-Za-z0-9_-]{16,}\b/g },
  { kind: 'api_key_sk', re: /\bsk-(?:proj-|live-|ant-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { kind: 'github_pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'jwt_token', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { kind: 'bearer_header', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
];

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function scrubText(input, { sensitiveStrings = [] } = {}) {
  let out = String(input ?? '');

  // Replace explicit caller-supplied sensitive strings (e.g. candidate name/email) first
  const sortedSensitive = [...new Set(
    sensitiveStrings
      .map(s => String(s ?? '').trim())
      .filter(s => s.length >= 3),
  )].sort((a, b) => b.length - a.length);

  for (const term of sortedSensitive) {
    const replacement = term.includes('@') ? 'alex.example@example.invalid' : 'Alex Example';
    out = out.replace(new RegExp(escapeRegex(term), 'gi'), replacement);
  }

  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern.re, `[redacted-${pattern.kind}]`);
  }

  out = out.replace(EMAIL_RE, match => (
    SYNTHETIC_EMAIL_RE.test(match) ? match : 'alex.example@example.invalid'
  ));

  out = out.replace(PHONE_RE, match => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return match;
    if (/^9000000000$|^919000000000$/.test(digits)) return match;
    return '+91-9000000000';
  });

  // Strip query strings from URLs to prevent leaking session/tracking tokens
  out = out.replace(/(\bhttps?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]+/gi, '$1');

  return out;
}

export function sanitizeHtmlForFixture(rawHtml, { sensitiveStrings = [] } = {}) {
  let html = String(rawHtml ?? '');
  // Remove scripts, noscripts, iframes, and inline event handlers for safe offline replay
  html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  html = html.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '');
  html = html.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '');
  html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/\s+nonce\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  // Redact hidden input values (often CSRF / session tokens)
  html = html.replace(
    /(<input\b[^>]*\btype\s*=\s*["']?hidden["']?[^>]*\bvalue\s*=\s*)(?:"[^"]*"|'[^']*')/gi,
    '$1"[redacted-hidden]"',
  );
  // Redact pre-filled personal text inputs (email, tel, password)
  html = html.replace(
    /(<input\b[^>]*\btype\s*=\s*["']?(?:email|tel|password)["']?[^>]*\bvalue\s*=\s*)(?:"[^"]*"|'[^']*')/gi,
    '$1""',
  );
  return scrubText(html, { sensitiveStrings });
}

export function scanTextForPii(text, label = '<memory>') {
  const content = String(text ?? '');
  const findings = [];

  for (const pattern of SECRET_PATTERNS) {
    pattern.re.lastIndex = 0;
    const matches = content.match(pattern.re);
    if (matches && matches.length > 0) {
      findings.push({ file: label, kind: pattern.kind, count: matches.length });
    }
  }

  EMAIL_RE.lastIndex = 0;
  const realEmails = (content.match(EMAIL_RE) ?? []).filter(m => !SYNTHETIC_EMAIL_RE.test(m));
  if (realEmails.length > 0) {
    findings.push({ file: label, kind: 'non_synthetic_email', count: realEmails.length });
  }

  PHONE_RE.lastIndex = 0;
  const realPhones = (content.match(PHONE_RE) ?? []).filter(m => {
    const digits = m.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return false;
    // Ignore obvious synthetic test numbers, timestamps, and CSS/hex/version-like runs
    if (/^(?:9000000000|919000000000|1234567890|0000000000|55501\d{5})$/.test(digits)) return false;
    if (/^\d{13}$/.test(digits) && Number(digits) > 1600000000000) return false; // epoch ms
    // Require phone-like formatting (+ prefix, dashes, spaces, or parens) to avoid false positives on IDs
    return /[+\s()-]/.test(m);
  });
  if (realPhones.length > 0) {
    findings.push({ file: label, kind: 'possible_phone_number', count: realPhones.length });
  }

  return findings;
}

export function scanFilesForPii(filePaths, { repoRoot = process.cwd() } = {}) {
  const findings = [];
  for (const filePath of filePaths) {
    const abs = resolve(repoRoot, filePath);
    const rel = relative(repoRoot, abs).replaceAll('\\', '/');
    if (rel === 'private' || rel.startsWith('private/') || /(?:^|\/)\.env(?:\.|$)/i.test(rel)) {
      findings.push({ file: rel, kind: 'forbidden_private_path', count: 1 });
      continue;
    }
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, 'utf8');
    findings.push(...scanTextForPii(text, rel));
  }
  return {
    clean: findings.length === 0,
    findings,
  };
}
