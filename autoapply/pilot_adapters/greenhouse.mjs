import {
  defaultConfirmSubmission,
  resolveFirstMatchingLocator,
  runTier1AtsApplication,
} from './_ats_engine.mjs';

export async function run(params) {
  return runTier1AtsApplication({
    ...params,
    site: 'greenhouse',
    hooks: {
      formSelector: ['#application_form', 'form[action*="greenhouse"]', 'form[id*="application"]', 'form'],
      resumeSelector: [
        'input[type="file"]#resume',
        '#application_form input[type="file"][name*="resume" i]',
        'input[type="file"][name*="resume" i]',
        '#application_form input[type="file"]',
        'input[type="file"]',
      ],
      uploadBeforeFill: false,
      async prepareForm(page) {
        // Modern Greenhouse boards sometimes hide the form behind an "Apply" button/tab
        const formVisible = await page.locator('#application_form, input[name*="first_name" i], #first_name').first()
          .isVisible().catch(() => false);
        if (formVisible) return false;
        const applyBtn = page.locator('#apply_button, button:has-text("Apply"), a:has-text("Apply for this job")').first();
        if (await applyBtn.isVisible().catch(() => false)) {
          await applyBtn.click();
          await page.locator('#application_form, input[name*="first_name" i], #first_name, form').first()
            .waitFor({ state: 'visible', timeout: 8000 }).catch(() => null);
          return true;
        }
        return false;
      },
      submitLocator(page) {
        return resolveFirstMatchingLocator(
          page,
          ['#submit_app', '#application_form button[type="submit"]', '#application_form input[type="submit"]', 'button[type="submit"]', 'input[type="submit"]'],
          { visible: true },
        );
      },
      async confirmSubmission(page, ctx) {
        const base = await defaultConfirmSubmission(page, ctx);
        if (base.confirmed || base.rejected_reason) return base;
        const confirmed = await page.locator('#application_confirmation, [data-testid="application-confirmation"]')
          .first().isVisible().catch(() => false);
        return { ...base, confirmed: base.confirmed || confirmed };
      },
    },
  });
}
