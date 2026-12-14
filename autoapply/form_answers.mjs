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

const WORD_BOUNDARY_RE_CACHE = new Map();
const MAX_WORD_BOUNDARY_CACHE = 512;

function getWordBoundaryRegex(lowerTerm) {
  let re = WORD_BOUNDARY_RE_CACHE.get(lowerTerm);
  if (re) return re;
  re = new RegExp(`(?<![a-z0-9])${escapeRegex(lowerTerm)}(?![a-z0-9])`, 'i');
  if (WORD_BOUNDARY_RE_CACHE.size >= MAX_WORD_BOUNDARY_CACHE) {
    WORD_BOUNDARY_RE_CACHE.delete(WORD_BOUNDARY_RE_CACHE.keys().next().value);
  }
  WORD_BOUNDARY_RE_CACHE.set(lowerTerm, re);
  return re;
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
  if (low === 'yes') {
    const yesHits = normalizedOptions.filter(opt => /^yes\b/i.test(opt));
    return yesHits.length === 1 ? yesHits[0] : null;
  }
  if (low === 'no') {
    const noHits = normalizedOptions.filter(opt => /^no\b/i.test(opt));
    return noHits.length === 1 ? noHits[0] : null;
  }

  // (c) Word-bounded non-negated unique match
  const wordRe = getWordBoundaryRegex(low);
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

const SAVED_ANSWERS_INDEX_CACHE = new WeakMap();

function buildSavedAnswersIndex(savedAnswers) {
  const prepared = [];
  for (let i = 0; i < savedAnswers.length; i += 1) {
    const entry = savedAnswers[i];
    if (!entry || typeof entry !== 'object') continue;
    const vals = normalizeSavedAnswerValues(entry.answer, entry.values);
    if (vals.length === 0) continue;
    const siteLower = String(entry.site ?? 'all').toLowerCase();
    const control = normalizeControlType(entry.control_type ?? 'any');
    const updatedAt = String(entry.updated_at ?? '');
    const allCandidates = entryCandidateQuestions(entry, { includeAliases: true });
    const primary = allCandidates.length > 0 && typeof entry.question === 'string' && entry.question.trim()
      ? allCandidates[0]
      : null;
    const primarySensitive = primary ? SENSITIVE_EXACT_ONLY_RE.test(primary.polarityText) : false;
    const primaryTokens = primary && !primarySensitive
      ? tokenizeForFuzzyMatch(primary.norm || primary.raw)
      : null;

    prepared.push({
      entry,
      vals,
      siteLower,
      control,
      updatedAt,
      allCandidates,
      primary,
      primarySensitive,
      primaryTokens: primaryTokens && primaryTokens.size >= 2 ? primaryTokens : null,
      joinedVals: vals.join(', '),
    });
  }

  // Pre-sort descending by updatedAt once (site precedence applied cleanly on candidate buckets)
  prepared.sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : (b.updatedAt < a.updatedAt ? -1 : 0)));

  const byExactRaw = new Map();
  const byExactNorm = new Map();
  const containmentList = [];
  const tokenPostings = new Map();

  const pushMap = (map, key, item) => {
    if (!key) return;
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    if (list[list.length - 1] !== item) list.push(item);
  };

  for (let idx = 0; idx < prepared.length; idx += 1) {
    const item = prepared[idx];
    item.order = idx;
    for (const cand of item.allCandidates) {
      if (cand.raw) pushMap(byExactRaw, cand.raw, item);
      if (cand.norm) pushMap(byExactNorm, cand.norm, item);
    }
    if (item.primary && !item.primarySensitive) {
      if (item.primary.norm && item.primary.norm.length >= 8) {
        containmentList.push(item);
      }
      if (item.primaryTokens) {
        for (const tok of item.primaryTokens) {
          let list = tokenPostings.get(tok);
          if (!list) {
            list = [];
            tokenPostings.set(tok, list);
          }
          list.push(item);
        }
      }
    }
  }

  return {
    len: savedAnswers.length,
    head: savedAnswers[0],
    tail: savedAnswers[savedAnswers.length - 1],
    prepared,
    byExactRaw,
    byExactNorm,
    containmentList,
    tokenPostings,
  };
}

function getSavedAnswersIndex(savedAnswers) {
  const cached = SAVED_ANSWERS_INDEX_CACHE.get(savedAnswers);
  if (
    cached &&
    cached.len === savedAnswers.length &&
    cached.head === savedAnswers[0] &&
    cached.tail === savedAnswers[savedAnswers.length - 1]
  ) {
    return cached;
  }
  const built = buildSavedAnswersIndex(savedAnswers);
  SAVED_ANSWERS_INDEX_CACHE.set(savedAnswers, built);
  return built;
}

