import { basename } from 'node:path';
import {
  canonicalJob, claimPilotAttempt, hashProfileIdentity, recordSharedProfileResumeUpload, updatePilotAttempt,
} from '../pilot_guard.mjs';
import { prepareTailoredResumeForJob } from '../resume_tailor.mjs';
import {
  assertPageJobSuitability,
  attachSafeTrackerTrimming,
  getCachedIdentity,
  inspectExternalApplyControl,
  invalidateCachedIdentity,
  normalize,
  pauseForHumanGate,
  resolveExternalPortalRedirect,
  reviewedResume,
  setCachedIdentity,
  shouldReuseSharedProfileResume,
  validatePilotRun,
  writeAdapterEvidence,
} from './_shared.mjs';

const closedPattern = /already applied|application (?:has been )?submitted|job (?:expired|closed|no longer accepting|no longer available)|no longer accepting applications|position (?:is )?(?:closed|filled)/i;

function isAuthOrOtpGate(url, bodyText, hasPassword) {
  const pathname = new URL(url).pathname;
  return hasPassword ||
    /change_mobile_number|verify_mobile_number|login|sign[-_]?in|register/i.test(pathname) ||
    /\b(?:verify your mobile|send otp|verify & continue)\b/i.test(bodyText);
}

function extractCoreTitle(expectedTitle) {
  if (!expectedTitle) return '';
  return expectedTitle.includes(' - ')
    ? expectedTitle.split(' - ').slice(1).join(' - ').trim()
    : expectedTitle;
}

async function verifyInstahyreHeading(page, expectedTitle, timeoutMs = 10000) {
  if (!expectedTitle) return;
  const coreTitle = extractCoreTitle(expectedTitle);
  const expectedLower = normalize(expectedTitle).toLowerCase();
  const coreLower = normalize(coreTitle).toLowerCase();
  const headingLocator = page.locator('h1, h2, .profile-info h1, .job-title, [class*="job-title" i]').filter({ visible: true });

  const deadline = Date.now() + timeoutMs;
  let lastHeadings = [];
  while (Date.now() < deadline) {
    const texts = await headingLocator.allInnerTexts().catch(() => []);
    lastHeadings = texts.map(t => normalize(t)).filter(Boolean);
    const matched = lastHeadings.some(h => {
      const hLower = h.toLowerCase();
      return (expectedLower && hLower.includes(expectedLower)) ||
        (coreLower && hLower.includes(coreLower));
    });
    if (matched) return;
    await page.waitForTimeout(200);
  }
  throw Error(`Expected heading "${expectedTitle}" not found on page (saw: ${lastHeadings.slice(0, 3).join(' | ') || 'none'})`);
}

