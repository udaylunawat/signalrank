import {
  hasQuestionPolarityConflict,
  jaccardSimilarity,
  normalizeQuestionKey,
  tokenizeForFuzzyMatch,
} from './form_answers.mjs';

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/;
const DMY_DATE_RE = /^(\d{2})[-/](\d{2})[-/](\d{4})$/;

function normalizeSpaces(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses a Date, ISO (`YYYY-MM-DD`), or DMY (`DD-MM-YYYY` / `DD/MM/YYYY`) string
 * into validated UTC `{ year, month, day }` parts, or returns `null`.
 */
export function parseCalendarDateParts(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return null;
    return {
      year: value.getUTCFullYear(),
      month: value.getUTCMonth() + 1,
      day: value.getUTCDate(),
    };
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  let year;
  let month;
  let day;
  const isoMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    const dmyMatch = DMY_DATE_RE.exec(trimmed);
    if (!dmyMatch) return null;
    day = Number(dmyMatch[1]);
    month = Number(dmyMatch[2]);
    year = Number(dmyMatch[3]);
  }

  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year
    || dt.getUTCMonth() !== month - 1
    || dt.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function defaultCandidateTexts(entry) {
  if (typeof entry === 'string') {
    const raw = normalizeSpaces(entry).toLowerCase();
    const norm = normalizeQuestionKey(entry);
    return raw || norm ? [{ raw, norm, polarityText: raw || norm }] : [];
  }
  if (!entry || typeof entry !== 'object') return [];

  const list = [];
  const sample = typeof entry.question_sample === 'string' ? entry.question_sample : entry.question;
  const rawSample = typeof sample === 'string' ? normalizeSpaces(sample).toLowerCase() : '';
  const normSample = typeof entry.normalized_question === 'string' && entry.normalized_question.trim()
    ? entry.normalized_question.trim()
    : (rawSample ? normalizeQuestionKey(rawSample) : '');

  if (rawSample || normSample) {
    list.push({
      raw: rawSample,
      norm: normSample,
      polarityText: rawSample || normSample,
    });
  }

  if (Array.isArray(entry.aliases)) {
    for (const alias of entry.aliases) {
      if (typeof alias !== 'string' || !alias.trim()) continue;
      const raw = normalizeSpaces(alias).toLowerCase();
      const norm = normalizeQuestionKey(alias);
      list.push({
        raw,
        norm,
        polarityText: raw || norm,
      });
    }
  }
  return list;
}

function hasCityConflict(targetText, candidateText, city) {
  if (typeof city !== 'string' || !city.trim()) return false;
  const cityPattern = new RegExp(`\\b${escapeRegex(city.trim())}\\b`, 'i');
  return cityPattern.test(candidateText) && !cityPattern.test(targetText);
}

/**
 * Shared 3-pass question matcher:
 * 1) Exact raw/normalized match
 * 2) Polarity- and city-guarded containment (`norm.length >= minContainmentLength`)
 * 3) Polarity- and city-guarded fuzzy Jaccard (`shared >= minFuzzyTokens && score >= fuzzyThreshold`)
 * Returns `{ entry, matchType, score } | null`.
 */
export function matchQuestionCandidate(candidates, label, {
  fuzzyThreshold = 0.80,
  minContainmentLength = 10,
  minFuzzyTokens = 2,
  city = '',
  isNegative = () => false,
  getCandidateTexts = defaultCandidateTexts,
} = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  const rawTarget = normalizeSpaces(label).toLowerCase();
  const normalizedTarget = normalizeQuestionKey(label);
  if (!rawTarget && !normalizedTarget) return null;

  // Pass 1: Exact raw or normalized match (including aliases)
  for (const entry of candidates) {
    for (const candidate of getCandidateTexts(entry)) {
      if ((rawTarget && candidate.raw === rawTarget) || (normalizedTarget && candidate.norm === normalizedTarget)) {
        return { entry, matchType: 'exact', score: 1 };
      }
    }
  }

  const guardsPass = candidateText => !hasQuestionPolarityConflict(label, candidateText)
    && !hasCityConflict(label, candidateText, city);

  // Pass 2: Containment (positive entries only)
  if (normalizedTarget.length >= minContainmentLength) {
    for (const entry of candidates) {
      if (isNegative(entry)) continue;
      for (const candidate of getCandidateTexts(entry)) {
        if (!candidate.norm || candidate.norm.length < minContainmentLength) continue;
        if (normalizedTarget.includes(candidate.norm) || candidate.norm.includes(normalizedTarget)) {
          if (guardsPass(candidate.polarityText)) {
            return { entry, matchType: 'containment', score: 1 };
          }
        }
      }
    }
  }

  // Pass 3: Polarity- and city-guarded fuzzy Jaccard (positive entries only)
  const targetTokens = tokenizeForFuzzyMatch(label);
  if (targetTokens.size >= minFuzzyTokens) {
    let bestEntry = null;
    let bestScore = 0;
    for (const entry of candidates) {
      if (isNegative(entry)) continue;
      for (const candidate of getCandidateTexts(entry)) {
        const candidateTokens = tokenizeForFuzzyMatch(candidate.polarityText);
        if (candidateTokens.size < minFuzzyTokens) continue;
        const { score, shared } = jaccardSimilarity(targetTokens, candidateTokens);
        if (shared >= minFuzzyTokens && score >= fuzzyThreshold && score > bestScore) {
          if (guardsPass(candidate.polarityText)) {
            bestScore = score;
            bestEntry = entry;
          }
        }
      }
    }
    if (bestEntry) {
      return { entry: bestEntry, matchType: 'fuzzy', score: bestScore };
    }
  }

  return null;
}