export function findSavedFormAnswer(savedAnswers, questionText, {
  site = 'all',
  controlType = 'text',
  optionLabels = [],
  jobKey = null,
} = {}) {
  if (!Array.isArray(savedAnswers) || savedAnswers.length === 0) return null;
  const normalizedTarget = normalizeQuestionKey(questionText);
  const rawTarget = normalizeSpaces(questionText).toLowerCase();
  if (!normalizedTarget && !rawTarget) return null;

  const siteLower = String(site ?? 'all').toLowerCase();
  const targetControl = normalizeControlType(controlType);
  const idx = getSavedAnswersIndex(savedAnswers);

  const isEligible = item => {
    if (item.entry?.scope === 'job_specific') {
      if (!jobKey || item.entry.job_key !== jobKey) return false;
    }
    return (
      (item.siteLower === 'all' || item.siteLower === siteLower) &&
      (item.control === 'any' || item.control === targetControl)
    );
  };

  const tryMatchItem = (item, matchType) => {
    if (targetControl === 'text') {
      return { id: item.entry.id, values: [item.joinedVals], source: 'saved_qa', matchType, entry: item.entry };
    }
    const matchedOpts = matchValuesToOptions(item.vals, optionLabels);
    if (!matchedOpts) return null;
    if (targetControl === 'radio' || targetControl === 'chip') {
      return { id: item.entry.id, values: [matchedOpts[0]], source: 'saved_qa', matchType, entry: item.entry };
    }
    return { id: item.entry.id, values: matchedOpts, source: 'saved_qa', matchType, entry: item.entry };
  };

  // Helper to iterate a pre-sorted list with site-specific items ahead of 'all'
  const pickFirstMatch = (items, matchType, predicate = null) => {
    if (!items || items.length === 0) return null;
    let fallbackHit = null;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!isEligible(item)) continue;
      const isSpecific = siteLower !== 'all' && item.siteLower === siteLower;
      if (!isSpecific && fallbackHit) continue;
      if (predicate && !predicate(item)) continue;
      const hit = tryMatchItem(item, matchType);
      if (hit) {
        if (isSpecific || siteLower === 'all') return hit;
        fallbackHit = hit;
      }
    }
    return fallbackHit;
  };

  // Pass 1: exact raw or normalized key match (including aliases) via O(1) index.
  const rawBucket = rawTarget ? idx.byExactRaw.get(rawTarget) : null;
  const normBucket = normalizedTarget ? idx.byExactNorm.get(normalizedTarget) : null;
  if (rawBucket || normBucket) {
    let combined;
    if (rawBucket && normBucket) {
      if (rawBucket === normBucket) {
        combined = rawBucket;
      } else {
        const seen = new Set();
        combined = [];
        let a = 0;
        let b = 0;
        while (a < rawBucket.length && b < normBucket.length) {
          const next = rawBucket[a].order <= normBucket[b].order ? rawBucket[a++] : normBucket[b++];
          if (!seen.has(next)) {
            seen.add(next);
            combined.push(next);
          }
        }
        while (a < rawBucket.length) {
          const next = rawBucket[a++];
          if (!seen.has(next)) { seen.add(next); combined.push(next); }
        }
        while (b < normBucket.length) {
          const next = normBucket[b++];
          if (!seen.has(next)) { seen.add(next); combined.push(next); }
        }
      }
    } else {
      combined = rawBucket || normBucket;
    }
    const exactHit = pickFirstMatch(combined, 'exact');
    if (exactHit) return exactHit;
  }

  // Legal/consent/visa/work-authorization/EEO questions are restricted to Pass 1 exact match only.
  if (SENSITIVE_EXACT_ONLY_RE.test(String(questionText ?? ''))) {
    return null;
  }

  // Pass 2: high-confidence forward containment match (min 8 chars, primary question only, polarity-guarded).
  if (normalizedTarget.length >= 8 && idx.containmentList.length > 0) {
    const contHit = pickFirstMatch(
      idx.containmentList,
      'containment',
      item => normalizedTarget.includes(item.primary.norm) &&
        !hasQuestionPolarityConflict(questionText, item.primary.polarityText),
    );
    if (contHit) return contHit;
  }

  // Pass 3: fuzzy token/synonym Jaccard matching (>= 0.68 and >= 2 shared tokens) via inverted token index.
  const targetTokens = tokenizeForFuzzyMatch(questionText);
  if (targetTokens.size >= 2 && idx.tokenPostings.size > 0) {
    const sharedCounts = new Map();
    for (const tok of targetTokens) {
      const postings = idx.tokenPostings.get(tok);
      if (!postings) continue;
      for (let i = 0; i < postings.length; i += 1) {
        const item = postings[i];
        sharedCounts.set(item, (sharedCounts.get(item) || 0) + 1);
      }
    }

    if (sharedCounts.size > 0) {
      const candidates = [];
      for (const [item, shared] of sharedCounts.entries()) {
        if (shared < 2 || !isEligible(item)) continue;
        const union = targetTokens.size + item.primaryTokens.size - shared;
        const score = union > 0 ? shared / union : 0;
        if (score >= 0.68) {
          candidates.push({ item, score });
        }
      }
      if (candidates.length > 0) {
        // Preserve exact tie-breaking order: site-specific first, then pre-sorted updatedAt desc
        candidates.sort((a, b) => {
          const aSpec = siteLower !== 'all' && a.item.siteLower === siteLower ? 1 : 0;
          const bSpec = siteLower !== 'all' && b.item.siteLower === siteLower ? 1 : 0;
          if (aSpec !== bSpec) return bSpec - aSpec;
          return a.item.order - b.item.order;
        });
        let bestHit = null;
        let bestScore = 0;
        for (const { item, score } of candidates) {
          if (score <= bestScore) continue;
          if (!hasQuestionPolarityConflict(questionText, item.primary.polarityText)) {
            const hit = tryMatchItem(item, 'fuzzy');
            if (hit) {
              bestScore = score;
              bestHit = hit;
            }
          }
        }
        if (bestHit) return bestHit;
      }
    }
  }

  return null;
}

