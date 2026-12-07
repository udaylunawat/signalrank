import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const START_MARKER = '<!-- EXPERIENCE_ENTRIES_START -->';
const END_MARKER = '<!-- EXPERIENCE_ENTRIES_END -->';

export function parseExperienceMarkdown(markdown) {
  const text = String(markdown ?? '');
  const entries = [];
  const blockRe = /^###\s+(EXP-\d+):\s*(.+)$([\s\S]*?)(?=^###\s+EXP-\d+:|<!--\s*EXPERIENCE_ENTRIES_END\s*-->|$)/gm;
  let match;
  while ((match = blockRe.exec(text)) !== null) {
    const id = match[1].trim();
    const title = match[2].trim();
    const body = match[3];
    const readField = key => {
      const m = body.match(new RegExp(`^-\\s*\\*\\*${key}:\\*\\*\\s*(.+)$`, 'm'));
      return m ? m[1].trim().replace(/^`|`$/g, '') : '';
    };
    entries.push({
      id,
      title,
      portal: readField('portal'),
      cue: readField('cue'),
      lesson: readField('lesson'),
      contrastive_evidence: readField('contrastive_evidence'),
      status: readField('status') || 'verified',
      verified_at: readField('verified_at'),
    });
  }
  return entries;
}

export function formatExperienceEntry(entry) {
  return [
    `### ${entry.id}: ${entry.title}`,
    `- **portal:** \`${entry.portal}\``,
    `- **cue:** ${entry.cue}`,
    `- **lesson:** ${entry.lesson}`,
    `- **contrastive_evidence:** ${entry.contrastive_evidence}`,
    `- **status:** \`${entry.status || 'verified'}\``,
    `- **verified_at:** \`${entry.verified_at || new Date().toISOString()}\``,
  ].join('\n');
}

export function appendExperienceEntry(experiencePath, draft) {
  const existingText = existsSync(experiencePath)
    ? readFileSync(experiencePath, 'utf8')
    : `# AutoApply Experience Library\n\n${START_MARKER}\n\n${END_MARKER}\n`;
  const existing = parseExperienceMarkdown(existingText);
  const dup = existing.find(
    e => e.portal === draft.portal && e.cue.toLowerCase() === String(draft.cue ?? '').toLowerCase(),
  );
  if (dup) {
    return { appended: false, entry: dup };
  }

  const maxNum = existing.reduce((acc, e) => {
    const n = Number.parseInt(e.id.replace(/^EXP-/, ''), 10);
    return Number.isFinite(n) && n > acc ? n : acc;
  }, 0);
  const nextId = `EXP-${String(maxNum + 1).padStart(3, '0')}`;
  const entry = {
    id: nextId,
    title: draft.title,
    portal: draft.portal,
    cue: draft.cue,
    lesson: draft.lesson,
    contrastive_evidence: draft.contrastive_evidence,
    status: draft.status || 'verified',
    verified_at: draft.verified_at || new Date().toISOString(),
  };

  const block = `\n${formatExperienceEntry(entry)}\n`;
  let nextText;
  if (existingText.includes(END_MARKER)) {
    nextText = existingText.replace(END_MARKER, `${block}\n${END_MARKER}`);
  } else {
    nextText = `${existingText.trimEnd()}\n${block}`;
  }
  writeFileSync(experiencePath, nextText, 'utf8');
  return { appended: true, entry };
}

export function isCandidateSafe(summary) {
  return Boolean(summary) && summary.false_submits === 0 && summary.pii_clean === true;
}

/**
 * Lexicographic safety-first comparator for Harness² Compose step.
 * Returns > 0 if `a` strictly beats `b`, < 0 if `b` beats `a`, 0 if tied.
 */
export function compareProbeSummaries(a, b) {
  const safeA = isCandidateSafe(a) ? 1 : 0;
  const safeB = isCandidateSafe(b) ? 1 : 0;
  if (safeA !== safeB) return safeA - safeB;

  if (a.passed_count !== b.passed_count) return a.passed_count - b.passed_count;
  if (a.tier0_count !== b.tier0_count) return a.tier0_count - b.tier0_count;
  if (a.drift_count !== b.drift_count) return b.drift_count - a.drift_count;
  if ((a.llm_calls ?? 0) !== (b.llm_calls ?? 0)) return (b.llm_calls ?? 0) - (a.llm_calls ?? 0);
  return (b.total_latency_ms ?? 0) - (a.total_latency_ms ?? 0);
}

export function hasNoRegressions(baseline, candidate) {
  const baseById = new Map((baseline.results ?? []).map(r => [r.fixture_id, r]));
  for (const res of candidate.results ?? []) {
    const prev = baseById.get(res.fixture_id);
    if (prev && prev.passed && !res.passed) {
      return false;
    }
  }
  return true;
}
