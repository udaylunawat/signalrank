import { basename } from 'node:path';
import {
  computeRemainingNoticeDaysFromLwd, findSavedFormAnswer, hasPastInterviewDate,
  parseExactPostedTimestamp, resolveExtendedDeterministicFact, resolveExtendedOptionSelection,
} from '../form_answers.mjs';
import { classifyObservedPage } from '../naukri.mjs';
import {
  canonicalJob, claimPilotAttempt, hashProfileIdentity, isHostAllowedForSite,
  recordOpenRouterMappingHit, recordSavedFormAnswerUse, recordSharedProfileResumeUpload,
  updatePilotAttempt, upsertOpenRouterMapping, upsertSavedFormAnswer,
} from '../pilot_guard.mjs';
import { computeFactKeysHash } from '../openrouter_cache.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  getCachedIdentity,
  getPortalIdentitySessionEntry,
  invalidateCachedIdentity,
  invalidatePortalIdentityInSession,
  isPortalIdentityVerifiedInSession,
  markPortalIdentityVerifiedInSession,
  normalize,
  pauseForHumanGate,
  resolveControlWithLadder,
  reviewedResume,
  setCachedIdentity,
  shouldReuseSharedProfileResume,
  validatePilotRun,
  verifyExpectedHeading,
  verifyPortalProfileIdentity,
  writeAdapterEvidence,
} from './_shared.mjs';

function normalizeCandidateDestUrl(rawUrl, baseUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return null;
  try {
    const resolved = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

async function inspectJob(page, job, expectedTitle) {
  if (canonicalJob('naukri', page.url()).key !== job.key) {
    throw Error('Naukri posting identity changed');
  }
  await verifyExpectedHeading(page, expectedTitle);
  const snapshot = await page.evaluate(() => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const headings = [...document.querySelectorAll('h1,h2,h3')].filter(visible).map(el => norm(el.innerText)).filter(Boolean);
    const buttons = [
      ...[...document.querySelectorAll('button,[role="button"]')].filter(visible).map(el => norm(el.innerText)),
      ...[...document.querySelectorAll('a')].filter(visible).map(el => norm(el.innerText)).filter(t => /^apply(?:\s+on\s+company\s+site)?$/i.test(t)),
    ].filter(Boolean);
    const inputs = [...document.querySelectorAll('input')].map(el => ({ type: el.type || 'text' }));

    // Inspect Apply controls for href / data-url / onclick / formaction redirect clues
    const applyEls = [...document.querySelectorAll('#apply-button, button, [role="button"], a')]
      .filter(visible)
      .filter(el => /^apply(?:\s+on\s+company\s+site)?$/i.test(norm(el.innerText)));
    let applyHref = null;
    let dataUrl = null;
    let onclickUrl = null;
    let externalRedirect = false;

    const extractUrlFromHandler = str => {
      const m = /https?:\/\/[^\s'"`<>)]+/i.exec(String(str ?? ''));
      return m ? m[0] : null;
    };

    for (const el of applyEls) {
      const linkEl = el.tagName === 'A' ? el : (el.closest('a[href]') || el.querySelector('a[href]'));
      const rawHref = linkEl?.getAttribute('href') || el.getAttribute('href') || el.getAttribute('formaction') || '';
      if (!applyHref && rawHref.trim()) applyHref = rawHref.trim();

      const rawData =
        el.getAttribute('data-url') ||
        el.getAttribute('data-href') ||
        el.getAttribute('data-apply-url') ||
        el.getAttribute('data-redirect-url') ||
        linkEl?.getAttribute('data-url') ||
        linkEl?.getAttribute('data-href') ||
        '';
      if (!dataUrl && rawData.trim()) dataUrl = rawData.trim();

      const rawOnclick = el.getAttribute('onclick') || linkEl?.getAttribute('onclick') || '';
      if (!onclickUrl && rawOnclick) {
        const found = extractUrlFromHandler(rawOnclick);
        if (found) onclickUrl = found;
      }

      if (el.getAttribute('data-external') === 'true' || el.getAttribute('data-apply-type') === 'external') {
        externalRedirect = true;
      }
    }

    // Inspect embedded JSON-LD / inline scripts for redirect clues and exact publication timestamp
    let scriptRedirectUrl = null;
    let postedAtRaw = null;
    const timeEl = document.querySelector('time[datetime]');
    if (timeEl?.getAttribute('datetime')?.trim()) {
      postedAtRaw = timeEl.getAttribute('datetime').trim();
    }
    if (!postedAtRaw) {
      const tsEl = document.querySelector('[data-created-date], [data-posted-at], [data-published-at]');
      const tsVal = tsEl?.getAttribute('data-created-date') || tsEl?.getAttribute('data-posted-at') || tsEl?.getAttribute('data-published-at');
      if (tsVal && tsVal.trim()) postedAtRaw = tsVal.trim();
    }

    for (const script of document.querySelectorAll('script')) {
      const content = script.textContent || '';
      if (!content) continue;
      if (script.type === 'application/ld+json') {
        try {
          const parsed = JSON.parse(content);
          const items = Array.isArray(parsed) ? parsed : [parsed];
          for (const item of items) {
            if (!postedAtRaw && typeof item?.datePosted === 'string' && item.datePosted.trim()) {
              postedAtRaw = item.datePosted.trim();
            }
          }
        } catch {
          // ignore malformed ld+json
        }
      }
      if (!scriptRedirectUrl) {
        const redirMatch = /"(?:applyRedirectUrl|companySiteUrl|externalApplyUrl|redirectUrl)"\s*:\s*"(https?:\/\/[^"]+)"/i.exec(content);
        if (redirMatch) scriptRedirectUrl = redirMatch[1];
      }
      if (!externalRedirect && /"(?:isExternal|isCompanySite)"\s*:\s*true/i.test(content)) {
        externalRedirect = true;
      }
      if (!postedAtRaw) {
        const createdMatch = /"(?:createdDate|created_date|datePosted)"\s*:\s*(?:"([^"]+)"|(\d{10,13}))/i.exec(content);
        if (createdMatch) {
          postedAtRaw = createdMatch[1] || Number(createdMatch[2]);
        }
      }
    }

    return {
      headings,
      buttons,
      inputs,
      applyHref,
      dataUrl,
      onclickUrl,
      scriptRedirectUrl,
      externalRedirect,
      postedAtRaw,
    };
  });

  const baseUrl = page.url();
  const candidateDestinations = [
    snapshot.applyHref,
    snapshot.dataUrl,
    snapshot.onclickUrl,
    snapshot.scriptRedirectUrl,
  ]
    .map(raw => normalizeCandidateDestUrl(raw, baseUrl))
    .filter(Boolean);

  let disallowedDest = null;
  for (const destUrl of candidateDestinations) {
    const verdict = isHostAllowedForSite(destUrl, 'naukri', { directOnly: true });
    if (!verdict.allowed) {
      disallowedDest = { url: destUrl, host: verdict.host, reason: verdict.reason };
      break;
    }
  }

  const classification = classifyObservedPage({
    headings: snapshot.headings,
    buttons: snapshot.buttons,
    inputs: snapshot.inputs,
    applyHref: disallowedDest?.url ?? snapshot.applyHref,
    redirectUrl: snapshot.dataUrl || snapshot.onclickUrl || snapshot.scriptRedirectUrl,
    externalRedirect: snapshot.externalRedirect || Boolean(disallowedDest),
  });
  if (disallowedDest && classification.status === 'employer_redirect_entry') {
    classification.external_destination_host = disallowedDest.host;
    classification.redirect_url = disallowedDest.url;
  }
  if (['authentication_required', 'authentication_entry_observed'].includes(classification.status)) {
    throw Error('Naukri login or setup is required');
  }
  if (classification.status === 'already_applied_observed') {
    throw Error('Naukri posting is already applied');
  }
  if (classification.status === 'closed') {
    throw Error('Naukri posting is closed or unavailable');
  }
  if (!['native_apply_entry', 'employer_redirect_entry'].includes(classification.status)) {
    throw Error(`Unqualified Naukri entry state: ${classification.status}`);
  }
  return { classification, postedAtRaw: snapshot.postedAtRaw ?? null };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const GENERIC_QA_SKILLS = new Set([
  'automation', 'qa', 'quality assurance', 'testing', 'test', 'sdet',
  'software testing', 'automation testing', 'qa testing', 'manual testing',
]);
const GENERIC_PHRASE_MODIFIERS = new Set([
  'automation', 'qa', 'quality', 'assurance', 'testing', 'test', 'sdet',
  'software', 'manual', 'engineer', 'engineering', 'role', 'roles', 'field',
  'domain', 'it', 'and', 'or', 'of', 'the', 'a', 'an', 'in', 'with', 'on',
  'years', 'year', 'yrs', 'yr', 'months', 'month', 'total', 'overall',
  'relevant', 'work', 'professional', 'experience', 'exp', 'this',
]);