const NON_CURRENT_CTC_RE = /\b(?:expected|desired|target)\b/i;
const NON_LPA_UNIT_RE = /%|\b(?:percent(?:age)?|usd|eur|gbp|monthly|per\s*month|hourly|per\s*hour)\b|[$€£]/i;
const YES_NO_CTC_RE = /\b(?:do\s+you\s+have|is\s+there|are\s+you|does\s+your)\b/i;

function parseCtcNumber(val) {
  if (val == null) return null;
  if (typeof val === 'number') return Number.isFinite(val) && val >= 0 ? val : null;
  const s = String(val).trim();
  if (!s) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:lpa|lacs?|lakhs?|l)?\s*$/i.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function resolveCtcFacts(facts = {}) {
  if (!facts || typeof facts !== 'object') return { currentLpa: null, expectedLpa: null };
  const currentLpa = parseCtcNumber(facts.current_ctc_lpa) ?? parseCtcNumber(facts.current_salary_lpa);
  const expectedLpa = parseCtcNumber(facts.expected_ctc_lpa) ?? parseCtcNumber(facts.desired_salary_lpa);
  return { currentLpa, expectedLpa };
}

export function classifyCtcQuestion(questionText) {
  const q = normalizeSpaces(questionText).toLowerCase();
  if (!q || NON_LPA_UNIT_RE.test(q) || YES_NO_CTC_RE.test(q)) return null;
  if (/\b(?:expected|desired|target)\s+(?:\w+\s+){0,4}(?:ctc|salary|compensation|package|pay)\b/i.test(q) || /\bectc\b/i.test(q)) {
    return 'expected';
  }
  if (/\b(?:current|present|existing)\s+(?:\w+\s+){0,4}(?:ctc|salary|compensation|package|pay)\b/i.test(q) || /\bcctc\b/i.test(q)) {
    return 'current';
  }
  if (!NON_CURRENT_CTC_RE.test(q) &&
      !/\b(?:negotiable|variable|bonus|incentive|fixed|base)\b/i.test(q) &&
      /\b(?:ctc|annual\s+ctc|take[\s-]*home(?:\s+salary)?|in[\s-]*hand(?:\s+salary)?)\b/i.test(q)) {
    return 'current';
  }
  return null;
}

export function resolveCtcTextAnswer(questionText, facts = {}) {
  const kind = classifyCtcQuestion(questionText);
  if (!kind) return null;
  const { currentLpa, expectedLpa } = resolveCtcFacts(facts);
  if (kind === 'current' && currentLpa != null) return String(currentLpa);
  if (kind === 'expected' && expectedLpa != null) return String(expectedLpa);
  return null;
}

function parseCtcOptionRange(label) {
  const s = normalizeSpaces(label).toLowerCase();
  if (!s) return null;
  const range = /(\d+(?:\.\d+)?)\s*(?:lpa|lacs?|lakhs?|l)?\s*(?:-|–|—|\bto\b)\s*(\d+(?:\.\d+)?)\s*(?:lpa|lacs?|lakhs?|l)?/i.exec(s);
  if (range) {
    const min = Number(range[1]);
    const max = Number(range[2]);
    if (Number.isFinite(min) && Number.isFinite(max) && min <= max) return { min, max };
  }
  const above = /\b(?:above|over|more\s+than|greater\s+than)\s*(\d+(?:\.\d+)?)\b|(\d+(?:\.\d+)?)\s*\+|>\s*=?\s*(\d+(?:\.\d+)?)/i.exec(s);
  if (above) {
    const min = Number(above[1] ?? above[2] ?? above[3]);
    if (Number.isFinite(min)) return { min, max: Infinity };
  }
  const below = /\b(?:below|under|less\s+than|up\s*to|upto)\s*(\d+(?:\.\d+)?)\b|<\s*=?\s*(\d+(?:\.\d+)?)/i.exec(s);
  if (below) {
    const max = Number(below[1] ?? below[2]);
    if (Number.isFinite(max)) return { min: 0, max };
  }
  const single = /^\s*(\d+(?:\.\d+)?)\s*(?:lpa|lacs?|lakhs?|l)?\s*$/i.exec(s);
  if (single) {
    const val = Number(single[1]);
    if (Number.isFinite(val)) return { min: val, max: val };
  }
  return null;
}

