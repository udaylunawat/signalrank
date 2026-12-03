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

  const tryMatchEntry = entry => {
    const vals = normalizeSavedAnswerValues(entry.answer, entry.values);
    if (controlType === 'text') {
      return { id: entry.id, values: [vals.join(', ')], source: 'saved_qa', entry };
    }
    const matchedOpts = matchValuesToOptions(vals, optionLabels);
    if (!matchedOpts) return null;
    if (controlType === 'radio' || controlType === 'chip') {
      return { id: entry.id, values: [matchedOpts[0]], source: 'saved_qa', entry };
    }
    return { id: entry.id, values: matchedOpts, source: 'saved_qa', entry };
  };

  // Pass 1: exact raw or normalized key match.
  for (const entry of eligible) {
    const entryRaw = normalizeSpaces(entry.question).toLowerCase();
    const entryNorm = entry.normalized_question || normalizeQuestionKey(entry.question);
    if ((rawTarget && entryRaw === rawTarget) || (normalizedTarget && entryNorm === normalizedTarget)) {
      const hit = tryMatchEntry(entry);
      if (hit) return hit;
    }
  }

  // Pass 2: high-confidence containment match (min 8 chars to avoid false matches on short strings).
  for (const entry of eligible) {
    const entryNorm = entry.normalized_question || normalizeQuestionKey(entry.question);
    if (!entryNorm || entryNorm.length < 8 || normalizedTarget.length < 8) continue;
    if (normalizedTarget.includes(entryNorm) || entryNorm.includes(normalizedTarget)) {
      const hit = tryMatchEntry(entry);
      if (hit) return hit;
    }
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

  // Relevant experience specifically
  if (/\b(?:relevant\s*(?:work\s*)?experience)\b/i.test(q) &&
      facts.relevant_experience_years != null && String(facts.relevant_experience_years).trim() !== '') {
    return String(facts.relevant_experience_years);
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
