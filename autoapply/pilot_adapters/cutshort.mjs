import { basename } from 'node:path';
import {
  findSavedFormAnswer, resolveExtendedDeterministicFact, resolveExtendedOptionSelection,
} from '../form_answers.mjs';
import {
  canonicalJob, claimPilotAttempt, hashProfileIdentity, recordSavedFormAnswerUse,
  recordSharedProfileResumeUpload, updatePilotAttempt, upsertSavedFormAnswer,
} from '../pilot_guard.mjs';
import { matchSkillYears, resolveDeterministicFact, resolveOptionSelection } from './naukri.mjs';
import { prepareTailoredResumeForJob } from '../resume_tailor.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  getCachedIdentity,
  inspectExternalApplyControl,
  invalidateCachedIdentity,
  normalize,
  pauseForHumanGate,
  resolveControlWithLadder,
  resolveExternalPortalRedirect,
  reviewedResume,
  setCachedIdentity,
  shouldReuseSharedProfileResume,
  validatePilotRun,
  verifyExpectedHeading,
  writeAdapterEvidence,
} from './_shared.mjs';

const closedPattern = /already applied|application (?:has been )?submitted|job (?:expired|closed|no longer accepting|no longer available)|no longer accepting applications|position (?:is )?(?:closed|filled)/i;

async function dismissTransientOverlays(page) {
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('#mixpanel-notification-overlay, [id^="mixpanel-notification"]')) {
      el.remove();
    }
  }).catch(() => null);
}

async function scrollCenter(locator) {
  await locator.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest' })).catch(() => null);
}

async function clickWithOverlayGuard(page, locator, { timeout = 8000 } = {}) {
  await locator.waitFor({ state: 'visible', timeout });
  await dismissTransientOverlays(page);
  await scrollCenter(locator);
  const beforeUrl = page.url();
  try {
    await locator.click({ timeout: Math.min(timeout, 500), noWaitAfter: true });
  } catch {
    if (page.url() !== beforeUrl) return;
    await dismissTransientOverlays(page);
    await scrollCenter(locator);
    try {
      await locator.click({ force: true, timeout: Math.min(timeout, 1500), noWaitAfter: true });
    } catch {
      if (page.url() !== beforeUrl) return;
      await locator.evaluate(el => {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.click();
      }, null, { timeout: 1500 }).catch(() => null);
    }
  }
}

async function waitForApplyOutcome(page, { includeAllJobsRedirect = false, includeModal = false, timeout = 15000 } = {}) {
  const handle = await page.waitForFunction(({ includeAllJobsRedirect: checkAllJobs, includeModal: checkModal }) => {
    if (/\/(?:login|sign[-_]?in|signup|register|auth|otp)\b/i.test(location.pathname)) return 'auth_redirect';
    if (/\/profile\/matches\/|view=survey/i.test(location.href)) return 'survey_redirect';
    if (checkAllJobs && /\/profile\/all-jobs/i.test(location.href)) return 'all_jobs_redirect';
    const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
    if (/application(?: has been)? submitted|successfully applied|you have applied|application sent|message sent|applied successfully|already applied|view conversation/i.test(text)) {
      return 'confirmed_text';
    }
    const appliedBtn = [...document.querySelectorAll('button, [role="button"]')]
      .find(b => /^(?:already )?applied$/i.test((b.innerText ?? '').trim()));
    if (appliedBtn) return 'applied_button';
    if (checkModal && document.querySelector('[role="dialog"], [class*="modal"], #modal__content')) return 'modal_opened';
    return false;
  }, { includeAllJobsRedirect, includeModal }, { timeout }).catch(() => null);
  if (!handle) return null;
  const value = await handle.jsonValue();
  await handle.dispose();
  return value;
}

async function waitForPostSaveOutcome(page, preSaveUrl, {
  timeout = 20000,
  hadAchievementsBefore = false,
  detectDirectApply = false,
} = {}) {
  const handle = await page.waitForFunction(({ initialUrl, hadAch, checkDirect }) => {
    if (/\/(?:login|sign[-_]?in|signup|register|auth|otp)\b/i.test(location.pathname)) return 'auth_redirect';
    if (/\/profile\/matches\/|view=survey/i.test(location.href)) return 'survey_redirect';
    const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
    if (/application(?: has been)? submitted|successfully applied|you have applied|application sent|message sent|applied successfully|already applied|view conversation/i.test(text)) {
      return 'confirmed_text';
    }
    const appliedBtn = [...document.querySelectorAll('button, [role="button"]')]
      .find(b => /^(?:already )?applied$/i.test((b.innerText ?? '').trim()));
    if (appliedBtn) return 'applied_button';
    if (location.href !== initialUrl) return 'post_save_redirect';
    const dialogVisible = [...document.querySelectorAll('[role="dialog"], #modal__content')]
      .some(el => el.offsetParent !== null || el.getBoundingClientRect().height > 0);
    const applyNowVisible = [...document.querySelectorAll('button')]
      .some(b => /^apply now$/i.test((b.innerText ?? '').trim()) && (b.offsetParent !== null || b.getBoundingClientRect().height > 0));
    if (!dialogVisible && !applyNowVisible) return 'card_dismissed';
    if (!hadAch) {
      const ach = document.querySelector('textarea[name="achievements"]');
      if (ach && (ach.offsetParent !== null || ach.getBoundingClientRect().height > 0)) {
        return 'modal_next_step';
      }
    }
    if (checkDirect && /You are applying for/i.test(text)) {
      const sendBtn = [...document.querySelectorAll('button')]
        .find(b => /^send$/i.test((b.innerText ?? '').trim()) && (b.offsetParent !== null || b.getBoundingClientRect().height > 0));
      if (sendBtn) return 'modal_direct_apply';
    }
    return false;
  }, { initialUrl: preSaveUrl, hadAch: hadAchievementsBefore, checkDirect: detectDirectApply }, { timeout }).catch(() => null);
  if (!handle) return null;
  const value = await handle.jsonValue();
  await handle.dispose();
  return value;
}

async function handleDirectApplyDialog(page, ledger, resume, preSaveUrl, evidence) {
  const modalRoot = page.locator('#modal__content, [role="dialog"]').filter({ visible: true }).first();
  const modalText = normalize(await modalRoot.innerText().catch(() => ''));
  if (!/\bpdf\b|Upload another resume/i.test(modalText)) {
    const fallbackUpload = await uploadModalResumeIfPresent(page, resume);
    if (fallbackUpload) evidence.modal_resume_upload = fallbackUpload;
  }
  const msgBox = page.locator('textarea[name="message"]').filter({ visible: true }).first();
  if (ledger.sites?.cutshort?.intro_message && await msgBox.count() > 0 && !(await msgBox.inputValue()).trim()) {
    await scrollCenter(msgBox);
    await msgBox.fill(String(ledger.sites.cutshort.intro_message));
  }
  const sendBtn = page.getByRole('button', { name: /^Send$/i }).filter({ visible: true }).first();
  const sendLogger = attachUploadResponseLogger(page);
  try {
    await clickWithOverlayGuard(page, sendBtn);
    return await waitForPostSaveOutcome(page, preSaveUrl, { timeout: 20000 });
  } finally {
    const sendResponses = await sendLogger.stop();
    evidence.post_save_responses = [...(evidence.post_save_responses ?? []), ...sendResponses];
  }
}

async function clickAndWaitOutcome(page, locator, opts) {
  await clickWithOverlayGuard(page, locator);
  const firstTimeout = Math.min(opts.timeout ?? 20000, 10000);
  let outcome = await waitForApplyOutcome(page, { ...opts, timeout: firstTimeout });
  if (!outcome && await locator.isVisible().catch(() => false)) {
    await clickWithOverlayGuard(page, locator);
    outcome = await waitForApplyOutcome(page, opts);
  }
  if (!outcome) {
    throw Error('Timed out waiting for Cutshort apply outcome');
  }
  return outcome;
}

const CUTSHORT_APPLY_TIERS = [
  {
    name: 'role-button-Apply-to-this-job',
    locator: page => page.getByRole('button', { name: /^Apply to this job$/i }).filter({ visible: true }),
  },
  {
    name: 'role-button-Apply-now',
    locator: page => page.getByRole('button', { name: /^Apply now$/i }).filter({ visible: true }),
  },
  {
    name: 'button-hasText-Apply',
    locator: page => page.locator('button, [role="button"]').filter({ hasText: /^Apply(?: to this job| now)?$/i }).filter({ visible: true }),
  },
];

