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

function matchValuesToOptions(savedValues, optionLabels) {
  if (!Array.isArray(optionLabels) || optionLabels.length === 0) return savedValues;
  const normalizedOptions = optionLabels.map(opt => normalizeSpaces(opt)).filter(Boolean);
  const matched = [];
  for (const raw of savedValues) {
    const low = normalizeSpaces(raw).toLowerCase();
    if (!low) continue;
    const exact = normalizedOptions.find(opt => opt.toLowerCase() === low);
    if (exact) {
      if (!matched.includes(exact)) matched.push(exact);
      continue;
    }
    const partial = normalizedOptions.find(
      opt => opt.toLowerCase().includes(low) || low.includes(opt.toLowerCase()),
    );
    if (partial && !matched.includes(partial)) matched.push(partial);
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

function entryCandidateQuestions(entry) {
  const list = [];
  if (typeof entry.question === 'string' && entry.question.trim()) {
    list.push({
      raw: normalizeSpaces(entry.question).toLowerCase(),
      norm: entry.normalized_question || normalizeQuestionKey(entry.question),
    });
  }
  if (Array.isArray(entry.aliases)) {
    for (const alias of entry.aliases) {
      if (typeof alias !== 'string' || !alias.trim()) continue;
      list.push({
        raw: normalizeSpaces(alias).toLowerCase(),
        norm: normalizeQuestionKey(alias),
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
  const eligible = savedAnswers.filter(entry => {
    if (!entry || typeof entry !== 'object') return false;
    const entrySite = String(entry.site ?? 'all').toLowerCase();
    if (entrySite !== 'all' && entrySite !== siteLower) return false;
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
    if (controlType === 'text') {
      return { id: entry.id, values: [vals.join(', ')], source: 'saved_qa', matchType, entry };
    }
    const matchedOpts = matchValuesToOptions(vals, optionLabels);
    if (!matchedOpts) return null;
    if (controlType === 'radio' || controlType === 'chip') {
      return { id: entry.id, values: [matchedOpts[0]], source: 'saved_qa', matchType, entry };
    }
    return { id: entry.id, values: matchedOpts, source: 'saved_qa', matchType, entry };
  };

  // Pass 1: exact raw or normalized key match (including aliases).
  for (const entry of eligible) {
    for (const candidate of entryCandidateQuestions(entry)) {
      if ((rawTarget && candidate.raw === rawTarget) || (normalizedTarget && candidate.norm === normalizedTarget)) {
        const hit = tryMatchEntry(entry, 'exact');
        if (hit) return hit;
      }
    }
  }

  // Pass 2: high-confidence containment match (min 8 chars to avoid false matches on short strings).
  for (const entry of eligible) {
    for (const candidate of entryCandidateQuestions(entry)) {
      if (!candidate.norm || candidate.norm.length < 8 || normalizedTarget.length < 8) continue;
      if (normalizedTarget.includes(candidate.norm) || candidate.norm.includes(normalizedTarget)) {
        const hit = tryMatchEntry(entry, 'containment');
        if (hit) return hit;
      }
    }
  }

  // Pass 3: fuzzy token/synonym Jaccard matching (>= 0.68 and >= 2 shared tokens).
  const targetTokens = tokenizeForFuzzyMatch(questionText);
  if (targetTokens.size >= 2) {
    let bestHit = null;
    let bestScore = 0;
    for (const entry of eligible) {
      for (const candidate of entryCandidateQuestions(entry)) {
        const candidateTokens = tokenizeForFuzzyMatch(candidate.norm || candidate.raw);
        if (candidateTokens.size < 2) continue;
        const { score, shared } = jaccardSimilarity(targetTokens, candidateTokens);
        if (shared >= 2 && score >= 0.68 && score > bestScore) {
          const hit = tryMatchEntry(entry, 'fuzzy');
          if (hit) {
            bestScore = score;
            bestHit = hit;
          }
        }
      }
    }
    if (bestHit) return bestHit;
  }

  return null;
}

export function resolveExtendedDeterministicFact(questionText, facts = {}) {
  const q = normalizeSpaces(questionText).toLowerCase();
  if (!q || !facts || typeof facts !== 'object') return null;

  // Variable / bonus component of CTC (check BEFORE generic current/expected CTC)
  if (/\b(?:variable|bonus|incentive|performance\s*pay)\b/i.test(q) &&
      /\b(?:ctc|salary|compensation|package|pay|component|amount|lpa|%)\b/i.test(q) &&
      facts.variable_ctc_lpa != null && String(facts.variable_ctc_lpa).trim() !== '') {
    return String(facts.variable_ctc_lpa);
  }

  // Fixed / base component of CTC
  if (/\b(?:fixed|base)\b/i.test(q) &&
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

  // Relevant experience specifically (skip when a specific named skill in skill_experience_years is asked)
  if (/\b(?:relevant\s+(?:years?\s*(?:of\s*)?)?(?:work\s*)?experience|years?\s*(?:of\s*)?relevant\s*(?:work\s*)?experience)\b/i.test(q) &&
      facts.relevant_experience_years != null && String(facts.relevant_experience_years).trim() !== '') {
    const hasSpecificSkill = facts.skill_experience_years && typeof facts.skill_experience_years === 'object'
      && Object.keys(facts.skill_experience_years).some(skill => {
        const escaped = String(skill).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(q);
      });
    if (!hasSpecificSkill) {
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

  return null;
}

export function resolveExtendedOptionSelection(questionText, optionLabels, facts = {}) {
  const q = normalizeSpaces(questionText).toLowerCase();
  if (!q || !Array.isArray(optionLabels) || optionLabels.length === 0) return null;
  const normalizedOptions = optionLabels.map(opt => normalizeSpaces(opt)).filter(Boolean);

  // Yes/No for serving notice or shift flexibility
  const hasYes = normalizedOptions.find(o => /^yes$/i.test(o));
  const hasNo = normalizedOptions.find(o => /^no$/i.test(o));
  if (normalizedOptions.length === 2 && hasYes && hasNo) {
    if (/\b(?:serving\s*notice|resigned)\b/i.test(q) && facts.serving_notice) {
      return [/^yes$/i.test(String(facts.serving_notice)) ? hasYes : hasNo];
    }
    if (/\b(?:shift|rotational|night\s*shift)\b/i.test(q) && facts.shift_flexible) {
      return [/^yes$/i.test(String(facts.shift_flexible)) ? hasYes : hasNo];
    }
  }

  // Work mode options (Remote / Hybrid / Onsite / Work from office)
  if (/\b(?:work\s*mode|work\s*arrangement|remote|hybrid|onsite|work\s*from\s*office)\b/i.test(q) && facts.work_mode) {
    const mode = normalizeSpaces(facts.work_mode).toLowerCase();
    const match = normalizedOptions.find(o => o.toLowerCase() === mode) ||
      normalizedOptions.find(o => o.toLowerCase().includes(mode) || mode.includes(o.toLowerCase()));
    if (match) return [match];
  }

  return null;
}

export function parseSalaryLpaFromText(text) {
  const raw = String(text ?? '');
  if (!raw) return { salary_lpa: null, max_salary_lpa: null };
  // Format 1: "25 - 38 LPA", "8-18 Lacs P.A.", "₹20L - ₹25L / yr", "₹1L - ₹15L/yr", "30 Lakhs"
  const lpaMatch = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:l\b|lpa|lacs?|lakhs?)?\s*(?:[-–to]+\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*)?(?:l(?:\s*\/\s*yr)?\b|lpa\b|lacs?(?:\s*p\.?a\.?)?|lakhs?(?:\s*p\.?a\.?)?)/i.exec(raw);
  if (lpaMatch) {
    const low = Number(lpaMatch[1]);
    const high = lpaMatch[2] != null ? Number(lpaMatch[2]) : low;
    // Guard against matching stray numbers like "8-10 years" without an L/LPA/Lacs suffix
    if (/(?:l\s*\/\s*yr|lpa|lacs?|lakhs?|₹\s*\d+(?:\.\d+)?\s*l\b)/i.test(lpaMatch[0]) &&
        Number.isFinite(low) && Number.isFinite(high) && low >= 1 && high <= 300) {
      return { salary_lpa: low, max_salary_lpa: Math.max(low, high) };
    }
  }
  // Format 2: "₹25,00,000 - ₹35,00,000" (annual INR)
  const inrMatch = /(?:₹|rs\.?|inr)\s*(\d{1,2},\d{2},\d{3})(?:\s*[-–to]+\s*(?:₹|rs\.?|inr)?\s*(\d{1,2},\d{2},\d{3}))?/i.exec(raw);
  if (inrMatch) {
    const low = Number(inrMatch[1].replace(/,/g, '')) / 100000;
    const high = inrMatch[2] ? Number(inrMatch[2].replace(/,/g, '')) / 100000 : low;
    if (Number.isFinite(low) && Number.isFinite(high) && low >= 1 && high <= 300) {
      return { salary_lpa: Number(low.toFixed(1)), max_salary_lpa: Number(Math.max(low, high).toFixed(1)) };
    }
  }
  return { salary_lpa: null, max_salary_lpa: null };
}

export function parseExperienceRangeFromText(text) {
  const raw = String(text ?? '');
  if (!raw) return { min_exp_years: null, max_exp_years: null };
  const range = /\b(\d{1,2})\s*(?:-|–|to)\s*(\d{1,2})\s*(?:years?|yrs?)\b/i.exec(raw);
  if (range) {
    const low = Number(range[1]);
    const high = Number(range[2]);
    if (Number.isFinite(low) && Number.isFinite(high) && low <= high && high <= 35) {
      return { min_exp_years: low, max_exp_years: high };
    }
  }
  const plus = /\b(\d{1,2})\s*\+\s*(?:years?|yrs?)\b/i.exec(raw);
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
      const escaped = excluded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const boundary = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
      if ((company && boundary.test(company)) || (title && boundary.test(title))) {
        return { allowed: false, reason: `excluded_company:${rawExcluded}` };
      }
    }
  }

  if (Array.isArray(filters.required_title_keywords) && filters.required_title_keywords.length > 0 && title) {
    const matchedRequired = filters.required_title_keywords.some(rawKw => {
      const kw = normalizeSpaces(rawKw).toLowerCase();
      if (!kw) return false;
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
      if (title && title.includes(kw)) {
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

  // Salary floor check (use structured fields first, then parse fallback)
  let salaryLow = typeof job.salary_lpa === 'number' && Number.isFinite(job.salary_lpa) ? job.salary_lpa : null;
  let salaryHigh = typeof job.max_salary_lpa === 'number' && Number.isFinite(job.max_salary_lpa) ? job.max_salary_lpa : null;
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

  return { allowed: true, reason: null };
}