function extractSkillPhrase(q) {
  const cleaned = String(q ?? '').replace(/["'“”‘’]/g, '');
  const m = cleaned.match(
    /\b(?:years?\s*(?:of\s*)?(?:relevant\s*)?experience\s*(?:do\s*you\s*have\s*)?(?:in|with|on)|(?:how\s+much\s+)?experience\s*(?:do\s*you\s*have\s*)?(?:in|with|on)|years?\s+(?:in|with|on))\s+([a-z0-9.,+#/\s-]{2,60})[?.,]?/i,
  );
  return m ? m[1].trim() : null;
}

function isPurelyGenericQaPhrase(phrase) {
  const tokens = String(phrase ?? '')
    .toLowerCase()
    .split(/[^a-z0-9.+#-]+/)
    .filter(Boolean);
  return tokens.length > 0 && tokens.every(t => GENERIC_PHRASE_MODIFIERS.has(t));
}

export function matchSkillYears(questionText, facts = {}) {
  const q = normalize(questionText).toLowerCase();
  if (!q || !facts.skill_experience_years) return null;
  const extracted = extractSkillPhrase(q);
  const phrase = extracted ?? q;
  const entries = Object.entries(facts.skill_experience_years)
    .filter(([, years]) => years != null && String(years).trim() !== '');
  const specificSkills = entries
    .filter(([k]) => !GENERIC_QA_SKILLS.has(k.toLowerCase().trim()))
    .sort((a, b) => b[0].length - a[0].length);
  const genericSkills = entries
    .filter(([k]) => GENERIC_QA_SKILLS.has(k.toLowerCase().trim()))
    .sort((a, b) => b[0].length - a[0].length);

  for (const [skill, years] of specificSkills) {
    if (new RegExp(`(?<![a-z0-9])${escapeRegex(skill)}(?![a-z0-9])`, 'i').test(phrase)) {
      return { skill, years: String(years) };
    }
  }
  if (extracted && !isPurelyGenericQaPhrase(extracted)) {
    return null;
  }
  for (const [skill, years] of genericSkills) {
    if (new RegExp(`(?<![a-z0-9])${escapeRegex(skill)}(?![a-z0-9])`, 'i').test(phrase)) {
      return { skill, years: String(years) };
    }
  }
  return null;
}

export async function resolveDeterministicFact(questionText, facts = {}) {
  const q = normalize(questionText).toLowerCase();
  if (!q) return null;
  const extended = resolveExtendedDeterministicFact(questionText, facts);
  if (extended != null) return extended;
  if (/\b(?:salary|ctc|compensation|package)\b.*\bnegotiable\b|\bnegotiable\b.*\b(?:salary|ctc|compensation|package)\b/i.test(q) && facts.ctc_negotiable) {
    return String(facts.ctc_negotiable);
  }
  if ((/\b(?:current|present|existing)\s+(?:\w+\s+){0,2}(?:ctc|salary|compensation|package)\b/i.test(q) || /\bcctc\b/i.test(q)) && facts.current_ctc_lpa != null) {
    return String(facts.current_ctc_lpa);
  }
  if ((/\b(?:expected|desired)\s+(?:\w+\s+){0,2}(?:ctc|salary|compensation|package)\b/i.test(q) || /\bectc\b/i.test(q)) && facts.expected_ctc_lpa != null) {
    return String(facts.expected_ctc_lpa);
  }
  if (/\bnotice\s*period\b|\bhow\s*soon\s*can\s*you\s*join\b|\bserving\s*notice\b/i.test(q)) {
    if (/\bnegotiable|buyout|buy\s*out|early\b/i.test(q) && facts.notice_negotiable) {
      return String(facts.notice_negotiable);
    }
    if (/\bdays\b/i.test(q) && facts.notice_days != null) return String(facts.notice_days);
    if (facts.notice_period_label) return String(facts.notice_period_label);
    if (facts.notice_days != null) return String(facts.notice_days);
  }
  if (/\b(?:relocat(?:e|ion|ing)?|open to relocate|willing to relocate)\b/i.test(q) && facts.willing_to_relocate) {
    if (/\b(?:which|cit(?:y|ies)|locations?)\b/i.test(q) && Array.isArray(facts.relocation_cities) && facts.relocation_cities.length) {
      return facts.relocation_cities.join(', ');
    }
    return String(facts.willing_to_relocate);
  }
  const skillHit = matchSkillYears(q, facts);
  if (skillHit && /\byears?|exp/i.test(q)) {
    return skillHit.years;
  }
  const extractedSkill = extractSkillPhrase(q);
  if (extractedSkill && !isPurelyGenericQaPhrase(extractedSkill)) {
    return null;
  }
  const expYears = facts.experience_years ?? facts.total_experience_years;
  if (/\b(?:total|overall|years?\s*of)\s*(?:years?\s*of\s*)?(?:professional\s*|work\s*|relevant\s*|it\s*)?experience\b/i.test(q) && expYears != null) {
    return String(expYears);
  }
  if (/\b(?:current\s*(?:city|location)|where\s*are\s*you\s*(?:located|based))\b/i.test(q) && facts.city) {
    return String(facts.city);
  }
  return null;
}

const CITY_ALIASES = {
  bengaluru: ['bengaluru', 'bangalore'],
  bangalore: ['bengaluru', 'bangalore'],
  gurugram: ['gurugram', 'gurgaon'],
  gurgaon: ['gurugram', 'gurgaon'],
};

function expandCityVariants(city) {
  const low = normalize(city).toLowerCase();
  return CITY_ALIASES[low] || [low];
}

const NON_CITY_PREPOSITION_TARGETS = new Set([
  'relocate', 'relocating', 'relocation', 'work', 'working', 'join', 'joining',
  'shift', 'move', 'moving', 'this', 'that', 'the', 'a', 'an', 'our', 'your',
  'any', 'other', 'another', 'office', 'hybrid', 'onsite', 'remote', 'company',
  'role', 'position', 'job', 'location', 'locations', 'city', 'cities',
]);

function mentionsUnlistedCity(q, allowedCities) {
  const matches = [...q.matchAll(/\b(?:in|to|at|for)\s+([a-z]{3,})\b/gi)];
  if (matches.length === 0) return false;
  const cityCandidates = matches
    .map(m => m[1].toLowerCase())
    .filter(w => !NON_CITY_PREPOSITION_TARGETS.has(w));
  if (cityCandidates.length === 0) return false;
  return !allowedCities.some(city => new RegExp(`(?<![a-z])${escapeRegex(city)}(?![a-z])`, 'i').test(q));
}

function matchOptionByLabel(options, wanted) {
  const wantedLow = normalize(wanted).toLowerCase();
  if (!wantedLow) return null;
  const exact = options.find(o => normalize(o.label).toLowerCase() === wantedLow);
  if (exact) return exact;
  const wordRe = new RegExp(`(?<![a-z0-9])${escapeRegex(wantedLow)}(?![a-z0-9])`, 'i');
  return options.find(o => wordRe.test(normalize(o.label))) || null;
}

function matchYearsToBucket(numYears, normalizedOptions) {
  const num = Number(numYears);
  if (!Number.isFinite(num) || num < 0 || !Array.isArray(normalizedOptions) || normalizedOptions.length === 0) {
    return null;
  }
  const parsedBuckets = normalizedOptions.map(label => {
    const low = label.toLowerCase();
    if (/no experience|not much|none|fresher/i.test(low)) return { label, min: 0, max: 0.49 };
    const lt = /^(?:<|less than|below|under)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(low);
    if (lt) return { label, min: 0, max: Number(lt[1]) - 0.01 };
    const upto = /^(?:<=|up\s*to|upto|max(?:imum)?)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(low);
    if (upto) return { label, min: 0, max: Number(upto[1]) };
    const gtStrict = /^(?:>|more than|above|over)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(low);
    if (gtStrict) return { label, min: Number(gtStrict[1]) + 0.01, max: Infinity };
    const gtPlus = /^(?:>=|at\s*least|minimum)?\s*(\d+(?:\.\d+)?)\s*\+\s*(?:years?|yrs?)\b/i.exec(low);
    if (gtPlus) return { label, min: Number(gtPlus[1]), max: Infinity };
    const rng = /(\d+(?:\.\d+)?)\s*(?:-|–|—|\bto\b)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(low);
    if (rng) return { label, min: Number(rng[1]), max: Number(rng[2]) };
    return null;
  }).filter(Boolean);

  const exact = parsedBuckets.filter(b => num >= b.min && num <= b.max);
  if (exact.length > 0) {
    exact.sort((a, b) => b.min - a.min);
    return exact[0].label;
  }
  return null;
}

export function matchCtcToBucket(ctcLpa, normalizedOptions) {
  const num = Number(ctcLpa);
  if (!Number.isFinite(num) || num <= 0 || !Array.isArray(normalizedOptions) || normalizedOptions.length === 0) {
    return null;
  }
  const unitRe = /(?:lpa|lakhs?|lacs?|l(?:\s*\/\s*yr)?\b|₹|inr)/i;
  const parsedBuckets = normalizedOptions.map(label => {
    const low = label.toLowerCase();
    if (!unitRe.test(low)) return null;
    const rng = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:lpa|lakhs?|lacs?|l\b)?\s*(?:-|–|—|\bto\b)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:lpa|lakhs?|lacs?|l\b)/i.exec(low);
    if (rng) {
      const lo = Number(rng[1]);
      const hi = Number(rng[2]);
      if (Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi) {
        return { label, min: lo, max: hi };
      }
    }
    const lt = /^(?:<|less\s*than|below|under)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:lpa|lakhs?|lacs?|l\b)/i.exec(low);
    if (lt) return { label, min: 0, max: Number(lt[1]) - 0.01 };
    const upto = /^(?:<=|up\s*to|upto|max(?:imum)?)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:lpa|lakhs?|lacs?|l\b)/i.exec(low);
    if (upto) return { label, min: 0, max: Number(upto[1]) };
    const gtStrict = /^(?:>|more\s*than|above|over)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:lpa|lakhs?|lacs?|l\b)/i.exec(low);
    if (gtStrict) return { label, min: Number(gtStrict[1]) + 0.01, max: Infinity };
    const gtPlus = /^(?:>=|at\s*least|minimum)?\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*\+\s*(?:lpa|lakhs?|lacs?|l\b)/i.exec(low);
    if (gtPlus) return { label, min: Number(gtPlus[1]), max: Infinity };
    return null;
  }).filter(Boolean);

  const exact = parsedBuckets.filter(b => num >= b.min && num <= b.max);
  if (exact.length > 0) {
    exact.sort((a, b) => b.min - a.min);
    return exact[0].label;
  }
  return null;
}

export function resolveOptionSelection(questionText, optionLabels, facts = {}) {
  const q = normalize(questionText).toLowerCase();
  if (!optionLabels.length) return null;
  // P0-10 guard: never answer Yes to relocating to an unlisted city when relocation_cities is set
  if (/\brelocat(?:e|ion|ing)?\b/i.test(q) &&
      Array.isArray(facts.relocation_cities) &&
      facts.relocation_cities.length > 0) {
    const allowed = facts.relocation_cities.flatMap(expandCityVariants);
    if (mentionsUnlistedCity(q, allowed)) {
      return null;
    }
  }
  const extended = resolveExtendedOptionSelection(questionText, optionLabels, facts);
  if (extended?.length) return extended;
  const normalizedOptions = optionLabels.map(opt => normalize(opt));

  // Yes / No deterministic resolution for verified candidate attributes
  if (normalizedOptions.length === 2 &&
      normalizedOptions.some(o => /^yes$/i.test(o)) &&
      normalizedOptions.some(o => /^no$/i.test(o))) {
    const yesOpt = normalizedOptions.find(o => /^yes$/i.test(o));
    const noOpt = normalizedOptions.find(o => /^no$/i.test(o));
    if (/\brelocat(?:e|ion|ing)?\b/i.test(q) && facts.willing_to_relocate === 'Yes') {
      const allowed = Array.isArray(facts.relocation_cities) && facts.relocation_cities.length
        ? facts.relocation_cities.flatMap(expandCityVariants)
        : [];
      if (allowed.length === 0 || !mentionsUnlistedCity(q, allowed)) {
        return [yesOpt];
      }
      return null;
    }
    if (/\b(?:notice.*negotiable|negotiable.*notice|buyout|buy\s*out|early\s*joining)\b/i.test(q) && facts.notice_negotiable === 'Yes') {
      return [yesOpt];
    }
    if (/\b(?:ctc|salary|compensation).*negotiable|negotiable.*(?:ctc|salary|compensation)\b/i.test(q) && facts.ctc_negotiable === 'Yes') {
      return [yesOpt];
    }
    if (/\b(?:holding\s+(?:any\s+)?offer|offer\s+in\s+hand|active\s+offer|have\s+(?:any\s+)?offer)\b/i.test(q) && facts.holding_offer != null) {
      const ho = String(facts.holding_offer).trim().toLowerCase();
      if (ho === 'yes' || ho === 'true') return [yesOpt];
      if (ho === 'no' || ho === 'false') return [noOpt];
    }
    if (/\b(?:background\s*(?:verification|check)|bgv)\b/i.test(q) && facts.bgv_consent != null) {
      const bgv = String(facts.bgv_consent).trim().toLowerCase();
      if (bgv === 'yes' || bgv === 'true') return [yesOpt];
      if (bgv === 'no' || bgv === 'false') return [noOpt];
    }
    const skillHit = matchSkillYears(q, facts);
    if (skillHit) {
      const years = Number(skillHit.years);
      const asksExperience = /\b(?:experience|experienced|proficien(?:t|cy)|hands[- ]?on|worked\s+(?:on|with|in)|familiar|knowledge|skill(?:ed|s)?|expertise|know|using|used)\b/i.test(q);
      if (Number.isFinite(years) && years > 0 && asksExperience) {
        const gtMatch = /\b(?:more\s+than|over|above|>)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/i.exec(q);
        const minMatch = /\b(\d+(?:\.\d+)?)\s*\+?\s*(?:or\s+more\s+)?(?:years?|yrs?)\b/i.exec(q);
        if (gtMatch) {
          if (years > Number(gtMatch[1])) return [yesOpt];
        } else if (minMatch) {
          if (years >= Number(minMatch[1])) return [yesOpt];
        } else {
          return [yesOpt];
        }
      }
    }
    return null;
  }

  // CTC range buckets (e.g. "15-20 LPA", "20-30 Lakhs", "30+ LPA", "Above 25 LPA", "Up to 15 LPA")
  if (/\b(?:ctc|salary|compensation|package|lpa|lakhs?|cctc|ectc)\b/i.test(q) &&
      !/%|\b(?:percent(?:age)?|usd|eur|gbp|monthly|per\s*month|hourly|per\s*hour)\b|[$€£]/i.test(q)) {
    let targetCtc = null;
    if (/\b(?:expected|desired|target|ectc)\b/i.test(q)) {
      targetCtc = facts.expected_ctc_lpa;
    } else if (/\boffer\b/i.test(q)) {
      targetCtc = facts.offer_ctc_lpa;
    } else if (/\b(?:fixed|base)\b/i.test(q)) {
      targetCtc = facts.fixed_ctc_lpa ?? facts.current_ctc_lpa;
    } else if (/\b(?:variable|bonus|incentive)\b/i.test(q)) {
      targetCtc = facts.variable_ctc_lpa;
    } else {
      targetCtc = facts.current_ctc_lpa;
    }
    if (targetCtc != null && String(targetCtc).trim() !== '') {
      const ctcBucket = matchCtcToBucket(targetCtc, normalizedOptions);
      if (ctcBucket) return [ctcBucket];
    }
  }

  // Skill experience range buckets (e.g. "<3 years", "3-5 years", "5-7 years", ">9 years")
  const skillMatch = matchSkillYears(q, facts);
  if (skillMatch?.years != null) {
    const skillBucket = matchYearsToBucket(skillMatch.years, normalizedOptions);
    if (skillBucket) return [skillBucket];
  }

  // General total / relevant experience_years range buckets (only when no unknown specific skill is asked)
  const extractedSkill = extractSkillPhrase(q);
  if ((!extractedSkill || isPurelyGenericQaPhrase(extractedSkill)) &&
      /\b(?:total|overall|relevant|work|professional|years?\s*(?:of\s*)?experience|experience\s*(?:in\s*years?)?)\b/i.test(q)) {
    const targetYears = /\brelevant\b/i.test(q) && facts.relevant_experience_years != null
      ? facts.relevant_experience_years
      : (facts.experience_years ?? facts.total_experience_years);
    if (targetYears != null && String(targetYears).trim() !== '') {
      const expBucket = matchYearsToBucket(targetYears, normalizedOptions);
      if (expBucket) return [expBucket];
    }
  }

  // Highest degree / qualification options
  if (/\b(?:highest\s*(?:degree|qualification|education)|educational\s*qualification|degree\s*completed)\b/i.test(q) &&
      facts.highest_degree) {
    const degLow = normalize(facts.highest_degree).toLowerCase();
    const exact = normalizedOptions.find(o => o.toLowerCase() === degLow);
    if (exact) return [exact];
    const wordRe = new RegExp(`(?<![a-z0-9])${escapeRegex(degLow)}(?![a-z0-9])`, 'i');
    const degMatches = normalizedOptions.filter(o => wordRe.test(o));
    if (degMatches.length === 1) return [degMatches[0]];
  }

  // Relocation / work location checkboxes or radios
  if (/\b(?:relocat(?:e|ion|ing)?|locations?|cit(?:y|ies)|work (?:from|in|at)|preferred location)\b/i.test(q) &&
      Array.isArray(facts.relocation_cities) && facts.relocation_cities.length) {
    const allowed = facts.relocation_cities.flatMap(expandCityVariants);
    const matched = normalizedOptions.filter(opt => {
      const low = opt.toLowerCase();
      if (/^(?:yes|no|maybe|none|n\/a)$/i.test(low)) return false;
      return allowed.some(city => (
        low === city ||
        new RegExp(`(?<![a-z])${escapeRegex(city)}(?![a-z])`, 'i').test(low) ||
        (low.length >= 4 && city.includes(low))
      ));
    });
    if (matched.length > 0) return matched;
    // Handle multi-variant Yes/No relocation prompts (e.g. "Yes, currently residing", "Yes, willing to relocate", "No")
    const isResidingOpt = o => /\b(?:currently\s+residing|already\s+residing|residing\s+in|currently\s+in|living\s+in)\b/i.test(o);
    const yesOpts = normalizedOptions.filter(o => /^yes\b/i.test(o));
    if (yesOpts.length > 0 && facts.willing_to_relocate === 'Yes') {
      const mentionsAllowedCity = allowed.some(city => new RegExp(`(?<![a-z])${escapeRegex(city)}(?![a-z])`, 'i').test(q));
      if (mentionsAllowedCity || !mentionsUnlistedCity(q, allowed)) {
        const currentCityVariants = facts.city ? expandCityVariants(facts.city) : [];
        const mentionsCurrentCity = currentCityVariants.some(city =>
          new RegExp(`(?<![a-z])${escapeRegex(city)}(?![a-z])`, 'i').test(q),
        );
        if (mentionsCurrentCity) {
          const residingOpt = yesOpts.find(isResidingOpt);
          if (residingOpt) return [residingOpt];
        }
        const nonResidingYes = yesOpts.find(o => !isResidingOpt(o));
        if (nonResidingYes) return [nonResidingYes];
      }
    }
  }

  // Notice period options
  if (/\bnotice\s*period\b|\bhow\s*soon\b/i.test(q)) {
    const servingYes = facts.serving_notice === true || /^(?:yes|y|true)$/i.test(String(facts.serving_notice ?? '').trim());
    const remDays = servingYes && facts.notice_end_date
      ? computeRemainingNoticeDaysFromLwd(facts.notice_end_date)
      : null;
    const candidates = [
      remDays !== null && remDays <= 7 ? 'Immediate' : null,
      remDays !== null ? `${remDays} days` : null,
      facts.notice_period_label,
      facts.notice_days != null ? `${facts.notice_days} days` : null,
      facts.notice_days != null ? String(facts.notice_days) : null,
    ].filter(Boolean);
    for (const c of candidates) {
      const low = String(c).toLowerCase();
      const exact = normalizedOptions.find(o => o.toLowerCase() === low);
      if (exact) return [exact];
    }
    for (const c of candidates) {
      const low = String(c).toLowerCase();
      const partial = normalizedOptions.find(o => o.toLowerCase().includes(low));
      if (partial) return [partial];
    }
  }
  return null;
}

const GREETING_ONLY_RE = /thank you for showing interest|kindly answer all(?: the recruiter'?s questions)?/i;

const NAUKRI_DRAWER_SELECTORS = [
  '.chatbot_Drawer',
  '.chatbot_DrawerContentWrapper',
  '[class*="chatbot_Drawer" i]',
  '[class*="chatbot_DrawerContentWrapper" i]',
  '[class*="_chatBotContainer" i]',
  '[class*="chatbot" i]',
  '[class*="apply-dialog" i]',
].join(', ');

const NAUKRI_FALLBACK_CONTAINER_SELECTORS = '[class*="drawer" i], [role="dialog"]';
const NAUKRI_QUESTIONNAIRE_CONTROL_SELECTORS =
  '.botMsg, .botItem, [contenteditable="true"], input[type="radio"], input[type="checkbox"], [role="radiogroup"], [role="radio"], [class*="chipInDrawer" i], input[type="text"], input[type="number"], textarea';
const NAUKRI_NON_APP_DIALOG_TEXT_PATTERN =
  'report this job|inappropriate content|fake job|non-recruitment|duplicate of another job|report abuse|incorrect email id';
const NAUKRI_NON_APP_DIALOG_ATTR_PATTERN = 'report|flag|abuse';
const NAUKRI_PREEXISTING_DIALOG_ATTR = 'data-autoapply-preexisting-dialog';

const NAUKRI_DIALOG_CONFIG = {
  primarySel: NAUKRI_DRAWER_SELECTORS,
  fallbackSel: NAUKRI_FALLBACK_CONTAINER_SELECTORS,
  controlSel: NAUKRI_QUESTIONNAIRE_CONTROL_SELECTORS,
  nonAppTextPattern: NAUKRI_NON_APP_DIALOG_TEXT_PATTERN,
  nonAppAttrPattern: NAUKRI_NON_APP_DIALOG_ATTR_PATTERN,
  preexistingAttr: NAUKRI_PREEXISTING_DIALOG_ATTR,
};

/**
 * Single batched browser-side snapshot of the entire chatbot state.
 * Replaces ~13 serial Playwright CDP round-trips per chatbot round with ONE page.evaluate().
 */
async function snapshotChatbotState(page) {
  return await page.evaluate(({
    primarySel,
    fallbackSel,
    controlSel,
    nonAppTextPattern,
    nonAppAttrPattern,
    preexistingAttr,
  }) => {
    if (/\/myapply\/saveApply/i.test(location.pathname)) {
      return { status: 'confirmed_save_apply' };
    }
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const confirmRe = /\bapplied to\s*["“]|you have successfully applied|applied successfully|application submitted/i;
    const greetingRe = /thank you for showing interest|kindly answer all(?: the recruiter'?s questions)?/i;
    const appliedRe = /^(?:already )?applied$/i;
    const submitRe = /^(?:save|submit|next|send|continue)$/i;
    const nonAppTextRe = new RegExp(nonAppTextPattern, 'i');
    const nonAppAttrRe = new RegExp(nonAppAttrPattern, 'i');

    const isVisible = el => {
      if (!el || el.getClientRects().length === 0) return false;
      const st = getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none') return false;
      if (Number.parseFloat(st.opacity) === 0 || st.pointerEvents === 'none') return false;
      return true;
    };

    const isContainerVisible = el => {
      if (!isVisible(el)) return false;
      for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const ps = getComputedStyle(cur);
        if (ps.display === 'none' || ps.visibility === 'hidden' || Number.parseFloat(ps.opacity) === 0) {
          return false;
        }
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= window.innerWidth || rect.top >= window.innerHeight) {
        return false;
      }
      return true;
    };

    const isExcludedNonAppDialog = el => {
      if (!el) return true;
      const id = String(el.id || '');
      const cls = typeof el.className === 'string' ? el.className : String(el.getAttribute?.('class') || '');
      const ariaLabel = String(el.getAttribute?.('aria-label') || '');
      if (nonAppAttrRe.test(id) || nonAppAttrRe.test(cls) || nonAppAttrRe.test(ariaLabel)) {
        return true;
      }
      const txt = norm(el.innerText || el.textContent);
      return nonAppTextRe.test(txt);
    };

    const bodyText = norm(document.body?.innerText);
    if (confirmRe.test(bodyText)) {
      return { status: 'confirmed_text_body' };
    }

    const appliedBtns = document.querySelectorAll('#already-applied, .already-applied, button, [role="button"]');
    for (const btn of appliedBtns) {
      if (isVisible(btn) && appliedRe.test(norm(btn.innerText))) {
        return { status: 'applied_button' };
      }
    }

    for (const prev of document.querySelectorAll('[data-autoapply-naukri-drawer]')) {
      prev.removeAttribute('data-autoapply-naukri-drawer');
    }

    let drawer = null;
    for (const cand of document.querySelectorAll(primarySel)) {
      if (isContainerVisible(cand) && !isExcludedNonAppDialog(cand)) {
        drawer = cand;
        break;
      }
    }
    if (!drawer) {
      for (const cand of document.querySelectorAll(fallbackSel)) {
        if (cand.getAttribute(preexistingAttr) === '1') continue;
        if (!isContainerVisible(cand) || isExcludedNonAppDialog(cand)) continue;
        // Skip unrelated search-only dialogs; require at least one visible questionnaire/bot control
        const hasControl = [...cand.querySelectorAll(controlSel)].some(el => {
          if (el.tagName === 'INPUT' && el.type === 'search') return false;
          if (isVisible(el)) return true;
          if (el.id) {
            const lbl = cand.querySelector(`label[for="${CSS.escape(el.id)}"]`);
            if (isVisible(lbl)) return true;
          }
          return false;
        });
        if (hasControl) {
          drawer = cand;
          break;
        }
      }
    }
    if (!drawer) {
      const visibleContainers = [...document.querySelectorAll(`${primarySel}, ${fallbackSel}, [class*="modal" i]`)]
        .filter(isContainerVisible)
        .slice(0, 6)
        .map(el => ({
          tag: el.tagName,
          id: el.id || null,
          role: el.getAttribute('role') || null,
          className: typeof el.className === 'string' ? el.className.slice(0, 120) : null,
          excluded: isExcludedNonAppDialog(el),
          preexisting: el.getAttribute(preexistingAttr) === '1',
        }));
      return { status: 'no_drawer', visibleContainers };
    }
    drawer.setAttribute('data-autoapply-naukri-drawer', '1');

    const drawerText = norm(drawer.innerText);
    if (confirmRe.test(drawerText)) {
      return { status: 'confirmed_text_drawer' };
    }

    // Read bot messages once for both questionText and prevBotMsgCount
    const botMsgEls = drawer.querySelectorAll('.botMsg, .botItem .msg');
    let questionText = '';
    let prevBotMsgCount = 0;
    if (botMsgEls.length > 0) {
      const msgs = [];
      for (const el of botMsgEls) {
        const txt = norm(el.innerText);
        if (txt.length > 1 && !/^[.•·\s]+$/.test(txt)) {
          prevBotMsgCount += 1;
        }
        msgs.push(txt);
      }
      let sawGreeting = false;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i];
        if (!msg) continue;
        if (greetingRe.test(msg)) {
          sawGreeting = true;
          continue;
        }
        questionText = msg;
        break;
      }
      if (!questionText && !sawGreeting) {
        questionText = (greetingRe.test(drawerText) && drawerText.length < 240) ? '' : drawerText;
      }
    } else {
      questionText = (greetingRe.test(drawerText) && drawerText.length < 240) ? '' : drawerText;
    }

    const findLabelEl = el => {
      if (el.id) {
        const lbl = drawer.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl) return lbl;
      }
      if (el.nextElementSibling?.tagName === 'LABEL') return el.nextElementSibling;
      return el.closest('label') || null;
    };
    const isControlVisible = el => isVisible(el) || isVisible(findLabelEl(el));
    const labelFor = el => {
      const lbl = findLabelEl(el);
      return norm(lbl?.innerText || el.value || el.getAttribute('aria-label') || '');
    };

    const checkboxes = [...drawer.querySelectorAll('input[type="checkbox"]')]
      .filter(isControlVisible)
      .map(el => ({
        id: el.id || null,
        label: labelFor(el),
        checked: Boolean(el.checked),
      }))
      .filter(x => x.label);

    const radios = [...drawer.querySelectorAll('input[type="radio"], [role="radio"]')]
      .filter(isControlVisible)
      .map(el => ({
        id: el.id || null,
        label: labelFor(el) || norm(el.innerText),
        checked: Boolean(el.checked || el.getAttribute('aria-checked') === 'true'),
        isRoleRadio: el.getAttribute('role') === 'radio' && el.tagName !== 'INPUT',
      }))
      .filter(x => x.label);

    const chips = checkboxes.length === 0 && radios.length === 0
      ? [...drawer.querySelectorAll('[class*="chipInDrawer"], [class*="ssrc"] li, [class*="optionBtn"], button[class*="option"]')]
          .filter(isVisible)
          .map(el => norm(el.innerText))
          .filter(Boolean)
      : [];

    const textInputs = [...drawer.querySelectorAll('input[type="text"], input[type="number"], textarea, [contenteditable="true"]')]
      .filter(isVisible)
      .map((el, index) => {
        const isEditableDiv = el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA';
        return {
          index,
          tag: el.tagName,
          isEditableDiv,
          placeholder: el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || '',
          value: isEditableDiv ? norm(el.innerText) : norm(el.value),
        };
      });

    let submitExists = false;
    let submitDisabled = false;
    const submitCandidates = drawer.querySelectorAll('button, [role="button"], .sendMsg');
    for (const el of submitCandidates) {
      if (isVisible(el) && submitRe.test(norm(el.innerText))) {
        submitExists = true;
        submitDisabled = Boolean(
          el.disabled ||
          el.classList?.contains('disabled') ||
          el.parentElement?.classList?.contains('disabled'),
        );
        break;
      }
    }

    return {
      status: 'active',
      drawerText,
      questionText,
      prevBotMsgCount,
      controls: { checkboxes, radios, chips, textInputs },
      submit: { exists: submitExists, disabled: submitDisabled },
    };
  }, NAUKRI_DIALOG_CONFIG);
}

