import { basename } from 'node:path';
import { classifyObservedPage } from '../naukri.mjs';
import { canonicalJob, claimPilotAttempt, updatePilotAttempt } from '../pilot_guard.mjs';
import {
  normalize, reviewedResume, validatePilotRun, verifyExpectedHeading, writeAdapterEvidence,
} from './_shared.mjs';

async function inspectJob(page, job, expectedTitle) {
  if (canonicalJob('naukri', page.url()).key !== job.key) {
    throw Error('Naukri posting identity changed');
  }
  await verifyExpectedHeading(page, expectedTitle);
  const snapshot = await page.evaluate(() => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const headings = [...document.querySelectorAll('h1,h2,h3')].filter(visible).map(el => norm(el.innerText)).filter(Boolean);
    const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible).map(el => norm(el.innerText)).filter(Boolean);
    const inputs = [...document.querySelectorAll('input')].map(el => ({ type: el.type || 'text' }));
    return { headings, buttons, inputs };
  });
  const classification = classifyObservedPage(snapshot);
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
  return classification;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function resolveDeterministicFact(questionText, facts = {}) {
  const q = normalize(questionText).toLowerCase();
  if (!q) return null;
  if (/\b(?:current|present|existing)\s*(?:ctc|salary|compensation|package)\b/i.test(q) && facts.current_ctc_lpa != null) {
    return String(facts.current_ctc_lpa);
  }
  if (/\b(?:expected|desired)\s*(?:ctc|salary|compensation|package)\b/i.test(q) && facts.expected_ctc_lpa != null) {
    return String(facts.expected_ctc_lpa);
  }
  if (/\bnotice\s*period\b|\bhow\s*soon\s*can\s*you\s*join\b|\bserving\s*notice\b/i.test(q)) {
    if (/\bdays\b/i.test(q) && facts.notice_days != null) return String(facts.notice_days);
    if (facts.notice_period_label) return String(facts.notice_period_label);
    if (facts.notice_days != null) return String(facts.notice_days);
  }
  const skillMatch = q.match(/\b(?:years?\s*(?:of\s*)?(?:relevant\s*)?experience\s*(?:do\s*you\s*have\s*)?(?:in|with|on)|experience\s*(?:in|with|on))\s+([a-z0-9.+#/\s-]{2,40})[?.,]?/i);
  if (skillMatch && facts.skill_experience_years) {
    const phrase = skillMatch[1].trim();
    const skills = Object.entries(facts.skill_experience_years)
      .sort((a, b) => b[0].length - a[0].length);
    for (const [skill, years] of skills) {
      if (new RegExp(`\\b${escapeRegex(skill)}\\b`, 'i').test(phrase)) {
        return String(years);
      }
    }
  }
  if (/\b(?:total|overall|years?\s*of)\s*(?:work\s*|relevant\s*)?experience\b/i.test(q) && facts.experience_years != null) {
    return String(facts.experience_years);
  }
  if (/\b(?:current\s*(?:city|location)|where\s*are\s*you\s*(?:located|based))\b/i.test(q) && facts.city) {
    return String(facts.city);
  }
  return null;
}

async function readLatestBotQuestion(drawer) {
  const botMsgs = drawer.locator('.botMsg, .botItem .msg');
  const count = await botMsgs.count();
  if (count > 0) {
    for (let i = count - 1; i >= 0; i--) {
      const msg = normalize(await botMsgs.nth(i).innerText().catch(() => ''));
      if (!msg || /thank you for showing interest|kindly answer all/i.test(msg)) continue;
      return msg;
    }
  }
  return normalize(await drawer.innerText().catch(() => ''));
}

async function tryHandleChatbot(page, facts, trace = []) {
  let previousPrompt = '';
  for (let round = 0; round < 10; round++) {
    if (/\/myapply\/saveApply/i.test(page.url())) {
      trace.push({ round, outcome: 'confirmed_save_apply' });
      return 'confirmed_text';
    }
    const bodyText = normalize(await page.locator('body').innerText().catch(() => ''));
    if (/\bapplied to\s*["“]|you have successfully applied|applied successfully|application submitted/i.test(bodyText)) {
      trace.push({ round, outcome: 'confirmed_text_body' });
      return 'confirmed_text';
    }
    const appliedBtn = page.getByRole('button', { name: /^(?:already )?applied$/i }).filter({ visible: true });
    if (await appliedBtn.count() > 0) {
      trace.push({ round, outcome: 'applied_button' });
      return 'applied_button';
    }

    const drawer = page.locator('[class*="chatbot_Drawer"], [class*="_chatBotContainer"], [class*="chatbot"], [class*="apply-dialog"]').filter({ visible: true }).first();
    if (await drawer.count() === 0 || !await drawer.isVisible().catch(() => false)) {
      if (round < 2) {
        await page.waitForTimeout(300);
        continue;
      }
      trace.push({ round, outcome: 'drawer_not_visible' });
      return null;
    }

    const drawerText = normalize(await drawer.innerText().catch(() => ''));
    if (/you have successfully applied|applied successfully|application submitted/i.test(drawerText)) {
      trace.push({ round, outcome: 'confirmed_text_drawer' });
      return 'confirmed_text';
    }

    const questionText = await readLatestBotQuestion(drawer);
    const inputs = drawer.locator('input[type="text"]:visible, input[type="number"]:visible, textarea:visible, [contenteditable="true"]:visible');
    const inputCount = await inputs.count();
    const radios = drawer.locator('input[type="radio"]:visible');
    const radioCount = await radios.count();
    const stepLog = { round, questionText, inputCount, radioCount };
    trace.push(stepLog);
    if (inputCount === 0 && radioCount === 0) {
      stepLog.note = 'no_controls_wait';
      await page.waitForTimeout(500);
      continue;
    }
    if (radioCount > 0) {
      stepLog.note = 'radio_present';
      return 'unverified_questionnaire';
    }

    if (questionText && questionText === previousPrompt) {
      stepLog.note = 'prompt_repeated';
      return 'unverified_questionnaire';
    }

    for (let i = 0; i < inputCount; i++) {
      const inp = inputs.nth(i);
      const isEditableDiv = await inp.evaluate(el => el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA').catch(() => false);
      const existing = isEditableDiv
        ? normalize(await inp.innerText().catch(() => ''))
        : normalize(await inp.inputValue().catch(() => ''));
      if (existing) continue;
      const answer = await resolveDeterministicFact(questionText || drawerText, facts);
      stepLog.resolvedAnswer = answer ?? null;
      if (!answer) return 'unverified_questionnaire';
      if (isEditableDiv) {
        await inp.click();
        await inp.pressSequentially(answer, { delay: 10 });
      } else {
        await inp.fill(answer);
      }
    }
    const submitBtn = drawer.locator('button:visible, [role="button"]:visible, .sendMsg:visible')
      .filter({ hasText: /^(?:save|submit|next|send|continue)$/i }).first();
    if (await submitBtn.count() === 0) {
      stepLog.note = 'no_submit_btn';
      return 'unverified_questionnaire';
    }
    stepLog.submitParentDisabled = await submitBtn.evaluate(el =>
      Boolean(el.disabled || el.classList?.contains('disabled') || el.parentElement?.classList?.contains('disabled'))
    ).catch(() => false);
    previousPrompt = questionText;
    await submitBtn.click();
    stepLog.clicked = true;
    await page.waitForTimeout(1000);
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

export async function run({ context, ledgerPath, capture, benchmark, command }) {
  const { ledger, job } = validatePilotRun(ledgerPath, 'naukri', command);
  const resume = reviewedResume(command);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  let attempt;
  let profileMatchesLedger = false;
  let observedProfile = null;
  const evidence = {
    site: 'naukri',
    posting_id: job.posting_id,
    job_url: job.url,
    title: command.expectedTitle,
    resume_sha256: resume.sha256,
  };
  try {
    await benchmark.measure('naukri.identity_verification', async () => {
      await page.goto('https://www.naukri.com/mnjuser/profile', {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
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
      profileMatchesLedger = bodyText.includes(ledger.candidate) &&
        bodyText.toLowerCase().includes(ledger.email.toLowerCase());
      const mixedAuthorized = ledger.sites?.naukri?.status === 'mixed_profile_test_authorized';
      if (!profileMatchesLedger && !mixedAuthorized) {
        throw Error('Naukri profile identity mismatch');
      }
      evidence.identity = {
        profile_matches_ledger: profileMatchesLedger,
        mixed_profile_test_authorized: mixedAuthorized,
        observed_email_domain: observedProfile?.observed_email?.split('@')[1] ?? null,
      };
    }, { category: 'setup' });
    evidence.profile_capture = await capture(page, 'naukri-profile-verified');

    let classification;
    await benchmark.measure('naukri.job_preflight', async () => {
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      classification = await inspectJob(page, job, command.expectedTitle);
      evidence.classification = classification;
    });
    evidence.job_capture = await capture(page, 'naukri-job-preflight');

    if (command.execute !== true) {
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

    await benchmark.measure('naukri.resume_upload', async () => {
      await page.goto('https://www.naukri.com/mnjuser/profile', { waitUntil: 'load', timeout: 45000 });
      await page.getByText('Resume headline', { exact: false }).first().waitFor({ state: 'visible', timeout: 30000 });
      const file = page.locator('#attachCV, input[type="file"][accept*=".pdf"]').first();
      await file.waitFor({ state: 'attached', timeout: 30000 });
      const fileName = basename(resume.path);
      const uploadResponse = page.waitForResponse(
        r => /file|resume|upload|attach/i.test(r.url()) && ['POST', 'PUT'].includes(r.request().method()) && r.status() < 400,
        { timeout: 20000 },
      ).catch(() => null);
      await file.setInputFiles({ name: fileName, mimeType: 'application/pdf', buffer: resume.buffer });
      const selected = await file.evaluate(input => [...input.files].map(item => ({ name: item.name, size: item.size })));
      await Promise.race([
        page.getByText(/Resume has been successfully uploaded|uploaded successfully/i)
          .waitFor({ state: 'visible', timeout: 30000 }),
        uploadResponse.then(resp => resp ? true : new Promise(() => {})),
      ]);
      const cardVisible = await page.getByText(fileName, { exact: false }).first().isVisible().catch(() => false);
      const inputMatches = selected.length === 1 && selected[0].size === resume.buffer.length && selected[0].name === fileName;
      if (!inputMatches && !cardVisible) {
        throw Error('Naukri resume upload readback mismatch');
      }
      evidence.resume_upload = { confirmed: true, bytes: resume.buffer.length, shared_profile_asset: true };
    });
    evidence.resume_capture = await capture(page, 'naukri-resume-uploaded');

    await benchmark.measure('naukri.final_job_validation', async () => {
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const fresh = await inspectJob(page, job, command.expectedTitle);
      if (fresh.status !== 'native_apply_entry') {
        throw Error('Naukri posting switched away from native Apply');
      }
    });
    const apply = page.getByRole('button', { name: 'Apply', exact: true }).filter({ visible: true });
    if (await apply.count() < 1) throw Error('Naukri Apply button unavailable');

    attempt = claimPilotAttempt(ledgerPath, {
      site: 'naukri',
      jobUrl: job.url,
      resumePath: resume.path,
      resumeSha256: resume.sha256,
      batchId: command.batchId,
    });
    evidence.attempt_id = attempt.id;

    await benchmark.measure('naukri.submit_to_confirmation', async () => {
      await apply.first().click();
      const handle = await page.waitForFunction(() => {
        if (/\/myapply\/saveApply/i.test(location.pathname)) {
          return 'confirmed_save_apply';
        }
        const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
        const text = norm(document.body?.innerText);
        if (/\bapplied to\s*["“]|you have successfully applied|applied successfully|application submitted/i.test(text)) {
          return 'confirmed_text';
        }
        if ([...document.querySelectorAll('button')].some(b => /^(?:already )?applied$/i.test(norm(b.innerText)))) {
          return 'applied_button';
        }
        if (document.querySelector('[class*="chatbot_Drawer"],[class*="_chatBotContainer"],[class*="chatbot"],[class*="apply-dialog"],[role="dialog"] input,[role="dialog"] [role="radiogroup"]')) {
          return 'questionnaire_opened';
        }
        return false;
      }, null, { timeout: 30000 });
      let outcome = await handle.jsonValue();
      await handle.dispose();
      if (outcome === 'questionnaire_opened') {
        const chatTrace = [];
        const chatOutcome = await tryHandleChatbot(page, ledger.candidate_facts, chatTrace);
        evidence.chatbot_trace = chatTrace;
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
    });
    evidence.confirmation_capture = await capture(page, 'naukri-submitted-confirmation');

    await benchmark.measure('naukri.history_reconciliation', async () => {
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForFunction(() => {
        const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
        return [...document.querySelectorAll('button')].some(b => /^(?:already )?applied$/i.test(norm(b.innerText))) ||
          /\b(?:you have |you've )?already applied\b/i.test(norm(document.body?.innerText));
      }, null, { timeout: 30000 });
      evidence.history = { url: page.url(), verified_applied_state: true };
    });
    evidence.history_capture = await capture(page, 'naukri-applied-history');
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
    throw error;
  } finally {
    await page.close().catch(() => null);
  }
}