export function resolveExtendedDeterministicFact(questionText, facts = {}) {
  const q = normalizeSpaces(questionText).toLowerCase();
  if (!q || !facts || typeof facts !== 'object') return null;

  // Excluded skills or explicit 0-year skill experience must never fabricate positive experience
  if (Array.isArray(facts.excluded_skills)) {
    for (const rawSkill of facts.excluded_skills) {
      const skill = normalizeSpaces(rawSkill).toLowerCase();
      if (skill && getWordBoundaryRegex(skill).test(q)) return '0';
    }
  }
  if (facts.skill_experience_years && typeof facts.skill_experience_years === 'object') {
    for (const [rawSkill, yrs] of Object.entries(facts.skill_experience_years)) {
      const skill = normalizeSpaces(rawSkill).toLowerCase();
      if (skill && Number(yrs) === 0 && getWordBoundaryRegex(skill).test(q)) return '0';
    }
  }

  const isLpaNumericCurrentCtc = !NON_CURRENT_CTC_RE.test(q) && !NON_LPA_UNIT_RE.test(q) && !YES_NO_CTC_RE.test(q);

  // Variable / bonus component of CTC (check BEFORE generic current/expected CTC)
  if (isLpaNumericCurrentCtc &&
      /\b(?:variable|bonus|incentive|performance\s*pay)\b/i.test(q) &&
      /\b(?:ctc|salary|compensation|package|pay|component|amount|lpa)\b/i.test(q) &&
      facts.variable_ctc_lpa != null && String(facts.variable_ctc_lpa).trim() !== '') {
    return String(facts.variable_ctc_lpa);
  }

  // Fixed / base component of CTC
  if (isLpaNumericCurrentCtc &&
      /\b(?:fixed|base)\b/i.test(q) &&
      /\b(?:ctc|salary|compensation|package|pay|component|lpa)\b/i.test(q) &&
      facts.fixed_ctc_lpa != null && String(facts.fixed_ctc_lpa).trim() !== '') {
    return String(facts.fixed_ctc_lpa);
  }

  // Last working day / notice end date
  if (/\b(?:last\s*working\s*day|lwd|notice\s*end\s*date|joining\s*date|available\s*from)\b/i.test(q) &&
      facts.notice_end_date) {
    return String(facts.notice_end_date);
  }

  // Serving notice / resigned status
  if (/\b(?:currently\s*serving\s*notice|are\s*you\s*serving\s*notice|have\s*you\s*resigned|resigned\s*\?)\b/i.test(q) &&
      facts.serving_notice) {
    return String(facts.serving_notice);
  }

  // Preferred work mode
  if (/\b(?:work\s*mode|work\s*type|preferred\s*work\s*arrangement|remote\s*or\s*hybrid|wfo|wfh)\b/i.test(q) &&
      facts.work_mode) {
    return String(facts.work_mode);
  }

  // Shift flexibility
  if (/\b(?:rotational\s*shift|night\s*shift|flexible\s*with\s*shift|shift\s*timings?)\b/i.test(q) &&
      facts.shift_flexible) {
    return String(facts.shift_flexible);
  }

  // Relevant experience specifically (skip when a specific named skill or unknown skill/topic is asked)
  if (/\b(?:relevant\s+(?:years?\s*(?:of\s*)?)?(?:work\s*)?experience|years?\s*(?:of\s*)?relevant\s*(?:work\s*)?experience)\b/i.test(q) &&
      facts.relevant_experience_years != null && String(facts.relevant_experience_years).trim() !== '') {
    const hasSpecificSkill = facts.skill_experience_years && typeof facts.skill_experience_years === 'object'
      && Object.keys(facts.skill_experience_years).some(skill =>
        getWordBoundaryRegex(skill.toLowerCase()).test(q),
      );
    const topicMatch = /\b(?:in|with|on|using)\s+([a-z0-9.+#-]+(?:\s+[a-z0-9.+#-]+){0,2})/i.exec(q);
    const genericTopicRe = /^(?:years?|yrs?|months?|this\s+(?:role|field|domain|area|industry)|the\s+(?:role|field|domain|area|industry)|qa|testing|quality\s+assurance|software\s+testing|test\s+automation|automation\s+testing|sdet)\b/i;
    const hasUnknownSpecificTopic = Boolean(topicMatch && !genericTopicRe.test(topicMatch[1].trim()));
    if (!hasSpecificSkill && !hasUnknownSpecificTopic) {
      return String(facts.relevant_experience_years);
    }
  }

  // Preferred locations list
  if (/\b(?:preferred\s*(?:work\s*)?locations?|preferred\s*cit(?:y|ies))\b/i.test(q)) {
    const locs = Array.isArray(facts.preferred_locations) && facts.preferred_locations.length
      ? facts.preferred_locations
      : (Array.isArray(facts.relocation_cities) && facts.relocation_cities.length ? facts.relocation_cities : null);
    if (locs) return locs.join(', ');
  }

  // LinkedIn profile
  if (/\blinkedin\b/i.test(q) && facts.linkedin_url) {
    return String(facts.linkedin_url);
  }

  // Nationality
  if (/^nationality\b|\bwhat\s+is\s+your\s+nationality\b/i.test(q) &&
      String(facts.country || '').trim().toLowerCase() === 'india') {
    return 'Indian';
  }

  // F2F / walk-in / in-person interview availability by city
  if ((facts.exclude_f2f_interviews === true || Array.isArray(facts.allowed_f2f_cities)) &&
      /\b(?:f2f|face[\s-]*to[\s-]*face|walk[\s-]*in|in[\s-]*person)\b/i.test(q) &&
      /\b(?:interview|available|attend|able\s+to|round|l[12])\b/i.test(q)) {
    const mentionedCities = extractMentionedCities(q);
    if (mentionedCities.length > 0) {
      const allowedF2f = new Set(
        (Array.isArray(facts.allowed_f2f_cities) ? facts.allowed_f2f_cities : [])
          .map(canonicalCityName)
          .filter(Boolean),
      );
      if (mentionedCities.some(c => allowedF2f.has(c))) return 'Yes';
      if (facts.exclude_f2f_interviews === true) return 'No';
    }
  }

  // QA/SDET skill synonyms (strictly bounded to known skill_experience_years; never fabricate for unrelated skills)
  if (facts.skill_experience_years && typeof facts.skill_experience_years === 'object' &&
      /\b(?:experience|years?|yrs?|worked\s+(?:with|on|in)|proficiency|how\s+long)\b/i.test(q)) {
    const skills = Object.fromEntries(
      Object.entries(facts.skill_experience_years).map(([k, v]) => [normalizeSpaces(k).toLowerCase(), v]),
    );
    const pickFirst = (...keys) => {
      for (const k of keys) {
        if (skills[k] != null && String(skills[k]).trim() !== '') return String(skills[k]);
      }
      return null;
    };
    if (/\b(?:github|gitlab|bitbucket)\b/i.test(q)) {
      const val = pickFirst('git');
      if (val != null) return val;
    }
    if (/\b(?:test\s+automation\s+framework|automation\s+framework|verification\s+and\s+validation|v\s*&\s*v|regression\s+testing|sanity\s+testing|smoke\s+testing|integration\s+testing)\b/i.test(q)) {
      const val = pickFirst('automation', 'qa', 'testing');
      if (val != null) return val;
    }
    if (/\b(?:database\s+testing|db\s+testing|mysql|postgresql)\b/i.test(q)) {
      const val = pickFirst('sql');
      if (val != null) return val;
    }
    if (/\b(?:api\s+testing|rest\s+api)\b/i.test(q)) {
      const val = pickFirst('api', 'rest assured');
      if (val != null) return val;
    }
  }

  // Current country of residence
  if (/\b(?:country\s+of\s+residence|current\s+country|which\s+country|residing\s+in\s+which\s+country)\b|^country\b/i.test(q) &&
      !/citizen|passport|visa|sponsor/i.test(q) && facts.country) {
    return String(facts.country);
  }

  // Current or most recent employer
  if (/\b(?:current\s+or\s+most\s+recent\s+employer|who\s+is\s+your\s+current\s+employer|most\s+recent\s+company|current\s+employer)\b/i.test(q) &&
      facts.current_company) {
    return String(facts.current_company);
  }

  // Highest degree / qualification
  if (/\b(?:highest\s+(?:level\s+of\s+)?(?:education|degree|qualification)|^degree$)\b/i.test(q) &&
      facts.highest_degree) {
    return String(facts.highest_degree);
  }

  // Fresher vs Experienced
  if (/\bfresher\b.*\bexperienc|\bexperienc.*\bfresher\b/i.test(q) &&
      Number.isFinite(Number(facts.experience_years))) {
    return Number(facts.experience_years) >= 1 ? 'Experienced' : 'Fresher';
  }

  // Application source ("How did you learn/hear about this job?") — strictly exclude referrer name fields
  if (/\b(?:how\s+did\s+you\s+(?:hear|learn|find\s+out)|where\s+did\s+you\s+(?:hear|learn|find|see)|how\s+you\s+(?:heard|learned)|application\s+source|job\s+source)\b/i.test(q) &&
      !/\b(?:referr(?:er|ed|al)\s*(?:name|email|id)|who\s+referred|employee\s+name)\b/i.test(q)) {
    return String(facts.default_application_source || 'Company Career Site');
  }

  return null;
}

const CITY_CANONICAL_ALIASES = new Map([
  ['bengaluru', 'bengaluru'], ['bangalore', 'bengaluru'], ['blr', 'bengaluru'],
  ['pune', 'pune'],
  ['mumbai', 'mumbai'], ['bombay', 'mumbai'], ['navi mumbai', 'mumbai'],
  ['hyderabad', 'hyderabad'], ['hyd', 'hyderabad'],
  ['nagpur', 'nagpur'],
  ['gurugram', 'gurugram'], ['gurgaon', 'gurugram'],
  ['delhi', 'delhi'], ['new delhi', 'delhi'], ['ncr', 'delhi'], ['delhi ncr', 'delhi'],
  ['noida', 'noida'],
  ['chennai', 'chennai'], ['madras', 'chennai'],
  ['kolkata', 'kolkata'], ['calcutta', 'kolkata'],
  ['ahmedabad', 'ahmedabad'],
  ['jaipur', 'jaipur'],
  ['indore', 'indore'],
  ['kochi', 'kochi'], ['cochin', 'kochi'],
  ['chandigarh', 'chandigarh'],
]);

function canonicalCityName(raw) {
  const s = normalizeSpaces(raw).toLowerCase();
  if (!s) return null;
  return CITY_CANONICAL_ALIASES.get(s) ?? s;
}

function extractMentionedCities(text) {
  const s = normalizeSpaces(text).toLowerCase();
  if (!s) return [];
  const found = new Set();
  for (const [alias, canon] of CITY_CANONICAL_ALIASES.entries()) {
    if (alias.length < 3) continue;
    if (getWordBoundaryRegex(alias).test(s)) found.add(canon);
  }
  return [...found];
}

function resolveCityRelocationOption(q, normalizedOptions, facts) {
  const currentCity = canonicalCityName(facts.city);
  if (!currentCity) return null;
  const isLocationStatusQuestion =
    /\b(?:based\s+in|located\s+in|live\s+in|living\s+in|reside\s+in|relocat|office\s+in|work\s+(?:from|in)\s+our|describes\s+you|hybrid.*office|onsite.*office)\b/i.test(q) ||
    normalizedOptions.some(o => /\b(?:relocat|currently\s+live|currently\s+based|already\s+based|located\s+in)\b/i.test(o));
  if (!isLocationStatusQuestion) return null;

  const qCities = extractMentionedCities(q);
  const optCities = qCities.length === 0 ? extractMentionedCities(normalizedOptions.join(' ')) : [];
  const targetCities = qCities.length > 0 ? qCities : optCities;
  if (targetCities.length === 0) return null;

  const allowedCitiesRaw = [
    ...(Array.isArray(facts.relocation_cities) ? facts.relocation_cities : []),
    ...(Array.isArray(facts.preferred_locations) ? facts.preferred_locations : []),
  ];
  const allowedCities = new Set(allowedCitiesRaw.map(canonicalCityName).filter(Boolean));
  const willingYn = parseExplicitYesNo(facts.willing_to_relocate);
  const isLocal = targetCities.includes(currentCity);
  const isRelocationAllowed = willingYn === 'yes' && (allowedCities.size === 0 || targetCities.some(c => allowedCities.has(c)));
  const isExplicitlyDisallowed = willingYn === 'no' || (allowedCities.size > 0 && !isLocal && !targetCities.some(c => allowedCities.has(c)));

  const hasYes = normalizedOptions.find(o => /^yes\b/i.test(o));
  const hasNo = normalizedOptions.find(o => /^no\b/i.test(o));

  if (isLocal) {
    const localOpt = normalizedOptions.find(o =>
      /\b(?:currently\s+(?:live|based|located|reside)|already\s+(?:live|based|located|reside)|i\s+live\s+in|local\s+to|yes,?\s*i\s+(?:live|am\s+based|am\s+located))\b/i.test(o) &&
      !/\b(?:not\b|relocat)/i.test(o),
    );
    if (localOpt) return [localOpt];
    if (hasYes && /\b(?:do\s+you\s+(?:currently\s+)?(?:live|reside|stay)|are\s+you\s+(?:currently\s+)?(?:based|located)|suitable\s+for\s+you|comfortable|open\s+to)\b/i.test(q)) {
      return [hasYes];
    }
    return null;
  }

  if (isRelocationAllowed) {
    const relocOpt = normalizedOptions.find(o =>
      /\b(?:willing\s+to\s+relocate|open\s+to\s+relocat|plan(?:ning)?\s+to\s+relocate|ready\s+to\s+relocate|can\s+relocate|happy\s+to\s+relocate|relocat)\b/i.test(o) &&
      !/\b(?:not\s+willing|unable|cannot|can't|don't|do\s+not|no,?\s*i|unwilling)\b/i.test(o),
    );
    if (relocOpt) return [relocOpt];
    if (hasYes && /\b(?:relocat|open\s+to\s+moving|willing\s+to\s+move)\b/i.test(q)) return [hasYes];
    if (hasNo && normalizedOptions.length === 2 && /\b(?:do\s+you\s+currently\s+(?:live|reside|stay)|are\s+you\s+currently\s+(?:based|located))\b/i.test(q) && !/\brelocat/i.test(q)) {
      return [hasNo];
    }
    return null;
  }

  if (isExplicitlyDisallowed) {
    const negOpt = normalizedOptions.find(o =>
      /\b(?:not\s+willing|unable\s+to\s+relocate|cannot\s+relocate|can't\s+relocate|unwilling|neither)\b/i.test(o),
    );
    if (negOpt) return [negOpt];
    if (hasNo && normalizedOptions.length === 2) return [hasNo];
  }
  return null;
}

function resolveApplicationSourceOption(q, normalizedOptions, facts) {
  if (!/\b(?:how\s+did\s+you\s+(?:hear|learn|find\s+out)|where\s+did\s+you\s+(?:hear|learn|find|see)|how\s+you\s+(?:heard|learned)|application\s+source|job\s+source)\b/i.test(q)) {
    return null;
  }
  if (/\b(?:referr(?:er|ed|al)\s*(?:name|email|id)|who\s+referred|employee\s+name)\b/i.test(q)) {
    return null;
  }
  const preferredOrder = [
    facts.default_application_source,
    'Company Career Site',
    'Careers Page',
    'Company Website',
    'Career Site',
    'Job Board',
    'Online Job Board',
    'Job Portal',
    'LinkedIn',
    'Direct',
    'Other',
  ].filter(Boolean);
  for (const pref of preferredOrder) {
    const hit = matchOptionValue(pref, normalizedOptions);
    if (hit) return [hit];
  }
  const regexOrder = [
    /\b(?:career\s*site|careers?\s*page|company\s*website|direct\s*apply)\b/i,
    /\b(?:job\s*board|job\s*portal|online\s*search)\b/i,
    /\blinkedin\b/i,
    /\bother\b/i,
  ];
  for (const re of regexOrder) {
    const hit = normalizedOptions.find(o => re.test(o));
    if (hit) return [hit];
  }
  return null;
}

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

  const det = resolveExtendedDeterministicFact(questionText, facts);
  if (det) {
    const detLower = det.toLowerCase();
    const exact = normalizedOptions.find(o => o.toLowerCase() === detLower);
    if (exact) return [exact];
  }

  // Yes/No for serving notice or shift flexibility
  const hasYes = normalizedOptions.find(o => /^yes$/i.test(o));
  const hasNo = normalizedOptions.find(o => /^no$/i.test(o));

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
            if (/^(?:lpa|lakhs?|lacs?|l)$/.test(unit)) parsedLpa.push(rawNum);
            else if (/^cr/.test(unit)) parsedLpa.push(rawNum * 100);
            else if (unit === 'k') parsedLpa.push((rawNum * 1000) / 100000);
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
  if (normalizedOptions.length === 2 && hasYes && hasNo) {
    if (/\b(?:serving\s*notice|resigned)\b/i.test(q) && facts.serving_notice != null) {
      const yn = parseExplicitYesNo(facts.serving_notice);
      if (yn === 'yes') return [hasYes];
      if (yn === 'no') return [hasNo];
      return null;
    }
    if (/\b(?:rotational|night\s*shift|shift\s*timings?)\b/i.test(q) && facts.shift_flexible != null) {
      const yn = parseExplicitYesNo(facts.shift_flexible);
      if (yn === 'yes') return [hasYes];
      if (yn === 'no') return [hasNo];
      return null;
    }
  }

  // Work mode options (Remote / Hybrid / Onsite / Work from office)
  if (/\b(?:work\s*mode|work\s*arrangement|remote|hybrid|onsite|work\s*from\s*office)\b/i.test(q) && facts.work_mode) {
    const match = matchOptionValue(facts.work_mode, normalizedOptions);
    if (match) return [match];
  }

  // CTC / salary dropdown & radio bucket matching
  const ctcKind = classifyCtcQuestion(q);
  if (ctcKind) {
    const { currentLpa, expectedLpa } = resolveCtcFacts(facts);
    const targetLpa = ctcKind === 'current' ? currentLpa : expectedLpa;
    if (targetLpa != null) {
      let bestOpt = null;
      let bestSpan = Infinity;
      for (const opt of normalizedOptions) {
        const range = parseCtcOptionRange(opt);
        if (!range) continue;
        if (targetLpa >= range.min && targetLpa <= range.max) {
          const span = range.max - range.min;
          if (bestOpt === null || span < bestSpan) {
            bestSpan = span;
            bestOpt = opt;
          }
        }
      }
      if (bestOpt) return [bestOpt];
    }
  }

  // City-aware relocation / location-status matching (e.g. "This role is based in Bangalore. Which of the following describes you?")
  const cityRelocHit = resolveCityRelocationOption(q, normalizedOptions, facts);
  if (cityRelocHit) return cityRelocHit;

  // Application source matching (e.g. "How did you learn about this job?")
  const appSourceHit = resolveApplicationSourceOption(q, normalizedOptions, facts);
  if (appSourceHit) return appSourceHit;

  // Fresher vs Experienced option matching
  if (/\bfresher\b.*\bexperienc|\bexperienc.*\bfresher\b/i.test(q) &&
      Number.isFinite(Number(facts.experience_years))) {
    const target = Number(facts.experience_years) >= 1 ? 'Experienced' : 'Fresher';
    const hit = matchOptionValue(target, normalizedOptions);
    if (hit) return [hit];
  }

  // Country & Degree option matching
  if (/\b(?:country\s+of\s+residence|current\s+country|which\s+country)\b|^country\b/i.test(q) &&
      !/citizen|passport|visa|sponsor/i.test(q) && facts.country) {
    const hit = matchOptionValue(facts.country, normalizedOptions);
    if (hit) return [hit];
  }
  if (/\b(?:highest\s+(?:level\s+of\s+)?(?:education|degree|qualification)|^degree$)\b/i.test(q) &&
      facts.highest_degree) {
    const hit = matchOptionValue(facts.highest_degree, normalizedOptions)
      || normalizedOptions.find(o => /\bbachelor|b\.?\s*e\.?\b|b\.?\s*tech\b/i.test(o));
    if (hit) return [hit];
  }

  // Fallback: exact case-insensitive match against deterministic fact (e.g. Nationality -> Indian, F2F -> Yes/No)
  const detFallback = resolveExtendedDeterministicFact(questionText, facts);
  if (detFallback) {
    const hit = matchOptionValue(detFallback, normalizedOptions);
    if (hit) return [hit];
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

export function matchesJobFilters(job, filters = {}) {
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
      const boundary = getWordBoundaryRegex(excluded);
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
      return getWordBoundaryRegex(kw).test(title);
    });
    if (!matchedRequired) {
      return { allowed: false, reason: `missing_required_title_keyword:${title.slice(0, 60)}` };
    }
  }

  if (Array.isArray(filters.excluded_title_keywords)) {
    for (const rawKw of filters.excluded_title_keywords) {
      const kw = normalizeSpaces(rawKw).toLowerCase();
      if (!kw) continue;
      if (title && getWordBoundaryRegex(kw).test(title)) {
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
  if (filters.skip_past_interview_dates === true && hasPastInterviewDate(`${title} ${bodySnippet}`)) {
    return { allowed: false, reason: 'past_dated_interview_drive' };
  }

  // Excluded required skills guardrail (candidate-scoped)
  if (Array.isArray(filters.excluded_required_skills)) {
    for (const rawSkill of filters.excluded_required_skills) {
      const skill = normalizeSpaces(rawSkill).toLowerCase();
      if (!skill) continue;
      const skillRe = getWordBoundaryRegex(skill);
      if (title && skillRe.test(title)) {
        return { allowed: false, reason: `missing_required_skill:${skill}` };
      }
      if (bodySnippet && skillRe.test(bodySnippet)) {
        const escaped = skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const negatedRe = new RegExp(`\\b(?:not\\s+required|no\\s+${escaped}|good\\s+to\\s+have|nice\\s+to\\s+have|optional|preferred|plus)\\b`, 'i');
        if (!negatedRe.test(bodySnippet)) {
          return { allowed: false, reason: `missing_required_skill:${skill}` };
        }
      }
    }
  }

  // F2F / walk-in / in-person interview exclusion (candidate-scoped)
  const combinedText = `${title} ${bodySnippet}`;
  const f2fRe = /\b(?:face[\s-]*to[\s-]*face|f2f|in[\s-]*person\s+interview|walk[\s-]*in\s+(?:drive|interview)|offline\s+interview|onsite\s+interview\s+mandatory)\b/i;
  const virtualRe = /\b(?:virtual|online|remote|video|telephonic|phone|zoom|teams|google\s*meet)\s*(?:interview|round|drive|mode)?\b/i;
  const hasF2f = f2fRe.test(combinedText);
  if (filters.exclude_f2f_interviews === true && hasF2f) {
    const allowedF2fCities = Array.isArray(filters.allowed_f2f_cities) ? filters.allowed_f2f_cities : [];
    const f2fCityScope = locationText || combinedText;
    const inAllowedF2fCity = allowedF2fCities.some(rawCity => {
      const city = normalizeSpaces(rawCity).toLowerCase();
      return city && getWordBoundaryRegex(city).test(f2fCityScope);
    });
    if (!inAllowedF2fCity) {
      return { allowed: false, reason: 'f2f_interview_excluded' };
    }
  }

  // Optional unknown interview mode flagging
  if (filters.flag_unknown_interview_mode === true && !hasF2f && !virtualRe.test(combinedText)) {
    if (filters.strict_interview_mode === true) {
      return {
        allowed: false,
        reason: 'interview_mode_unknown',
        interview_mode: 'unknown',
        needs_review_reason: 'interview_mode_unknown',
      };
    }
    return {
      allowed: true,
      reason: null,
      interview_mode: 'unknown',
      needs_review_reason: 'interview_mode_unknown',
    };
  }

  return { allowed: true, reason: null };
}