async function verifyJob(page, job, expectedTitle, { ledgerPath = null, allowLoopback = false } = {}) {
  if (canonicalJob('cutshort', page.url()).key !== job.key) {
    throw Error('Cutshort posting identity changed');
  }
  await verifyExpectedHeading(page, expectedTitle);
  const body = normalize(await page.locator('body').innerText());
  if (closedPattern.test(body)) {
    throw Error('Posting is already applied, unavailable or uncertain');
  }
  const applied = page.getByRole('button', { name: /^(?:already )?applied$/i }).filter({ visible: true });
  if (await applied.count() > 0) {
    throw Error('Posting already shows Applied');
  }
  const externalPreview = await inspectExternalApplyControl(page, {
    sourceSite: 'cutshort',
    allowLoopback,
  });
  if (externalPreview.found &&
      await page.locator('button, [role="button"]').filter({ hasText: /^Apply(?: to this job| now)?$/i }).filter({ visible: true }).count() === 0) {
    return { mode: 'external_redirect', locator: null, externalPreview };
  }
  const resolved = await resolveControlWithLadder(page, {
    site: 'cutshort',
    controlName: 'apply_button',
    tiers: CUTSHORT_APPLY_TIERS,
    ledgerPath,
    url: page.url(),
  });
  return { mode: 'native', locator: resolved.locator, externalPreview: null };
}

async function attachPdfViaTrigger(page, trigger, resume, { hasFallback = false } = {}) {
  const isUploadReq = req => ['POST', 'PUT'].includes(req.method()) && !/mixpanel|hubspot|google|analytics|segment/i.test(req.url());
  const createUploadWatcher = (maxMs, { idleNoReqMs = 200, matchCutshortOnly = false } = {}) => {
    let sawRequest = false;
    let inFlight = 0;
    let settled = false;
    let resolveDone;
    const donePromise = new Promise(r => { resolveDone = r; });
    const finish = val => {
      if (settled) return;
      settled = true;
      resolveDone(val);
    };
    let errorSettleTimer = null;
    const scheduleErrorSettle = () => {
      if (errorSettleTimer) clearTimeout(errorSettleTimer);
      errorSettleTimer = setTimeout(async () => {
        if (settled || inFlight > 0) return;
        const stillUpdating = await page.getByText(/updating resume|uploading/i).first().isVisible().catch(() => false);
        if (!stillUpdating && inFlight === 0) finish(null);
      }, 150);
      errorSettleTimer.unref?.();
    };
    const onReq = req => {
      if (!isUploadReq(req)) return;
      if (matchCutshortOnly && !req.url().includes('cutshort')) return;
      sawRequest = true;
      inFlight += 1;
      if (errorSettleTimer) {
        clearTimeout(errorSettleTimer);
        errorSettleTimer = null;
      }
    };
    const onRes = res => {
      const req = res.request();
      if (!isUploadReq(req)) return;
      if (matchCutshortOnly && !res.url().includes('cutshort')) return;
      sawRequest = true;
      inFlight = Math.max(0, inFlight - 1);
      if (res.status() < 400) {
        finish(res);
      } else if (inFlight === 0) {
        scheduleErrorSettle();
      }
    };
    const onReqFailed = req => {
      if (!isUploadReq(req)) return;
      if (matchCutshortOnly && !req.url().includes('cutshort')) return;
      inFlight = Math.max(0, inFlight - 1);
      if (inFlight === 0) scheduleErrorSettle();
    };
    page.on('request', onReq);
    page.on('response', onRes);
    page.on('requestfailed', onReqFailed);
    const toastPromise = page.getByText(/uploaded|updated/i).waitFor({ state: 'visible', timeout: maxMs })
      .then(() => finish('toast')).catch(() => null);
    let maxTimer = null;
    let idleTimer = null;
    const waitResult = async () => {
      try {
        maxTimer = setTimeout(() => finish(null), maxMs);
        maxTimer.unref?.();
        idleTimer = setTimeout(async () => {
          if (settled || sawRequest) return;
          const stillUpdating = await page.getByText(/updating resume|uploading/i).first().isVisible().catch(() => false);
          if (!stillUpdating && !sawRequest) finish(null);
        }, idleNoReqMs);
        idleTimer.unref?.();
        return await donePromise;
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        if (maxTimer) clearTimeout(maxTimer);
        if (errorSettleTimer) clearTimeout(errorSettleTimer);
        page.off('request', onReq);
        page.off('response', onRes);
        page.off('requestfailed', onReqFailed);
        void toastPromise;
      }
    };
    return { waitResult };
  };

  let file = page.locator('input[type="file"][accept*=".pdf"], input[type="file"]').first();
  if (await file.count() === 0 && trigger && await trigger.count() > 0) {
    const chooserTimeout = hasFallback ? 450 : 2500;
    const chooserPromise = page.waitForEvent('filechooser', { timeout: chooserTimeout }).catch(() => null);
    await clickWithOverlayGuard(page, trigger.first());
    const chooser = await chooserPromise;
    if (chooser) {
      const watcher = createUploadWatcher(6000, { idleNoReqMs: 180 });
      await chooser.setFiles({ name: basename(resume.path), mimeType: 'application/pdf', buffer: resume.buffer });
      const uploadResult = await watcher.waitResult();
      const updatingLoc = page.getByText('Updating resume...', { exact: false }).first();
      if (await updatingLoc.isVisible().catch(() => false)) {
        await updatingLoc.waitFor({ state: 'hidden', timeout: 20000 }).catch(() => null);
      }
      return { confirmed: Boolean(uploadResult), via: 'filechooser', bytes: resume.buffer.length, shared_profile_asset: true };
    }
    file = page.locator('input[type="file"][accept*=".pdf"], input[type="file"]').first();
  }
  await file.waitFor({ state: 'attached', timeout: hasFallback ? 300 : 1500 });
  const watcher = createUploadWatcher(15000, { idleNoReqMs: 180, matchCutshortOnly: true });
  await file.setInputFiles({ name: basename(resume.path), mimeType: 'application/pdf', buffer: resume.buffer });
  const uploadResult = await watcher.waitResult();
  const selected = await file.evaluate(input => [...input.files].map(item => ({ name: item.name, size: item.size })));
  if (selected.length !== 1 || selected[0].size !== resume.buffer.length ||
      selected[0].name !== basename(resume.path)) {
    throw Error('Cutshort resume upload readback mismatch');
  }
  return { confirmed: Boolean(uploadResult), via: 'input', bytes: selected[0].size, shared_profile_asset: true };
}