async function resolveWithOpenRouterIfConfigured(questionText, controlType, options, facts, openRouterCfg) {
  const key = openRouterCfg?.key;
  const cacheEntries = Array.isArray(openRouterCfg?.cacheEntries) ? openRouterCfg.cacheEntries : [];
  if ((!key && cacheEntries.length === 0) || !facts || typeof facts !== 'object') return null;
  try {
    const { mapUnfamiliar } = await import('../generic_autofill.mjs');
    const schemaFacts = {};
    for (const [k, v] of Object.entries(facts)) {
      if (v != null && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
        schemaFacts[k] = v;
      } else if (Array.isArray(v) && v.length) {
        schemaFacts[k] = v.join(', ');
      }
    }
    const mappedType = controlType === 'checkbox' ? 'checkbox'
      : (controlType === 'radio' || controlType === 'chip') ? 'radio'
        : 'text';
    const fakeField = {
      id: 'q0',
      label: questionText,
      type: mappedType,
      options: options?.length ? options : undefined,
    };
    const ledgerPath = openRouterCfg?.ledgerPath;
    const mapped = await mapUnfamiliar([fakeField], schemaFacts, {
      key,
      fetcher: openRouterCfg.fetcher,
      modelId: openRouterCfg.modelId,
      cacheEntries,
      site: 'naukri',
      onCacheStore: (field, storeInfo) => {
        if (!ledgerPath) return;
        try {
          const entry = upsertOpenRouterMapping(ledgerPath, {
            question: questionText,
            controlType: fakeField.type,
            options: fakeField.options ?? [],
            factId: storeInfo.factId,
            factKeysHash: storeInfo.factKeysHash,
            site: 'naukri',
            purpose: 'facts',
            modelId: storeInfo.modelId,
          });
          if (entry && Array.isArray(openRouterCfg.cacheEntries)) {
            const idx = openRouterCfg.cacheEntries.findIndex(item => item?.id === entry.id);
            if (idx >= 0) openRouterCfg.cacheEntries[idx] = entry;
            else openRouterCfg.cacheEntries.push(entry);
          }
        } catch {
          // Non-fatal: do not block application if caching fails.
        }
      },
    });
    const factId = mapped?.status === 'passed' ? mapped.mapping?.q0 : null;
    if (mapped?.status === 'passed' && mapped.cache_hits > 0 && mapped.inference_requests === 0) {
      const hitDetail = Array.isArray(mapped.cache_hit_details) ? mapped.cache_hit_details[0] : null;
      if (ledgerPath && hitDetail?.id) {
        try {
          const updated = recordOpenRouterMappingHit(ledgerPath, hitDetail.id, {
            alias: hitDetail.matchType === 'fuzzy' ? questionText : null,
          });
          if (updated && Array.isArray(openRouterCfg.cacheEntries)) {
            const idx = openRouterCfg.cacheEntries.findIndex(item => item?.id === updated.id);
            if (idx >= 0) openRouterCfg.cacheEntries[idx] = updated;
          }
        } catch {
          // Non-fatal: do not block application if cache hit telemetry fails.
        }
      }
      if (factId && Object.hasOwn(schemaFacts, factId)) {
        return {
          value: String(schemaFacts[factId]),
          source: 'openrouter_fact_map_cached',
          factId,
          cachedMappingId: hitDetail?.id ?? null,
          matchType: hitDetail?.matchType ?? 'exact',
        };
      }
      return null;
    }
    if (factId && Object.hasOwn(schemaFacts, factId)) {
      return { value: String(schemaFacts[factId]), source: 'openrouter_fact_map', factId };
    }
  } catch {
    return null;
  }
  return null;
}