async function openOpportunityModalInSpa(page, job, expectedTitle, { rateGovernor } = {}) {
  const oppUrl = 'https://www.instahyre.com/candidate/opportunities/?matching=true';
  if (!/\/candidate\/opportunities/i.test(page.url())) {
    await rateGovernor?.waitIfCoolingDown?.('instahyre');
    await page.goto(oppUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  }
  await page.locator('.employer-block ul[id^="job-skills-"]').first().waitFor({ state: 'visible', timeout: 25000 });

  const closeAnyModal = async () => {
    const closeBtn = page.locator('.modal.in .close, .modal.show .close, [class*="modal"] button[aria-label*="close" i], #job-details-modal .close, .close-modal').filter({ visible: true }).first();
    if (await closeBtn.count() > 0) {
      await closeBtn.click({ timeout: 2000 }).catch(() => null);
      await closeBtn.waitFor({ state: 'hidden', timeout: 400 }).catch(() => null);
    }
  };
  await closeAnyModal();

  let card = page.locator(`.employer-block:has(#job-skills-${job.posting_id})`).first();
  for (let pageAttempt = 0; pageAttempt < 2 && await card.count() === 0; pageAttempt += 1) {
    const nextBtn = page.locator('.pagination a, .pagination button, button, a').filter({ hasText: /^Next(?:\s*»)?$/i }).filter({ visible: true }).first();
    if (await nextBtn.count() === 0) break;
    await nextBtn.click({ timeout: 5000 }).catch(() => null);
    card = page.locator(`.employer-block:has(#job-skills-${job.posting_id})`).first();
    await card.waitFor({ state: 'visible', timeout: 1500 }).catch(() => null);
  }
  if (await card.count() === 0) {
    throw Error(`Instahyre SPA opportunity card not found for job ${job.posting_id}`);
  }

  const coreTitle = extractCoreTitle(expectedTitle);
  const directCardApply = card.locator('button, a').filter({ hasText: /^Apply(?: Now)?$/i }).filter({ visible: true }).first();
  if (await directCardApply.count() > 0) {
    const cardText = normalize(await card.innerText().catch(() => ''));
    if (expectedTitle) {
      const cardLower = cardText.toLowerCase();
      if (!cardLower.includes(coreTitle.toLowerCase()) && !cardLower.includes(expectedTitle.toLowerCase())) {
        throw Error('Instahyre SPA modal title mismatch');
      }
    }
    if (closedPattern.test(cardText)) {
      throw Error('Instahyre SPA posting is already applied, unavailable or uncertain');
    }
    return directCardApply;
  }

  const viewBtn = card.locator('button.btn-interested, #employer-profile-opportunity, a:has-text("View")').filter({ visible: true }).first();
  if (await viewBtn.count() === 0) {
    throw Error(`Instahyre SPA View job control unavailable for job ${job.posting_id}`);
  }
  await viewBtn.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => null);
  await viewBtn.click({ timeout: 8000 }).catch(() => viewBtn.evaluate(el => el.click()));

  const containerSelector = '#candidate-opportunity-modal, .modal.in, .modal.show, .modal-dialog, .modal-content, [role="dialog"], [class*="job-details" i], [class*="opportunity-detail" i], #job-details-modal';
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const currentUrl = page.url();
    const bodyText = normalize(await page.locator('body').innerText().catch(() => ''));
    if (isAuthOrOtpGate(currentUrl, bodyText, await page.locator('input[type="password"]').count() > 0)) {
      throw Error('Instahyre mobile OTP verification or login is required');
    }

    // (a) URL navigation to /job-<id>
    if (/\/job-\d+/i.test(currentUrl)) {
      if (closedPattern.test(bodyText)) {
        throw Error('Instahyre SPA posting is already applied, unavailable or uncertain');
      }
      const applied = page.getByRole('button', { name: /^(?:already )?applied$/i }).filter({ visible: true });
      if (await applied.count() > 0) {
        throw Error('Instahyre SPA posting already shows Applied');
      }
      const directApply = page.getByRole('button', { name: /^Apply(?: Now)?$/i }).filter({ visible: true }).first();
      if (await directApply.count() > 0) {
        await verifyInstahyreHeading(page, expectedTitle);
        return directApply;
      }
    }

    // (b) Visible modal/drawer/detail container
    const containers = page.locator(containerSelector).filter({ visible: true });
    const containerCount = await containers.count();
    for (let i = 0; i < containerCount; i += 1) {
      const container = containers.nth(i);
      const containerApply = container.locator('button').filter({ hasText: /^Apply(?: Now)?$/i }).filter({ visible: true });
      const containerApplied = container.locator('button').filter({ hasText: /^(?:already )?applied$/i }).filter({ visible: true });
      if (await containerApply.count() === 0 && await containerApplied.count() === 0) continue;

      const modalBody = normalize(await container.innerText().catch(() => ''));
      if (expectedTitle) {
        const modalLower = modalBody.toLowerCase();
        if (!modalLower.includes(coreTitle.toLowerCase()) && !modalLower.includes(expectedTitle.toLowerCase())) {
          throw Error('Instahyre SPA modal title mismatch');
        }
      }
      if (closedPattern.test(modalBody)) {
        throw Error('Instahyre SPA posting is already applied, unavailable or uncertain');
      }
      if (await containerApplied.count() > 0) {
        throw Error('Instahyre SPA posting already shows Applied');
      }
      return containerApply.first();
    }

    // (c) Newly visible Apply button on the page paired with coreTitle visible in active detail container
    const pageApply = page.locator('button').filter({ hasText: /^Apply(?: Now)?$/i }).filter({ visible: true });
    if (await pageApply.count() > 0 && (!expectedTitle || bodyText.toLowerCase().includes(coreTitle.toLowerCase()) || bodyText.toLowerCase().includes(expectedTitle.toLowerCase()))) {
      if (closedPattern.test(bodyText)) {
        throw Error('Instahyre SPA posting is already applied, unavailable or uncertain');
      }
      return pageApply.first();
    }

    await page.waitForTimeout(200);
  }
  throw Error(`Instahyre SPA opportunity modal/detail did not open for job ${job.posting_id}`);
}

