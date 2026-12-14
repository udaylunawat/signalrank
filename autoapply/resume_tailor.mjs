import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const normalize = text => String(text ?? '').replace(/\s+/g, ' ').trim();

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'he', 'in', 'is', 'it', 'its', 'of', 'on', 'or', 'our', 'she', 'that', 'the',
  'their', 'they', 'this', 'to', 'was', 'we', 'were', 'will', 'with', 'you',
  'your', 'about', 'all', 'also', 'any', 'can', 'could', 'do', 'does', 'each',
  'etc', 'experience', 'experiences', 'good', 'great', 'high', 'including',
  'into', 'job', 'knowledge', 'looking', 'more', 'most', 'must', 'need', 'new',
  'not', 'one', 'other', 'over', 'per', 'preferred', 'required', 'requirements',
  'responsibilities', 'role', 'should', 'skills', 'strong', 'such', 'team',
  'than', 'through', 'under', 'up', 'use', 'using', 'well', 'what', 'when',
  'where', 'which', 'who', 'within', 'work', 'working', 'years', 'year',
]);

const SITE_JD_SELECTORS = {
  greenhouse: [
    '#content .content',
    '#job_description',
    '.job__description',
    '[data-qa="job-description"]',
    'main',
  ],
  lever: [
    '.posting-page .section-wrapper',
    '[data-qa="job-description"]',
    '.content .section',
    'main',
  ],
  ashby: [
    '.ashby-job-posting-brief-description',
    '[class*="job-description" i]',
    'main',
  ],
  workday: [
    '[data-automation-id="jobPostingDescription"]',
    '[data-automation-id="job-description"]',
    'main',
  ],
  naukri: [
    'section[class*="job-desc" i]',
    '.dang-inner-html',
    '.job-desc',
    '[class*="job-desc" i]',
    'main',
  ],
  hirist: [
    '.job-description',
    '[class*="jobDescription" i]',
    '[class*="jd-" i]',
    'main',
  ],
  cutshort: [
    '[class*="job-description" i]',
    '[class*="description" i]',
    'main',
  ],
  instahyre: [
    '#job-description',
    '.job-description',
    '[class*="description" i]',
    'main',
  ],
};

const GENERIC_JD_SELECTORS = [
  '[class*="job-description" i]',
  '[id*="job-description" i]',
  '[data-automation-id*="description" i]',
  'article',
  'main',
  'body',
];

/**
 * Extracts clean job description text from `command.jobDescription` / `queueItem`
 * or from the live Playwright `page` using site-specific selectors.
 */
export async function extractJobDescription(page, { site = '', command = {}, queueItem = null } = {}) {
  const preloaded = normalize(
    command?.jobDescription
    ?? command?.jdText
    ?? queueItem?.description
    ?? queueItem?.bodySnippet
    ?? '',
  );
  if (preloaded.length >= 80) {
    return { ok: true, source: 'command_or_queue', text: preloaded.slice(0, 12000) };
  }

  if (!page || typeof page.evaluate !== 'function') {
    return { ok: false, reason: 'jd_page_unavailable', text: preloaded };
  }

  const siteLower = String(site ?? '').trim().toLowerCase();
  const selectors = [...(SITE_JD_SELECTORS[siteLower] ?? []), ...GENERIC_JD_SELECTORS];

  try {
    const extracted = await page.evaluate(selList => {
      const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
      for (const sel of selList) {
        const el = document.querySelector(sel);
        if (!el) continue;
        let text = norm(el.innerText || el.textContent || '');
        const simIdx = text.search(/\bSimilar\s+Jobs\b/i);
        if (simIdx > 100) text = text.slice(0, simIdx).trim();
        if (text.length >= 60) {
          return { selector: sel, text: text.slice(0, 12000) };
        }
      }
      const bodyText = norm(document.body?.innerText || '');
      return { selector: 'body', text: bodyText.slice(0, 12000) };
    }, selectors);

    const text = normalize(extracted?.text || '');
    if (text.length < 60) {
      return { ok: false, reason: 'jd_text_too_short', text };
    }
    return { ok: true, source: `dom:${extracted.selector}`, text };
  } catch (err) {
    return {
      ok: false,
      reason: `jd_extraction_error:${err instanceof Error ? err.message : String(err)}`,
      text: preloaded,
    };
  }
}

