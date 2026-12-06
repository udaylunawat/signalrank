import { defaultConfirmSubmission, runTier1AtsApplication } from './_ats_engine.mjs';

export async function run(params) {
  return runTier1AtsApplication({
    ...params,
    site: 'greenhouse',
    hooks: {
      formSelector: '#application_form, form[action*="greenhouse"], form[id*="application"], form',
      resumeSelector: '#resume, input[type="file"][name*="resume" i], input[type="file"]',
      uploadBeforeFill: false,
      async prepareForm(page) {
        // Modern Greenhouse boards sometimes hide the form behind an "Apply" button/tab
        const formVisible = await page.locator('#application_form, input[name*="first_name" i], #first_name').first()
          .isVisible().catch(() => false);
        if (!formVisible) {
          const applyBtn = page.locator('#apply_button, button:has-text("Apply"), a:has-text("Apply for this job")').first();
          if (await applyBtn.isVisible().catch(() => false)) {
            await applyBtn.click();
            await page.locator('#application_form, input[name*="first_name" i], #first_name, form').first()
              .waitFor({ state: 'visible', timeout: 8000 }).catch(() => null);
          }
        }
      },
      submitLocator(page) {
        return page.locator('#submit_app, button[type="submit"], input[type="submit"]').first();
      },
      async confirmSubmission(page, ctx) {
        const base = await defaultConfirmSubmission(page, ctx);
        if (base.confirmed) return base;
        const confirmed = await page.locator('#application_confirmation, [data-testid="application-confirmation"]')
          .first().isVisible().catch(() => false);
        return { ...base, confirmed: base.confirmed || confirmed };
      },
    },
  });
}
