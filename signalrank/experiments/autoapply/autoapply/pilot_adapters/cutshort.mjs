import { basename } from 'node:path';
import { canonicalJob, claimPilotAttempt, updatePilotAttempt } from '../pilot_guard.mjs';
import {
  normalize, reviewedResume, validatePilotRun, verifyExpectedHeading, writeAdapterEvidence,
} from './_shared.mjs';

const closedPattern = /already applied|application (?:has been )?submitted|job (?:expired|closed|no longer accepting)/i;

async function verifyJob(page, job, expectedTitle) {
  if (canonicalJob('cutshort', page.url()).key !== job.key) {
    throw Error('Cutshort posting identity changed');
  }
  await verifyExpectedHeading(page, expectedTitle);
  const body = normalize(await page.locator('body').innerText());
  if (closedPattern.test(body)) {
    throw Error('Posting is already applied, unavailable or uncertain');
  }
  const applied = page.getByRole('button', { name: /^Applied$/i }).filter({ visible: true });
  if (await applied.count() > 0) {
    throw Error('Posting already shows Applied');
  }
  let buttons = page.getByRole('button', { name: /^Apply to this job$/i }).filter({ visible: true });
  if (await buttons.count() === 0) {
    buttons = page.getByRole('button', { name: /^Apply now$/i }).filter({ visible: true });
  }
  const count = await buttons.count();
  if (count < 1) throw Error('Unqualified Cutshort Apply controls');
  for (let i = count - 1; i >= 0; i--) {
    const candidate = buttons.nth(i);
    const box = await candidate.boundingBox().catch(() => null);
    if (box && box.width > 0 && box.height > 0) return candidate;
  }
  return buttons.first();
}

async function attachPdfViaTrigger(page, trigger, resume) {
  let file = page.locator('input[type="file"][accept*=".pdf"], input[type="file"]').first();
  if (await file.count() === 0 && trigger && await trigger.count() > 0) {
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 4000 }).catch(() => null);
    await trigger.first().click();
    const chooser = await chooserPromise;
    if (chooser) {
      const uploadDone = Promise.race([
        page.waitForResponse(
          r => ['POST', 'PUT'].includes(r.request().method()) && r.status() < 400 && !/mixpanel|hubspot|google|analytics|segment/i.test(r.url()),
          { timeout: 6000 },
        ).catch(() => null),
        page.getByText(/uploaded|updated/i).waitFor({ state: 'visible', timeout: 6000 }).catch(() => null),
      ]);
      await chooser.setFiles({ name: basename(resume.path), mimeType: 'application/pdf', buffer: resume.buffer });
      await uploadDone;
      await page.getByText('Updating resume...', { exact: false }).waitFor({ state: 'hidden', timeout: 20000 }).catch(() => null);
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => null);
      return { confirmed: true, via: 'filechooser', bytes: resume.buffer.length, shared_profile_asset: true };
    }
    file = page.locator('input[type="file"][accept*=".pdf"], input[type="file"]').first();
  }
  await file.waitFor({ state: 'attached', timeout: 15000 });
  const uploadDone = Promise.race([
    page.waitForResponse(
      r => r.url().includes('cutshort') && ['POST', 'PUT'].includes(r.request().method()) && r.status() < 400,
      { timeout: 15000 },
    ).catch(() => null),
    page.getByText(/uploaded|updated/i).waitFor({ state: 'visible', timeout: 15000 }).catch(() => null),
  ]);
  await file.setInputFiles({ name: basename(resume.path), mimeType: 'application/pdf', buffer: resume.buffer });
  await uploadDone;
  const selected = await file.evaluate(input => [...input.files].map(item => ({ name: item.name, size: item.size })));
  if (selected.length !== 1 || selected[0].size !== resume.buffer.length ||
      selected[0].name !== basename(resume.path)) {
    throw Error('Cutshort resume upload readback mismatch');
  }
  return { confirmed: true, via: 'input', bytes: selected[0].size, shared_profile_asset: true };
}

async function uploadResumeOnCutshort(page, resume) {
  await page.goto('https://cutshort.io/profile/candidate-dashboard', { waitUntil: 'load', timeout: 45000 });
  await page.locator('button:has-text("Update resume"), a[href*="/profile/edit-signal/"], :text("Step 2:")')
    .first().waitFor({ state: 'visible', timeout: 20000 }).catch(() => null);
  if (/\/profile\/matches\/|view=survey/i.test(page.url())) {
    throw Error('Cutshort talent card Step 2 onboarding must be completed before upload');
  }
  const updateBtn = page.getByRole('button', { name: /^Update resume$/i }).filter({ visible: true });
  if (await page.locator('input[type="file"]').count() > 0 || await updateBtn.count() > 0) {
    try {
      return await attachPdfViaTrigger(page, updateBtn, resume);
    } catch (err) {
      const editLink = page.locator('a[href*="/profile/edit-signal/"]').first();
      if (await editLink.count() === 0) throw err;
    }
  }
  const editLink = page.locator('a[href*="/profile/edit-signal/"]').first();
  if (await editLink.count() === 0) throw Error('Cutshort resume upload control unavailable');
  const href = await editLink.getAttribute('href');
  await page.goto(new URL(href, 'https://cutshort.io').toString(), { waitUntil: 'load', timeout: 45000 });
  const changeBtn = page.getByText('Change', { exact: true }).filter({ visible: true });
  return await attachPdfViaTrigger(page, changeBtn, resume);
}