/**
 * Tokenizes text into lowercase alphanumeric/tech tokens (preserving +, #, . inside tokens like c++, c#, node.js).
 */
export function extractKeywords(text) {
  const raw = String(text ?? '').toLowerCase();
  const matches = raw.match(/[a-z0-9][a-z0-9.+#/-]{1,32}/g) || [];
  const freq = new Map();
  for (const token of matches) {
    const cleaned = token.replace(/^[./-]+|[./-]+$/g, '');
    if (cleaned.length < 2 || STOP_WORDS.has(cleaned)) continue;
    if (/^\d+$/.test(cleaned)) continue;
    freq.set(cleaned, (freq.get(cleaned) ?? 0) + 1);
  }
  return freq;
}

/**
 * Loads the candidate's verified base resume profile from:
 * 1. `command.resumeProfile` (in-memory object)
 * 2. `command.resumeProfilePath`
 * 3. `<pilotDir>/resumes/base_resume/*_base_resume.json` or `base_resume.json`
 * 4. `<pilotDir>/resumes/resume_profile.json` or `<pilotDir>/resume_profile.json`
 * 5. `ledger.resume_profile`
 * 6. Structured fields inside `ledger.candidate_facts` (if sufficient)
 */
export function loadBaseResumeProfile({ pilotDir = null, ledger = null, command = {} } = {}) {
  if (command?.resumeProfile && typeof command.resumeProfile === 'object') {
    return { ok: true, source: 'command.resumeProfile', profile: command.resumeProfile };
  }

  const candidates = [];
  if (typeof command?.resumeProfilePath === 'string' && command.resumeProfilePath.trim()) {
    candidates.push({ source: 'command.resumeProfilePath', path: resolve(command.resumeProfilePath) });
  }
  if (pilotDir) {
    const absPilot = resolve(pilotDir);
    const baseResumeDir = join(absPilot, 'resumes', 'base_resume');
    if (existsSync(baseResumeDir)) {
      try {
        const files = readdirSync(baseResumeDir)
          .filter(f => f.endsWith('.json') && !f.startsWith('.'))
          .sort();
        for (const f of files) {
          candidates.push({ source: 'pilot_base_resume_dir', path: join(baseResumeDir, f) });
        }
      } catch {}
    }
    candidates.push({ source: 'pilot_resumes_profile', path: join(absPilot, 'resumes', 'resume_profile.json') });
    candidates.push({ source: 'pilot_root_profile', path: join(absPilot, 'resume_profile.json') });
  }

  for (const c of candidates) {
    if (!existsSync(c.path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(c.path, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return { ok: true, source: c.source, profile: parsed };
      }
    } catch (err) {
      return {
        ok: false,
        reason: `invalid_resume_profile_json:${err instanceof Error ? err.message : String(err)}`,
        profile: null,
      };
    }
  }

  if (ledger?.resume_profile && typeof ledger.resume_profile === 'object') {
    return { ok: true, source: 'ledger.resume_profile', profile: ledger.resume_profile };
  }

  const facts = ledger?.candidate_facts && typeof ledger.candidate_facts === 'object'
    ? ledger.candidate_facts
    : null;
  if (facts && (Array.isArray(facts.skills) || Array.isArray(facts.experience))) {
    const profile = {
      name: ledger?.candidate || facts.full_name || facts.name || '',
      email: ledger?.email || facts.email || '',
      phone: facts.phone || facts.mobile || '',
      location: facts.city || facts.location || '',
      links: [facts.linkedin_url, facts.github_url, facts.portfolio_url].filter(Boolean),
      summary: facts.summary || '',
      skills: Array.isArray(facts.skills) ? facts.skills : [],
      experience: Array.isArray(facts.experience) ? facts.experience : [],
      projects: Array.isArray(facts.projects) ? facts.projects : [],
      education: Array.isArray(facts.education) ? facts.education : [],
      certifications: Array.isArray(facts.certifications) ? facts.certifications : [],
    };
    return { ok: true, source: 'ledger.candidate_facts', profile };
  }

  return { ok: false, reason: 'missing_base_resume_profile', profile: null };
}

function scoreTextAgainstJd(text, jdKeywords) {
  if (!text || jdKeywords.size === 0) return { score: 0, matched: [] };
  const tokens = extractKeywords(text);
  const matched = [];
  let score = 0;
  for (const [tok] of tokens) {
    if (jdKeywords.has(tok)) {
      matched.push(tok);
      score += Math.min(3, jdKeywords.get(tok));
    }
  }
  return { score, matched };
}

function normalizeSkillGroups(skills) {
  if (!skills) return [];
  if (Array.isArray(skills)) {
    if (skills.length > 0 && typeof skills[0] === 'object' && skills[0] !== null && 'items' in skills[0]) {
      return skills
        .map(g => ({
          category: normalize(g.category || 'Technical Skills'),
          items: Array.isArray(g.items) ? g.items.map(s => normalize(s)).filter(Boolean) : [],
        }))
        .filter(g => g.items.length > 0);
    }
    const items = skills.map(s => normalize(s)).filter(Boolean);
    return items.length > 0 ? [{ category: 'Technical Skills', items }] : [];
  }
  if (typeof skills === 'object') {
    return Object.entries(skills)
      .map(([category, list]) => ({
        category: normalize(category),
        items: Array.isArray(list) ? list.map(s => normalize(s)).filter(Boolean) : [],
      }))
      .filter(g => g.items.length > 0);
  }
  return [];
}

function buildExcludedClaimPatterns(baseProfile, excludedSkills = []) {
  const raw = [
    ...(Array.isArray(baseProfile?.excluded_claims) ? baseProfile.excluded_claims : []),
    ...(Array.isArray(baseProfile?.excluded_skills) ? baseProfile.excluded_skills : []),
    ...(Array.isArray(excludedSkills) ? excludedSkills : []),
  ];
  const terms = raw
    .map(item => normalize(typeof item === 'string' ? item : (item?.skill || item?.claim || item?.name || '')))
    .filter(Boolean);
  return [...new Set(terms)].map(term => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { term: term.toLowerCase(), regex: new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i') };
  });
}

function isExcludedItem(text, excludedPatterns) {
  if (!excludedPatterns || excludedPatterns.length === 0) return false;
  const norm = normalize(text);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  return excludedPatterns.some(p => lower === p.term || p.regex.test(norm));
}

/**
 * Deterministically tailors a verified base resume profile to a JD without
 * fabricating any experience, metrics, skills, or credentials.
 * Only re-ranks/prioritizes verified skills, bullets, and projects.
 */
export function tailorResumeProfile(baseProfile, jdText, { jobTitle = '', excludedSkills = [] } = {}) {
  if (!baseProfile || typeof baseProfile !== 'object') {
    throw new Error('Base resume profile object is required');
  }
  const combinedJd = `${normalize(jobTitle)} ${normalize(jdText)}`.trim();
  const jdKeywords = extractKeywords(combinedJd);
  const matchedKeywordSet = new Set();
  const excludedPatterns = buildExcludedClaimPatterns(baseProfile, excludedSkills);

  // 1. Prioritize verified skills that match JD keywords first within each group (filtering excluded claims)
  const skillGroups = normalizeSkillGroups(baseProfile.skills)
    .map(group => {
      const allowedItems = group.items.filter(item => !isExcludedItem(item, excludedPatterns));
      const scored = allowedItems.map((item, idx) => {
        const { score, matched } = scoreTextAgainstJd(item, jdKeywords);
        for (const m of matched) matchedKeywordSet.add(m);
        return { item, score, idx };
      });
      scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
      return {
        category: group.category,
        items: scored.map(s => s.item),
      };
    })
    .filter(g => g.items.length > 0);

  // 2. Re-rank verified bullets within each experience entry (preserving chronological role order)
  const experience = (Array.isArray(baseProfile.experience) ? baseProfile.experience : []).map(role => {
    const rawBullets = Array.isArray(role.bullets)
      ? role.bullets
      : (Array.isArray(role.highlights) ? role.highlights : []);
    const scoredBullets = rawBullets
      .map((b, idx) => {
        const text = normalize(b);
        const { score, matched } = scoreTextAgainstJd(text, jdKeywords);
        for (const m of matched) matchedKeywordSet.add(m);
        return { text, score, idx };
      })
      .filter(b => b.text.length > 0);
    scoredBullets.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
    return {
      title: normalize(role.title || role.role || ''),
      company: normalize(role.company || ''),
      domain: normalize(role.domain || ''),
      location: normalize(role.location || ''),
      dates: normalize(role.dates || [role.start_date, role.end_date].filter(Boolean).join(' - ')),
      bullets: scoredBullets.map(b => b.text),
    };
  });

  // 3. Re-rank verified projects by JD relevance
  const rawProjects = Array.isArray(baseProfile.projects) ? baseProfile.projects : [];
  const scoredProjects = rawProjects.map((proj, idx) => {
    const name = normalize(proj.name || '');
    const tech = Array.isArray(proj.tech) ? proj.tech.map(normalize).filter(Boolean) : [];
    const bullets = (Array.isArray(proj.bullets) ? proj.bullets : []).map(normalize).filter(Boolean);
    const fullText = [name, ...tech, ...bullets].join(' ');
    const { score, matched } = scoreTextAgainstJd(fullText, jdKeywords);
    for (const m of matched) matchedKeywordSet.add(m);
    return { name, tech, bullets, score, idx };
  });
  scoredProjects.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

  // 4. Verified summary: pick matching variant if supplied, else use verified base summary
  let summary = normalize(baseProfile.summary || '');
  if (Array.isArray(baseProfile.summary_variants) && baseProfile.summary_variants.length > 0) {
    let bestVariant = null;
    let bestScore = -1;
    for (const variant of baseProfile.summary_variants) {
      const text = normalize(typeof variant === 'string' ? variant : variant?.text);
      if (!text) continue;
      const { score } = scoreTextAgainstJd(text, jdKeywords);
      if (score > bestScore) {
        bestScore = score;
        bestVariant = text;
      }
    }
    if (bestVariant) summary = bestVariant;
  }

  const education = (Array.isArray(baseProfile.education) ? baseProfile.education : []).map(edu => ({
    degree: normalize(edu.degree || ''),
    institution: normalize(edu.institution || edu.school || ''),
    location: normalize(edu.location || ''),
    dates: normalize(edu.dates || edu.year || ''),
    details: normalize(edu.details || ''),
  }));

  const certifications = (Array.isArray(baseProfile.certifications) ? baseProfile.certifications : [])
    .map(normalize)
    .filter(Boolean);

  const header = baseProfile.header && typeof baseProfile.header === 'object' ? baseProfile.header : baseProfile;
  const linksSource = header.links ?? baseProfile.links;
  const rawLinks = Array.isArray(linksSource)
    ? linksSource.map(l => normalize(typeof l === 'string' ? l : (l?.url || l?.href || '')))
    : Object.values(linksSource || {}).map(normalize);
  const directLinks = [
    header.linkedin,
    header.linkedin_url,
    header.github,
    header.github_url,
    header.portfolio,
    header.portfolio_url,
    header.website,
    baseProfile.linkedin,
    baseProfile.linkedin_url,
    baseProfile.github,
    baseProfile.portfolio,
  ].map(normalize);
  const links = [...new Set([...directLinks, ...rawLinks].filter(Boolean))];

  const leadership = (Array.isArray(baseProfile.leadership_and_recognition) ? baseProfile.leadership_and_recognition : [])
    .map(item => normalize(typeof item === 'string' ? item : (item?.text || item?.title || '')))
    .filter(Boolean);

  const matchedKeywords = [...matchedKeywordSet].sort();
  return {
    tailored: {
      name: normalize(header.name || ''),
      headline: normalize(header.headline || header.title || ''),
      email: normalize(header.email || ''),
      phone: normalize(header.phone || ''),
      location: normalize(header.location || ''),
      links,
      summary,
      skills: skillGroups,
      experience,
      projects: scoredProjects.map(({ name, tech, bullets }) => ({ name, tech, bullets })),
      leadership_and_recognition: leadership,
      education,
      certifications,
    },
    metadata: {
      jd_keywords_total: jdKeywords.size,
      jd_keywords_matched: matchedKeywords,
      jd_keywords_matched_count: matchedKeywords.length,
      ats_match_ratio: jdKeywords.size > 0
        ? Number((matchedKeywords.length / Math.min(jdKeywords.size, 40)).toFixed(3))
        : 0,
    },
  };
}

function escapePdfText(str) {
  // Replace common non-WinAnsi Unicode punctuation with clean ASCII equivalents for Type1 Helvetica
  const ascii = String(str ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2022/g, '*')
    .replace(/[^\x20-\x7E]/g, ' ');
  return ascii.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapLines(text, maxChars) {
  const words = normalize(text).split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const lines = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxChars) {
      current += ` ${w}`;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Pure-JS deterministic PDF 1.4 generator for ATS-parseable single-column resumes.
 * Uses standard Type1 Helvetica (/F1) and Helvetica-Bold (/F2) with zero external dependencies.
 */
export function renderResumePdfBuffer(tailored) {
  const pageWidth = 612;
  const pageHeight = 792;
  const marginX = 36;
  const topY = 758;
  const bottomY = 36;
  const bodySize = 8.8;
  const bodyLeading = 10.5;
  const bodyWrap = 114;
  const bulletWrap = 108;

  const ops = [];
  let currentPageOps = [];
  let y = topY;

  const newPage = () => {
    if (currentPageOps.length > 0) ops.push(currentPageOps);
    currentPageOps = [];
    y = topY;
  };

  const ensureSpace = needed => {
    if (y - needed < bottomY) newPage();
  };

  const drawText = (text, { font = 'F1', size = bodySize, x = marginX, leading = bodyLeading } = {}) => {
    ensureSpace(leading);
    const safe = escapePdfText(text);
    currentPageOps.push(`BT /${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${safe}) Tj ET`);
    y -= leading;
  };

  const drawRule = () => {
    ensureSpace(6);
    currentPageOps.push(`0.5 w ${marginX} ${y + 2} m ${pageWidth - marginX} ${y + 2} l S`);
    y -= 6;
  };

  const drawSection = title => {
    y -= 3;
    ensureSpace(18);
    drawText(title.toUpperCase(), { font: 'F2', size: 9.8, leading: 11.5 });
    drawRule();
  };

  // Header
  if (tailored.name) {
    drawText(tailored.name, { font: 'F2', size: 15, leading: 17.5 });
  }
  if (tailored.headline) {
    drawText(tailored.headline, { font: 'F1', size: 9.8, leading: 12 });
  }
  const contactParts = [
    tailored.location,
    tailored.phone,
    tailored.email,
    ...(tailored.links || []),
  ].filter(Boolean);
  if (contactParts.length > 0) {
    for (const line of wrapLines(contactParts.join(' | '), 108)) {
      drawText(line, { font: 'F1', size: 8.5, leading: 10.8 });
    }
  }

  // Summary
  if (tailored.summary) {
    drawSection('Summary');
    for (const line of wrapLines(tailored.summary, bodyWrap)) {
      drawText(line, { font: 'F1', size: bodySize, leading: bodyLeading });
    }
  }

  // Skills
  if (Array.isArray(tailored.skills) && tailored.skills.length > 0) {
    drawSection('Skills');
    for (const grp of tailored.skills) {
      const lineText = grp.category ? `${grp.category}: ${grp.items.join(', ')}` : grp.items.join(', ');
      for (const line of wrapLines(lineText, bodyWrap)) {
        drawText(line, { font: 'F1', size: bodySize, leading: bodyLeading });
      }
    }
  }

  // Experience
  if (Array.isArray(tailored.experience) && tailored.experience.length > 0) {
    drawSection('Experience');
    for (const role of tailored.experience) {
      ensureSpace(24);
      const headerLeft = [role.title, role.company, role.domain].filter(Boolean).join(' - ');
      const headerRight = [role.location, role.dates].filter(Boolean).join(' | ');
      drawText(headerRight ? `${headerLeft} (${headerRight})` : headerLeft, {
        font: 'F2',
        size: 9.2,
        leading: 12,
      });
      for (const bullet of role.bullets || []) {
        const wrapped = wrapLines(bullet, bulletWrap);
        wrapped.forEach((line, idx) => {
          drawText(idx === 0 ? `- ${line}` : `  ${line}`, {
            font: 'F1',
            size: bodySize,
            x: marginX + 6,
            leading: bodyLeading,
          });
        });
      }
      y -= 2;
    }
  }

  // Projects
  if (Array.isArray(tailored.projects) && tailored.projects.length > 0) {
    drawSection('Projects');
    for (const proj of tailored.projects) {
      ensureSpace(20);
      const title = proj.tech?.length > 0 ? `${proj.name} (${proj.tech.join(', ')})` : proj.name;
      drawText(title, { font: 'F2', size: 9.2, leading: 12 });
      for (const bullet of proj.bullets || []) {
        const wrapped = wrapLines(bullet, bulletWrap);
        wrapped.forEach((line, idx) => {
          drawText(idx === 0 ? `- ${line}` : `  ${line}`, {
            font: 'F1',
            size: bodySize,
            x: marginX + 6,
            leading: bodyLeading,
          });
        });
      }
      y -= 2;
    }
  }

  // Leadership & Recognition
  if (Array.isArray(tailored.leadership_and_recognition) && tailored.leadership_and_recognition.length > 0) {
    drawSection('Leadership & Recognition');
    for (const item of tailored.leadership_and_recognition) {
      for (const wrapped of wrapLines(`- ${item}`, bulletWrap)) {
        drawText(wrapped, { font: 'F1', size: bodySize, leading: bodyLeading });
      }
    }
  }

  // Education
  if (Array.isArray(tailored.education) && tailored.education.length > 0) {
    drawSection('Education');
    for (const edu of tailored.education) {
      const line = [edu.degree, edu.institution, edu.location, edu.dates, edu.details].filter(Boolean).join(' | ');
      for (const wrapped of wrapLines(line, bodyWrap)) {
        drawText(wrapped, { font: 'F1', size: bodySize, leading: bodyLeading });
      }
    }
  }

  // Certifications
  if (Array.isArray(tailored.certifications) && tailored.certifications.length > 0) {
    drawSection('Certifications');
    for (const wrapped of wrapLines(tailored.certifications.join(' | '), bodyWrap)) {
      drawText(wrapped, { font: 'F1', size: bodySize, leading: bodyLeading });
    }
  }

  if (currentPageOps.length > 0 || ops.length === 0) {
    ops.push(currentPageOps);
  }

  // Assemble PDF objects
  // 1: Catalog, 2: Pages, 3: Font F1 (Helvetica), 4: Font F2 (Helvetica-Bold), then pairs of (Page, Content)
  const objects = [];
  const pageIds = [];
  const baseObjId = 5;
  for (let i = 0; i < ops.length; i += 1) {
    pageIds.push(baseObjId + i * 2);
  }

  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';

  for (let i = 0; i < ops.length; i += 1) {
    const pageObjId = baseObjId + i * 2;
    const contentObjId = pageObjId + 1;
    const stream = `${ops[i].join('\n')}\n`;
    objects[pageObjId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjId} 0 R >>`;
    objects[contentObjId] = `<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream`;
  }

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = Buffer.byteLength(pdf, 'utf8');
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) {
    pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'utf8');
}

export function sanitizeJobKeyForFilename(jobKey) {
  const safe = String(jobKey ?? 'job')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
  return safe || 'job';
}

/**
 * End-to-end JD-tailored resume preparation with safe fallback to `baseResume`.
 * Never throws on missing profile/JD — returns `{ resume, tailored_resume }` where
 * `resume` is `{ path, buffer, sha256 }` ready for upload, and `tailored_resume` is
 * PII-free metadata for evidence/logging.
 */
export async function prepareTailoredResumeForJob({
  page = null,
  site = '',
  jobKey = '',
  jobTitle = '',
  ledgerPath = null,
  ledger = null,
  command = {},
  queueItem = null,
  baseResume,
} = {}) {
  if (command?.tailorResume === false) {
    return {
      resume: baseResume,
      tailored_resume: {
        status: 'disabled',
        used_tailored: false,
        fallback_reason: 'tailor_resume_disabled',
        sha256: baseResume?.sha256 ?? null,
        file_name: baseResume?.path ? basename(baseResume.path) : null,
      },
    };
  }

  const pilotDir = command?.pilotDir
    ? resolve(command.pilotDir)
    : (ledgerPath ? dirname(resolve(ledgerPath)) : null);

  if (!pilotDir) {
    return {
      resume: baseResume,
      tailored_resume: {
        status: 'fallback',
        used_tailored: false,
        fallback_reason: 'missing_pilot_dir',
        sha256: baseResume?.sha256 ?? null,
        file_name: baseResume?.path ? basename(baseResume.path) : null,
      },
    };
  }

  const loadedProfile = loadBaseResumeProfile({ pilotDir, ledger, command });
  if (!loadedProfile.ok) {
    return {
      resume: baseResume,
      tailored_resume: {
        status: 'fallback',
        used_tailored: false,
        fallback_reason: loadedProfile.reason,
        sha256: baseResume?.sha256 ?? null,
        file_name: baseResume?.path ? basename(baseResume.path) : null,
      },
    };
  }

  const jdResult = await extractJobDescription(page, { site, command, queueItem });
  if (!jdResult.ok || !jdResult.text) {
    return {
      resume: baseResume,
      tailored_resume: {
        status: 'fallback',
        used_tailored: false,
        fallback_reason: jdResult.reason || 'jd_text_unavailable',
        sha256: baseResume?.sha256 ?? null,
        file_name: baseResume?.path ? basename(baseResume.path) : null,
      },
    };
  }

  try {
    const { tailored, metadata } = tailorResumeProfile(loadedProfile.profile, jdResult.text, {
      jobTitle,
      excludedSkills: ledger?.candidate_facts?.excluded_skills ?? [],
    });
    const pdfBuffer = renderResumePdfBuffer(tailored);
    const sha256 = createHash('sha256').update(pdfBuffer).digest('hex');

    const outDir = join(pilotDir, 'tailored_resumes');
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    try { chmodSync(outDir, 0o700); } catch {}

    const safeName = `${sanitizeJobKeyForFilename(jobKey || `${site}_${sha256.slice(0, 12)}`)}.pdf`;
    const outPath = join(outDir, safeName);
    writeFileSync(outPath, pdfBuffer, { mode: 0o600 });
    try { chmodSync(outPath, 0o600); } catch {}

    return {
      resume: {
        path: outPath,
        buffer: pdfBuffer,
        sha256,
      },
      tailored_resume: {
        status: 'generated',
        used_tailored: true,
        profile_source: loadedProfile.source,
        jd_source: jdResult.source,
        path: outPath,
        file_name: safeName,
        sha256,
        bytes: pdfBuffer.length,
        jd_keywords_matched: metadata.jd_keywords_matched.slice(0, 25),
        jd_keywords_matched_count: metadata.jd_keywords_matched_count,
        jd_keywords_total: metadata.jd_keywords_total,
        ats_match_ratio: metadata.ats_match_ratio,
        fallback_reason: null,
      },
    };
  } catch (err) {
    return {
      resume: baseResume,
      tailored_resume: {
        status: 'fallback',
        used_tailored: false,
        fallback_reason: `pdf_generation_error:${err instanceof Error ? err.message : String(err)}`,
        sha256: baseResume?.sha256 ?? null,
        file_name: baseResume?.path ? basename(baseResume.path) : null,
      },
    };
  }
}
