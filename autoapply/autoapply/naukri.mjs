// Read-only contracts derived from observed public and signed-in Naukri controls.
const NAUKRI_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isExternalNaukriUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return false;
  let parsed;
  try {
    parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return false;
  const host = parsed.hostname.toLowerCase();
  if (host === 'naukri.com' || host.endsWith('.naukri.com') || NAUKRI_LOCAL_HOSTS.has(host)) {
    return false;
  }
  return true;
}

export function postingIdentity(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !['www.naukri.com', 'naukri.com'].includes(parsed.hostname) || parsed.username || parsed.password) {
    throw Error('Unsupported Naukri URL');
  }
  const match = /^\/job-listings-.+-(\d{12})\/?$/.exec(parsed.pathname);
  if (!match) throw Error('Missing observed posting identity');
  return {
    portal: 'naukri',
    posting_id: match[1],
    key: 'naukri:' + match[1],
    canonical_url: 'https://www.naukri.com' + parsed.pathname.replace(/\/$/, ''),
  };
}

export function classifyObservedPage({
  headings = [],
  buttons = [],
  inputs = [],
  applyHref = null,
  redirectUrl = null,
  externalRedirect = false,
} = {}) {
  if (inputs.some(f => f.type === 'password') || buttons.some(t => /^get otp$|^use otp to login$/i.test(t.trim()))) {
    return { status: 'authentication_required', auto_submit: false };
  }
  if (buttons.some(t => /^(?:already )?applied$/i.test(t.trim())) || headings.some(t => /\b(?:you have |you've )?already applied\b/i.test(t))) {
    return { status: 'already_applied_observed', reconciliation_required: true, auto_submit: false };
  }
  if (headings.some(t => /job.*(?:expired|closed|no longer available)/i.test(t))) {
    return { status: 'closed', auto_submit: false };
  }
  const externalDest = [applyHref, redirectUrl].find(isExternalNaukriUrl) ?? null;
  if (buttons.some(t => /^apply on company site$/i.test(t.trim())) || externalRedirect === true || Boolean(externalDest)) {
    return {
      status: 'employer_redirect_entry',
      final_action_semantics: 'unverified',
      possible_side_effects: ['follow_company', 'application_workflow_redirect'],
      auto_submit: false,
      ...(externalDest ? { redirect_url: externalDest } : {}),
    };
  }
  if (buttons.some(t => /^apply$/i.test(t.trim()))) {
    return {
      status: 'native_apply_entry',
      final_action_semantics: 'unverified',
      possible_side_effects: ['follow_company', 'application_workflow_start'],
      auto_submit: false,
    };
  }
  if (buttons.some(t => /^continue with google$/i.test(t.trim()))) {
    return { status: 'authentication_entry_observed', auto_submit: false };
  }
  return { status: 'public_page_only', auto_submit: false };
}

export function uniquePostings(urls) {
  const seen = new Set(), result = [];
  for (const url of urls) {
    try {
      const job = postingIdentity(url);
      if (!seen.has(job.key)) {
        seen.add(job.key);
        result.push(job);
      }
    } catch {}
  }
  return result;
}