function sanitizeResponseSnippet(rawText) {
  const redacted = String(rawText ?? '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[redacted-jwt]')
    .replace(/\b(cookie|set-cookie|token|authorization|session|secret|password|api[_-]?key)\s*[:=]\s*["']?[^\s"',;}{]+/gi, '$1=[redacted]');
  return normalize(redacted).slice(0, 300);
}

function attachUploadResponseLogger(page) {
  const responses = [];
  const pending = [];
  const onResponse = r => {
    if (!['POST', 'PUT'].includes(r.request().method())) return;
    if (/mixpanel|hubspot|google|analytics|segment/i.test(r.url())) return;
    let u;
    try {
      u = new URL(r.url());
    } catch {
      return;
    }
    const entry = {
      method: r.request().method(),
      status: r.status(),
      url: `${u.host}${u.pathname}`,
    };
    responses.push(entry);
    if (r.status() >= 400 && /cutshort\.io/i.test(u.hostname)) {
      pending.push(
        r.text()
          .then(body => {
            const snippet = sanitizeResponseSnippet(body);
            if (snippet) entry.bodySnippet = snippet;
          })
          .catch(() => null),
      );
    }
  };
  page.on('response', onResponse);
  return {
    responses,
    async stop() {
      page.off('response', onResponse);
      if (pending.length > 0) await Promise.allSettled(pending);
      return responses;
    },
  };
}

const existingProfileResumeCache = new WeakMap();

async function uploadResumeOnCutshort(page, resume, {
  skipIfAttached = false,
  requestHandover,
  jobUrl = null,
  recordGates = null,
} = {}) {
  await page.goto('https://cutshort.io/profile/candidate-dashboard', { waitUntil: 'domcontentloaded', timeout: 45000 });
  const gateRes = await pauseForHumanGate(page, {
    site: 'cutshort',
    stage: 'resume_upload',
    jobUrl,
    expectedPathPrefix: '/profile/',
    requestHandover,
    reloadUrl: 'https://cutshort.io/profile/candidate-dashboard',
    notReadyMessage: 'Cutshort login or setup is required',
  });
  if (typeof recordGates === 'function') recordGates(gateRes);
  await Promise.race([
    page.locator('[data-intercom-target="tc-resume-button"], button:has-text("Update resume"), a[href*="/profile/edit-signal/"], :text("Step 2:")')
      .first().waitFor({ state: 'visible', timeout: 20000 }),
    page.locator('input[type="file"]').first().waitFor({ state: 'attached', timeout: 20000 }),
  ]).catch(() => null);
  if (/\/profile\/matches\/|view=survey/i.test(page.url())) {
    throw Error('Cutshort talent card Step 2 onboarding must be completed before upload');
  }
  if (skipIfAttached) {
    const existingIndicator = page.locator(
      '[data-intercom-target="tc-resume-button"], button:has-text("Update resume"), a[href*="/profile/edit-signal/"]',
    ).filter({ visible: true }).first();
    const hasExistingIndicator = await existingIndicator.count() > 0;
    const hasExistingResumeText = hasExistingIndicator || await page.evaluate(() => {
      const text = document.body?.innerText ?? '';
      return /\b\S+\.(?:pdf|docx)\b/i.test(text)
        || /\b(?:View|Download|Change)\s+resume\b/i.test(text);
    }).catch(() => false);
    if (hasExistingResumeText) {
      return { confirmed: true, via: 'existing_profile_resume', shared_profile_asset: true, responses: [] };
    }
  }
  const logger = attachUploadResponseLogger(page);
  try {
    const updateBtn = page.getByRole('button', { name: /^Update resume$/i }).filter({ visible: true });
    const editLink = page.locator('a[href*="/profile/edit-signal/"]').first();
    const hasEditLink = await editLink.count() > 0;
    if (await page.locator('input[type="file"]').count() > 0 || await updateBtn.count() > 0) {
      try {
        const res = await attachPdfViaTrigger(page, updateBtn, resume, { hasFallback: hasEditLink });
        return { ...res, responses: await logger.stop() };
      } catch (err) {
        if (!hasEditLink) throw err;
      }
    }
    if (!hasEditLink) throw Error('Cutshort resume upload control unavailable');
    const href = await editLink.getAttribute('href');
    await page.goto(new URL(href, 'https://cutshort.io').toString(), { waitUntil: 'domcontentloaded', timeout: 45000 });
    const changeBtn = page.getByText('Change', { exact: true }).filter({ visible: true });
    const res = await attachPdfViaTrigger(page, changeBtn, resume);
    return { ...res, responses: await logger.stop() };
  } finally {
    await logger.stop();
  }
}

export function buildCollegeMatcher(collegeValue) {
  const raw = String(collegeValue ?? '').trim();
  const firstSegment = raw.split(',')[0].trim();
  const query = firstSegment || raw;
  const tokens = raw
    .split(/[,()\-|/]+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2);
  const source = tokens.length ? tokens : (raw ? [raw] : []);
  const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = source.length
    ? new RegExp(source.map(escapeRegExp).join('|'), 'i')
    : /(?!)/;
  return { query, pattern };
}

export function formatNoticeEndDate(cutshortLedger, candidateFacts, nowMs = Date.now()) {
  for (const candidate of [cutshortLedger?.notice_end_date, candidateFacts?.notice_end_date]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  const days = cutshortLedger?.notice_period_days ?? candidateFacts?.notice_days;
  if (days == null || Number.isNaN(Number(days))) return null;
  const target = new Date(nowMs + Number(days) * 86400000);
  const dd = String(target.getDate()).padStart(2, '0');
  const mm = String(target.getMonth() + 1).padStart(2, '0');
  const yyyy = target.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

async function inspectStep2MissingFacts(page, cutshortLedger, candidateFacts) {
  const state = await page.evaluate(() => {
    const inspectDeclareLabel = labelEl => {
      if (!labelEl) return false;
      const input = labelEl.querySelector('input[type="checkbox"]');
      if (input) return Boolean(input.checked);
      const labelAria = labelEl.getAttribute('aria-checked');
      if (labelAria === 'true' || labelAria === 'false') return labelAria === 'true';
      if (labelEl.dataset?.checked === 'true' || labelEl.dataset?.checked === 'false') {
        return labelEl.dataset.checked === 'true';
      }
      const box = labelEl.querySelector('[aria-checked], [data-checked]')
        ?? [...labelEl.querySelectorAll('div')].find(d => d.querySelector('img, svg, [role="img"]'))
        ?? labelEl.querySelector('div > div')
        ?? labelEl.querySelector('div');
      if (box) {
        const boxAria = box.getAttribute('aria-checked');
        if (boxAria === 'true' || boxAria === 'false') return boxAria === 'true';
        if (box.dataset?.checked === 'true' || box.dataset?.checked === 'false') {
          return box.dataset.checked === 'true';
        }
      }
      const icon = (box ?? labelEl).querySelector('img, svg, [role="img"]');
      if (icon) {
        let cur = icon;
        while (cur && cur !== labelEl.parentElement) {
          const st = window.getComputedStyle(cur);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0) {
            return false;
          }
          if (cur === labelEl) break;
          cur = cur.parentElement;
        }
        const rect = icon.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }
      const target = box ?? labelEl;
      if (target.classList.contains('checked') || labelEl.classList.contains('checked')) {
        return true;
      }
      const bg = window.getComputedStyle(target).backgroundColor;
      return Boolean(bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent');
    };
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const curSal = document.querySelector('input[name="currentSalary"]')?.value ?? '';
    const desSal = document.querySelector('input[name="desiredSalary"]')?.value ?? '';
    const linkedin = document.querySelector('input[name="linkedinProfileLink"], input[name="linkedin"]')?.value ?? '';
    const noticeDateEl = document.querySelector('input[placeholder="dd-mm-yyyy"]');
    const noticeDateVisible = Boolean(noticeDateEl && (noticeDateEl.offsetParent !== null || noticeDateEl.getBoundingClientRect().height > 0));
    const noticeDateEmpty = noticeDateVisible && !(noticeDateEl.value ?? '').trim();
    const declareLabel = [...document.querySelectorAll('label')]
      .find(l => /I hereby declare/i.test(l.innerText ?? ''));
    const declareVisible = Boolean(
      declareLabel && (declareLabel.offsetParent !== null || declareLabel.getBoundingClientRect().height > 0),
    );
    const declareUnchecked = declareVisible && !inspectDeclareLabel(declareLabel);
    const achEl = document.querySelector('textarea[name="achievements"]');
    const achVisible = Boolean(achEl && (achEl.offsetParent !== null || achEl.getBoundingClientRect().height > 0));
    const achievementsEmpty = achVisible && !(achEl.value ?? '').trim();
    const text = norm(document.body?.innerText);
    return {
      isStep2: /Step 2:\s*Complete your talent card/i.test(text),
      currentSalaryEmpty: !curSal.trim(),
      desiredSalaryEmpty: !desSal.trim(),
      linkedinEmpty: !linkedin.trim(),
      noticeDateEmpty,
      declareUnchecked,
      achievementsEmpty,
    };
  });
  const missing = [];
  if (state.isStep2) {
    if (state.currentSalaryEmpty && !cutshortLedger?.current_salary_lpa) missing.push('current_salary_lpa');
    if (state.desiredSalaryEmpty && !cutshortLedger?.desired_salary_lpa) missing.push('desired_salary_lpa');
    if ((cutshortLedger?.notice_period_days ?? candidateFacts?.notice_days) == null) missing.push('notice_period_days');
    if (state.linkedinEmpty && !cutshortLedger?.linkedin_url) missing.push('linkedin_url');
  }
  if (state.noticeDateEmpty && !formatNoticeEndDate(cutshortLedger, candidateFacts)) {
    missing.push('notice_end_date');
  }
  if (state.declareUnchecked && cutshortLedger?.profile_accuracy_user_confirmed !== true) {
    missing.push('profile_accuracy_user_confirmed');
  }
  if (state.achievementsEmpty && !cutshortLedger?.achievements) {
    missing.push('achievements');
  }
  return missing;
}

async function uploadModalResumeIfPresent(page, resume) {
  if (!resume) return null;
  let fieldset = page.locator('form fieldset').filter({ hasText: /\bResume/i }).first();
  if (await fieldset.count() === 0) {
    fieldset = page.locator('fieldset').filter({ hasText: /\bResume/i }).first();
  }
  const hasFieldset = await fieldset.count() > 0;
  const uploadTrigger = hasFieldset
    ? fieldset.getByText(/^Upload resume$/i).filter({ visible: true }).first()
    : page.locator('form').getByText(/^Upload resume$/i).filter({ visible: true }).first();
  if (await uploadTrigger.count() === 0) return null;

  const logger = attachUploadResponseLogger(page);
  let triggered = false;
  let responses = [];
  const resumeFileName = basename(resume.path);
  try {
    await scrollCenter(uploadTrigger);
    try {
      await attachPdfViaTrigger(page, uploadTrigger, resume);
      triggered = true;
    } catch (err) {
      const wrapper = hasFieldset
        ? fieldset.locator('span, button').filter({ hasText: /Upload resume/i }).filter({ visible: true }).first()
        : null;
      if (!wrapper || await wrapper.count() === 0) throw err;
      await scrollCenter(wrapper);
      await attachPdfViaTrigger(page, wrapper, resume);
      triggered = true;
    }
    const alreadyFailed = (logger.responses ?? []).some(r => /save-resume-in-user/i.test(r.url) && r.status >= 400);
    if (!alreadyFailed) {
      let timerId;
      const saveErrorPromise = new Promise(resolve => {
        const checkErr = r => {
          if (r.status() >= 400 && /save-resume-in-user/i.test(r.url())) {
            page.off('response', checkErr);
            clearTimeout(timerId);
            resolve('save_error');
          }
        };
        page.on('response', checkErr);
        timerId = setTimeout(() => { page.off('response', checkErr); resolve(null); }, 25000);
        timerId.unref?.();
      });
      const waitUploadedPromise = page.waitForFunction(({ fileName }) => {
        const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
        const fieldsets = [...document.querySelectorAll('form fieldset, fieldset')];
        const fs = fieldsets.find(el => /\bResume/i.test(el.innerText ?? ''));
        const text = norm(fs ? fs.innerText : (document.querySelector('form')?.innerText ?? document.body?.innerText));
        if (/updating resume|uploading/i.test(text)) return false;
        if (fileName && text.includes(fileName)) return true;
        return /\.(?:pdf|docx?)\b|\b(Change|View|Remove|Uploaded)\b/i.test(text);
      }, { fileName: resumeFileName }, { timeout: 25000 }).catch(() => null);
      await Promise.race([waitUploadedPromise, saveErrorPromise]);
      clearTimeout(timerId);
    }
  } finally {
    responses = await logger.stop();
  }

  const stillVisible = await uploadTrigger.isVisible().catch(() => false);
  const fieldsetText = hasFieldset ? normalize(await fieldset.innerText().catch(() => '')) : '';
  const positiveSignal = Boolean(
    (resumeFileName && fieldsetText.includes(resumeFileName)) ||
    /\.(?:pdf|docx?)\b|\b(Change|View|Remove|Uploaded)\b/i.test(fieldsetText),
  );
  const cleared = hasFieldset ? positiveSignal : (positiveSignal || !stillVisible);
  return { attempted: true, triggered, cleared, responses, fieldsetText };
}

async function completeStep2IfPresent(page, cutshortLedger, candidateFacts, resume, { onBeforeSave } = {}) {
  const missing = await inspectStep2MissingFacts(page, cutshortLedger, candidateFacts);
  if (missing.length > 0) return { completed: false, missing, modalResumeUpload: null };

  const modalResumeUpload = await uploadModalResumeIfPresent(page, resume);

  if (cutshortLedger?.current_salary_lpa != null) {
    const cur = page.locator('input[name="currentSalary"]');
    if (await cur.count() && !(await cur.inputValue()).trim()) {
      await cur.fill(String(cutshortLedger.current_salary_lpa));
    }
  }
  if (cutshortLedger?.desired_salary_lpa != null) {
    const des = page.locator('input[name="desiredSalary"]');
    if (await des.count() && !(await des.inputValue()).trim()) {
      await des.fill(String(cutshortLedger.desired_salary_lpa));
    }
  }
  if (cutshortLedger?.linkedin_url) {
    const li = page.locator('input[name="linkedinProfileLink"], input[name="linkedin"]').first();
    if (await li.count() && !(await li.inputValue()).trim()) {
      await scrollCenter(li);
      await li.fill(String(cutshortLedger.linkedin_url));
    }
  }
  const noticeDateInp = page.locator('input[placeholder="dd-mm-yyyy"]').filter({ visible: true }).first();
  if (cutshortLedger?.employment_status && await noticeDateInp.count() === 0) {
    const statusOpt = page.getByText(cutshortLedger.employment_status, { exact: true }).filter({ visible: true });
    if (await statusOpt.count()) await clickWithOverlayGuard(page, statusOpt.first());
  }
  if (await noticeDateInp.count() > 0 && !(await noticeDateInp.inputValue()).trim()) {
    const endDate = formatNoticeEndDate(cutshortLedger, candidateFacts);
    if (endDate) {
      await scrollCenter(noticeDateInp);
      await noticeDateInp.fill(endDate);
      await noticeDateInp.press('Enter').catch(() => null);
      await noticeDateInp.evaluate(el => el.blur()).catch(() => null);
    }
  }
  const collegeInp = page.locator('input[placeholder*="institute" i]').first();
  if (cutshortLedger?.college && await collegeInp.count()) {
    const { query, pattern } = buildCollegeMatcher(cutshortLedger.college);
    if (query) {
      await collegeInp.fill(query);
      const opt = page.getByText(pattern).filter({ visible: true }).first();
      if (await opt.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false)) {
        await clickWithOverlayGuard(page, opt);
      }
    }
  }
  if (cutshortLedger?.profile_accuracy_user_confirmed === true) {
    const declareLabel = page.locator('label').filter({ hasText: /I hereby declare/i }).filter({ visible: true }).first();
    if (await declareLabel.count() > 0) {
      await scrollCenter(declareLabel);
      const declareBox = declareLabel.locator('input[type="checkbox"]').first();
      if (await declareBox.count() > 0) {
        if (!(await declareBox.isChecked().catch(() => false))) {
          await declareBox.check({ force: true }).catch(() => null);
          if (!(await declareBox.isChecked().catch(() => false))) {
            await clickWithOverlayGuard(page, declareLabel).catch(() => null);
          }
        }
      } else {
        const getSnapshot = () => declareLabel.evaluate(labelEl => {
          const box = labelEl.querySelector('[aria-checked], [data-checked]')
            ?? [...labelEl.querySelectorAll('div')].find(d => d.querySelector('img, svg, [role="img"]'))
            ?? labelEl.querySelector('div > div')
            ?? labelEl.querySelector('div');
          const classSignature = [labelEl.className || '', box?.className || ''].join('|');
          const labelAria = labelEl.getAttribute('aria-checked');
          const boxAria = box?.getAttribute('aria-checked') ?? null;
          const ariaChecked = labelAria ?? boxAria;
          const icon = (box ?? labelEl).querySelector('img, svg, [role="img"]');
          let iconVisible = false;
          if (icon) {
            let visible = true;
            let cur = icon;
            while (cur && cur !== labelEl.parentElement) {
              const st = window.getComputedStyle(cur);
              if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0) {
                visible = false;
                break;
              }
              if (cur === labelEl) break;
              cur = cur.parentElement;
            }
            if (visible) {
              const rect = icon.getBoundingClientRect();
              iconVisible = rect.width > 0 && rect.height > 0;
            }
          }
          const labelData = labelEl.dataset?.checked;
          const boxData = box?.dataset?.checked;
          let checked;
          if (labelAria === 'true' || labelAria === 'false') {
            checked = labelAria === 'true';
          } else if (labelData === 'true' || labelData === 'false') {
            checked = labelData === 'true';
          } else if (boxAria === 'true' || boxAria === 'false') {
            checked = boxAria === 'true';
          } else if (boxData === 'true' || boxData === 'false') {
            checked = boxData === 'true';
          } else if (icon) {
            checked = iconVisible;
          } else {
            const target = box ?? labelEl;
            const hasCheckedClass = target.classList.contains('checked') || labelEl.classList.contains('checked');
            const bg = window.getComputedStyle(target).backgroundColor;
            checked = hasCheckedClass || Boolean(bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent');
          }
          return { checked, classSignature, ariaChecked, iconVisible };
        }).catch(() => ({ checked: false, classSignature: '', ariaChecked: null, iconVisible: false }));

        const beforeSnapshot = await getSnapshot();
        if (!beforeSnapshot.checked) {
          const boxTarget = declareLabel.locator('div').first();
          if (await boxTarget.count() > 0) {
            await clickWithOverlayGuard(page, boxTarget).catch(() => null);
          } else {
            await clickWithOverlayGuard(page, declareLabel).catch(() => null);
          }
          const declareHandle = await declareLabel.elementHandle().catch(() => null);
          if (declareHandle) {
            await page.waitForFunction(({ el, prevClass }) => {
              const inp = el.querySelector('input[type="checkbox"]');
              if (inp && inp.checked) return true;
              const box = el.querySelector('div');
              if (box && box.getAttribute('aria-checked') === 'true') return true;
              const curClass = `${el.className || ''}|${box?.className || ''}`;
              return curClass !== prevClass;
            }, { el: declareHandle, prevClass: beforeSnapshot.classSignature }, { timeout: 250 }).catch(() => null);
          }
          const afterSnapshot = await getSnapshot();
          if (
            !afterSnapshot.checked &&
            afterSnapshot.classSignature === beforeSnapshot.classSignature &&
            afterSnapshot.iconVisible === beforeSnapshot.iconVisible
          ) {
            await declareLabel.evaluate(el => el.click()).catch(() => null);
          }
        }
      }
    }
  }
  const achInp = page.locator('textarea[name="achievements"]').filter({ visible: true }).first();
  if (cutshortLedger?.achievements && await achInp.count() > 0 && !(await achInp.inputValue()).trim()) {
    await scrollCenter(achInp);
    await achInp.fill(String(cutshortLedger.achievements));
  }
  if (typeof onBeforeSave === 'function') onBeforeSave();
  const saveBtn = page.getByRole('button', { name: /^Save and continue$/i }).filter({ visible: true }).first();
  if (await saveBtn.count()) await clickWithOverlayGuard(page, saveBtn);
  if (!/\/profile\/matches\/|view=survey/i.test(page.url())) {
    return { completed: true, missing: [], modalResumeUpload };
  }
  await page.waitForFunction(() => {
    if (!/\/profile\/matches\/|view=survey/i.test(location.href)) return true;
    const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
    return /application(?: has been)? submitted|successfully applied|you have applied|applied successfully/i.test(text);
  }, null, { timeout: 1500 }).catch(() => null);
  const stillSurvey = /\/profile\/matches\/|view=survey/i.test(page.url());
  return { completed: !stillSurvey, missing: [], modalResumeUpload };
}

export function matchExperienceYearsToBucket(years, optionLabels = []) {
  const num = Number(years);
  if (!Number.isFinite(num) || num < 0 || !Array.isArray(optionLabels) || optionLabels.length === 0) {
    return null;
  }
  const parsed = optionLabels.map(raw => {
    const label = normalize(raw);
    const low = label.toLowerCase();
    if (/not much|none|no experience|fresher|0\s*years?/i.test(low)) {
      return { label, min: 0, max: 0.49 };
    }
    if (/6\s*months?\s*[-–to]+\s*1\s*year|<\s*1\s*year|less than 1/i.test(low)) {
      return { label, min: 0.5, max: 1 };
    }
    const plus = /(\d+(?:\.\d+)?)\s*\+\s*years?|more than\s*(\d+(?:\.\d+)?)\s*years?|>\s*(\d+(?:\.\d+)?)/i.exec(low);
    if (plus) {
      const m = Number(plus[1] ?? plus[2] ?? plus[3]);
      return { label, min: m, max: Infinity };
    }
    const range = /(\d+(?:\.\d+)?)\s*[-–to]+\s*(\d+(?:\.\d+)?)\s*years?/i.exec(low);
    if (range) {
      return { label, min: Number(range[1]), max: Number(range[2]) };
    }
    return null;
  }).filter(Boolean);

  if (parsed.length === 0) return null;
  // Prefer upper-matching bucket on exact boundary (e.g. 2y -> "2-3 years" before "1-2 years")
  const exact = parsed.filter(b => num >= b.min && num <= b.max);
  if (exact.length > 0) {
    exact.sort((a, b) => b.min - a.min);
    return exact[0].label;
  }
  const highest = parsed.reduce((acc, b) => (b.min > acc.min ? b : acc), parsed[0]);
  if (num >= highest.min && highest.max === Infinity) return highest.label;
  return null;
}

export function computeRemainingNoticeDays(facts = {}, nowMs = Date.now()) {
  if (typeof facts.notice_end_date === 'string' && facts.notice_end_date.trim()) {
    const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(facts.notice_end_date.trim());
    if (m) {
      const targetMs = Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
      const diff = Math.ceil((targetMs - nowMs) / 86400000);
      if (Number.isFinite(diff) && diff >= 0 && diff <= 180) return diff;
    }
  }
  if (facts.notice_days != null && Number.isFinite(Number(facts.notice_days))) {
    return Number(facts.notice_days);
  }
  return null;
}

export function matchJoiningDaysToBucket(days, optionLabels = []) {
  const num = Number(days);
  if (!Number.isFinite(num) || num < 0 || !Array.isArray(optionLabels) || optionLabels.length === 0) {
    return null;
  }
  const parsed = optionLabels.map(raw => {
    const label = normalize(raw);
    const low = label.toLowerCase();
    if (/immediat/i.test(low)) return { label, min: 0, max: 7 };
    const dayRange = /(\d+)\s*[-–to]+\s*(\d+)\s*days?/i.exec(low);
    if (dayRange) return { label, min: Number(dayRange[1]), max: Number(dayRange[2]) };
    const withinDays = /(?:within|less than|<=?)\s*(\d+)\s*days?/i.exec(low);
    if (withinDays) return { label, min: 0, max: Number(withinDays[1]) };
    const monthRange = /(\d+)\s*[-–to]+\s*(\d+)\s*months?/i.exec(low);
    if (monthRange) return { label, min: Number(monthRange[1]) * 30, max: Number(monthRange[2]) * 30 };
    const singleMonth = /(\d+)\s*months?/i.exec(low);
    if (singleMonth) {
      const m = Number(singleMonth[1]);
      return { label, min: Math.max(0, (m - 1) * 30), max: m * 30 };
    }
    const plusDays = /(\d+)\s*\+\s*days?|more than\s*(\d+)\s*days?/i.exec(low);
    if (plusDays) return { label, min: Number(plusDays[1] ?? plusDays[2]), max: Infinity };
    return null;
  }).filter(Boolean);

  if (parsed.length === 0) return null;
  const match = parsed.find(b => num >= b.min && num <= b.max);
  return match ? match.label : null;
}

export async function completeCutshortPostApplyQuestionnaire(page, ledger, ledgerPath, evidence, {
  requestHandover = null,
  command = {},
} = {}) {
  const facts = {
    ...(ledger?.candidate_facts ?? {}),
    ...(ledger?.sites?.cutshort?.notice_end_date && !ledger?.candidate_facts?.notice_end_date
      ? { notice_end_date: ledger.sites.cutshort.notice_end_date }
      : {}),
  };
  const convLink = page.locator('a[href*="/profile/conversations/candidate"], a[href*="/profile/candidate-conversations"]')
    .filter({ hasText: /View conversation/i })
    .filter({ visible: true })
    .first();
  let threadUrl = null;
  if (await convLink.count() > 0) {
    const href = await convLink.getAttribute('href').catch(() => null);
    if (href) {
      threadUrl = new URL(href, 'https://cutshort.io').toString();
      await page.goto(threadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
    }
  } else if (!/candidate-conversations|conversations\/candidate/i.test(page.url())) {
    return { present: false, reason: 'no_conversation_link' };
  } else {
    threadUrl = page.url();
  }

  const form = page.locator('#message_response_type_screening ~ div form, form:has(ol[role="list"] li[role="listitem"])').first();
  await form.waitFor({ state: 'visible', timeout: 4000 }).catch(() => null);
  if (await form.count() === 0 || !await form.isVisible().catch(() => false)) {
    return { present: false, thread_url: threadUrl };
  }

  const items = form.locator('ol[role="list"] > li[role="listitem"]');
  const itemCount = await items.count();
  const report = {
    present: true,
    thread_url: page.url(),
    questions_total: itemCount,
    answers: [],
    skipped_audio: [],
    unanswered: [],
    submitted: false,
  };
  const savedAnswers = Array.isArray(ledger?.saved_form_answers) ? ledger.saved_form_answers : [];

  for (let i = 0; i < itemCount; i++) {
    const li = items.nth(i);
    const question = normalize(await li.locator('legend, label').first().innerText().catch(() => ''));
    if (!question) continue;

    const hasRecordBtn = await li.locator('button').filter({ hasText: /^Record$/i }).count().then(c => c > 0).catch(() => false);
    const optionLoc = li.locator('fieldset [tabindex="0"]');
    const optionCount = await optionLoc.count();
    const textInput = li.locator('input[type="text"], input[type="number"], textarea').filter({ visible: true }).first();
    const hasTextInput = await textInput.count() > 0;

    if (hasRecordBtn && optionCount === 0 && !hasTextInput) {
      report.skipped_audio.push(question);
      continue;
    }

    if (optionCount > 0) {
      const rawOptionTexts = await optionLoc.allInnerTexts().catch(() => []);
      const indexedOptions = rawOptionTexts
        .map((raw, domIdx) => ({ label: normalize(raw), domIdx }))
        .filter(item => Boolean(item.label));
      const optionLabels = indexedOptions.map(item => item.label);
      let chosen = null;
      let source = null;

      const savedHit = findSavedFormAnswer(savedAnswers, question, {
        site: 'cutshort', controlType: 'radio', optionLabels,
      });
      if (savedHit?.values?.[0]) {
        chosen = savedHit.values[0];
        source = savedHit.source || 'saved_qa';
        if (ledgerPath && savedHit.id) {
          try { recordSavedFormAnswerUse(ledgerPath, savedHit.id, { alias: savedHit.matchType === 'fuzzy' ? question : null }); } catch {}
        }
      }

      if (!chosen) {
        const skillHit = matchSkillYears(question, facts);
        if (skillHit?.years != null) {
          const bucket = matchExperienceYearsToBucket(skillHit.years, optionLabels);
          if (bucket) {
            chosen = bucket;
            source = `deterministic_skill_bucket:${skillHit.skill}`;
          }
        }
      }

      if (!chosen && /\b(?:how soon|join|notice|expect you to join)\b/i.test(question)) {
        const remDays = computeRemainingNoticeDays(facts);
        if (remDays != null) {
          const bucket = matchJoiningDaysToBucket(remDays, optionLabels);
          if (bucket) {
            chosen = bucket;
            source = `deterministic_joining_bucket:${remDays}d`;
          }
        }
      }

      if (!chosen) {
        const detOpts = resolveOptionSelection(question, optionLabels, facts)
          ?? resolveExtendedOptionSelection(question, optionLabels, facts);
        if (detOpts?.length) {
          chosen = detOpts[0];
          source = 'deterministic_option';
        }
      }

      if (!chosen && command.handoverPostApply === true && typeof requestHandover === 'function') {
        const reply = await requestHandover({
          kind: 'form_question',
          site: 'cutshort',
          posting_id: evidence?.posting_id,
          jobUrl: evidence?.job_url,
          questionText: question,
          controlType: 'radio',
          options: optionLabels,
        });
        const rawReply = reply && !reply.abort
          ? (reply.value ?? reply.answer ?? (Array.isArray(reply.values) ? reply.values[0] : null))
          : null;
        if (typeof rawReply === 'string' && rawReply.trim()) {
          const matchedOpt = optionLabels.find(o => o.toLowerCase() === rawReply.trim().toLowerCase());
          if (matchedOpt) {
            chosen = matchedOpt;
            source = 'handover';
            if (reply.saveAnswer !== false && reply.saveToBank !== false && ledgerPath) {
              try {
                upsertSavedFormAnswer(ledgerPath, {
                  question, answer: matchedOpt, site: 'cutshort', controlType: 'radio', source: 'handover',
                });
              } catch {}
            }
          }
        }
      }

      if (chosen) {
        const targetEntry = indexedOptions.find(o => o.label.toLowerCase() === chosen.toLowerCase());
        if (targetEntry) {
          const optEl = optionLoc.nth(targetEntry.domIdx);
          await scrollCenter(optEl);
          await optEl.click({ timeout: 5000 }).catch(() => optEl.evaluate(el => el.click()));
          report.answers.push({ question, answer: targetEntry.label, source, type: 'choice' });
        } else {
          report.unanswered.push({ question, options: optionLabels, reason: 'option_not_found' });
        }
      } else {
        report.unanswered.push({ question, options: optionLabels, reason: 'no_verified_match' });
      }
      continue;
    }

    if (hasTextInput) {
      let value = null;
      let source = null;
      const savedHit = findSavedFormAnswer(savedAnswers, question, { site: 'cutshort', controlType: 'text' });
      if (savedHit?.values?.[0]) {
        value = savedHit.values[0];
        source = savedHit.source || 'saved_qa';
        if (ledgerPath && savedHit.id) {
          try { recordSavedFormAnswerUse(ledgerPath, savedHit.id, { alias: savedHit.matchType === 'fuzzy' ? question : null }); } catch {}
        }
      }
      if (!value) {
        const det = await resolveDeterministicFact(question, facts) ?? resolveExtendedDeterministicFact(question, facts);
        if (det) {
          value = det;
          source = 'deterministic';
        }
      }
      if (!value && command.handoverPostApply === true && typeof requestHandover === 'function') {
        const reply = await requestHandover({
          kind: 'form_question',
          site: 'cutshort',
          posting_id: evidence?.posting_id,
          jobUrl: evidence?.job_url,
          questionText: question,
          controlType: 'text',
          options: [],
        });
        const rawReply = reply && !reply.abort
          ? (reply.value ?? reply.answer ?? (Array.isArray(reply.values) ? reply.values[0] : null))
          : null;
        if (rawReply != null && String(rawReply).trim()) {
          value = normalize(rawReply);
          source = reply.source || 'handover';
          if (reply.saveAnswer !== false && reply.saveToBank !== false && ledgerPath) {
            try {
              upsertSavedFormAnswer(ledgerPath, {
                question, answer: value, site: 'cutshort', controlType: 'text', source,
              });
            } catch {}
          }
        }
      }
      if (value) {
        await scrollCenter(textInput);
        await textInput.fill(String(value));
        report.answers.push({ question, answer: String(value), source, type: 'text' });
      } else {
        report.unanswered.push({ question, type: 'text', reason: 'no_verified_match' });
      }
    }
  }

  if (report.answers.length > 0 && report.unanswered.length === 0) {
    const submitBtn = form.getByRole('button', { name: /^Submit$/i }).filter({ visible: true }).first();
    if (await submitBtn.count() > 0) {
      await clickWithOverlayGuard(page, submitBtn).catch(() => submitBtn.evaluate(el => el.click()));
      await Promise.race([
        submitBtn.waitFor({ state: 'hidden', timeout: 1500 }),
        form.locator('.input-error-flag').first().waitFor({ state: 'visible', timeout: 1500 }),
      ]).catch(() => null);
      const stillHasSubmit = await submitBtn.isVisible().catch(() => false);
      const errorFlags = await form.locator('.input-error-flag').filter({ visible: true }).allInnerTexts().catch(() => []);
      report.submitted = !stillHasSubmit && errorFlags.length === 0;
      if (errorFlags.length > 0) {
        report.validation_errors = errorFlags.map(normalize).filter(Boolean);
      }
    }
  }
  return report;
}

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
  const { ledger, job } = validatePilotRun(ledgerPath, 'cutshort', command);
  let resume = reviewedResume(command);
  const ownPage = !reusedPage;
  const page = reusedPage ?? await context.newPage();
  if (ownPage) page.setDefaultTimeout(15000);
  const unsubscribeRate = rateGovernor?.attachResponseTelemetry?.(page, 'cutshort') ?? null;
  if (command.trimTrackers === true) {
    await attachSafeTrackerTrimming(page);
  }
  let attempt;
  let handoffOwnsPage = false;
  const resolvedGates = [];
  const recordGates = res => {
    if (res?.gates?.length) resolvedGates.push(...res.gates);
    return res;
  };
  const evidence = {
    site: 'cutshort',
    posting_id: job.posting_id,
    job_url: job.url,
    title: command.expectedTitle,
    resume_sha256: resume.sha256,
  };

  const runIdentityVerification = async () => {
    await benchmark.measure('cutshort.identity_verification', async () => {
      await rateGovernor?.waitIfCoolingDown?.('cutshort');
      await page.goto('https://cutshort.io/profile/candidate-settings/profile', {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      recordGates(await pauseForHumanGate(page, {
        site: 'cutshort',
        stage: 'identity_verification',
        jobUrl: job.url,
        expectedPathPrefix: '/profile/',
        requestHandover,
        reloadUrl: 'https://cutshort.io/profile/candidate-settings/profile',
        notReadyMessage: 'Cutshort login or setup is required',
        rateGovernor,
      }));
      await page.waitForFunction(({ name, email, firstName, allowMixed }) => {
        const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        const inputs = [...document.querySelectorAll('input')].map(el => el.value ?? '').join(' ');
        const combined = `${text} ${inputs}`;
        const exactMatch = combined.includes(name) && combined.toLowerCase().includes(email.toLowerCase());
        if (exactMatch) return true;
        if (!allowMixed) return false;
        const onProfilePath = window.location.pathname.startsWith('/profile/');
        const hasSignedInUi = /\b(?:Logout|Sign out|Dashboard|All jobs|Update resume)\b/i.test(text);
        const hasPasswordForm = [...document.querySelectorAll('input[type="password"]')]
          .some(el => el.offsetParent !== null || el.getBoundingClientRect().height > 0);
        if (!onProfilePath || !hasSignedInUi || hasPasswordForm) return false;
        const firstNameMatch = Boolean(firstName) && combined.toLowerCase().includes(firstName.toLowerCase());
        const emailMatch = Boolean(email) && combined.toLowerCase().includes(email.toLowerCase());
        return firstNameMatch || emailMatch;
      }, {
        name: ledger.candidate,
        email: ledger.email,
        firstName: String(ledger.candidate ?? '').split(/\s+/)[0],
        allowMixed: command.allowMixedProfile === true,
      }, { timeout: 30000 });
      const url = new URL(page.url());
      if (!['cutshort.io', 'www.cutshort.io'].includes(url.hostname) ||
          !url.pathname.startsWith('/profile/')) {
        throw Error('Cutshort login or setup is required');
      }
      setCachedIdentity(context, 'cutshort', { candidate: ledger.candidate, email: ledger.email });
    }, { category: 'setup' });
    evidence.profile_capture = await capture(page, 'cutshort-profile-verified');
  };

  try {
    await rateGovernor?.acquire?.('cutshort');
    const cachedIdentity = command.forceProfileCheck !== true
      ? getCachedIdentity(context, 'cutshort')
      : null;
    if (cachedIdentity) {
      evidence.identity_cached = true;
    } else {
      await runIdentityVerification();
    }

    let needsIdentityFallback = false;
    let verifiedJob = null;
    const allowLoopback = command.allowLoopbackTargets === true;
    await benchmark.measure('cutshort.job_preflight', async () => {
      await rateGovernor?.waitIfCoolingDown?.('cutshort');
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const gateRes = recordGates(await pauseForHumanGate(page, {
        site: 'cutshort',
        stage: 'job_preflight',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Cutshort login or setup is required',
        rateGovernor,
      }));
      if (gateRes?.triggered && cachedIdentity) {
        invalidateCachedIdentity(context, 'cutshort');
        needsIdentityFallback = true;
        return;
      }
      verifiedJob = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
    });
    if (needsIdentityFallback) {
      await runIdentityVerification();
      await benchmark.measure('cutshort.job_preflight_recheck', async () => {
        await rateGovernor?.waitIfCoolingDown?.('cutshort');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        verifiedJob = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
      });
    }
    evidence.suitability = await assertPageJobSuitability(page, {
      site: 'cutshort', expectedTitle: command.expectedTitle, ledger, command,
    });
    const tailoredOutcome = await prepareTailoredResumeForJob({
      page,
      site: 'cutshort',
      jobKey: job.key,
      jobTitle: command.expectedTitle,
      ledgerPath,
      ledger,
      command,
      baseResume: resume,
    });
    resume = tailoredOutcome.resume;
    evidence.tailored_resume = tailoredOutcome.tailored_resume;
    evidence.resume_sha256 = resume.sha256;
    evidence.job_capture = await capture(page, 'cutshort-job-preflight');

    const pendingOnboarding = Array.isArray(ledger.sites?.cutshort?.pending)
      ? ledger.sites.cutshort.pending
      : [];

    if (verifiedJob?.mode === 'external_redirect') {
      const preview = verifiedJob.externalPreview;
      if (preview?.staticUrl && preview.destination?.valid) {
        evidence.external_redirect_preview = {
          target_url: preview.destination.canonicalUrl || preview.destination.applyUrl,
          ats_site: preview.destination.ats,
          portal_type: preview.destination.portalType,
          tier: preview.destination.tier,
          canonical_key: preview.destination.canonicalKey,
        };
      }
      if (command.allowExternalRedirect === true) {
        const handoff = await benchmark.measure('cutshort.external_redirect_handoff', () => resolveExternalPortalRedirect({
          context,
          page,
          sourceSite: 'cutshort',
          job,
          expectedTitle: command.expectedTitle,
          preview,
          allowLoopback,
          followClick: command.followExternalRedirect !== false,
          clickStaticExternalLink: command.clickStaticExternalLink === true,
          timeoutMs: command.externalRedirectTimeoutMs ?? 12000,
          evidence,
          requestHandover,
          rateGovernor,
        }));
        if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
        if (handoff.targetPage === page && ownPage) handoffOwnsPage = true;
        return handoff;
      }
      if (command.execute !== true) {
        if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
        return {
          status: 'ready',
          job,
          apply_mode: 'external_redirect',
          onboarding_pending: pendingOnboarding,
          ...(evidence.external_redirect_preview ? { external_redirect_preview: evidence.external_redirect_preview } : {}),
          evidence,
        };
      }
      throw Error('Cutshort external company portal redirect requires allowExternalRedirect: true');
    }

    if (command.execute !== true) {
      if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
      return {
        status: 'ready',
        job,
        onboarding_pending: pendingOnboarding,
        evidence,
      };
    }

    if (pendingOnboarding.length > 0 && command.allowIncompleteOnboarding !== true) {
      throw Error(`Cutshort onboarding has pending items: ${pendingOnboarding.join(', ')}`);
    }

    const accountHash = hashProfileIdentity(ledger.email);
    await benchmark.measure('cutshort.resume_upload', async () => {
      if (shouldReuseSharedProfileResume(ledger, 'cutshort', resume.sha256, command, { accountHash })) {
        evidence.resume_upload = {
          confirmed: true,
          skipped: true,
          via: 'unchanged_shared_profile_resume',
          bytes: resume.buffer.length,
          resume_sha256: resume.sha256,
          shared_profile_asset: true,
          responses: [],
        };
        return;
      }
      if (command.skipDashboardResumeUpload === true && command.forceResumeUpload !== true && context && existingProfileResumeCache.get(context)) {
        evidence.resume_upload = {
          confirmed: true,
          skipped: true,
          via: 'existing_profile_resume',
          shared_profile_asset: true,
          responses: [],
          resume_sha256: resume.sha256,
        };
        return;
      }
      evidence.resume_upload = await uploadResumeOnCutshort(page, resume, {
        skipIfAttached: command.skipDashboardResumeUpload === true,
        requestHandover,
        jobUrl: job.url,
        recordGates,
      });
      const hasSaveResumeError = (evidence.resume_upload?.responses ?? []).some(
        r => /save-resume-in-user/i.test(r.url) && r.status >= 400,
      );
      if (hasSaveResumeError && evidence.resume_upload) {
        evidence.resume_upload.confirmed = false;
      }
      if (evidence.resume_upload?.confirmed && !hasSaveResumeError) {
        if (evidence.resume_upload.via === 'existing_profile_resume') {
          if (command.skipDashboardResumeUpload === true && command.forceResumeUpload !== true && context) {
            existingProfileResumeCache.set(context, true);
          }
        } else {
          recordSharedProfileResumeUpload(ledgerPath, 'cutshort', {
            resumeSha256: resume.sha256,
            fileName: basename(resume.path),
            accountHash,
          });
        }
      }
      if (evidence.resume_upload) {
        evidence.resume_upload.skipped = false;
        evidence.resume_upload.resume_sha256 = resume.sha256;
      }
    });
    if (!evidence.resume_upload?.skipped) {
      evidence.resume_capture = await capture(page, 'cutshort-resume-uploaded');
    }

    let apply;
    await benchmark.measure('cutshort.final_job_validation', async () => {
      if (!evidence.resume_upload?.skipped) {
        await rateGovernor?.waitIfCoolingDown?.('cutshort');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      recordGates(await pauseForHumanGate(page, {
        site: 'cutshort',
        stage: 'final_job_validation',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Cutshort login or setup is required',
        rateGovernor,
      }));
      const fresh = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
      if (fresh.mode !== 'native' || !fresh.locator) {
        throw Error('Cutshort posting switched away from native Apply');
      }
      apply = fresh.locator;
    });
    if (!apply) {
      const fresh = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
      if (fresh.mode !== 'native' || !fresh.locator) {
        throw Error('Cutshort posting switched away from native Apply');
      }
      apply = fresh.locator;
    }

    attempt = claimPilotAttempt(ledgerPath, {
      site: 'cutshort',
      jobUrl: job.url,
      resumePath: resume.path,
      resumeSha256: resume.sha256,
      batchId: command.batchId,
    });
    evidence.attempt_id = attempt.id;

    await benchmark.measure('cutshort.submit_to_confirmation', async () => {
      await rateGovernor?.waitIfCoolingDown?.('cutshort');
      let outcome = await clickAndWaitOutcome(page, apply, {
        includeAllJobsRedirect: true,
        includeModal: true,
        timeout: 25000,
      });
      if (outcome === 'all_jobs_redirect') {
        await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => null);
        const allJobsApply = page.getByRole('button', { name: /^Apply now$/i }).filter({ visible: true }).first();
        await allJobsApply.waitFor({ state: 'visible', timeout: 20000 });
        const detailMatches = await page.evaluate(({ expectedTitle, postingId }) => {
          const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
          const titleNeedle = norm(expectedTitle);
          const idNeedle = norm(postingId);
          const hrefLow = location.href.toLowerCase();
          if (idNeedle && hrefLow.includes(idNeedle)) return true;
          const bodyText = norm(document.body?.innerText);
          if (titleNeedle && bodyText.includes(titleNeedle)) return true;
          if (idNeedle && bodyText.includes(idNeedle)) return true;
          return false;
        }, { expectedTitle: command.expectedTitle ?? '', postingId: job.posting_id ?? '' });
        if (!detailMatches) {
          throw Error('Cutshort all-jobs detail panel does not match expected job');
        }
        outcome = await clickAndWaitOutcome(page, allJobsApply, {
          includeModal: true,
          timeout: 20000,
        });
      }
      if (outcome === 'modal_opened') {
        const verifyHeading = page.getByText('Please verify your data before applying', { exact: false }).first();
        const saveAndContinue = page.getByRole('button', { name: /^Save and continue$/i }).filter({ visible: true }).first();
        const directApplyHeading = page.getByText(/You are applying for/i).filter({ visible: true }).first();
        const sendBtn = page.getByRole('button', { name: /^Send$/i }).filter({ visible: true }).first();
        await Promise.race([
          Promise.all([
            verifyHeading.waitFor({ state: 'visible', timeout: 10000 }),
            saveAndContinue.waitFor({ state: 'visible', timeout: 10000 }),
          ]),
          Promise.all([
            directApplyHeading.waitFor({ state: 'visible', timeout: 10000 }),
            sendBtn.waitFor({ state: 'visible', timeout: 10000 }),
          ]),
        ]).catch(() => null);

        const preSaveUrl = page.url();
        let handledModal = false;
        if (await verifyHeading.isVisible().catch(() => false) && await saveAndContinue.isVisible().catch(() => false)) {
          handledModal = true;
          const maxScreens = 3;
          let postSave = null;
          for (let screen = 0; screen < maxScreens; screen++) {
            const hadAchievementsBefore = await page.locator('textarea[name="achievements"]')
              .filter({ visible: true }).count().then(c => c > 0).catch(() => false);
            let postSaveLogger = null;
            try {
              const modalResult = await completeStep2IfPresent(page, ledger.sites?.cutshort, ledger.candidate_facts, resume, {
                onBeforeSave: () => { postSaveLogger = attachUploadResponseLogger(page); },
              });
              if (modalResult.modalResumeUpload) {
                evidence.modal_resume_upload = modalResult.modalResumeUpload;
                const hasModalSaveError = (modalResult.modalResumeUpload.responses ?? []).some(
                  r => /save-resume-in-user/i.test(r.url) && r.status >= 400,
                );
                if (modalResult.modalResumeUpload.cleared === true && !hasModalSaveError) {
                  recordSharedProfileResumeUpload(ledgerPath, 'cutshort', {
                    resumeSha256: resume.sha256,
                    fileName: basename(resume.path),
                    accountHash,
                  });
                }
              }
              if (!modalResult.completed) {
                evidence.missing_step2_facts = modalResult.missing;
                evidence.all_jobs_modal_capture = await capture(page, 'cutshort-all-jobs-modal-missing-facts').catch(() => null);
                throw Error(`Cutshort verification modal missing required facts: ${modalResult.missing.join(', ')}`);
              }
              postSave = await waitForPostSaveOutcome(page, preSaveUrl, {
                timeout: 4000,
                hadAchievementsBefore,
                detectDirectApply: true,
              });
              if (!postSave) {
                const errCount = await page.locator('.input-error-flag').filter({ visible: true }).count().catch(() => 0);
                const canRetrySave = errCount === 0 &&
                  await saveAndContinue.isVisible().catch(() => false) &&
                  await saveAndContinue.isEnabled().catch(() => false) &&
                  !(postSaveLogger?.responses ?? []).some(r => /cutshort\.io/i.test(r.url));
                if (canRetrySave) {
                  await clickWithOverlayGuard(page, saveAndContinue);
                }
                postSave = await waitForPostSaveOutcome(page, preSaveUrl, {
                  timeout: 16000,
                  hadAchievementsBefore,
                  detectDirectApply: true,
                });
              }
            } finally {
              if (postSaveLogger) {
                const screenResponses = await postSaveLogger.stop();
                evidence.post_save_responses = [...(evidence.post_save_responses ?? []), ...screenResponses];
              }
            }
            if (postSave !== 'modal_next_step') break;
          }
          if (postSave === 'modal_direct_apply') {
            outcome = 'modal_direct_apply';
          } else if (postSave && postSave !== 'modal_next_step') {
            outcome = postSave;
          } else {
            evidence.modal_remaining_errors = await page.evaluate(() => {
              const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
              return [...document.querySelectorAll('.input-error-flag')]
                .filter(el => el.offsetParent !== null || el.getBoundingClientRect().height > 0)
                .map(el => {
                  const fs = el.closest('fieldset');
                  const label = fs?.querySelector('label')?.innerText;
                  return {
                    error: norm(el.innerText),
                    label: norm(label),
                    fieldset: norm(fs?.innerText).slice(0, 200),
                  };
                });
            }).catch(() => []);
            await scrollCenter(page.locator('.input-error-flag').filter({ visible: true }).first());
            evidence.all_jobs_modal_capture = await capture(page, 'cutshort-all-jobs-modal-after-save').catch(() => null);
            throw Error('Cutshort modal remained open after Save and continue; explicit review required');
          }
        }

        if (outcome === 'modal_direct_apply' ||
            (await directApplyHeading.isVisible().catch(() => false) && await sendBtn.isVisible().catch(() => false))) {
          handledModal = true;
          const directOutcome = await handleDirectApplyDialog(page, ledger, resume, preSaveUrl, evidence);
          if (!directOutcome) {
            evidence.all_jobs_modal_capture = await capture(page, 'cutshort-all-jobs-modal-after-send').catch(() => null);
            throw Error('Cutshort direct apply dialog remained open after Send; explicit review required');
          }
          outcome = directOutcome;
        }

        if (!handledModal) {
          evidence.all_jobs_modal_capture = await capture(page, 'cutshort-all-jobs-modal').catch(() => null);
          throw Error('Cutshort opened an interactive modal on all-jobs; explicit review required');
        }
      }
      if (outcome === 'survey_redirect') {
        const step2Result = await completeStep2IfPresent(page, ledger.sites?.cutshort, ledger.candidate_facts, resume);
        if (!step2Result.completed) {
          evidence.missing_step2_facts = step2Result.missing;
          throw Error(
            step2Result.missing.length
              ? `Cutshort redirected to Step 2 onboarding; missing facts: ${step2Result.missing.join(', ')}`
              : 'Cutshort redirected to Step 2 onboarding instead of confirming submission',
          );
        }
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        const retryVerified = await verifyJob(page, job, command.expectedTitle, { ledgerPath, allowLoopback });
        if (retryVerified.mode !== 'native' || !retryVerified.locator) {
          throw Error('Cutshort posting switched away from native Apply after Step 2 onboarding');
        }
        outcome = await clickAndWaitOutcome(page, retryVerified.locator, { timeout: 20000 });
      }
      const confirmUrl = new URL(page.url());
      if (outcome === 'auth_redirect' || /\/(?:login|sign[-_]?in|signup|register|auth|otp)\b/i.test(confirmUrl.pathname)) {
        throw Error(`Cutshort redirected to auth page instead of confirming submission (${confirmUrl.pathname})`);
      }
      if (outcome === 'survey_redirect' || /\/profile\/matches\/|view=survey/i.test(page.url())) {
        throw Error('Cutshort repeated survey_redirect instead of confirming submission');
      }
      const validConfirmSignals = new Set(['confirmed_text', 'applied_button', 'card_dismissed', 'post_save_redirect']);
      if (!validConfirmSignals.has(outcome)) {
        throw Error(`Cutshort apply ended with unconfirmed outcome: ${outcome}`);
      }
      evidence.confirmation = {
        url: page.url(),
        signal: outcome,
        observed_at: new Date().toISOString(),
      };
      rateGovernor?.recordSuccess?.('cutshort');
    });
    evidence.confirmation_capture = await capture(page, 'cutshort-submitted-confirmation');

    if (command.fillPostApplyQuestionnaire !== false) {
      await benchmark.measure('cutshort.post_apply_questionnaire', async () => {
        try {
          evidence.post_apply_questionnaire = await completeCutshortPostApplyQuestionnaire(
            page, ledger, ledgerPath, evidence, { requestHandover, command },
          );
          if (evidence.post_apply_questionnaire?.present) {
            evidence.questionnaire_capture = await capture(page, 'cutshort-post-apply-questionnaire-done').catch(() => null);
          }
        } catch (qErr) {
          evidence.post_apply_questionnaire = {
            present: true,
            submitted: false,
            error_message: String(qErr?.message ?? '').slice(0, 180),
          };
        }
      });
    }

    await benchmark.measure('cutshort.history_reconciliation', async () => {
      if (command.deferHistoryReconciliation === true &&
          ['confirmed_text', 'applied_button', 'card_dismissed', 'post_save_redirect'].includes(evidence.confirmation?.signal)) {
        evidence.history = { deferred_to_batch_end: true, confirmed_url: page.url() };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('cutshort');
      await page.goto('https://cutshort.io/profile/candidate-dashboard', {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      await page.waitForFunction(name => {
        const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        return text.includes(name) && /Conversations with companies/i.test(text);
      }, ledger.candidate, { timeout: 30000 });
      evidence.history = {
        url: page.url(),
        observed_at: new Date().toISOString(),
      };
    });
    evidence.history_capture = await capture(page, 'cutshort-dashboard-history');
    if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
    evidence.status = 'submitted';
    const evidencePath = writeAdapterEvidence(ledgerPath, 'cutshort', attempt, evidence);
    updatePilotAttempt(ledgerPath, attempt.id, { status: 'submitted', evidencePath });
    return { status: 'submitted', attemptId: attempt.id, job, evidencePath };
  } catch (error) {
    if (attempt) {
      evidence.failure_capture = await capture(page, 'cutshort-failure').catch(() => null);
      evidence.status = 'unconfirmed';
      evidence.error_type = error.name;
      evidence.observed_url = page.url();
      evidence.failed_at = new Date().toISOString();
      const evidencePath = writeAdapterEvidence(ledgerPath, 'cutshort', attempt, evidence);
      updatePilotAttempt(ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
    }
    throw error;
  } finally {
    unsubscribeRate?.();
    if (ownPage && !handoffOwnsPage) await page.close().catch(() => null);
  }
}
