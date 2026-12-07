import type {
  AutofillFacts,
  ExtensionBundle,
  FillAction,
  QaEntry,
  ScannedField,
  UnansweredField,
} from "./types.ts";

const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "do", "does", "did",
  "you", "your", "what", "which", "who", "whom", "whose", "when", "where",
  "why", "how", "in", "on", "at", "to", "for", "of", "with", "by", "from",
  "please", "enter", "provide", "specify", "select",
]);

const POLARITY_GROUPS: Array<[string[], string[]]> = [
  [["current", "present", "existing"], ["expected", "desired", "target"]],
  [["fixed", "base"], ["variable", "bonus", "incentive"]],
  [["total", "overall"], ["relevant"]],
  [["minimum", "min"], ["maximum", "max"]],
  [["willing", "relocate", "relocation", "preferred"], ["current", "present"]],
  [["require", "need", "sponsorship"], ["authorized", "authorised", "legally"]],
];

const NEGATION_RE =
  /(?:^|[\s(])(?:not|non-|non\s|never|without|cannot|can't|don't|doesn't|didn't|unable|outside|unwilling)\b/i;

export function normalizeQuestion(text: string): string {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\s*\*+$/, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(text: string): Set<string> {
  const norm = normalizeQuestion(text);
  if (!norm) return new Set();
  const tokens = norm.split(/\s+/).filter((t) => t.length > 1 && !STOP_WORDS.has(t));
  return new Set(tokens);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function hasPolarityConflict(questionA: string, questionB: string): boolean {
  const a = String(questionA ?? "").toLowerCase();
  const b = String(questionB ?? "").toLowerCase();
  if (!a || !b) return false;

  if (NEGATION_RE.test(a) !== NEGATION_RE.test(b)) return true;

  const tokA = new Set(a.replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/));
  const tokB = new Set(b.replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/));

  for (const [sideA, sideB] of POLARITY_GROUPS) {
    const aHasA = sideA.some((t) => tokA.has(t));
    const aHasB = sideB.some((t) => tokA.has(t));
    const bHasA = sideA.some((t) => tokB.has(t));
    const bHasB = sideB.some((t) => tokB.has(t));

    if ((aHasA && !aHasB && bHasB && !bHasA) || (aHasB && !aHasA && bHasA && !bHasB)) {
      return true;
    }
  }
  return false;
}

export function normalizeUnitValue(
  rawValue: string,
  questionLabel: string,
  kind: "ctc" | "notice" | "experience"
): string {
  const trimmed = String(rawValue ?? "").trim();
  if (!trimmed) return "";
  const q = questionLabel.toLowerCase();
  const num = parseFloat(trimmed.replace(/[^0-9.]/g, ""));
  if (Number.isNaN(num)) return trimmed;

  if (kind === "ctc") {
    const rawHasLpa = /lpa|lakh|lac/i.test(trimmed) || num < 1000;
    const asksLpa = /\b(?:lpa|lakhs?|lacs?)\b/i.test(q);
    const asksAnnual = /\b(?:annual|per\s*annum|inr|rupees|exact|amount)\b/i.test(q) && !asksLpa;

    if (asksLpa) {
      const lpa = rawHasLpa ? num : num / 100000;
      return Number.isInteger(lpa) ? String(lpa) : lpa.toFixed(2).replace(/\.?0+$/, "");
    }
    if (asksAnnual) {
      const annual = rawHasLpa ? Math.round(num * 100000) : Math.round(num);
      return String(annual);
    }
    return String(num);
  }

  if (kind === "notice") {
    // Assume canonical notice_period_days is in days
    if (/\bmonths?\b/i.test(q)) {
      const months = num / 30;
      return Number.isInteger(months) ? String(months) : months.toFixed(1).replace(/\.0$/, "");
    }
    if (/\bweeks?\b/i.test(q)) {
      const weeks = Math.round(num / 7);
      return String(weeks);
    }
    return String(Math.round(num));
  }

  if (kind === "experience") {
    if (/\bmonths?\b/i.test(q) && !/\byears?\b/i.test(q)) {
      return String(Math.round(num * 12));
    }
    return String(num);
  }

  return trimmed;
}

function splitFullName(fullName?: string): { first: string; last: string } {
  const parts = String(fullName ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: "", last: "" };
  if (parts.length === 1) return { first: parts[0], last: "" };
  return { first: parts[0], last: parts.slice(1).join(" ") };
}

function matchCanonicalFact(
  field: ScannedField,
  facts: AutofillFacts
): { value: string; key: string } | null {
  const q = `${field.label} ${field.name} ${field.autocomplete} ${field.placeholder}`.toLowerCase();

  // Name
  if (/\bfirst[\s_-]*name\b|given[\s_-]*name/i.test(q)) {
    const { first } = splitFullName(facts.full_name);
    return first ? { value: first, key: "full_name" } : null;
  }
  if (/\blast[\s_-]*name\b|family[\s_-]*name|surname/i.test(q)) {
    const { last } = splitFullName(facts.full_name);
    return last ? { value: last, key: "full_name" } : null;
  }
  if (/\bfull[\s_-]*name\b|\byour\s+name\b|^name$/i.test(field.normalizedLabel) || field.autocomplete === "name") {
    return facts.full_name ? { value: facts.full_name, key: "full_name" } : null;
  }

  // Contact
  if (field.kind === "email" || /\be-?mail\b/i.test(q)) {
    return facts.email ? { value: facts.email, key: "email" } : null;
  }
  if (field.kind === "tel" || /\b(?:phone|mobile|contact\s*(?:number|no\.?)|cell)\b/i.test(q)) {
    return facts.phone ? { value: facts.phone, key: "phone" } : null;
  }

  // Links
  if (/\blinkedin\b/i.test(q)) {
    return facts.linkedin_url ? { value: facts.linkedin_url, key: "linkedin_url" } : null;
  }
  if (/\bgithub\b/i.test(q)) {
    return facts.github_url ? { value: facts.github_url, key: "github_url" } : null;
  }
  if (/\b(?:portfolio|personal\s*(?:site|website)|website|blog)\b/i.test(q)) {
    return facts.portfolio_url ? { value: facts.portfolio_url, key: "portfolio_url" } : null;
  }

  // Location
  if (/\b(?:city|town)\b/i.test(q)) {
    return facts.city ? { value: facts.city, key: "city" } : null;
  }
  if (/\bcountry\b/i.test(q)) {
    return facts.country ? { value: facts.country, key: "country" } : null;
  }
  if (/\b(?:location|current\s*location|where\s*are\s*you\s*based)\b/i.test(q)) {
    const loc = [facts.city, facts.country].filter(Boolean).join(", ");
    return loc ? { value: loc, key: "city" } : null;
  }

  // Work & Experience
  if (/\b(?:current\s*company|current\s*employer|company\s*name|organization)\b/i.test(q)) {
    return facts.current_company ? { value: facts.current_company, key: "current_company" } : null;
  }
  if (/\b(?:current\s*title|job\s*title|current\s*role|designation)\b/i.test(q)) {
    return facts.current_title ? { value: facts.current_title, key: "current_title" } : null;
  }
  if (/\b(?:years?\s*(?:of\s*)?experience|total\s*experience|work\s*experience)\b/i.test(q)) {
    return facts.years_of_experience
      ? {
          value: normalizeUnitValue(facts.years_of_experience, field.label, "experience"),
          key: "years_of_experience",
        }
      : null;
  }

  // Notice period
  if (/\b(?:notice\s*period|how\s*soon\s*can\s*you\s*join)\b/i.test(q)) {
    return facts.notice_period_days
      ? {
          value: normalizeUnitValue(facts.notice_period_days, field.label, "notice"),
          key: "notice_period_days",
        }
      : null;
  }

  // CTC / Salary
  if (/\b(?:expected|desired|target)\s+(?:\w+\s+){0,2}(?:ctc|salary|compensation|pay)\b/i.test(q)) {
    return facts.expected_ctc
      ? { value: normalizeUnitValue(facts.expected_ctc, field.label, "ctc"), key: "expected_ctc" }
      : null;
  }
  if (/\b(?:current|present|existing)\s+(?:\w+\s+){0,2}(?:ctc|salary|compensation|pay)\b/i.test(q)) {
    return facts.current_ctc
      ? { value: normalizeUnitValue(facts.current_ctc, field.label, "ctc"), key: "current_ctc" }
      : null;
  }

  // Work authorization
  if (/\b(?:work\s*authori[sz]ation|authori[sz]ed\s*to\s*work|legally\s*authori[sz]ed)\b/i.test(q)) {
    return facts.work_authorization
      ? { value: facts.work_authorization, key: "work_authorization" }
      : null;
  }

  return null;
}

function matchQaBank(field: ScannedField, qaBank: QaEntry[]): QaEntry | null {
  if (!qaBank.length || !field.normalizedLabel) return null;

  // 1. Exact normalized match
  for (const entry of qaBank) {
    if (!entry.answer) continue;
    const entryNorm = normalizeQuestion(entry.normalized_key || entry.question);
    if (entryNorm === field.normalizedLabel && !hasPolarityConflict(field.label, entry.question)) {
      return entry;
    }
  }

  // 2. High-precision token overlap (>= 0.75) with polarity guard
  const fieldTokens = tokenize(field.label);
  if (fieldTokens.size < 2) return null;

  let best: QaEntry | null = null;
  let bestScore = 0;

  for (const entry of qaBank) {
    if (!entry.answer) continue;
    if (hasPolarityConflict(field.label, entry.question)) continue;
    const score = jaccard(fieldTokens, tokenize(entry.question));
    if (score >= 0.75 && score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }

  return best;
}

export function matchFields(
  fields: ScannedField[],
  bundle: ExtensionBundle,
  options?: { overwriteNonEmpty?: boolean }
): {
  actions: FillAction[];
  unanswered: UnansweredField[];
  blockedSensitive: ScannedField[];
} {
  const actions: FillAction[] = [];
  const unanswered: UnansweredField[] = [];
  const blockedSensitive: ScannedField[] = [];
  const overwrite = options?.overwriteNonEmpty === true;

  for (const field of fields) {
    if (field.kind === "file") continue;

    if (field.isSensitive) {
      blockedSensitive.push(field);
      continue;
    }

    if (!overwrite && field.currentValue !== "") {
      continue;
    }

    const factMatch = matchCanonicalFact(field, bundle.autofill_facts ?? {});
    if (factMatch) {
      actions.push({
        field,
        value: factMatch.value,
        source: "fact",
        sourceKey: factMatch.key,
      });
      continue;
    }

    const qaMatch = matchQaBank(field, bundle.qa_bank ?? []);
    if (qaMatch) {
      actions.push({
        field,
        value: qaMatch.answer,
        source: "qa",
        sourceKey: qaMatch.id,
      });
      continue;
    }

    unanswered.push({ field, reason: "unknown" });
  }

  return { actions, unanswered, blockedSensitive };
}