async function waitForChatbotStepUpdate(page, { prevBotMsgCount, prevSignature, timeout = 5000 } = {}) {
  await page.waitForFunction(({
    prevCount,
    prevSig,
    primarySel,
    fallbackSel,
    controlSel,
    nonAppTextPattern,
    nonAppAttrPattern,
    preexistingAttr,
  }) => {
    if (/\/myapply\/saveApply/i.test(location.pathname)) return true;
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const nonAppTextRe = new RegExp(nonAppTextPattern, 'i');
    const nonAppAttrRe = new RegExp(nonAppAttrPattern, 'i');
    const isVisible = el => {
      if (!el || el.getClientRects().length === 0) return false;
      const st = getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none') return false;
      if (Number.parseFloat(st.opacity) === 0 || st.pointerEvents === 'none') return false;
      return true;
    };
    const isContainerVisible = el => {
      if (!isVisible(el)) return false;
      for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const ps = getComputedStyle(cur);
        if (ps.display === 'none' || ps.visibility === 'hidden' || Number.parseFloat(ps.opacity) === 0) {
          return false;
        }
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= window.innerWidth || rect.top >= window.innerHeight) {
        return false;
      }
      return true;
    };
    const isExcludedNonAppDialog = el => {
      if (!el) return true;
      const id = String(el.id || '');
      const cls = typeof el.className === 'string' ? el.className : String(el.getAttribute?.('class') || '');
      const ariaLabel = String(el.getAttribute?.('aria-label') || '');
      if (nonAppAttrRe.test(id) || nonAppAttrRe.test(cls) || nonAppAttrRe.test(ariaLabel)) {
        return true;
      }
      return nonAppTextRe.test(norm(el.innerText || el.textContent));
    };
    const hasVisibleControl = cand => [...cand.querySelectorAll(controlSel)].some(el => {
      if (el.tagName === 'INPUT' && el.type === 'search') return false;
      if (isVisible(el)) return true;
      if (el.id) {
        const lbl = cand.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (isVisible(lbl)) return true;
      }
      return false;
    });
    const bodyText = norm(document.body?.innerText);
    if (/\bapplied to\s*["“]|you have successfully applied|applied successfully|application submitted/i.test(bodyText)) {
      return true;
    }
    if ([...document.querySelectorAll('#already-applied, .already-applied, button, [role="button"]')]
      .some(b => isVisible(b) && /^(?:already )?applied$/i.test(norm(b.innerText)))) {
      return true;
    }
    const drawer =
      [...document.querySelectorAll('[data-autoapply-naukri-drawer="1"]')].find(el => isContainerVisible(el) && !isExcludedNonAppDialog(el)) ||
      [...document.querySelectorAll(primarySel)].find(el => isContainerVisible(el) && !isExcludedNonAppDialog(el)) ||
      [...document.querySelectorAll(fallbackSel)].find(el =>
        el.getAttribute(preexistingAttr) !== '1' &&
        isContainerVisible(el) &&
        !isExcludedNonAppDialog(el) &&
        hasVisibleControl(el),
      );
    if (!drawer) return true;
    const drawerText = norm(drawer.innerText);
    if (/\bapplied to\s*["“]|you have successfully applied|applied successfully|application submitted/i.test(drawerText)) {
      return true;
    }
    // Count only non-empty text bot messages so typing-indicator bubbles ("••••") do not trigger premature reads.
    const nonEmptyMsgs = [...drawer.querySelectorAll('.botMsg, .botItem .msg')]
      .map(el => norm(el.innerText))
      .filter(text => text.length > 1 && !/^[.•·\s]+$/.test(text));
    if (nonEmptyMsgs.length > prevCount) return true;
    const latestMsg = nonEmptyMsgs.length > 0 ? nonEmptyMsgs[nonEmptyMsgs.length - 1] : '';
    return Boolean(prevSig && latestMsg && !prevSig.startsWith(`${latestMsg}::`));
  }, {
    ...NAUKRI_DIALOG_CONFIG,
    prevCount: prevBotMsgCount,
    prevSig: prevSignature,
  }, { timeout, polling: 15 }).catch(() => null);
}

export async function tryHandleChatbot(page, facts, trace = [], handoverCtx = {}) {
  let previousSignature = '';
  const initialWaitMs = Number.isFinite(Number(handoverCtx?.initialDrawerWaitMs)) && Number(handoverCtx.initialDrawerWaitMs) > 0
    ? Number(handoverCtx.initialDrawerWaitMs)
    : 4000;
  const drawer = page.locator('[data-autoapply-naukri-drawer="1"]').first();
  for (let round = 0; round < 12; round++) {
    const snap = await snapshotChatbotState(page);
    if (snap.status === 'confirmed_save_apply') {
      trace.push({ round, outcome: 'confirmed_save_apply' });
      return 'confirmed_text';
    }
    if (snap.status === 'confirmed_text_body') {
      trace.push({ round, outcome: 'confirmed_text_body' });
      return 'confirmed_text';
    }
    if (snap.status === 'applied_button') {
      trace.push({ round, outcome: 'applied_button' });
      return 'applied_button';
    }
    if (snap.status === 'no_drawer') {
      if (round === 0) {
        // Condition-driven wait (up to 4000ms): wakes immediately as soon as EITHER a visible
        // chatbot/questionnaire drawer mounts OR an explicit confirmation/applied state appears.
        const appeared = await page.waitForFunction(({
          primarySel,
          fallbackSel,
          controlSel,
          nonAppTextPattern,
          nonAppAttrPattern,
          preexistingAttr,
        }) => {
          if (/\/myapply\/saveApply/i.test(location.pathname)) return true;
          const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
          const nonAppTextRe = new RegExp(nonAppTextPattern, 'i');
          const nonAppAttrRe = new RegExp(nonAppAttrPattern, 'i');
          const isVis = el => {
            if (!el || el.getClientRects().length === 0) return false;
            const st = getComputedStyle(el);
            if (st.visibility === 'hidden' || st.display === 'none') return false;
            if (Number.parseFloat(st.opacity) === 0 || st.pointerEvents === 'none') return false;
            return true;
          };
          const isContainerVis = el => {
            if (!isVis(el)) return false;
            for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
              const ps = getComputedStyle(cur);
              if (ps.display === 'none' || ps.visibility === 'hidden' || Number.parseFloat(ps.opacity) === 0) {
                return false;
              }
            }
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= window.innerWidth || rect.top >= window.innerHeight) {
              return false;
            }
            return true;
          };
          const isExcludedNonAppDialog = el => {
            if (!el) return true;
            const id = String(el.id || '');
            const cls = typeof el.className === 'string' ? el.className : String(el.getAttribute?.('class') || '');
            const ariaLabel = String(el.getAttribute?.('aria-label') || '');
            if (nonAppAttrRe.test(id) || nonAppAttrRe.test(cls) || nonAppAttrRe.test(ariaLabel)) {
              return true;
            }
            return nonAppTextRe.test(norm(el.innerText || el.textContent));
          };
          const bodyText = norm(document.body?.innerText);
          if (/\bapplied to\s*["“]|you have successfully applied|applied successfully|application submitted/i.test(bodyText)) {
            return true;
          }
          if ([...document.querySelectorAll('#already-applied, .already-applied, button, [role="button"]')]
            .some(b => isVis(b) && /^(?:already )?applied$/i.test(norm(b.innerText)))) {
            return true;
          }
          if ([...document.querySelectorAll(primarySel)].some(cand => isContainerVis(cand) && !isExcludedNonAppDialog(cand))) {
            return true;
          }
          return [...document.querySelectorAll(fallbackSel)].some(cand =>
            cand.getAttribute(preexistingAttr) !== '1' &&
            isContainerVis(cand) &&
            !isExcludedNonAppDialog(cand) &&
            [...cand.querySelectorAll(controlSel)].some(el => {
              if (el.tagName === 'INPUT' && el.type === 'search') return false;
              if (isVis(el)) return true;
              if (el.id) {
                const lbl = cand.querySelector(`label[for="${CSS.escape(el.id)}"]`);
                if (isVis(lbl)) return true;
              }
              return false;
            }),
          );
        }, NAUKRI_DIALOG_CONFIG, { timeout: initialWaitMs, polling: 25 }).then(() => true).catch(() => false);
        if (appeared) continue;
      }
      trace.push({
        round,
        outcome: 'drawer_not_visible',
        ...(Array.isArray(snap.visibleContainers) && snap.visibleContainers.length > 0
          ? { visible_containers: snap.visibleContainers }
          : {}),
      });
      return null;
    }
    if (snap.status === 'confirmed_text_drawer') {
      trace.push({ round, outcome: 'confirmed_text_drawer' });
      return 'confirmed_text';
    }

    const { drawerText, questionText, prevBotMsgCount, controls, submit } = snap;
    const controlType = controls.checkboxes.length > 0 ? 'checkbox'
      : controls.radios.length > 0 ? 'radio'
        : controls.chips.length > 0 ? 'chip'
          : controls.textInputs.length > 0 ? 'text'
            : 'none';
    const optionLabels = controlType === 'checkbox' ? controls.checkboxes.map(c => c.label)
      : controlType === 'radio' ? controls.radios.map(r => r.label)
        : controls.chips;
    const stepLog = {
      round, questionText, controlType,
      inputCount: controls.textInputs.length,
      radioCount: controls.radios.length,
      checkboxCount: controls.checkboxes.length,
      options: optionLabels,
    };
    trace.push(stepLog);

    if (controlType === 'none') {
      stepLog.note = 'no_controls_wait';
      await page.waitForTimeout(250);
      continue;
    }

    if (!questionText) {
      stepLog.note = 'greeting_only_wait';
      await page.waitForTimeout(250);
      continue;
    }

    const signature = `${questionText}::${controlType}::${optionLabels.join('|')}`;
    if (questionText && signature === previousSignature) {
      stepLog.note = 'prompt_repeated';
      return 'unverified_questionnaire';
    }

    let selectedValues = null;
    if (Array.isArray(handoverCtx.savedAnswers) && handoverCtx.savedAnswers.length > 0) {
      const savedHit = findSavedFormAnswer(handoverCtx.savedAnswers, questionText || drawerText, {
        site: 'naukri',
        controlType,
        optionLabels,
      });
      if (savedHit?.values?.length) {
        selectedValues = { values: savedHit.values, source: savedHit.source || 'saved_qa' };
        stepLog.savedAnswerId = savedHit.id;
        if (handoverCtx.ledgerPath && savedHit.id) {
          try {
            recordSavedFormAnswerUse(handoverCtx.ledgerPath, savedHit.id, {
              alias: savedHit.matchType === 'fuzzy' ? questionText : null,
            });
          } catch {
            // Non-fatal: do not abort application if usage metric update fails.
          }
        }
      }
    }

    if (!selectedValues && hasPastInterviewDate(questionText)) {
      const noOpt = optionLabels.find(o => /^no$/i.test(o));
      if (noOpt) {
        selectedValues = { values: [noOpt], source: 'deterministic_past_date' };
      } else if (controlType === 'text') {
        selectedValues = { values: ['No'], source: 'deterministic_past_date' };
      }
    }

    if (!selectedValues) {
      if (controlType === 'text') {
        const det = await resolveDeterministicFact(questionText || drawerText, facts);
        if (det) selectedValues = { values: [det], source: 'deterministic' };
      } else {
        const matchedOpts = resolveOptionSelection(questionText, optionLabels, facts);
        if (matchedOpts?.length) selectedValues = { values: matchedOpts, source: 'deterministic_option' };
      }
    }

    if (!selectedValues && (handoverCtx.openRouter?.key || (Array.isArray(handoverCtx.openRouterCache) && handoverCtx.openRouterCache.length > 0))) {
      const orHit = await resolveWithOpenRouterIfConfigured(
        questionText, controlType, optionLabels, facts, {
          ...(handoverCtx.openRouter ?? {}),
          cacheEntries: handoverCtx.openRouterCache,
          ledgerPath: handoverCtx.ledgerPath,
        },
      );
      if (orHit?.value) {
        const rawFact = orHit.factId ? facts?.[orHit.factId] : null;
        const vals = Array.isArray(rawFact) && controlType === 'checkbox'
          ? rawFact.map(v => normalize(v)).filter(Boolean)
          : [orHit.value];
        selectedValues = { values: vals, source: orHit.source };
        if (orHit.cachedMappingId) stepLog.cachedMappingId = orHit.cachedMappingId;
      }
    }

    if (!selectedValues && typeof handoverCtx.requestHandover === 'function') {
      const reply = await handoverCtx.requestHandover({
        kind: 'form_question',
        site: 'naukri',
        attemptId: handoverCtx.attemptId,
        posting_id: handoverCtx.postingId,
        jobUrl: handoverCtx.jobUrl,
        round,
        questionText,
        controlType,
        options: optionLabels,
      });
      if (reply && !reply.abort) {
        const rawSingle = reply.value ?? reply.answer;
        const vals = Array.isArray(reply.values) ? reply.values.map(v => normalize(v)).filter(Boolean)
          : (rawSingle != null && String(rawSingle).trim() ? [normalize(rawSingle)] : []);
        if (vals.length > 0) {
          selectedValues = { values: vals, source: reply.source || 'handover' };
          if (handoverCtx.ledgerPath && reply.saveAnswer !== false && reply.saveToBank !== false && questionText) {
            try {
              const saved = upsertSavedFormAnswer(handoverCtx.ledgerPath, {
                question: questionText,
                values: vals,
                site: 'naukri',
                controlType,
                source: reply.source || 'handover',
              });
              stepLog.savedAnswerId = saved.id;
              if (!Array.isArray(handoverCtx.savedAnswers)) handoverCtx.savedAnswers = [];
              const idx = handoverCtx.savedAnswers.findIndex(item => item?.id === saved.id);
              if (idx >= 0) handoverCtx.savedAnswers[idx] = saved;
              else handoverCtx.savedAnswers.push(saved);
            } catch {
              // Non-fatal: do not block application if saving Q&A fails.
            }
          }
        }
      } else {
        stepLog.note = reply?.reason || 'handover_aborted';
      }
    }

    if (!selectedValues) {
      return 'unverified_questionnaire';
    }
    stepLog.resolvedAnswer = selectedValues.values;
    stepLog.answerSource = selectedValues.source;

    if (controlType === 'checkbox') {
      for (const wanted of selectedValues.values) {
        const target = matchOptionByLabel(controls.checkboxes, wanted);
        if (!target) {
          stepLog.note = 'checkbox_option_not_found';
          return 'unverified_questionnaire';
        }
        if (target.checked) continue;
        const cb = target.id
          ? drawer.locator(`input[type="checkbox"][id="${target.id.replace(/"/g, '\\"')}"]`).first()
          : drawer.getByLabel(target.label, { exact: false }).first();
        const labelLoc = target.id
          ? drawer.locator(`label[for="${target.id.replace(/"/g, '\\"')}"]`).first()
          : drawer.locator('label').filter({ hasText: new RegExp(`^\\s*${escapeRegex(target.label)}\\s*$`, 'i') }).first();
        if (await labelLoc.isVisible().catch(() => false)) {
          await labelLoc.click();
        } else {
          await cb.check({ force: true }).catch(() => labelLoc.click());
        }
        if (!await cb.isChecked().catch(() => false)) {
          await cb.check({ force: true }).catch(() => null);
        }
      }
    } else if (controlType === 'radio') {
      const wanted = selectedValues.values[0];
      const target = matchOptionByLabel(controls.radios, wanted);
      if (!target) {
        stepLog.note = 'radio_option_not_found';
        return 'unverified_questionnaire';
      }
      if (!target.checked) {
        if (target.isRoleRadio) {
          const roleRb = target.id
            ? drawer.locator(`[role="radio"][id="${target.id.replace(/"/g, '\\"')}"]`).first()
            : drawer.locator('[role="radio"]').filter({ hasText: new RegExp(`^\\s*${escapeRegex(target.label)}\\s*$`, 'i') }).first();
          await roleRb.click();
        } else {
          const rb = target.id
            ? drawer.locator(`input[type="radio"][id="${target.id.replace(/"/g, '\\"')}"]`).first()
            : drawer.getByLabel(target.label, { exact: false }).first();
          const labelLoc = target.id
            ? drawer.locator(`label[for="${target.id.replace(/"/g, '\\"')}"]`).first()
            : drawer.locator('label').filter({ hasText: new RegExp(`^\\s*${escapeRegex(target.label)}\\s*$`, 'i') }).first();
          if (await labelLoc.isVisible().catch(() => false)) {
            await labelLoc.click();
          } else {
            await rb.check({ force: true }).catch(() => labelLoc.click());
          }
          if (!await rb.isChecked().catch(() => false)) {
            await rb.check({ force: true }).catch(() => null);
          }
        }
      }
    } else if (controlType === 'chip') {
      const wanted = selectedValues.values[0];
      const chipBase = drawer.locator('[class*="chipInDrawer"], [class*="ssrc"] li, [class*="optionBtn"], button[class*="option"]');
      const exactChip = chipBase.filter({ hasText: new RegExp(`^\\s*${escapeRegex(wanted)}\\s*$`, 'i') }).first();
      const chip = await exactChip.count() > 0
        ? exactChip
        : chipBase.filter({ hasText: new RegExp(`(?<![a-z0-9])${escapeRegex(wanted)}(?![a-z0-9])`, 'i') }).first();
      if (await chip.count() === 0) return 'unverified_questionnaire';
      await chip.click();
    } else if (controlType === 'text') {
      const answer = selectedValues.values[0];
      const inputs = drawer.locator('input[type="text"]:visible, input[type="number"]:visible, textarea:visible, [contenteditable="true"]:visible');
      for (const item of controls.textInputs) {
        if (item.value) continue;
        const inp = inputs.nth(item.index);
        if (item.isEditableDiv) {
          await inp.click();
          await page.keyboard.insertText(answer);
          await inp.evaluate((el, val) => {
            if (!el.textContent?.trim()) el.textContent = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }, answer).catch(() => null);
        } else {
          await inp.fill(answer);
        }
      }
    }

    if (!submit.exists) {
      if (controlType === 'radio' || controlType === 'chip') {
        previousSignature = signature;
        await waitForChatbotStepUpdate(page, { prevBotMsgCount, prevSignature: previousSignature, timeout: 2500 });
        continue;
      }
      stepLog.note = 'no_submit_btn';
      return 'unverified_questionnaire';
    }
    const submitBtn = drawer.locator('button:visible, [role="button"]:visible, .sendMsg:visible')
      .filter({ hasText: /^(?:save|submit|next|send|continue)$/i }).first();
    let submitDisabled = submit.disabled;
    if (submitDisabled) {
      for (let waitIdx = 0; waitIdx < 10; waitIdx++) {
        submitDisabled = await submitBtn.evaluate(el =>
          Boolean(el.disabled || el.classList?.contains('disabled') || el.parentElement?.classList?.contains('disabled'))
        ).catch(() => false);
        if (!submitDisabled) break;
        await page.waitForTimeout(25);
      }
    }
    stepLog.submitParentDisabled = submitDisabled;
    previousSignature = signature;
    await submitBtn.click();
    stepLog.clicked = true;
    await waitForChatbotStepUpdate(page, { prevBotMsgCount, prevSignature: previousSignature, timeout: 5000 });
  }
  return 'unverified_questionnaire';
}