async function inspectStep2MissingFacts(page, cutshortLedger) {
  const step2 = await page.evaluate(() => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const curSal = document.querySelector('input[name="currentSalary"]')?.value ?? '';
    const desSal = document.querySelector('input[name="desiredSalary"]')?.value ?? '';
    const linkedin = document.querySelector('input[name="linkedinProfileLink"]')?.value ?? '';
    const text = norm(document.body?.innerText);
    return {
      isStep2: /Step 2:\s*Complete your talent card/i.test(text),
      currentSalaryEmpty: !curSal.trim(),
      desiredSalaryEmpty: !desSal.trim(),
      linkedinEmpty: !linkedin.trim(),
    };
  });
  if (!step2.isStep2) return [];
  const missing = [];
  if (step2.currentSalaryEmpty && !cutshortLedger?.current_salary_lpa) missing.push('current_salary_lpa');
  if (step2.desiredSalaryEmpty && !cutshortLedger?.desired_salary_lpa) missing.push('desired_salary_lpa');
  if (!cutshortLedger?.notice_period_days) missing.push('notice_period_days');
  if (step2.linkedinEmpty && !cutshortLedger?.linkedin_url) missing.push('linkedin_url');
  return missing;
}

async function completeStep2IfPresent(page, cutshortLedger) {
  const missing = await inspectStep2MissingFacts(page, cutshortLedger);
  if (missing.length > 0) return { completed: false, missing };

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
    const li = page.locator('input[name="linkedinProfileLink"]');
    if (await li.count() && !(await li.inputValue()).trim()) {
      await li.fill(String(cutshortLedger.linkedin_url));
    }
  }
  if (cutshortLedger?.employment_status) {
    const statusOpt = page.getByText(cutshortLedger.employment_status, { exact: true }).filter({ visible: true });
    if (await statusOpt.count()) await statusOpt.first().click();
  }
  const collegeInp = page.locator('input[placeholder*="institute" i]').first();
  if (cutshortLedger?.college && await collegeInp.count()) {
    await collegeInp.fill('PRPCOE');
    const opt = page.getByText(/PRPCOE|Amravati/i).filter({ visible: true }).first();
    if (await opt.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false)) {
      await opt.click();
    }
  }
  const saveBtn = page.getByRole('button', { name: /^Save and continue$/i }).filter({ visible: true }).first();
  if (await saveBtn.count()) await saveBtn.click();
  await page.waitForTimeout(1500);
  const stillSurvey = /\/profile\/matches\/|view=survey/i.test(page.url());
  return { completed: !stillSurvey, missing: [] };
}