async function verifyJob(page, job, expectedTitle, { rateGovernor, allowLoopback = false } = {}) {
  if (/\/candidate\/opportunities/i.test(page.url())) {
    const applyBtn = await openOpportunityModalInSpa(page, job, expectedTitle, { rateGovernor });
    return { button: applyBtn, mode: 'spa_modal', externalPreview: null };
  }
  if (canonicalJob('instahyre', page.url()).key !== job.key) {
    throw Error('Instahyre posting identity changed');
  }
  const body = normalize(await page.locator('body').innerText());
  if (isAuthOrOtpGate(page.url(), body, await page.locator('input[type="password"]').count() > 0)) {
    throw Error('Instahyre mobile OTP verification or login is required');
  }
  if (closedPattern.test(body)) {
    throw Error('Instahyre posting is already applied, unavailable or uncertain');
  }
  const applied = page.getByRole('button', { name: /^(?:already )?applied$/i }).filter({ visible: true });
  if (await applied.count() > 0) {
    throw Error('Instahyre posting already shows Applied');
  }
  const buttons = page.getByRole('button', { name: /^Apply(?: Now)?$/i }).filter({ visible: true });
  if (await buttons.count() >= 1) {
    await verifyInstahyreHeading(page, expectedTitle);
    return { button: buttons.first(), mode: 'direct_page', externalPreview: null };
  }
  const externalPreview = await inspectExternalApplyControl(page, {
    sourceSite: 'instahyre',
    allowLoopback,
  });
  if (externalPreview.found) {
    await verifyInstahyreHeading(page, expectedTitle);
    return { button: null, mode: 'external_redirect', externalPreview };
  }
  // Live Instahyre public job pages (/job-<id>-...) do not expose an Apply button;
  // logged-in candidates apply via the AngularJS SPA modal on /candidate/opportunities/.
  if (new URL(page.url()).hostname.endsWith('instahyre.com')) {
    const applyBtn = await openOpportunityModalInSpa(page, job, expectedTitle, { rateGovernor });
    return { button: applyBtn, mode: 'spa_modal', externalPreview: null };
  }
  throw Error('Unqualified Instahyre Apply controls');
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
  const { ledger, job } = validatePilotRun(ledgerPath, 'instahyre', command);
  let resume = reviewedResume(command);
  const ownPage = !reusedPage;
  const page = reusedPage ?? await context.newPage();
  if (ownPage) page.setDefaultTimeout(15000);
  const unsubscribeRate = rateGovernor?.attachResponseTelemetry?.(page, 'instahyre') ?? null;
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
    site: 'instahyre',
    posting_id: job.posting_id,
    job_url: job.url,
    title: command.expectedTitle,
    resume_sha256: resume.sha256,
  };

  const runIdentityVerification = async () => {
    await benchmark.measure('instahyre.identity_verification', async () => {
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto('https://www.instahyre.com/candidate/opportunities/', {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'identity_verification',
        jobUrl: job.url,
        expectedPathPrefix: '/candidate/',
        requestHandover,
        reloadUrl: 'https://www.instahyre.com/candidate/opportunities/',
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      const body = normalize(await page.locator('body').innerText());
      if (isAuthOrOtpGate(page.url(), body, await page.locator('input[type="password"]').count() > 0)) {
        throw Error('Instahyre mobile OTP verification or login is required');
      }
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto('https://www.instahyre.com/candidate/profile/', {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'identity_verification_profile',
        jobUrl: job.url,
        expectedPathPrefix: '/candidate/',
        requestHandover,
        reloadUrl: 'https://www.instahyre.com/candidate/profile/',
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      await page.waitForFunction(({ name, email, firstName, allowMixed }) => {
        const text = document.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        if (/Hold on, loading page/i.test(text) && text.length < 400) return false;
        const inputs = [...document.querySelectorAll('input')].map(el => el.value ?? '').join(' ');
        const combined = `${text} ${inputs}`;
        const exactMatch = combined.includes(name) && combined.toLowerCase().includes(email.toLowerCase());
        if (exactMatch) return true;
        if (allowMixed && location.pathname.startsWith('/candidate/') && text.length > 120 && !/login|sign[-_]?in|otp/i.test(location.pathname)) {
          if ((firstName && combined.toLowerCase().includes(firstName.toLowerCase())) || /sign\s*out|my\s*profile|resume|opportunities/i.test(text)) {
            return true;
          }
        }
        return false;
      }, {
        name: ledger.candidate,
        email: ledger.email,
        firstName: String(ledger.candidate ?? '').split(/\s+/)[0],
        allowMixed: command.allowMixedProfile === true,
      }, { timeout: 30000 });
      setCachedIdentity(context, 'instahyre', { candidate: ledger.candidate, email: ledger.email });
    }, { category: 'setup' });
    evidence.profile_capture = await capture(page, 'instahyre-profile-verified');
  };

  try {
    await rateGovernor?.acquire?.('instahyre');
    const cachedIdentity = command.forceProfileCheck !== true
      ? getCachedIdentity(context, 'instahyre')
      : null;
    if (cachedIdentity) {
      evidence.identity_cached = true;
    } else {
      await runIdentityVerification();
    }

    let needsIdentityFallback = false;
    let verifiedControl = null;
    const allowLoopback = command.allowLoopbackTargets === true;
    await benchmark.measure('instahyre.job_preflight', async () => {
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      if (command.useSpaOpportunities === true || /\/candidate\/opportunities/i.test(page.url())) {
        const button = await openOpportunityModalInSpa(page, job, command.expectedTitle, { rateGovernor });
        verifiedControl = { button, mode: 'spa_modal', externalPreview: null };
        return;
      }
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const gateRes = recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'job_preflight',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      if (gateRes?.triggered && cachedIdentity) {
        invalidateCachedIdentity(context, 'instahyre');
        needsIdentityFallback = true;
        return;
      }
      verifiedControl = await verifyJob(page, job, command.expectedTitle, { rateGovernor, allowLoopback });
    });
    if (needsIdentityFallback) {
      await runIdentityVerification();
      await benchmark.measure('instahyre.job_preflight_recheck', async () => {
        await rateGovernor?.waitIfCoolingDown?.('instahyre');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        verifiedControl = await verifyJob(page, job, command.expectedTitle, { rateGovernor, allowLoopback });
      });
    }
    evidence.apply_mode = verifiedControl?.mode ?? 'direct_page';
    evidence.suitability = await assertPageJobSuitability(page, {
      site: 'instahyre', expectedTitle: command.expectedTitle, ledger, command,
    });
    const tailoredOutcome = await prepareTailoredResumeForJob({
      page,
      site: 'instahyre',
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
    evidence.job_capture = await capture(page, 'instahyre-job-preflight');

    if (verifiedControl?.mode === 'external_redirect') {
      const preview = verifiedControl.externalPreview;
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
        const handoff = await benchmark.measure('instahyre.external_redirect_handoff', () => resolveExternalPortalRedirect({
          context,
          page,
          sourceSite: 'instahyre',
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
          deferred_in_ledger: Boolean(ledger.playwright_batch?.deferred?.includes('instahyre')),
          ...(evidence.external_redirect_preview ? { external_redirect_preview: evidence.external_redirect_preview } : {}),
          evidence,
        };
      }
      throw Error('Instahyre external company portal redirect requires allowExternalRedirect: true');
    }

    if (command.execute !== true) {
      if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
      return {
        status: 'ready',
        job,
        apply_mode: evidence.apply_mode,
        deferred_in_ledger: Boolean(ledger.playwright_batch?.deferred?.includes('instahyre')),
        evidence,
      };
    }

    const accountHash = hashProfileIdentity(ledger.email);
    await benchmark.measure('instahyre.resume_upload', async () => {
      if (command.forceResumeUpload !== true && (
          shouldReuseSharedProfileResume(ledger, 'instahyre', resume.sha256, command, { accountHash }) ||
          command.skipDashboardResumeUpload === true
      )) {
        evidence.resume_upload = {
          confirmed: true,
          skipped: true,
          reason: command.skipDashboardResumeUpload === true ? 'existing_profile_resume' : 'unchanged_shared_profile_resume',
          bytes: resume.buffer.length,
          resume_sha256: resume.sha256,
          shared_profile_asset: true,
        };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto('https://www.instahyre.com/candidate/profile/', { waitUntil: 'load', timeout: 45000 });
      recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'resume_upload',
        jobUrl: job.url,
        expectedPathPrefix: '/candidate/',
        requestHandover,
        reloadUrl: 'https://www.instahyre.com/candidate/profile/',
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      const file = page.locator('input[type="file"][accept*=".pdf"], input[type="file"][name*="resume" i], input[type="file"]').first();
      await file.waitFor({ state: 'attached', timeout: 30000 });
      const uploadResp = page.waitForResponse(
        r => /resume|profile|upload/i.test(r.url()) && ['POST', 'PUT', 'PATCH'].includes(r.request().method()) && r.status() < 400,
        { timeout: 20000 },
      ).catch(() => null);
      await file.setInputFiles({ name: basename(resume.path), mimeType: 'application/pdf', buffer: resume.buffer });
      await Promise.race([
        page.getByText(/resume.*uploaded|uploaded successfully|updated successfully/i).waitFor({ state: 'visible', timeout: 25000 }),
        uploadResp.then(r => (r ? true : new Promise(() => {}))),
      ]);
      const selected = await file.evaluate(input => [...input.files].map(item => ({ name: item.name, size: item.size })));
      if (selected.length !== 1 || selected[0].size !== resume.buffer.length ||
          selected[0].name !== basename(resume.path)) {
        throw Error('Instahyre resume upload readback mismatch');
      }
      recordSharedProfileResumeUpload(ledgerPath, 'instahyre', {
        resumeSha256: resume.sha256,
        fileName: basename(resume.path),
        accountHash,
      });
      evidence.resume_upload = {
        confirmed: true,
        skipped: false,
        bytes: selected[0].size,
        resume_sha256: resume.sha256,
        shared_profile_asset: true,
      };
    });
    if (!evidence.resume_upload?.skipped) {
      evidence.resume_capture = await capture(page, 'instahyre-resume-uploaded');
    }

    let apply;
    await benchmark.measure('instahyre.final_job_validation', async () => {
      if (evidence.apply_mode === 'spa_modal') {
        if (!evidence.resume_upload?.skipped) {
          verifiedControl = await openOpportunityModalInSpa(page, job, command.expectedTitle, { rateGovernor })
            .then(button => ({ button, mode: 'spa_modal' }));
        }
        apply = verifiedControl.button;
        return;
      }
      if (!evidence.resume_upload?.skipped) {
        await rateGovernor?.waitIfCoolingDown?.('instahyre');
        await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      recordGates(await pauseForHumanGate(page, {
        site: 'instahyre',
        stage: 'final_job_validation',
        jobUrl: job.url,
        requestHandover,
        reloadUrl: job.url,
        notReadyMessage: 'Instahyre mobile OTP verification or login is required',
        rateGovernor,
      }));
      apply = (await verifyJob(page, job, command.expectedTitle, { rateGovernor })).button;
    });
    if (!apply) {
      apply = (await verifyJob(page, job, command.expectedTitle, { rateGovernor })).button;
    }

    attempt = claimPilotAttempt(ledgerPath, {
      site: 'instahyre',
      jobUrl: job.url,
      resumePath: resume.path,
      resumeSha256: resume.sha256,
      batchId: command.batchId,
    });
    evidence.attempt_id = attempt.id;

    await benchmark.measure('instahyre.submit_to_confirmation', async () => {
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      const isFirstPartyInstahyre = urlStr => {
        try {
          const host = new URL(urlStr).hostname.toLowerCase();
          return host === 'instahyre.com' || host.endsWith('.instahyre.com');
        } catch {
          return false;
        }
      };
      const applyRespPromise = evidence.apply_mode === 'spa_modal'
        ? page.waitForResponse(
          r => isFirstPartyInstahyre(r.url()) &&
            /candidate_opportunity|apply/i.test(r.url()) &&
            ['POST', 'PUT', 'PATCH'].includes(r.request().method()) &&
            r.status() >= 200 && r.status() < 300,
          { timeout: 20000 },
        ).catch(() => null)
        : Promise.resolve(null);
      await apply.click({ timeout: 8000 }).catch(() => apply.evaluate(el => el.click()));
      const signal = await Promise.race([
        page.waitForFunction(({ postingId, isSpa }) => {
          const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
          if (isSpa && !/\/candidate\/opportunities/i.test(location.pathname)) {
            return false;
          }
          const text = norm(document.body?.innerText);
          if (/application(?: has been)? submitted|successfully applied|you have applied|already applied/i.test(text)) return 'confirmed_text';
          if (isSpa) {
            const scopes = [
              ...document.querySelectorAll('#candidate-opportunity-modal, .modal.in, .modal.show, [role="dialog"]'),
            ];
            const skillsEl = postingId ? document.querySelector(`#job-skills-${postingId}`) : null;
            const targetCard = skillsEl?.closest('.employer-block');
            if (targetCard) scopes.push(targetCard);
            if (scopes.some(scope => [...scope.querySelectorAll('button')].some(b => /^applied$/i.test(norm(b.innerText))))) {
              return 'applied_button';
            }
          } else if ([...document.querySelectorAll('button')].some(b => /^applied$/i.test(norm(b.innerText)))) {
            return 'applied_button';
          }
          if (isSpa && postingId && !document.querySelector(`#job-skills-${postingId}`)) {
            return 'spa_card_applied';
          }
          return false;
        }, { postingId: job.posting_id, isSpa: evidence.apply_mode === 'spa_modal' }, { timeout: 25000 })
          .then(async h => { const v = await h.jsonValue(); await h.dispose(); return v; }),
        applyRespPromise.then(resp => (resp ? 'spa_api_confirmed' : new Promise(() => {}))),
      ]);
      if (evidence.apply_mode === 'spa_modal') {
        const confirmPath = new URL(page.url()).pathname;
        if (!/\/candidate\/opportunities/i.test(confirmPath) ||
            /login|sign[-_]?in|change_mobile_number|verify_mobile_number/i.test(confirmPath)) {
          throw Error(`Instahyre SPA confirmation left opportunities page (${confirmPath})`);
        }
      }
      evidence.confirmation = {
        url: page.url(),
        signal,
        observed_at: new Date().toISOString(),
      };
      rateGovernor?.recordSuccess?.('instahyre');
    });
    evidence.confirmation_capture = await capture(page, 'instahyre-submitted-confirmation');

    await benchmark.measure('instahyre.history_reconciliation', async () => {
      if (command.deferHistoryReconciliation === true &&
          ['confirmed_text', 'applied_button', 'spa_card_applied', 'spa_api_confirmed'].includes(evidence.confirmation?.signal)) {
        evidence.history = { deferred_to_batch_end: true, confirmed_url: page.url() };
        return;
      }
      if (evidence.apply_mode === 'spa_modal') {
        evidence.history = { url: page.url(), verified_applied_state: true, via: evidence.confirmation?.signal };
        return;
      }
      await rateGovernor?.waitIfCoolingDown?.('instahyre');
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForFunction(() => {
        const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
        return [...document.querySelectorAll('button')].some(b => /^applied$/i.test(norm(b.innerText))) ||
          /already applied/i.test(norm(document.body?.innerText));
      }, null, { timeout: 30000 });
      evidence.history = { url: page.url(), verified_applied_state: true };
    });
    evidence.history_capture = await capture(page, 'instahyre-applied-history');
    if (resolvedGates.length > 0) evidence.human_gates = resolvedGates;
    evidence.status = 'submitted';
    const evidencePath = writeAdapterEvidence(ledgerPath, 'instahyre', attempt, evidence);
    updatePilotAttempt(ledgerPath, attempt.id, { status: 'submitted', evidencePath });
    return { status: 'submitted', attemptId: attempt.id, job, evidencePath };
  } catch (error) {
    if (attempt) {
      evidence.status = 'unconfirmed';
      evidence.error_type = error.name;
      evidence.observed_url = page.url();
      evidence.failed_at = new Date().toISOString();
      const evidencePath = writeAdapterEvidence(ledgerPath, 'instahyre', attempt, evidence);
      updatePilotAttempt(ledgerPath, attempt.id, { status: 'unconfirmed', evidencePath });
    }
    throw error;
  } finally {
    unsubscribeRate?.();
    if (ownPage && !handoffOwnsPage) await page.close().catch(() => null);
  }
}
