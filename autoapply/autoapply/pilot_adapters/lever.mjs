import {
  defaultConfirmSubmission,
  resolveFirstMatchingLocator,
  runTier1AtsApplication,
} from './_ats_engine.mjs';

export function ensureLeverApplyUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!/\/apply\/?$/i.test(parsed.pathname)) {
      parsed.pathname = `${parsed.pathname.replace(/\/$/, '')}/apply`;
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export async function run(params) {
  return runTier1AtsApplication({
    ...params,
    site: 'lever',
    hooks: {
      formSelector: ['form.application-form', 'form[action*="/apply"]', 'form'],
      resumeSelector: [
        'form.application-form input[type="file"][name="resume"]',
        'input[type="file"][name="resume"]',
        'input[type="file"][name*="resume" i]',
        'form.application-form input[type="file"]',
        'input[type="file"]',
      ],
      // Lever auto-parses uploaded resumes and overwrites form fields — upload FIRST and let parser settle!
      uploadBeforeFill: true,
      prepareUrl(rawUrl) {
        return rawUrl;
      },
      async prepareForm(page) {
        const hasForm = await page.locator('input[name="resume"], input[name="name"], form.application-form').first()
          .isVisible().catch(() => false);
        if (!hasForm) {
          const applyLink = page.locator('a[href*="/apply"], a:has-text("Apply for this job"), button:has-text("Apply for this job")').first();
          if (await applyLink.isVisible().catch(() => false)) {
            await applyLink.click();
            await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
          } else {
            const target = ensureLeverApplyUrl(page.url());
            if (target !== page.url()) {
              await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });
            }
          }
        }
        await page.locator('input[name="name"], input[name="email"], form').first()
          .waitFor({ state: 'visible', timeout: 10000 }).catch(() => null);
      },
      async afterResumeUpload(page) {
        // Wait for Lever's resume-parse loading spinner to disappear before filling verified facts
        const spinner = page.locator(
          '.resume-upload-working, .resume-parsing, [data-qa="resume-parsing"], [aria-busy="true"]',
        ).first();
        if (await spinner.isVisible().catch(() => false)) {
          await spinner.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => null);
        }
        await page.waitForTimeout(250);
      },
      submitLocator(page) {
        return resolveFirstMatchingLocator(
          page,
          ['#btn-submit', 'button[data-qa="btn-submit"]', 'form.application-form button[type="submit"]', 'button[type="submit"]'],
          { visible: true },
        );
      },
      async confirmSubmission(page, ctx) {
        const base = await defaultConfirmSubmission(page, ctx);
        if (base.rejected_reason) return base;
        const urlThanks = /\/thanks(?:\/|$)/i.test(new URL(page.url()).pathname);
        return {
          ...base,
          url_confirmed: base.url_confirmed || urlThanks,
          confirmed: base.confirmed || urlThanks,
        };
      },
    },
  });
}