async function detectObservedProfile(page) {
  return await page.evaluate(() => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const text = norm(document.body?.innerText);
    const emailMatch = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    const nameEl = document.querySelector('[class*="fullname"],[class*="user-name"],[class*="profile-name"],.txt-col .hdn,.name-section span');
    return {
      observed_name: nameEl ? norm(nameEl.innerText) : null,
      observed_email: emailMatch ? emailMatch[0] : null,
    };
  });
}

async function clickApplyButton(page, applyLocator) {
  const idBtn = page.locator('#apply-button').filter({ hasText: /^Apply$/i }).filter({ visible: true }).first();
  const target = await idBtn.count() > 0 ? idBtn : applyLocator.first();
  const intercepted = await target.evaluate(el => {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return Boolean(hit && hit !== el && !el.contains(hit));
  }).catch(() => false);
  if (intercepted) {
    await target.evaluate(el => {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.click();
    });
    return;
  }
  try {
    await target.click({ timeout: 2500 });
  } catch {
    await target.evaluate(el => {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.click();
    });
  }
}

const NAUKRI_APPLY_TIERS = [
  {
    name: 'role-button-Apply-exact',
    locator: page => page.getByRole('button', { name: 'Apply', exact: true }).filter({ visible: true }),
  },
  {
    name: 'id-apply-button',
    locator: page => page.locator('#apply-button').filter({ hasText: /^Apply$/i }).filter({ visible: true }),
  },
  {
    name: 'button-hasText-Apply',
    locator: page => page.locator('button, [role="button"]').filter({ hasText: /^Apply$/i }).filter({ visible: true }),
  },
];

