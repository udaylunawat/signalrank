import { parseCalendarDateParts } from './question_matcher.mjs';

const normalizeSpaces = text => String(text ?? '').replace(/\s+/g, ' ').trim();

export function normalizeQuestionKey(questionText) {
  return normalizeSpaces(questionText)
    .toLowerCase()
    .replace(/['"`“”‘’]/g, '')
    .replace(/[^a-z0-9.+#/%\s-]+/g, ' ')
    .replace(/\b(?:please|kindly|enter|provide|specify|select|choose|share|tell\s+us|your)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeSavedAnswerValues(answer, values) {
  if (Array.isArray(values)) {
    const cleaned = values.map(v => normalizeSpaces(v)).filter(Boolean);
    if (cleaned.length > 0) return cleaned;
  }
  if (Array.isArray(answer)) {
    const cleaned = answer.map(v => normalizeSpaces(v)).filter(Boolean);
    if (cleaned.length > 0) return cleaned;
  }
  const single = normalizeSpaces(answer);
  return single ? [single] : [];
}

function escapeRegex(text) {
  return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const TEXT_LIKE_CONTROLS = new Set(['text', 'textarea', 'email', 'tel', 'url', 'number']);

export function normalizeControlType(controlType = 'text') {
  const low = String(controlType ?? 'text').trim().toLowerCase();
  if (!low) return 'text';
  if (low === 'any') return 'any';
  return TEXT_LIKE_CONTROLS.has(low) ? 'text' : low;
}

const OPTION_NEGATION_RE = /\b(?:not|no|non|never|outside|without|unable|cannot|can't|don't|do\s+not|does\s+not|disagree|decline|refuse|except|other\s+than)\b|(?:^|\s)non-/i;

export function matchOptionValue(rawValue, optionLabels) {
  if (!Array.isArray(optionLabels) || optionLabels.length === 0) return null;
  const normalizedOptions = optionLabels.map(opt => normalizeSpaces(opt)).filter(Boolean);
  if (normalizedOptions.length === 0) return null;
  const cleaned = normalizeSpaces(rawValue);
  const low = cleaned.toLowerCase();
  if (!low) return null;

  // (a) Exact case-insensitive match
  const exact = normalizedOptions.find(opt => opt.toLowerCase() === low);
  if (exact) return exact;

  // (b) Yes/No polarity prefix when saved value is Yes/No
  if (/^yes$/i.test(low)) {
    const yesHits = normalizedOptions.filter(opt => /^yes\b/i.test(opt));
    return yesHits.length === 1 ? yesHits[0] : null;
  }
  if (/^no$/i.test(low)) {
    const noHits = normalizedOptions.filter(opt => /^no\b/i.test(opt));
    return noHits.length === 1 ? noHits[0] : null;
  }

  // (c) Word-bounded non-negated unique match
  const escaped = escapeRegex(low);
  const wordRe = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
  const valueNegated = OPTION_NEGATION_RE.test(low);
  const hits = normalizedOptions.filter(opt => {
    if (!wordRe.test(opt)) return false;
    return OPTION_NEGATION_RE.test(opt) === valueNegated;
  });
  return hits.length === 1 ? hits[0] : null;
}

export function matchValuesToOptions(savedValues, optionLabels) {
  if (!Array.isArray(optionLabels) || optionLabels.length === 0) return savedValues;
  const matched = [];
  for (const raw of savedValues) {
    const hit = matchOptionValue(raw, optionLabels);
    if (hit && !matched.includes(hit)) matched.push(hit);
  }
  return matched.length > 0 ? matched : null;
}

export const TOKEN_SYNONYMS = Object.freeze({
  ctc: 'salary',
  salary: 'salary',
  compensation: 'salary',
  package: 'salary',
  notice: 'notice',
  lwd: 'notice',
  joining: 'notice',
  city: 'location',
  location: 'location',
  relocate: 'location',
  relocation: 'location',
  exp: 'experience',
  experience: 'experience',
  yrs: 'experience',
  years: 'experience',
  fixed: 'fixed',
  base: 'fixed',
  variable: 'variable',
  bonus: 'variable',
  incentive: 'variable',
  graduate: 'graduate',
  graduated: 'graduate',
  graduation: 'graduate',
  graduating: 'graduate',
  universities: 'university',
  colleges: 'college',
  repositories: 'repository',
  repo: 'repository',
  repos: 'repository',
  profiles: 'profile',
  links: 'url',
  link: 'url',
  url: 'url',
  urls: 'url',
});

export const FUZZY_STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'do', 'does', 'did',
  'you', 'have', 'what', 'which', 'who', 'how', 'many', 'much',
  'in', 'of', 'for', 'to', 'on', 'at', 'with', 'or', 'and', 'from', 'about',
  'your', 'my', 'any', 'this', 'that', 'these', 'those',
]);

export function tokenizeForFuzzyMatch(text) {
  const norm = normalizeQuestionKey(text);
  if (!norm) return new Set();
  const tokens = new Set();
  for (const raw of norm.split(' ')) {
    if (!raw || FUZZY_STOP_WORDS.has(raw)) continue;
    tokens.add(TOKEN_SYNONYMS[raw] ?? raw);
  }
  return tokens;
}

export function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  for (const token of setA) {
    if (setB.has(token)) shared += 1;
  }
  const union = setA.size + setB.size - shared;
  return { score: union > 0 ? shared / union : 0, shared };
}

const POLARITY_GROUPS = [
  [['current', 'present', 'existing'], ['expected', 'desired', 'target']],
  [['fixed', 'base'], ['variable', 'bonus', 'incentive']],
  [['total', 'overall'], ['relevant']],
  [['minimum', 'min'], ['maximum', 'max']],
  [['willing', 'relocate', 'relocation', 'preferred'], ['current', 'present']],
];

const QUESTION_NEGATION_RE = /(?:^|[\s(])(?:not|non-|non\s|never|without|cannot|can't|don't|doesn't|didn't|unable|outside|unwilling)\b/i;

const COUNTRY_GROUPS = [
  { id: 'us', re: /\b(?:u\.?s\.?a?\.?|united\s+states|america|american)\b/i },
  { id: 'uk', re: /\b(?:u\.?k\.?|united\s+kingdom|britain|british|england)\b/i },
  { id: 'india', re: /\b(?:india|indian)\b/i },
  { id: 'canada', re: /\b(?:canada|canadian)\b/i },
  { id: 'australia', re: /\b(?:australia|australian)\b/i },
  { id: 'singapore', re: /\b(?:singapore|singaporean)\b/i },
  { id: 'eu', re: /\b(?:eu|europe|european|germany|france|ireland|netherlands)\b/i },
  { id: 'uae', re: /\b(?:uae|dubai)\b/i },
];

const CURRENCY_GROUPS = [
  { id: 'inr', re: /₹|\b(?:inr|lpa|lakhs?|lacs?|rupees?|rs\.?)\b/i },
  { id: 'usd', re: /\$|\b(?:usd|dollars?)\b/i },
  { id: 'eur', re: /€|\b(?:eur|euros?)\b/i },
  { id: 'gbp', re: /£|\b(?:gbp|pounds?)\b/i },
  { id: 'cad', re: /\bcad\b/i },
  { id: 'aud', re: /\baud\b/i },
  { id: 'sgd', re: /\bsgd\b/i },
];

const SENSITIVE_EXACT_ONLY_RE = /\b(?:visa|sponsorship|work\s*authori[sz]ation|authori[sz]ed\s+to\s+work|legally\s+authori[sz]ed|citizen(?:ship)?|green\s*card|h1b|h-1b|opt|cpt|ead|work\s*permit|consent|agree|agreement|terms|privacy|policy|gdpr|background\s*check|drug\s*test|criminal|felony|conviction|non-?compete|nda|eeo|equal\s*employment|gender|race|ethnicity|veteran|disability|disabled|hispanic|latino|pronouns?|sexual\s*orientation|lgbtq|protected\s*class)\b/i;

function rawPolarityTokens(text) {
  const cleaned = String(text ?? '')
    .toLowerCase()
    .replace(/['"`“”‘’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return cleaned ? new Set(cleaned.split(/\s+/)) : new Set();
}

function hasAnyPolarityToken(tokenSet, candidates) {
  for (const token of candidates) {
    if (tokenSet.has(token)) return true;
  }
  return false;
}

function extractGroupIds(text, groups) {
  const ids = new Set();
  for (const g of groups) {
    if (g.re.test(text)) ids.add(g.id);
  }
  return ids;
}

function hasDisjointGroupConflict(textA, textB, groups) {
  const idsA = extractGroupIds(textA, groups);
  const idsB = extractGroupIds(textB, groups);
  if (idsA.size === 0 || idsB.size === 0) return false;
  for (const id of idsA) {
    if (idsB.has(id)) return false;
  }
  return true;
}

export function hasQuestionPolarityConflict(questionA, questionB) {
  const strA = String(questionA ?? '');
  const strB = String(questionB ?? '');
  const tokensA = rawPolarityTokens(strA);
  const tokensB = rawPolarityTokens(strB);
  if (tokensA.size === 0 || tokensB.size === 0) return false;

  for (const [sideA, sideB] of POLARITY_GROUPS) {
    const aHasA = hasAnyPolarityToken(tokensA, sideA);
    const aHasB = hasAnyPolarityToken(tokensA, sideB);
    const bHasA = hasAnyPolarityToken(tokensB, sideA);
    const bHasB = hasAnyPolarityToken(tokensB, sideB);

    if ((aHasA && !aHasB && bHasB && !bHasA) || (aHasB && !aHasA && bHasA && !bHasB)) {
      return true;
    }
  }

  if (QUESTION_NEGATION_RE.test(strA) !== QUESTION_NEGATION_RE.test(strB)) {
    return true;
  }

  if (hasDisjointGroupConflict(strA, strB, COUNTRY_GROUPS)) {
    return true;
  }

  if (hasDisjointGroupConflict(strA, strB, CURRENCY_GROUPS)) {
    return true;
  }

  return false;
}

function entryCandidateQuestions(entry, { includeAliases = true } = {}) {
  const list = [];
  if (typeof entry.question === 'string' && entry.question.trim()) {
    list.push({
      raw: normalizeSpaces(entry.question).toLowerCase(),
      norm: entry.normalized_question || normalizeQuestionKey(entry.question),
      polarityText: normalizeSpaces(entry.question),
    });
  }
  if (includeAliases && Array.isArray(entry.aliases)) {
    for (const alias of entry.aliases) {
      if (typeof alias !== 'string' || !alias.trim()) continue;
      list.push({
        raw: normalizeSpaces(alias).toLowerCase(),
        norm: normalizeQuestionKey(alias),
        polarityText: normalizeSpaces(alias),
      });
    }
  }
  return list;
}

export function findSavedFormAnswer(savedAnswers, questionText, {
  site = 'all',
  controlType = 'text',
  optionLabels = [],
} = {}) {
  if (!Array.isArray(savedAnswers) || savedAnswers.length === 0) return null;
  const normalizedTarget = normalizeQuestionKey(questionText);
  const rawTarget = normalizeSpaces(questionText).toLowerCase();
  if (!normalizedTarget && !rawTarget) return null;

  const siteLower = String(site ?? 'all').toLowerCase();
  const targetControl = normalizeControlType(controlType);
  const eligible = savedAnswers.filter(entry => {
    if (!entry || typeof entry !== 'object') return false;
    const entrySite = String(entry.site ?? 'all').toLowerCase();
    if (entrySite !== 'all' && entrySite !== siteLower) return false;
    const entryControl = normalizeControlType(entry.control_type ?? 'any');
    if (entryControl !== 'any' && entryControl !== targetControl) return false;
    const vals = normalizeSavedAnswerValues(entry.answer, entry.values);
    return vals.length > 0;
  });

  // Sort portal-specific entries ahead of 'all', then most recently updated first.
  eligible.sort((a, b) => {
    const aSpec = String(a.site ?? 'all').toLowerCase() === siteLower && siteLower !== 'all' ? 1 : 0;
    const bSpec = String(b.site ?? 'all').toLowerCase() === siteLower && siteLower !== 'all' ? 1 : 0;
    if (aSpec !== bSpec) return bSpec - aSpec;
    return String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? ''));
  });

  const tryMatchEntry = (entry, matchType) => {
    const vals = normalizeSavedAnswerValues(entry.answer, entry.values);
    if (targetControl === 'text') {
      return { id: entry.id, values: [vals.join(', ')], source: 'saved_qa', matchType, entry };
    }
    const matchedOpts = matchValuesToOptions(vals, optionLabels);
    if (!matchedOpts) return null;
    if (targetControl === 'radio' || targetControl === 'chip') {
      return { id: entry.id, values: [matchedOpts[0]], source: 'saved_qa', matchType, entry };
    }
    return { id: entry.id, values: matchedOpts, source: 'saved_qa', matchType, entry };
  };

  // Pass 1: exact raw or normalized key match (including aliases).
  for (const entry of eligible) {
    for (const candidate of entryCandidateQuestions(entry, { includeAliases: true })) {
      if ((rawTarget && candidate.raw === rawTarget) || (normalizedTarget && candidate.norm === normalizedTarget)) {
        const hit = tryMatchEntry(entry, 'exact');
        if (hit) return hit;
      }
    }
  }

  // Legal/consent/visa/work-authorization/EEO questions are restricted to Pass 1 exact match only.
  if (SENSITIVE_EXACT_ONLY_RE.test(String(questionText ?? ''))) {
    return null;
  }

  // Pass 2: high-confidence forward containment match (min 8 chars, primary question only, polarity-guarded).
  for (const entry of eligible) {
    for (const candidate of entryCandidateQuestions(entry, { includeAliases: false })) {
      if (!candidate.norm || candidate.norm.length < 8 || normalizedTarget.length < 8) continue;
      if (SENSITIVE_EXACT_ONLY_RE.test(candidate.polarityText)) continue;
      if (normalizedTarget.includes(candidate.norm) && !hasQuestionPolarityConflict(questionText, candidate.polarityText)) {
        const hit = tryMatchEntry(entry, 'containment');
        if (hit) return hit;
      }
    }
  }

  // Pass 3: fuzzy token/synonym Jaccard matching (>= 0.68 and >= 2 shared tokens, primary question only, polarity-guarded).
  const targetTokens = tokenizeForFuzzyMatch(questionText);
  if (targetTokens.size >= 2) {
    let bestHit = null;
    let bestScore = 0;
    for (const entry of eligible) {
      for (const candidate of entryCandidateQuestions(entry, { includeAliases: false })) {
        if (SENSITIVE_EXACT_ONLY_RE.test(candidate.polarityText)) continue;
        const candidateTokens = tokenizeForFuzzyMatch(candidate.norm || candidate.raw);
        if (candidateTokens.size < 2) continue;
        const { score, shared } = jaccardSimilarity(targetTokens, candidateTokens);
        if (shared >= 2 && score >= 0.68 && score > bestScore) {
          if (!hasQuestionPolarityConflict(questionText, candidate.polarityText)) {
            const hit = tryMatchEntry(entry, 'fuzzy');
            if (hit) {
              bestScore = score;
              bestHit = hit;
            }
          }
        }
      }
    }
    if (bestHit) return bestHit;
  }

  return null;
}

const NON_CURRENT_CTC_RE = /\b(?:expected|desired|target)\b/i;
const NON_LPA_UNIT_RE = /%|\b(?:percent(?:age)?|usd|eur|gbp|monthly|per\s*month|hourly|per\s*hour)\b|[$€£]/i;
const YES_NO_CTC_RE = /\b(?:do\s+you\s+have|is\s+there|are\s+you|does\s+your)\b/i;

/**
 * Parse a Last Working Day (LWD) date accepting both ISO `YYYY-MM-DD` and `DD-MM-YYYY` / `DD/MM/YYYY`.
 * Returns `{ iso, ddmmyyyy, dateUtc }` or `null` if invalid.
 */
export function parseLwdDate(value) {
  const parts = parseCalendarDateParts(value);
  if (!parts) return null;
  const { year, month, day } = parts;
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return {
    iso: `${year}-${mm}-${dd}`,
    ddmmyyyy: `${dd}-${mm}-${year}`,
    dateUtc: new Date(Date.UTC(year, month - 1, day)),
  };
}

/**
 * Compute remaining notice days from an LWD date string (`YYYY-MM-DD` or `DD-MM-YYYY`).
 * Returns integer days in `[0, 365]`, or `null` when invalid or out of range.
 */
export function computeRemainingNoticeDaysFromLwd(value, nowMs = Date.now()) {
  const parsed = parseLwdDate(value);
  if (!parsed) return null;
  const refNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const diff = Math.ceil((parsed.dateUtc.getTime() - refNow) / 86_400_000);
  if (!Number.isFinite(diff) || diff < 0 || diff > 365) return null;
  return diff;
}

function _normalizeSkillPhrase(value) {
  return String(value ?? '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-/]+/g, ' ')
    .replace(/[^a-z0-9.+#\s]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const SKILL_GENERIC_SUFFIX_RE = /\b(?:testing|automation|framework|frameworks|tools?)\b/gi;

/**
 * Deterministically resolve years of experience for a named or compound/glued skill
 * ONLY when backed by explicit `skill_experience_years` entries (never guesses unknown tools).
 */
export function resolveSkillExperience(questionText, skillExperienceYears = {}) {
  if (!skillExperienceYears || typeof skillExperienceYears !== 'object' || Array.isArray(skillExperienceYears)) {
    return null;
  }
  const rawQ = String(questionText ?? '');
  if (!/\b(?:years?\s*(?:of\s*)?)?experience\b/i.test(rawQ)) return null;

  const topicMatch = /\b(?:in|with|on|using)\s+([^?.;!]+)/i.exec(rawQ);
  if (!topicMatch) return null;

  const normMap = new Map();
  for (const [k, v] of Object.entries(skillExperienceYears)) {
    const nk = _normalizeSkillPhrase(k);
    if (nk && v != null && String(v).trim() !== '' && Number.isFinite(Number(v))) {
      normMap.set(nk, Number(v));
    }
  }
  if (normMap.size === 0) return null;

  const phrase = _normalizeSkillPhrase(topicMatch[1]);
  if (!phrase) return null;

  // 1. Exact match
  if (normMap.has(phrase)) return String(normMap.get(phrase));

  // 2. Safe canonical alias fallbacks (prefer most specific)
  if (phrase === 'rest api testing' || phrase === 'rest api') {
    for (const alias of ['rest api testing', 'rest api', 'rest assured', 'api testing', 'api']) {
      if (normMap.has(alias)) return String(normMap.get(alias));
    }
  }

  // 3. Strip trailing generic suffix ("java selenium testing" -> "java selenium")
  const stripped = phrase.replace(SKILL_GENERIC_SUFFIX_RE, ' ').replace(/\s+/g, ' ').trim();
  if (stripped && normMap.has(stripped)) {
    return String(normMap.get(stripped));
  }

  // 4. Multi-skill glued phrases: ONLY when EVERY core skill token exists in skill_experience_years
  const coreTokens = (stripped || phrase)
    .split(/\s+/)
    .filter(tok => tok && tok !== 'and');
  if (coreTokens.length >= 2 && coreTokens.every(tok => normMap.has(tok))) {
    const minYears = Math.min(...coreTokens.map(tok => normMap.get(tok)));
    return String(minYears);
  }

  return null;
}

const CTC_NOUN_RE = /\b(?:ctc|salary|compensation|package|pay|component|amount|lpa)\b/i;
const SPECIFIC_TOPIC_RE = /\b(?:in|with|on|using)\s+([a-z0-9.+#-]+(?:\s+[a-z0-9.+#-]+){0,2})/i;
const GENERIC_EXP_TOPIC_RE = /^(?:years?|yrs?|months?|this\s+(?:role|field|domain|area|industry)|the\s+(?:role|field|domain|area|industry)|total|qa|testing|quality\s+assurance|software\s+testing|test\s+automation|automation\s+testing|sdet)\b/i;

function hasSpecificSkillTopic(q, facts = null) {
  if (facts?.skill_experience_years && typeof facts.skill_experience_years === 'object') {
    const known = Object.keys(facts.skill_experience_years).some(skill =>
      new RegExp(`(?<![a-z0-9])${escapeRegex(skill)}(?![a-z0-9])`, 'i').test(q),
    );
    if (known) return true;
  }
  const m = SPECIFIC_TOPIC_RE.exec(q);
  return Boolean(m && !GENERIC_EXP_TOPIC_RE.test(m[1].trim()));
}

function expandCityAliases(cities) {
  const expanded = new Set(
    (Array.isArray(cities) ? cities : [cities])
      .map(c => normalizeSpaces(c).toLowerCase())
      .filter(Boolean),
  );
  if (expanded.has('bengaluru') || expanded.has('bangalore')) {
    expanded.add('bengaluru');
    expanded.add('bangalore');
  }
  return expanded;
}

function matchesAnyWord(text, words) {
  for (const w of words) {
    if (new RegExp(`(?<![a-z0-9])${escapeRegex(w)}(?![a-z0-9])`, 'i').test(text)) return true;
  }
  return false;
}

// Single canonical table driving fact resolution, option matching, and handover key inference.
const CANONICAL_FACT_RULES = [
  {
    key: 'offer_ctc_lpa',
    match: q => !NON_LPA_UNIT_RE.test(q) && !YES_NO_CTC_RE.test(q) && /\b(?:offer(?:ed)?\s*(?:in\s*hand\s*)?(?:ctc|salary|compensation|package|lpa)|(?:ctc|salary|package)\s*(?:of\s*)?(?:your\s*)?(?:current\s*)?offer)\b/i.test(q),
  },
  {
    key: 'variable_ctc_lpa',
    match: q => !NON_CURRENT_CTC_RE.test(q) && !NON_LPA_UNIT_RE.test(q) && !YES_NO_CTC_RE.test(q) && /\b(?:variable|bonus|incentive|performance\s*pay)\b/i.test(q) && CTC_NOUN_RE.test(q),
  },
  {
    key: 'fixed_ctc_lpa',
    match: q => !NON_CURRENT_CTC_RE.test(q) && !NON_LPA_UNIT_RE.test(q) && !YES_NO_CTC_RE.test(q) && /\b(?:fixed|base)\b/i.test(q) && CTC_NOUN_RE.test(q),
  },
  {
    key: 'ctc_negotiable',
    kind: 'yesno',
    resolveText: false,
    match: q => /\b(?:ctc|salary|compensation|package)\b.*\bnegotiab|\bnegotiab.*\b(?:ctc|salary|compensation|package)\b/i.test(q),
  },
  {
    key: 'expected_ctc_lpa',
    inferOnly: true,
    match: q => !NON_LPA_UNIT_RE.test(q) && !YES_NO_CTC_RE.test(q) && /\b(?:expected|desired|target)\b/i.test(q) && CTC_NOUN_RE.test(q),
  },
  {
    key: 'current_ctc_lpa',
    inferOnly: true,
    match: q => !NON_LPA_UNIT_RE.test(q) && !YES_NO_CTC_RE.test(q) && /\b(?:current|present|existing|total)\b/i.test(q) && CTC_NOUN_RE.test(q),
  },
  {
    key: 'holding_offer',
    kind: 'yesno',
    match: q => /\b(?:holding\s+(?:any\s+)?offer|offer\s+in\s+hand|have\s+(?:any\s+)?(?:other\s+)?offer|any\s+existing\s+offer)\b/i.test(q),
  },
  {
    key: 'min_negotiable_notice_days',
    match: q => /\b(?:min(?:imum)?\s*(?:negotiable\s*)?notice|negotiated\s*notice|earliest\s*(?:possible\s*)?joining\s*(?:in\s*)?days|notice\s*(?:period\s*)?(?:after|with)\s*negotiation)\b/i.test(q),
  },
  {
    key: 'notice_negotiable',
    kind: 'yesno',
    resolveText: false,
    match: q => /\bnotice\b.*\bnegotiab|\bnegotiab.*\bnotice\b/i.test(q),
  },
  {
    key: 'notice_end_date',
    kind: 'date',
    match: (q, forInference) => forInference
      ? /\b(?:last\s*working\s*day|lwd|notice\s*end\s*date)\b/i.test(q)
      : /\b(?:last\s*working\s*day|lwd|notice\s*end\s*date|joining\s*date|available\s*from)\b/i.test(q),
  },
  {
    key: 'serving_notice',
    kind: 'yesno',
    match: (q, forInference) => forInference
      ? /\b(?:serving\s*notice|have\s*you\s*resigned|currently\s*resigned)\b/i.test(q)
      : /\b(?:currently\s*serving\s*notice|are\s*you\s*serving\s*notice|have\s*you\s*resigned|resigned\s*\?)\b/i.test(q),
    matchOption: q => /\b(?:serving\s*notice|resigned)\b/i.test(q),
  },
  {
    key: 'notice_days',
    inferOnly: true,
    match: q => /\bnotice\s*period\b|\bhow\s+soon\s+can\s+you\s+join\b|\bdays\s*(?:of\s*)?notice\b/i.test(q),
  },
  {
    key: 'current_company',
    aliases: ['current_employer'],
    match: q => !/\b(?:previous|past|former|last)\b/i.test(q) && /\b(?:current\s*(?:company|employer|organi[sz]ation)|present\s*(?:company|employer|organi[sz]ation)|name\s+of\s+(?:your\s+)?current\s*(?:company|employer)|where\s+do\s+you\s+currently\s+work)\b/i.test(q),
  },
  {
    key: 'current_title',
    aliases: ['current_role'],
    match: q => !/\b(?:previous|past|former|target|desired|expected)\b/i.test(q) && /\b(?:current\s*(?:job\s*)?(?:title|role|designation|position)|present\s*(?:job\s*)?(?:title|designation|role)|your\s+designation)\b/i.test(q),
  },
  {
    key: 'phone',
    aliases: ['mobile'],
    match: q => /\b(?:phone|mobile|contact|whatsapp)\s*(?:no\.?|num(?:ber)?)?\b/i.test(q) && !/\b(?:email|linkedin|address|person|name)\b/i.test(q),
  },
  {
    key: 'highest_degree',
    kind: 'option',
    match: q => /\b(?:highest\s*(?:education|degree|qualification)|educational?\s*qualification|degree\s*(?:held|completed))\b/i.test(q),
  },
  {
    key: 'graduation_year',
    match: q => /\b(?:graduation\s*year|year\s*of\s*(?:graduation|passing|completion)|passing\s*year|pass[\s-]*out\s*year|batch\s*year)\b/i.test(q),
  },
  {
    key: 'college',
    inferOnly: true,
    match: q => /\b(?:college|university|institute|alma\s*mater)\b/i.test(q),
  },
  {
    key: 'bgv_consent',
    kind: 'yesno',
    unsafeInference: true,
    match: q => /\b(?:bgv|background\s*(?:verification|check))\b/i.test(q),
  },
  {
    key: 'work_mode',
    kind: 'option',
    match: q => /\b(?:work\s*mode|work\s*type|preferred\s*work\s*arrangement|remote\s*or\s*hybrid|wfo|wfh)\b/i.test(q),
    matchOption: q => /\b(?:work\s*mode|work\s*arrangement|remote|hybrid|onsite|work\s*from\s*office)\b/i.test(q),
  },
  {
    key: 'shift_flexible',
    kind: 'yesno',
    unsafeInference: true,
    match: q => /\b(?:rotational(?:\s*shift)?|night\s*shift|flexible\s*with\s*shift|shift\s*timings?)\b/i.test(q),
  },
  {
    key: 'willing_to_relocate',
    inferOnly: true,
    match: q => /\b(?:willing\s+to\s+relocat(?:e|ion)|open\s+to\s+relocat(?:e|ion)|relocat(?:e|ing|ion)\s*\?)\b/i.test(q),
  },
  {
    key: 'city',
    inferOnly: true,
    match: q => /\b(?:current\s*(?:city|location)|present\s*(?:city|location)|where\s+are\s+you\s+(?:currently\s+)?(?:based|located))\b/i.test(q),
  },
  {
    key: 'relevant_experience_years',
    match: (q, _forInference, facts) => /\b(?:relevant\s+(?:years?\s*(?:of\s*)?)?(?:work\s*)?experience|years?\s*(?:of\s*)?relevant\s*(?:work\s*)?experience)\b/i.test(q) && !hasSpecificSkillTopic(q, facts),
  },
  {
    key: 'experience_years',
    inferOnly: true,
    match: (q, _forInference, facts) => /\b(?:total\s*(?:years?\s*(?:of\s*)?)?(?:work\s*|it\s*|professional\s*)?experience|years?\s*of\s*(?:total\s*)?(?:work\s*|professional\s*)?experience)\b/i.test(q) && !hasSpecificSkillTopic(q, facts),
  },
  { key: 'linkedin_url', match: q => /\blinkedin\b/i.test(q) },
  { key: 'github_url', match: q => /\bgithub\b/i.test(q) },
  {
    key: 'portfolio_url',
    aliases: ['website_url'],
    match: q => /\b(?:portfolio|personal\s*website|website\s*url)\b/i.test(q),
  },
];

function readFactValue(facts, rule) {
  const keys = [rule.key, ...(rule.aliases || [])];
  for (const k of keys) {
    const val = facts?.[k];
    if (val != null && String(val).trim() !== '') return val;
  }
  return null;
}

export function resolveExtendedDeterministicFact(questionText, facts = {}, { nowMs = Date.now() } = {}) {
  const q = normalizeSpaces(questionText).toLowerCase();
  if (!q || !facts || typeof facts !== 'object') return null;

  // Remaining notice period days derived from LWD when serving notice
  if (/\b(?:remaining\s*notice|notice\s*(?:period\s*)?(?:remaining|left)|days\s*(?:left|remaining)\s*(?:in\s*)?notice)\b/i.test(q) &&
      parseExplicitYesNo(facts.serving_notice) === 'yes' &&
      facts.notice_end_date) {
    const remaining = computeRemainingNoticeDaysFromLwd(facts.notice_end_date, nowMs);
    if (remaining !== null) return String(remaining);
  }

  // Explicit skill experience (handles CamelCase glued phrases and safe canonical aliases)
  if (!/\brelevant\b/i.test(q) && facts.skill_experience_years && typeof facts.skill_experience_years === 'object') {
    const skillYears = resolveSkillExperience(questionText, facts.skill_experience_years);
    if (skillYears !== null) return skillYears;
  }

  // Preferred locations list
  if (/\b(?:preferred\s*(?:work\s*)?locations?|preferred\s*cit(?:y|ies))\b/i.test(q)) {
    const locs = Array.isArray(facts.preferred_locations) && facts.preferred_locations.length
      ? facts.preferred_locations
      : (Array.isArray(facts.relocation_cities) && facts.relocation_cities.length ? facts.relocation_cities : null);
    if (locs) return locs.join(', ');
  }

  for (const rule of CANONICAL_FACT_RULES) {
    if (rule.inferOnly || rule.resolveText === false) continue;
    if (!rule.match(q, false, facts)) continue;
    const raw = readFactValue(facts, rule);
    if (raw === null) continue;
    if (rule.kind === 'date') {
      const parsed = parseLwdDate(raw);
      return parsed ? parsed.iso : String(raw);
    }
    if (rule.kind === 'yesno') {
      const yn = parseExplicitYesNo(raw);
      if (yn === 'yes') return 'Yes';
      if (yn === 'no') return 'No';
      if (rule.unsafeInference) continue;
      return String(raw).trim();
    }
    return String(raw).trim();
  }

  return null;
}

export const resolveDeterministicFact = resolveExtendedDeterministicFact;

function parseExplicitYesNo(val) {
  if (val === true) return 'yes';
  if (val === false) return 'no';
  const s = normalizeSpaces(val).toLowerCase();
  if (/^(?:yes|y|true)$/.test(s)) return 'yes';
  if (/^(?:no|n|false)$/.test(s)) return 'no';
  return null;
}

export function resolveExtendedOptionSelection(questionText, optionLabels, facts = {}) {
  const q = normalizeSpaces(questionText).toLowerCase();
  if (!q || !Array.isArray(optionLabels) || optionLabels.length === 0) return null;
  const normalizedOptions = optionLabels.map(opt => normalizeSpaces(opt)).filter(Boolean);
  const hasYes = normalizedOptions.find(o => /^yes$/i.test(o));
  const hasNo = normalizedOptions.find(o => /^no$/i.test(o));

  // Relocation options (handles both 2-option Yes/No and 3+ option e.g. ["Yes", "No", "I already live in Bengaluru"])
  // Excludes compound "currently residing in X or willing to relocate" (handled below) and compound on-site/hybrid/shift clauses.
  if (/\b(?:relocat(?:e|ing|ion)|open\s+to\s+moving)\b/i.test(q) &&
      !/\b(?:currently\s+residing|residing\s+in)\b/i.test(q) &&
      !/\band\b.*\b(?:on-?site|onsite|in-?office|in-?person|hybrid|shift|travel|commut|work\s+from(?:\s+office)?)\b/i.test(q) &&
      facts.willing_to_relocate != null) {
    const yn = parseExplicitYesNo(facts.willing_to_relocate);
    const candCityAliases = expandCityAliases(facts.city);
    const alreadyLivingOptRe = /\b(?:already\s+(?:live|reside|based|located|in)|currently\s+(?:residing|living|based|located))\b/i;
    const candidateLivesInQuestionCity = candCityAliases.size > 0 && matchesAnyWord(q, candCityAliases);
    const filteredOptions = normalizedOptions.filter(opt => {
      if (!alreadyLivingOptRe.test(opt)) return true;
      if (candCityAliases.size === 0) return false;
      if (matchesAnyWord(opt, candCityAliases)) return true;
      // Generic "Yes, currently residing" without a named city only applies when the question asks about the candidate's current city
      const optNamesOtherLocation = /\b(?:in|at|to)\s+[a-z]{3,}/i.test(opt);
      return candidateLivesInQuestionCity && !optNamesOtherLocation;
    });
    const filteredYes =
      filteredOptions.find(o => /^yes$/i.test(o)) ||
      filteredOptions.find(o => /\b(?:willing\s+to\s+relocat|open\s+to\s+relocat|relocat|mov(?:e|ing))\b/i.test(o) && !/\b(?:no|not|unwilling|unable|cannot|can't)\b/i.test(o)) ||
      filteredOptions.find(o => /^yes\b/i.test(o) && !alreadyLivingOptRe.test(o)) ||
      (candidateLivesInQuestionCity ? filteredOptions.find(o => alreadyLivingOptRe.test(o)) : null);
    const filteredNo = filteredOptions.find(o => /^no$/i.test(o));
    if (yn === 'no') return filteredNo ? [filteredNo] : null;
    if (yn === 'yes') {
      const namesTargetDestination = /\b(?:relocat(?:e|ing|ion)|moving)\s+(?:to|in|for)\s+[a-z]/i.test(q);
      if (!namesTargetDestination) return filteredYes ? [filteredYes] : null;
      const expandedCities = expandCityAliases([
        facts.city,
        ...(Array.isArray(facts.relocation_cities) ? facts.relocation_cities : []),
        ...(Array.isArray(facts.preferred_locations) ? facts.preferred_locations : []),
      ]);
      return (matchesAnyWord(q, expandedCities) && filteredYes) ? [filteredYes] : null;
    }
    return null;
  }

  // Indian Rupee (₹) annual salary range matching
  if (/\b(?:salary|compensation|ctc|pay)\b/i.test(q) &&
      !/\bnegotiab/i.test(q) &&
      !(normalizedOptions.length === 2 && hasYes && hasNo)) {
    const isExpected = /\b(?:expected|expectation|desired|target|new\s+opportunity)\b/i.test(q);
    const isCurrent = /\b(?:current|present|last)\b/i.test(q) && !isExpected;
    const rawTarget = isExpected
      ? facts.expected_ctc_lpa
      : (isCurrent ? facts.current_ctc_lpa : (facts.expected_ctc_lpa ?? facts.current_ctc_lpa));
    const targetLpa = Number(rawTarget);
    if (Number.isFinite(targetLpa) && targetLpa > 0) {
      for (const opt of normalizedOptions) {
        if (!/(?:₹|\brs\.?|\binr\b)/i.test(opt)) continue;
        if (/\b(?:per\s+month|\/month|\/mo|monthly|per\s+hour|\/hr|hourly)\b/i.test(opt)) continue;
        const parsedLpa = [];
        for (const m of opt.matchAll(/(?:(?:₹|\brs\.?|\binr\b)\s*)?(\d[\d,]*(?:\.\d+)?)(?:\s*(lpa|lakhs?|lacs?|l\b|cr(?:ores?)?|k\b))?/gi)) {
          const rawNum = Number(m[1].replace(/,/g, ''));
          if (!Number.isFinite(rawNum) || rawNum <= 0) continue;
          const unit = (m[2] || '').toLowerCase();
          if (unit) {
            if (/^(?:lpa|lakhs?|lacs?|l)$/.test(unit)) {
              parsedLpa.push(rawNum);
            } else if (/^cr/.test(unit)) {
              parsedLpa.push(rawNum * 100);
            } else if (unit === 'k') {
              parsedLpa.push((rawNum * 1000) / 100000);
            }
          } else if (rawNum >= 10000) {
            parsedLpa.push(rawNum / 100000);
          }
        }
        if (parsedLpa.length >= 2) {
          const minLpa = Math.min(parsedLpa[0], parsedLpa[1]);
          const maxLpa = Math.max(parsedLpa[0], parsedLpa[1]);
          if (targetLpa >= minLpa && targetLpa <= maxLpa) return [opt];
        } else if (parsedLpa.length === 1) {
          const valLpa = parsedLpa[0];
          if (/\b(?:up\s+to|below|under|less\s+than)\b/i.test(opt) && targetLpa <= valLpa) return [opt];
          if (/(?:\+|\b(?:above|over|more\s+than|at\s+least)\b)/i.test(opt) && targetLpa >= valLpa) return [opt];
        }
      }
    }
  }

  // Yes/No option handling for explicit boolean/Yes-No candidate facts
  if (normalizedOptions.length === 2 && hasYes && hasNo) {
    if (/\b(?:currently\s+residing|residing\s+in)\b/i.test(q)) {
      const hasOrRelocate = /\bor\b.*\bwilling\s+to\s+relocat(?:e|ing|ion)\b/i.test(q);
      const inCurrentCity = matchesAnyWord(q, expandCityAliases(facts.city));
      if (!hasOrRelocate) return inCurrentCity ? [hasYes] : null;
      if (inCurrentCity) return [hasYes];
      const yn = parseExplicitYesNo(facts.willing_to_relocate);
      if (yn === 'no') return [hasNo];
      if (yn === 'yes') {
        const expandedCities = expandCityAliases([
          facts.city,
          ...(Array.isArray(facts.relocation_cities) ? facts.relocation_cities : []),
          ...(Array.isArray(facts.preferred_locations) ? facts.preferred_locations : []),
        ]);
        return matchesAnyWord(q, expandedCities) ? [hasYes] : null;
      }
      return null;
    }
    for (const rule of CANONICAL_FACT_RULES) {
      if (rule.kind !== 'yesno') continue;
      const matched = rule.matchOption ? rule.matchOption(q) : rule.match(q, false, facts);
      if (!matched) continue;
      const raw = readFactValue(facts, rule);
      if (raw === null) return null;
      const yn = parseExplicitYesNo(raw);
      if (yn === 'yes') return [hasYes];
      if (yn === 'no') return [hasNo];
      return null;
    }
  }

  // Option-matched canonical facts (highest_degree, work_mode)
  for (const rule of CANONICAL_FACT_RULES) {
    if (rule.kind !== 'option') continue;
    const matched = rule.matchOption ? rule.matchOption(q) : rule.match(q, false, facts);
    if (!matched) continue;
    const raw = readFactValue(facts, rule);
    if (!raw) continue;
    const match = matchOptionValue(raw, normalizedOptions);
    if (match) return [match];
  }

  return null;
}

export const resolveOptionSelection = resolveExtendedOptionSelection;

export const SAFE_HANDOVER_FACT_KEYS = Object.freeze(new Set([
  'notice_end_date',
  'notice_days',
  'serving_notice',
  'notice_negotiable',
  'min_negotiable_notice_days',
  'current_ctc_lpa',
  'fixed_ctc_lpa',
  'variable_ctc_lpa',
  'expected_ctc_lpa',
  'ctc_negotiable',
  'holding_offer',
  'offer_ctc_lpa',
  'city',
  'willing_to_relocate',
  'work_mode',
  'experience_years',
  'relevant_experience_years',
  'current_company',
  'current_title',
  'phone',
  'college',
  'highest_degree',
  'graduation_year',
  'linkedin_url',
  'github_url',
  'portfolio_url',
]));

const UNSAFE_HANDOVER_FACT_RE =
  /\b(?:visa|sponsor(?:ship)?|work\s*authori[sz]ation|legally\s*authorized|citizen(?:ship)?|immigration|permit|eeo|equal\s*employment|gender|sex\b|pronouns|race|ethnicity|hispanic|latino|veteran|military|disability|disabled|religion|caste|marital|criminal|felony|convict(?:ion|ed)?|background\s*(?:check|verification)|bgv|consent|terms\s+and\s+conditions|privacy\s+policy|i\s+certify|i\s+agree|signature|non[-\s]?compete|nda|ssn|aadhaar|pan\s*card|passport|date\s*of\s*birth|dob)\b/i;

/**
 * Infer a canonical `candidate_facts` key from a screening/handover question.
 * Strictly returns `null` for legal, EEO, visa, sponsorship, disability, criminal,
 * terms/consent, or ambiguous/skill-specific questions.
 */
export function inferCanonicalFactKey(questionText) {
  const q = normalizeSpaces(questionText).toLowerCase();
  if (!q || UNSAFE_HANDOVER_FACT_RE.test(q)) return null;
  for (const rule of CANONICAL_FACT_RULES) {
    if (rule.unsafeInference) continue;
    if (rule.match(q, true, null)) return rule.key;
  }
  return null;
}

const NON_COMP_LAKHS_NOUN_RE = /^\s*(?:active\s+|monthly\s+|daily\s+)?(?:users?|customers?|downloads?|rows?|records?|visitors?|views?|followers?|subscribers?|transactions?|orders?|requests?|events?|messages?|items?|products?|students?|patients?|employees?)\b/i;
const MONTHLY_SUFFIX_RE = /(?:\/\s*mo(?:nth)?\b|per\s+month\b|p\.?m\.?\b)/i;

export function parseSalaryLpaFromText(text) {
  const raw = String(text ?? '');
  if (!raw) return { salary_lpa: null, max_salary_lpa: null };
  // Format 1: "25 - 38 LPA", "8-18 Lacs P.A.", "₹20L - ₹25L / yr", "₹1L - ₹15L/yr", "30 Lakhs"
  const lpaRe = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:l\b|lpa|lacs?|lakhs?)?\s*(?:(?:-|–|—|\bto\b)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*)?(?:l(?:\s*\/\s*(?:yr|year|mo|month))?\b|lpa\b|lacs?(?:\s*(?:p\.?a\.?|p\.?m\.?|per\s*(?:annum|year|month)|\/\s*(?:yr|year|mo|month)))?|lakhs?(?:\s*(?:p\.?a\.?|p\.?m\.?|per\s*(?:annum|year|month)|\/\s*(?:yr|year|mo|month)))?)/gi;
  for (const m of raw.matchAll(lpaRe)) {
    const after = raw.slice(m.index + m[0].length);
    if (NON_COMP_LAKHS_NOUN_RE.test(after)) continue;
    // Guard against matching stray numbers like "8-10 years" without an L/LPA/Lacs suffix
    if (!/(?:l\s*\/\s*(?:yr|year|mo|month)|lpa|lacs?|lakhs?|₹\s*\d+(?:\.\d+)?\s*l\b)/i.test(m[0])) continue;
    let low = Number(m[1]);
    let high = m[2] != null ? Number(m[2]) : low;
    const isMonthly = MONTHLY_SUFFIX_RE.test(m[0]) || /^\s*(?:\/\s*mo(?:nth)?\b|per\s+month\b|p\.?m\.?\b)/i.test(after);
    if (isMonthly) {
      low = Number((low * 12).toFixed(1));
      high = Number((high * 12).toFixed(1));
    }
    if (Number.isFinite(low) && Number.isFinite(high) && low >= 1 && low <= high && high <= 300) {
      return { salary_lpa: low, max_salary_lpa: high };
    }
  }
  // Format 2: "₹25,00,000 - ₹35,00,000" (annual or monthly INR)
  const inrRe = /(?:₹|rs\.?|inr)\s*(\d{1,2},\d{2},\d{3})(?:\s*(?:-|–|—|\bto\b)\s*(?:₹|rs\.?|inr)?\s*(\d{1,2},\d{2},\d{3}))?/gi;
  for (const m of raw.matchAll(inrRe)) {
    const after = raw.slice(m.index + m[0].length);
    let low = Number(m[1].replace(/,/g, '')) / 100000;
    let high = m[2] ? Number(m[2].replace(/,/g, '')) / 100000 : low;
    const isMonthly = /^\s*(?:\/\s*mo(?:nth)?\b|per\s+month\b|p\.?m\.?\b)/i.test(after);
    if (isMonthly) {
      low *= 12;
      high *= 12;
    }
    low = Number(low.toFixed(1));
    high = Number(high.toFixed(1));
    if (Number.isFinite(low) && Number.isFinite(high) && low >= 1 && low <= high && high <= 300) {
      return { salary_lpa: low, max_salary_lpa: high };
    }
  }
  return { salary_lpa: null, max_salary_lpa: null };
}

export function parseExperienceRangeFromText(text) {
  const raw = String(text ?? '');
  if (!raw) return { min_exp_years: null, max_exp_years: null };
  const range = /(?<![\d.])(\d{1,2}(?:\.\d+)?)\s*(?:-|–|—|\bto\b)\s*(\d{1,2}(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(raw);
  if (range) {
    const low = Number(range[1]);
    const high = Number(range[2]);
    if (Number.isFinite(low) && Number.isFinite(high) && low <= high && high <= 35) {
      return { min_exp_years: low, max_exp_years: high };
    }
  }
  const plus = /(?<![\d.])(\d{1,2}(?:\.\d+)?)\s*\+\s*(?:years?|yrs?)\b/i.exec(raw);
  if (plus) {
    const low = Number(plus[1]);
    if (Number.isFinite(low) && low <= 30) {
      return { min_exp_years: low, max_exp_years: null };
    }
  }
  return { min_exp_years: null, max_exp_years: null };
}

export function hasPastInterviewDate(text, nowMs = Date.now()) {
  const raw = String(text ?? '');
  if (!raw || !/\b(?:interview|walk[-\s]?in|drive|hiring event)\b/i.test(raw)) return false;
  const m = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(20\d{2})\b/i.exec(raw);
  if (!m) return false;
  const parsed = Date.parse(`${m[1]} ${m[2]} ${m[3]}`);
  if (!Number.isFinite(parsed)) return false;
  return parsed < (nowMs - 86400000);
}

const RELATIVE_POSTED_RE =
  /\b(?:ago|today|yesterday|just\s+now|few\s+(?:seconds?|minutes?|hours?|days?)|recently|active|moment)\b|^\s*\d+\s*\+?\s*(?:s|m|h|d|w|mo|y|sec|min|hr|day|wk|week|month|year)s?\b/i;

/**
 * Parse an exact publication timestamp (ISO-8601, epoch ms > 1e12, epoch sec 1e9..1e12,
 * or explicit absolute date string with 4-digit year). Returns null for relative labels
 * like "1 day ago", "Few hours ago", "Today", "Just now", or "30+ days ago".
 */
export function parseExactPostedTimestamp(value, nowMs = Date.now()) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;

  let timestampMs = null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    if (value > 1e12 && value < 1e15) {
      timestampMs = value;
    } else if (value >= 1e9 && value <= 1e12) {
      timestampMs = value * 1000;
    } else {
      return null;
    }
  } else if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms) || ms <= 0) return null;
    timestampMs = ms;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || RELATIVE_POSTED_RE.test(trimmed)) return null;

    if (/^\d{10,14}(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric)) return null;
      if (numeric > 1e12 && numeric < 1e15) {
        timestampMs = numeric;
      } else if (numeric >= 1e9 && numeric <= 1e12) {
        timestampMs = numeric * 1000;
      } else {
        return null;
      }
    } else {
      // Require an explicit 4-digit year so loose strings never parse ambiguously
      if (!/\b(?:19|20)\d{2}\b/.test(trimmed)) return null;
      const parsed = Date.parse(trimmed);
      if (!Number.isFinite(parsed) || parsed <= 0) return null;
      timestampMs = parsed;
    }
  } else {
    return null;
  }

  const refNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const ageHours = (refNow - timestampMs) / 3_600_000;
  return {
    timestampMs,
    iso: new Date(timestampMs).toISOString(),
    ageHours,
    exact: true,
  };
}

export function matchesJobFilters(job, filters = {}, { nowMs = Date.now() } = {}) {
  if (!job || typeof job !== 'object') {
    return { allowed: false, reason: 'Invalid job payload' };
  }
  if (!filters || typeof filters !== 'object') {
    return { allowed: true, reason: null };
  }

  const company = normalizeSpaces(job.company).toLowerCase();
  const title = normalizeSpaces(job.title ?? job.expectedTitle).toLowerCase();
  const bodySnippet = normalizeSpaces(job.bodySnippet ?? job.description).toLowerCase();
  const locationText = normalizeSpaces(Array.isArray(job.locations) ? job.locations.join(', ') : job.location).toLowerCase();

  if (Array.isArray(filters.excluded_companies)) {
    for (const rawExcluded of filters.excluded_companies) {
      const excluded = normalizeSpaces(rawExcluded).toLowerCase();
      if (!excluded) continue;
      const escaped = excluded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const boundary = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
      if ((company && boundary.test(company)) || (title && boundary.test(title))) {
        return { allowed: false, reason: `excluded_company:${rawExcluded}` };
      }
    }
  }

  if (Array.isArray(filters.required_title_keywords) && filters.required_title_keywords.length > 0) {
    if (!title) {
      return { allowed: false, reason: 'missing_required_title_keyword:empty_title' };
    }
    const matchedRequired = filters.required_title_keywords.some(rawKw => {
      const kw = normalizeSpaces(rawKw).toLowerCase();
      if (!kw) return false;
      const escaped = escapeRegex(kw);
      return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(title);
    });
    if (!matchedRequired) {
      return { allowed: false, reason: `missing_required_title_keyword:${title.slice(0, 60)}` };
    }
  }

  if (Array.isArray(filters.excluded_title_keywords)) {
    for (const rawKw of filters.excluded_title_keywords) {
      const kw = normalizeSpaces(rawKw).toLowerCase();
      if (!kw) continue;
      const escaped = escapeRegex(kw);
      if (title && new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(title)) {
        return { allowed: false, reason: `excluded_title_keyword:${rawKw}` };
      }
    }
  }

  if (filters.exclude_contract === true) {
    const contractRe = /\b(?:contract(?:ual)?|c2h|contract[- ]to[- ]hire|freelance|intern(?:ship)?|part[- ]time|trainee|apprentice)\b/i;
    if (contractRe.test(title) || (job.employment_type && contractRe.test(String(job.employment_type)))) {
      return { allowed: false, reason: 'excluded_contract_or_intern_role' };
    }
  }

  // Salary floor check (use structured fields first, then parse fallback; <= 0 treated as undisclosed)
  let salaryLow = typeof job.salary_lpa === 'number' && Number.isFinite(job.salary_lpa) && job.salary_lpa > 0 ? job.salary_lpa : null;
  let salaryHigh = typeof job.max_salary_lpa === 'number' && Number.isFinite(job.max_salary_lpa) && job.max_salary_lpa > 0 ? job.max_salary_lpa : null;
  if (salaryLow === null && salaryHigh === null && bodySnippet) {
    const parsed = parseSalaryLpaFromText(bodySnippet);
    salaryLow = parsed.salary_lpa;
    salaryHigh = parsed.max_salary_lpa;
  }
  if (Number.isFinite(filters.min_salary_lpa) && filters.min_salary_lpa > 0) {
    const candidateSalary = salaryHigh !== null ? salaryHigh : salaryLow;
    if (candidateSalary !== null && candidateSalary < filters.min_salary_lpa) {
      return { allowed: false, reason: `below_min_salary_lpa:${candidateSalary}<${filters.min_salary_lpa}` };
    }
    if (candidateSalary === null && filters.allow_undisclosed_salary === false) {
      return { allowed: false, reason: 'undisclosed_salary_rejected' };
    }
  }

  // Experience band suitability check
  let minExp = typeof job.min_exp_years === 'number' && Number.isFinite(job.min_exp_years) ? job.min_exp_years : null;
  let maxExp = typeof job.max_exp_years === 'number' && Number.isFinite(job.max_exp_years) ? job.max_exp_years : null;
  if (minExp === null && maxExp === null) {
    const parsed = parseExperienceRangeFromText(`${title} ${bodySnippet}`);
    minExp = parsed.min_exp_years;
    maxExp = parsed.max_exp_years;
  }
  if (Number.isFinite(filters.min_job_max_exp_years) && maxExp !== null && maxExp < filters.min_job_max_exp_years) {
    return { allowed: false, reason: `underleveled_exp_band:${minExp ?? 0}-${maxExp}<${filters.min_job_max_exp_years}` };
  }
  if (Number.isFinite(filters.max_job_min_exp_years) && minExp !== null && minExp > filters.max_job_min_exp_years) {
    return { allowed: false, reason: `overleveled_exp_band:${minExp}>${filters.max_job_min_exp_years}` };
  }

  // Location / remote suitability check
  if (filters.enforce_location_filter === true && Array.isArray(filters.preferred_locations) && filters.preferred_locations.length > 0 && locationText) {
    const locAllowed = filters.preferred_locations.some(rawLoc => {
      const loc = normalizeSpaces(rawLoc).toLowerCase();
      return loc && locationText.includes(loc);
    });
    if (!locAllowed) {
      return { allowed: false, reason: `location_not_preferred:${locationText.slice(0, 60)}` };
    }
  }

  // Immediate-joiner-only mismatch check
  if (Number.isFinite(filters.skip_immediate_only_if_notice_gt_days) &&
      Number.isFinite(filters.candidate_remaining_notice_days) &&
      filters.candidate_remaining_notice_days > filters.skip_immediate_only_if_notice_gt_days) {
    const immediateOnlyRe = /\b(?:immediate\s+joiners?\s+only|only\s+immediate\s+joiners?|0\s*[-–]\s*15\s*days?\s*(?:only|notice)|max\s*15\s*days?\s*notice)\b/i;
    if (immediateOnlyRe.test(title) || immediateOnlyRe.test(bodySnippet)) {
      return { allowed: false, reason: `immediate_joiner_only_mismatch:${filters.candidate_remaining_notice_days}d` };
    }
  }

  // Past-dated walk-in / virtual interview drive check
  if (filters.skip_past_interview_dates === true && hasPastInterviewDate(`${title} ${bodySnippet}`, nowMs)) {
    return { allowed: false, reason: 'past_dated_interview_drive' };
  }

  // Exact publication freshness check (fail-closed when require_exact_timestamp is enabled)
  if (Number.isFinite(filters.max_age_hours) && filters.max_age_hours > 0) {
    const rawPosted = job.posted_at ?? job.created_date ?? job.createdDate ?? null;
    const parsedPosted = parseExactPostedTimestamp(rawPosted, nowMs);
    if (parsedPosted) {
      if (parsedPosted.ageHours > filters.max_age_hours) {
        return {
          allowed: false,
          reason: `stale_posting:${parsedPosted.ageHours.toFixed(1)}h>${filters.max_age_hours}h`,
        };
      }
    } else if (filters.require_exact_timestamp === true) {
      return { allowed: false, reason: 'timestamp_unavailable' };
    }
  } else if (filters.require_exact_timestamp === true) {
    const rawPosted = job.posted_at ?? job.created_date ?? job.createdDate ?? null;
    if (!parseExactPostedTimestamp(rawPosted, nowMs)) {
      return { allowed: false, reason: 'timestamp_unavailable' };
    }
  }

  return { allowed: true, reason: null };
}