export async function run({ context, ledgerPath, capture, benchmark, command }) {
  const { ledger, job } = validatePilotRun(ledgerPath, 'cutshort', command);
  const resume = reviewedResume(command);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  let attempt;
  const evidence = {
    site: 'cutshort',
    posting_id: job.posting_id,
    job_url: job.url,
    title: command.expectedTitle,
    resume_sha256: resume.sha256,
  };
  try {
    await benchmark.measure('cutshort.identity_verification', async () => {
      await page.goto('https://cutshort.io/profile/candidate-settings/profile', {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      await page.waitForFunction(({ name, email }) => {
        const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        const inputs = [...document.querySelectorAll('input')].map(el => el.value ?? '').join(' ');
        const combined = `${text} ${inputs}`;
        return combined.includes(name) && combined.toLowerCase().includes(email.toLowerCase());
      }, { name: ledger.candidate, email: ledger.email }, { timeout: 30000 });
      const url = new URL(page.url());
      if (!['cutshort.io', 'www.cutshort.io'].includes(url.hostname) ||
          !url.pathname.startsWith('/profile/')) {
        throw Error('Cutshort login or setup is required');
      }
    }, { category: 'setup' });
    evidence.profile_capture = await capture(page, 'cutshort-profile-verified');

    await benchmark.measure('cutshort.job_preflight', async () => {
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await verifyJob(page, job, command.expectedTitle);
    });
    evidence.job_capture = await capture(page, 'cutshort-job-preflight');

    const pendingOnboarding = Array.isArray(ledger.sites?.cutshort?.pending)
      ? ledger.sites.cutshort.pending
      : [];
    if (command.execute !== true) {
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

    await benchmark.measure('cutshort.resume_upload', async () => {
      evidence.resume_upload = await uploadResumeOnCutshort(page, resume);
    });
    evidence.resume_capture = await capture(page, 'cutshort-resume-uploaded');

    await benchmark.measure('cutshort.final_job_validation', async () => {
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await verifyJob(page, job, command.expectedTitle);
    });
    const apply = await verifyJob(page, job, command.expectedTitle);

    attempt = claimPilotAttempt(ledgerPath, {
      site: 'cutshort',
      jobUrl: job.url,
      resumePath: resume.path,
      resumeSha256: resume.sha256,
      batchId: command.batchId,
    });
    evidence.attempt_id = attempt.id;

    await benchmark.measure('cutshort.submit_to_confirmation', async () => {
      await apply.click();
      const handle = await page.waitForFunction(() => {
        if (/\/profile\/matches\/|view=survey/i.test(location.href)) return 'survey_redirect';
        if (/\/profile\/all-jobs/i.test(location.href)) return 'all_jobs_redirect';
        const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        if (/application(?: has been)? submitted|successfully applied/i.test(text)) return 'confirmed_text';
        const appliedBtn = [...document.querySelectorAll('button')]
          .find(b => /^applied$/i.test((b.innerText ?? '').trim()));
        return appliedBtn ? 'applied_button' : false;
      }, null, { timeout: 30000 });
      let outcome = await handle.jsonValue();
      await handle.dispose();
      if (outcome === 'all_jobs_redirect') {
        const allJobsApply = page.getByRole('button', { name: /^Apply now$/i }).filter({ visible: true }).first();
        await allJobsApply.waitFor({ state: 'visible', timeout: 20000 });
        await page.waitForTimeout(500);
        await page.evaluate(() => {
          document.getElementById('mixpanel-notification-overlay')?.remove();
        }).catch(() => null);
        await allJobsApply.scrollIntoViewIfNeeded().catch(() => null);
        try {
          await allJobsApply.click({ timeout: 8000 });
        } catch {
          await allJobsApply.click({ force: true, timeout: 5000 });
        }
        const afterHandle = await page.waitForFunction(() => {
          if (/\/profile\/matches\/|view=survey/i.test(location.href)) return 'survey_redirect';
          const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
          if (/application(?: has been)? submitted|successfully applied/i.test(text)) return 'confirmed_text';
          const appliedBtn = [...document.querySelectorAll('button')]
            .find(b => /^applied$/i.test((b.innerText ?? '').trim()));
          if (appliedBtn) return 'applied_button';
          if (document.querySelector('[role="dialog"], [class*="modal"]')) return 'modal_opened';
          return false;
        }, null, { timeout: 20000 });
        outcome = await afterHandle.jsonValue();
        await afterHandle.dispose();
        if (outcome === 'modal_opened') {
          await page.waitForTimeout(800);
          const verifyHeading = page.getByText('Please verify your data before applying', { exact: false }).first();
          const saveAndContinue = page.getByRole('button', { name: /^Save and continue$/i }).filter({ visible: true }).first();
          if (await verifyHeading.isVisible().catch(() => false) && await saveAndContinue.count() > 0) {
            await completeStep2IfPresent(page, ledger.sites?.cutshort);
            const postSave = await page.waitForFunction(() => {
              if (/\/profile\/matches\/|view=survey/i.test(location.href)) return 'survey_redirect';
              const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
              if (/application(?: has been)? submitted|successfully applied|you have applied/i.test(text)) return 'confirmed_text';
              const appliedBtn = [...document.querySelectorAll('button')]
                .find(b => /^applied$/i.test((b.innerText ?? '').trim()));
              return appliedBtn ? 'applied_button' : false;
            }, null, { timeout: 20000 }).catch(() => null);
            if (postSave) {
              outcome = await postSave.jsonValue();
              await postSave.dispose();
            } else {
              evidence.all_jobs_modal_capture = await capture(page, 'cutshort-all-jobs-modal-after-save').catch(() => null);
              throw Error('Cutshort modal remained open after Save and continue; explicit review required');
            }
          } else {
            evidence.all_jobs_modal_capture = await capture(page, 'cutshort-all-jobs-modal').catch(() => null);
            throw Error('Cutshort opened an interactive modal on all-jobs; explicit review required');
          }
        }
      }
      if (outcome === 'survey_redirect') {
        const step2Result = await completeStep2IfPresent(page, ledger.sites?.cutshort);
        if (!step2Result.completed) {
          evidence.missing_step2_facts = step2Result.missing;
          throw Error(
            step2Result.missing.length
              ? `Cutshort redirected to Step 2 onboarding; missing facts: ${step2Result.missing.join(', ')}`
              : 'Cutshort redirected to Step 2 onboarding instead of confirming submission',
          );
        }
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        const retryBtn = await verifyJob(page, job, command.expectedTitle);
        await retryBtn.click();
        await page.waitForFunction(() => {
          const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
          if (/application(?: has been)? submitted|successfully applied/i.test(text)) return true;
          return [...document.querySelectorAll('button')].some(b => /^applied$/i.test((b.innerText ?? '').trim()));
        }, null, { timeout: 20000 });
      }
      evidence.confirmation = {
        url: page.url(),
        signal: outcome,
        observed_at: new Date().toISOString(),
      };
    });
    evidence.confirmation_capture = await capture(page, 'cutshort-submitted-confirmation');

    await benchmark.measure('cutshort.history_reconciliation', async () => {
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
    await page.close().catch(() => null);
  }
}