export async function run({
  context,
  page: reusedPage = null,
  ledgerPath,
  capture,
  benchmark,
  command,
  requestHandover,
  rateGovernor = null,
}) {
  const { ledger, job } = validatePilotRun(ledgerPath, 'naukri', command);
  const jobFilters = ledger?.job_filters || ledger?.candidate_facts?.job_filters || {};
  const directOnly = command.directOnly === true || jobFilters.direct_only === true;
  if (directOnly) {
    const jobHostVerdict = isHostAllowedForSite(job.url, 'naukri', { directOnly: true });
    if (!jobHostVerdict.allowed) {
      const err = new Error(`blocked_external_redirect: Naukri job URL host not allowed in directOnly mode (${jobHostVerdict.host || 'unknown'})`);
      err.status = 'blocked_external_redirect';
      err.code = 'blocked_external_redirect';
      throw err;
    }
  }
  const resume = reviewedResume(command);
  const ownPage = !reusedPage;
  const page = reusedPage ?? await context.newPage();
  if (ownPage) page.setDefaultTimeout(15000);
  const unsubscribeRate = rateGovernor?.attachResponseTelemetry?.(page, 'naukri') ?? null;
  if (command.trimTrackers === true) {
    await attachSafeTrackerTrimming(page);
  }
  const onDialog = dialog => {
    if (dialog.type() === 'beforeunload') {
      dialog.accept().catch(() => null);
    } else {
      dialog.dismiss().catch(() => null);
    }
  };
  page.on('dialog', onDialog);
  let attempt;
  let profileMatchesLedger = false;
  let observedProfile = null;
  const resolvedGates = [];
  const recordGates = res => {
    if (res?.gates?.length) resolvedGates.push(...res.gates);
    return res;
  };
  const evidence = {
    site: 'naukri',
    posting_id: job.posting_id,
    job_url: job.url,
    title: command.expectedTitle,
    resume_sha256: resume.sha256,
  };

  const runIdentityVerification = async () => {
    await benchmark.measure('naukri.identity_verification', async () => {
      await rateGovernor?.waitIfCoolingDown?.('naukri');
      await page.goto('https://www.naukri.com/mnjuser/profile', {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      recordGates(await pauseForHumanGate(page, {
        site: 'naukri',
        stage: 'identity_verification',
        jobUrl: job.url,
        expectedPathPrefix: '/mnjuser/',
        requestHandover,
        reloadUrl: 'https://www.naukri.com/mnjuser/profile',
        notReadyMessage: 'Naukri login or setup is required',
        rateGovernor,
      }));
      await page.waitForFunction(() => {
        const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        return /nlogin|login/i.test(location.pathname) ||
          Boolean(document.querySelector('input[type="password"]')) ||
          text.includes('Resume headline') || Boolean(document.querySelector('#attachCV'));
      }, null, { timeout: 30000 });
      const url = new URL(page.url());
      if (!['naukri.com', 'www.naukri.com'].includes(url.hostname) ||
          !url.pathname.startsWith('/mnjuser/') ||
          await page.locator('input[type="password"]').count() > 0) {
        throw Error('Naukri login or setup is required');
      }
      const bodyText = normalize(await page.locator('body').innerText());
      observedProfile = await detectObservedProfile(page);
      const mixedAuthorized = ledger.sites?.naukri?.status === 'mixed_profile_test_authorized';
      const identityVerdict = verifyPortalProfileIdentity({
        observedText: bodyText,
        ledger,
        site: 'naukri',
        allowMixed: mixedAuthorized,
        mixedAuthorized,
      });
      profileMatchesLedger = identityVerdict.matched;
      evidence.identity = {
        profile_matches_ledger: profileMatchesLedger,
        mixed_profile_test_authorized: mixedAuthorized,
        identity_reason: identityVerdict.reason,
        observed_email_domain: observedProfile?.observed_email?.split('@')[1] ?? null,
      };
      if (profileMatchesLedger || (mixedAuthorized && command.allowMixedProfile === true)) {
        setCachedIdentity(context, 'naukri', {
          candidate: ledger.candidate,
          email: ledger.email,
          siteStatus: ledger.sites?.naukri?.status ?? null,
          profileMatchesLedger,
          mixedAuthorized,
          observedProfile,
        });
        if (command.sessionIdentityCache instanceof Map) {
          markPortalIdentityVerifiedInSession(command.sessionIdentityCache, 'naukri', ledger, {
            allowMixed: command.allowMixedProfile === true,
            meta: {
              profileMatchesLedger,
              mixedAuthorized,
              siteStatus: ledger.sites?.naukri?.status ?? null,
              observedProfile,
            },
          });
        }
      }
    }, { category: 'setup' });
    evidence.profile_capture = await capture(page, 'naukri-profile-verified');
  };

  try {
    await rateGovernor?.acquire?.('naukri');
    const rawSessionEntry = command.forceProfileCheck !== true &&
      command.sessionIdentityCache instanceof Map
      ? getPortalIdentitySessionEntry(command.sessionIdentityCache, 'naukri', ledger, {
        allowMixed: command.allowMixedProfile === true,
      })
      : null;
    const sessionCached = Boolean(
      rawSessionEntry &&
      rawSessionEntry.meta?.siteStatus === (ledger.sites?.naukri?.status ?? null) &&
      (rawSessionEntry.meta?.profileMatchesLedger === true ||
        (rawSessionEntry.meta?.mixedAuthorized === true && command.allowMixedProfile === true)),
    );
    const rawCached = command.forceProfileCheck !== true
      ? getCachedIdentity(context, 'naukri')
      : null;
    const cachedIdentity = rawCached &&
      (rawCached.profileMatchesLedger === true ||
        (rawCached.mixedAuthorized === true && command.allowMixedProfile === true)) &&
      rawCached.candidate === ledger.candidate &&
      rawCached.email === ledger.email &&
      rawCached.siteStatus === (ledger.sites?.naukri?.status ?? null)
      ? rawCached
      : null;
    if (sessionCached) {
      await benchmark.measure('naukri.identity_verification', async () => ({ session_cached: true }), { category: 'setup' });
      evidence.identity_cached = true;
      evidence.identity_session_cached = true;
      profileMatchesLedger = rawSessionEntry.meta.profileMatchesLedger;
      observedProfile = rawSessionEntry.meta.observedProfile ?? null;
    } else if (cachedIdentity) {
      profileMatchesLedger = Boolean(cachedIdentity.profileMatchesLedger);
      observedProfile = cachedIdentity.observedProfile ?? null;
      evidence.identity_cached = true;
    } else {
      await runIdentityVerification();
    }

    let classification;
    let postedAtRaw = null;
    let needsIdentityFallback = false;
    await benchmark.measure('naukri.job_preflight', async () => {
      await rateGovernor?.waitIfCoolingDown?.('naukri');
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const gateRes = recordGates(await pauseForHumanGate(page, {
        site: 'naukri',
        stage: 'job_preflight',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Naukri login or setup is required',
        rateGovernor,
      }));
      if (gateRes?.triggered && (cachedIdentity || sessionCached)) {
        invalidateCachedIdentity(context, 'naukri');
        invalidatePortalIdentityInSession(command.sessionIdentityCache, 'naukri', ledger, {
          allowMixed: command.allowMixedProfile === true,
        });
        needsIdentityFallback = true;
        return;
      }
      const inspected = await inspectJob(page, job, command.expectedTitle);
      classification = inspected.classification;
      postedAtRaw = inspected.postedAtRaw;
      evidence.classification = classification;
    });
    if (needsIdentityFallback) {
      await runIdentityVerification();
      await benchmark.measure('naukri.job_preflight_recheck', async () => {
        await rateGovernor?.waitIfCoolingDown?.('naukri');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        const inspected = await inspectJob(page, job, command.expectedTitle);
        classification = inspected.classification;
        postedAtRaw = inspected.postedAtRaw;
        evidence.classification = classification;
      });
    }
    if (directOnly && classification?.status === 'employer_redirect_entry') {
      evidence.status = 'blocked_external_redirect';
      evidence.blocked_reason = 'external_ats_redirect_preflight';
      if (classification.external_destination_host) {
        evidence.external_destination_host = classification.external_destination_host;
      }
      const err = new Error(
        `blocked_external_redirect: Naukri ${classification.status} points to external ATS (${classification.external_destination_host || 'company_site'})`,
      );
      err.status = 'blocked_external_redirect';
      err.code = 'blocked_external_redirect';
      throw err;
    }

    const effectiveMaxAgeHours =
      Number.isFinite(Number(command.maxAgeHours)) && Number(command.maxAgeHours) > 0
        ? Number(command.maxAgeHours)
        : (jobFilters.max_age_hours ?? null);
    const effectiveRequireExactTs =
      command.requireExactTimestamp === true || jobFilters.require_exact_timestamp === true;
    if (effectiveMaxAgeHours != null || effectiveRequireExactTs) {
      const rawTs = command.postedAt ?? command.posted_at ?? postedAtRaw ?? null;
      const parsedTs = parseExactPostedTimestamp(rawTs);
      evidence.freshness = parsedTs
        ? { posted_at: parsedTs.iso, age_hours: parsedTs.ageHours, exact: true }
        : { posted_at: null, exact: false };
      if (parsedTs && effectiveMaxAgeHours != null && parsedTs.ageHours > effectiveMaxAgeHours) {
        throw Error(`Job skipped by freshness filter (stale_posting:${parsedTs.ageHours.toFixed(1)}h>${effectiveMaxAgeHours}h)`);
      }
      if (!parsedTs && effectiveRequireExactTs) {
        throw Error('Job skipped by freshness filter (timestamp_unavailable)');
      }
    }

    const suitabilityCommand = postedAtRaw != null && command.postedAt == null && command.posted_at == null
      ? { ...command, postedAt: postedAtRaw }
      : command;
    evidence.suitability = await assertPageJobSuitability(page, {
      site: 'naukri', expectedTitle: command.expectedTitle, ledger, command: suitabilityCommand,
    });
    evidence.job_capture = await capture(page, 'naukri-job-preflight');

    if (command.execute !== true) {
      if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
      return {
        status: 'ready',
        job,
        classification,
        profile_matches_ledger: profileMatchesLedger,
        observed_profile: observedProfile,
        evidence,
      };
    }

    if (!profileMatchesLedger && command.allowMixedProfile !== true) {
      throw Error('Naukri mixed-profile live execution requires allowMixedProfile: true');
    }
    if (classification.status !== 'native_apply_entry') {
      throw Error('Naukri employer_redirect_entry requires external ATS handling; refusing autonomous submit');
    }

    const accountHash = hashProfileIdentity(observedProfile?.observed_email || ledger.email);
    await benchmark.measure('naukri.resume_upload', async () => {
      if (shouldReuseSharedProfileResume(ledger, 'naukri', resume.sha256, command, { accountHash })) {
        evidence.resume_upload = {
          confirmed: true,
          skipped: true,
          reason: 'unchanged_shared_profile_resume',
          bytes: resume.buffer.length,
          resume_sha256: resume.sha256,
          shared_profile_asset: true,
        };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('naukri');
      await page.goto('https://www.naukri.com/mnjuser/profile', { waitUntil: 'load', timeout: 45000 });
      recordGates(await pauseForHumanGate(page, {
        site: 'naukri',
        stage: 'resume_upload',
        jobUrl: job.url,
        expectedPathPrefix: '/mnjuser/',
        requestHandover,
        reloadUrl: 'https://www.naukri.com/mnjuser/profile',
        notReadyMessage: 'Naukri login or setup is required',
        rateGovernor,
      }));
      await page.getByText('Resume headline', { exact: false }).first().waitFor({ state: 'visible', timeout: 30000 });
      const file = page.locator('#attachCV, input[type="file"][accept*=".pdf"]').first();
      await file.waitFor({ state: 'attached', timeout: 30000 });
      const fileName = basename(resume.path);
      const isFirstPartyNaukriUrl = rawUrl => {
        try {
          const host = new URL(rawUrl).hostname.toLowerCase();
          return host === 'naukri.com' || host.endsWith('.naukri.com');
        } catch {
          return false;
        }
      };
      const uploadResponse = page.waitForResponse(
        r => isFirstPartyNaukriUrl(r.url()) &&
          /file|resume|upload|attach/i.test(r.url()) &&
          ['POST', 'PUT'].includes(r.request().method()) &&
          r.status() >= 200 && r.status() < 300,
        { timeout: 20000 },
      ).catch(() => null);
      await file.setInputFiles({ name: fileName, mimeType: 'application/pdf', buffer: resume.buffer });
      const selected = await file.evaluate(input => [...input.files].map(item => ({ name: item.name, size: item.size })));
      const uploadConfirmation = await Promise.race([
        page.getByText(/Resume has been successfully uploaded|uploaded successfully/i)
          .waitFor({ state: 'visible', timeout: 30000 })
          .then(() => 'visible_confirmation'),
        uploadResponse.then(resp => (resp ? 'http_2xx_response' : new Promise(() => {}))),
      ]);
      if (!uploadConfirmation) {
        throw Error('Naukri resume upload was not confirmed');
      }
      const cardVisible = await page.getByText(fileName, { exact: false }).first().isVisible().catch(() => false);
      const inputMatches = selected.length === 1 && selected[0].size === resume.buffer.length && selected[0].name === fileName;
      if (!inputMatches && !cardVisible) {
        throw Error('Naukri resume upload readback mismatch');
      }
      recordSharedProfileResumeUpload(ledgerPath, 'naukri', {
        resumeSha256: resume.sha256,
        fileName,
        accountHash,
      });
      evidence.resume_upload = {
        confirmed: true,
        skipped: false,
        bytes: resume.buffer.length,
        resume_sha256: resume.sha256,
        shared_profile_asset: true,
      };
    });
    if (!evidence.resume_upload?.skipped) {
      evidence.resume_capture = await capture(page, 'naukri-resume-uploaded');
    }

    await benchmark.measure('naukri.final_job_validation', async () => {
      if (!evidence.resume_upload?.skipped) {
        await rateGovernor?.waitIfCoolingDown?.('naukri');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      recordGates(await pauseForHumanGate(page, {
        site: 'naukri',
        stage: 'final_job_validation',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Naukri login or setup is required',
        rateGovernor,
      }));
      const { classification: fresh } = await inspectJob(page, job, command.expectedTitle);
      if (directOnly && fresh.status === 'employer_redirect_entry') {
        evidence.status = 'blocked_external_redirect';
        evidence.blocked_reason = 'external_ats_redirect_final_validation';
        const err = new Error(
          `blocked_external_redirect: Naukri ${fresh.status} points to external ATS (${fresh.external_destination_host || 'company_site'})`,
        );
        err.status = 'blocked_external_redirect';
        err.code = 'blocked_external_redirect';
        throw err;
      }
      if (fresh.status !== 'native_apply_entry') {
        throw Error('Naukri posting switched away from native Apply');
      }
    });
    const resolvedApply = await resolveControlWithLadder(page, {
      site: 'naukri',
      controlName: 'apply_button',
      tiers: NAUKRI_APPLY_TIERS,
      ledgerPath,
      url: page.url(),
    });
    const apply = resolvedApply.locator;

    attempt = claimPilotAttempt(ledgerPath, {
      site: 'naukri',
      jobUrl: job.url,
      resumePath: resume.path,
      resumeSha256: resume.sha256,
      batchId: command.batchId,
    });
    evidence.attempt_id = attempt.id;

    await benchmark.measure('naukri.submit_to_confirmation', async () => {
      await rateGovernor?.waitIfCoolingDown?.('naukri');

      let externalRedirectHit = null;
      let resolveExternalRedirect = null;
      const externalRedirectPromise = new Promise(resolve => {
        resolveExternalRedirect = resolve;
      });
      const trackedPopups = new Set();

      const flagExternalIfDisallowed = (urlStr, source, popupPage = null) => {
        if (!directOnly || typeof urlStr !== 'string') return false;
        const trimmed = urlStr.trim();
        if (!trimmed || trimmed === 'about:blank' || trimmed.startsWith('about:')) return false;
        const verdict = isHostAllowedForSite(trimmed, 'naukri', { directOnly: true });
        if (!verdict.allowed) {
          if (!externalRedirectHit) {
            externalRedirectHit = {
              source,
              host: verdict.host,
              reason: verdict.reason,
              url: trimmed,
            };
            resolveExternalRedirect?.('external_ats_redirect_detected');
          }
          if (popupPage && !popupPage.isClosed()) {
            popupPage.close().catch(() => null);
          }
          return true;
        }
        return false;
      };

      const attachPopupGuard = newPage => {
        if (!directOnly || !newPage || newPage === page || trackedPopups.has(newPage)) return;
        trackedPopups.add(newPage);
        if (flagExternalIfDisallowed(newPage.url(), 'popup', newPage)) return;
        newPage.on('framenavigated', frame => {
          if (frame === newPage.mainFrame()) {
            flagExternalIfDisallowed(frame.url(), 'popup', newPage);
          }
        });
        newPage.on('request', req => {
          if (req.isNavigationRequest() && req.frame() === newPage.mainFrame()) {
            flagExternalIfDisallowed(req.url(), 'popup', newPage);
          }
        });
      };

      const onFrameNavigated = frame => {
        if (frame === page.mainFrame()) {
          flagExternalIfDisallowed(frame.url(), 'same_tab');
        }
      };

      const onMainRequest = req => {
        if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
          flagExternalIfDisallowed(req.url(), 'same_tab');
        }
      };

      if (directOnly) {
        page.on('popup', attachPopupGuard);
        context.on('page', attachPopupGuard);
        page.on('framenavigated', onFrameNavigated);
        page.on('request', onMainRequest);
      }

      try {
        // Tag pre-existing generic dialogs/drawers (e.g. Naukri's "Report this job" modal)
        // BEFORE clicking Apply so generic fallback detection ignores them while genuine
        // `[class*="chatbot" i]` drawers remain allowed.
        await page.evaluate(({ primarySel, fallbackSel, preexistingAttr }) => {
          for (const el of document.querySelectorAll(`[${preexistingAttr}]`)) {
            el.removeAttribute(preexistingAttr);
          }
          for (const el of document.querySelectorAll(fallbackSel)) {
            if (el.matches?.(primarySel)) continue;
            el.setAttribute(preexistingAttr, '1');
          }
        }, NAUKRI_DIALOG_CONFIG).catch(() => null);

        await clickApplyButton(page, apply);
        const waitConfirmationPromise = page.waitForFunction(({
          directOnlyMode,
          primarySel,
          fallbackSel,
          controlSel,
          nonAppTextPattern,
          nonAppAttrPattern,
          preexistingAttr,
        }) => {
          if (directOnlyMode) {
            const host = (location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
            const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1';
            const isNaukri = host === 'naukri.com' || host.endsWith('.naukri.com');
            if (host && !isLocal && !isNaukri) {
              return 'external_ats_redirect_detected';
            }
          }
          if (/\/myapply\/saveApply/i.test(location.pathname)) {
            return 'confirmed_save_apply';
          }
          const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
          const nonAppTextRe = new RegExp(nonAppTextPattern, 'i');
          const nonAppAttrRe = new RegExp(nonAppAttrPattern, 'i');
          const isVisible = el => {
            if (!el || el.getClientRects().length === 0) return false;
            const st = getComputedStyle(el);
            if (st.visibility === 'hidden' || st.display === 'none') return false;
            if (Number.parseFloat(st.opacity) === 0 || st.pointerEvents === 'none') return false;
            return true;
          };
          const isContainerVisible = el => {
            if (!isVisible(el)) return false;
            for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
              const ps = getComputedStyle(cur);
              if (ps.display === 'none' || ps.visibility === 'hidden' || Number.parseFloat(ps.opacity) === 0) {
                return false;
              }
            }
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= window.innerWidth || rect.top >= window.innerHeight) {
              return false;
            }
            return true;
          };
          const isExcludedNonAppDialog = el => {
            if (!el) return true;
            const id = String(el.id || '');
            const cls = typeof el.className === 'string' ? el.className : String(el.getAttribute?.('class') || '');
            const ariaLabel = String(el.getAttribute?.('aria-label') || '');
            if (nonAppAttrRe.test(id) || nonAppAttrRe.test(cls) || nonAppAttrRe.test(ariaLabel)) {
              return true;
            }
            return nonAppTextRe.test(norm(el.innerText || el.textContent));
          };
          const text = norm(document.body?.innerText);
          if (/\bapplied to\s*["“]|you have successfully applied|applied successfully|application submitted/i.test(text)) {
            return 'confirmed_text';
          }
          if ([...document.querySelectorAll('#already-applied, .already-applied, button, [role="button"]')]
            .some(b => isVisible(b) && /^(?:already )?applied$/i.test(norm(b.innerText)))) {
            return 'applied_button';
          }
          if ([...document.querySelectorAll(primarySel)].some(cand => isContainerVisible(cand) && !isExcludedNonAppDialog(cand))) {
            return 'questionnaire_opened';
          }
          if ([...document.querySelectorAll(fallbackSel)].some(cand =>
            cand.getAttribute(preexistingAttr) !== '1' &&
            isContainerVisible(cand) &&
            !isExcludedNonAppDialog(cand) &&
            [...cand.querySelectorAll(controlSel)].some(el => {
              if (el.tagName === 'INPUT' && el.type === 'search') return false;
              if (isVisible(el)) return true;
              if (el.id) {
                const lbl = cand.querySelector(`label[for="${CSS.escape(el.id)}"]`);
                if (isVisible(lbl)) return true;
              }
              return false;
            }),
          )) {
            return 'questionnaire_opened';
          }
          return false;
        }, {
          ...NAUKRI_DIALOG_CONFIG,
          directOnlyMode: directOnly,
        }, { timeout: 30000 })
          .then(async handle => {
            const val = await handle.jsonValue();
            await handle.dispose();
            return val;
          })
          .catch(err => {
            if (externalRedirectHit) return 'external_ats_redirect_detected';
            throw err;
          });

        let outcome = await (directOnly
          ? Promise.race([waitConfirmationPromise, externalRedirectPromise])
          : waitConfirmationPromise);

        if (directOnly) {
          flagExternalIfDisallowed(page.url(), 'same_tab');
          for (const popupPage of trackedPopups) {
            if (!popupPage.isClosed()) {
              flagExternalIfDisallowed(popupPage.url(), 'popup', popupPage);
            }
          }
          if (externalRedirectHit || outcome === 'external_ats_redirect_detected') {
            for (const popupPage of trackedPopups) {
              if (!popupPage.isClosed()) {
                await popupPage.close().catch(() => null);
              }
            }
            const host = externalRedirectHit?.host || (() => {
              try { return new URL(page.url()).hostname; } catch { return 'external'; }
            })();
            evidence.external_redirect = externalRedirectHit ?? {
              source: 'same_tab',
              host,
              reason: 'external_host_blocked',
              url: page.url(),
            };
            const err = new Error(`external_ats_redirect_detected: Naukri Apply redirected to disallowed external host (${host})`);
            err.status = 'external_ats_redirect_detected';
            err.code = 'external_ats_redirect_detected';
            throw err;
          }
        }

        if (outcome === 'questionnaire_opened') {
          const chatTrace = [];
          const chatOutcome = await tryHandleChatbot(page, ledger.candidate_facts, chatTrace, {
            attemptId: attempt.id,
            postingId: job.posting_id,
            jobUrl: job.url,
            ledgerPath,
            savedAnswers: Array.isArray(ledger.saved_form_answers) ? ledger.saved_form_answers : [],
            openRouterCache: Array.isArray(ledger.openrouter_fact_map_cache) ? [...ledger.openrouter_fact_map_cache] : [],
            requestHandover,
            openRouter: {
              key: command.openRouterKey ?? process.env.OPENROUTER_API_KEY,
              fetcher: command.openRouterFetcher,
              modelId: command.openRouterModelId,
            },
          });
          evidence.chatbot_trace = chatTrace;
          if (directOnly) {
            flagExternalIfDisallowed(page.url(), 'same_tab');
            if (externalRedirectHit) {
              evidence.external_redirect = externalRedirectHit;
              const err = new Error(`external_ats_redirect_detected: Naukri Apply redirected to disallowed external host (${externalRedirectHit.host})`);
              err.status = 'external_ats_redirect_detected';
              err.code = 'external_ats_redirect_detected';
              throw err;
            }
          }
          if (chatOutcome === 'confirmed_text' || chatOutcome === 'applied_button') {
            outcome = `chatbot_${chatOutcome}`;
          } else {
            throw Error('Naukri application questionnaire opened; explicit candidate answers required');
          }
        }
        evidence.confirmation = {
          url: page.url(),
          signal: outcome,
          observed_at: new Date().toISOString(),
        };
        rateGovernor?.recordSuccess?.('naukri');
      } finally {
        if (directOnly) {
          page.off('popup', attachPopupGuard);
          context.off('page', attachPopupGuard);
          page.off('framenavigated', onFrameNavigated);
          page.off('request', onMainRequest);
        }
      }
    });
    evidence.confirmation_capture = await capture(page, 'naukri-submitted-confirmation');

    await benchmark.measure('naukri.history_reconciliation', async () => {
      if (command.deferHistoryReconciliation === true &&
          ['confirmed_text', 'applied_button', 'confirmed_save_apply', 'chatbot_confirmed_text', 'chatbot_applied_button'].includes(evidence.confirmation?.signal)) {
        evidence.history = { deferred_to_batch_end: true, confirmed_url: page.url() };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('naukri');
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForFunction(() => {
        const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
        return [...document.querySelectorAll('#already-applied, .already-applied, button, [role="button"]')].some(b => /^(?:already )?applied$/i.test(norm(b.innerText))) ||
          /\b(?:you have |you've )?already applied\b/i.test(norm(document.body?.innerText));
      }, null, { timeout: 30000 });
      evidence.history = { url: page.url(), verified_applied_state: true };
    });
    evidence.history_capture = await capture(page, 'naukri-applied-history');
    if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
    evidence.status = 'submitted';
    const evidencePath = writeAdapterEvidence(ledgerPath, 'naukri', attempt, evidence);
    updatePilotAttempt(ledgerPath, attempt.id, { status: 'submitted', evidencePath });
    return { status: 'submitted', attemptId: attempt.id, job, evidencePath };
  } catch (error) {
    if (attempt) {
      evidence.failure_capture = await capture(page, 'naukri-failure').catch(() => null);
      evidence.status = 'unconfirmed';
      evidence.error_type = error.name;
      evidence.observed_url = page.url();
      evidence.failed_at = new Date().toISOString();
      const evidencePath = writeAdapterEvidence(ledgerPath, 'naukri', attempt, evidence);
      updatePilotAttempt(ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
    }
    const closeBtn = page.locator('[class*="chatbot"] .crossIcon, [class*="chatbot"] [class*="close"], [class*="chatbot_Drawer"] button[aria-label*="close" i]').first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click({ timeout: 1500 }).catch(() => null);
    }
    throw error;
  } finally {
    page.off('dialog', onDialog);
    unsubscribeRate?.();
    if (ownPage) await page.close().catch(() => null);
  }
}
