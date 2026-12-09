import {
  defaultConfirmSubmission,
  resolveFirstMatchingLocator,
  runTier1AtsApplication,
} from './_ats_engine.mjs';

export async function run(params) {
  return runTier1AtsApplication({
    ...params,
    site: 'ashby',
    hooks: {
      formSelector: ['.ashby-application-form-container', 'form[class*="ashby"]', 'form'],
      resumeSelector: [
        '.ashby-application-form-container input[type="file"][name="_systemfield_resume"]',
        'input[type="file"][name="_systemfield_resume"]',
        'input[type="file"][id*="resume" i]',
        '.ashby-application-form-container input[type="file"]',
        'input[type="file"]',
      ],
      uploadBeforeFill: false,
      async prepareForm(page) {
        const hasForm = await page.locator(
          '.ashby-application-form-field-entry, input[name="_systemfield_name"], input[name="_systemfield_email"]',
        ).first().isVisible().catch(() => false);
        if (hasForm) return false;
        const applyTab = page.locator(
          'button:has-text("Apply for this Job"), a:has-text("Apply for this Job"), button:has-text("Application"), a[href*="/application"]',
        ).first();
        if (await applyTab.isVisible().catch(() => false)) {
          await applyTab.click();
          await page.locator(
            '.ashby-application-form-field-entry, input[name="_systemfield_name"], form',
          ).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => null);
          return true;
        }
        return false;
      },
      submitLocator(page) {
        return resolveFirstMatchingLocator(
          page,
          [
            'button.ashby-application-form-submit-button',
            '.ashby-application-form-container button[type="submit"]',
            'button[type="submit"]:has-text("Submit")',
            'button[type="submit"]',
          ],
          { visible: true },
        );
      },
      async confirmSubmission(page, ctx) {
        const base = await defaultConfirmSubmission(page, ctx);
        if (base.confirmed || base.rejected_reason) return base;
        const confirmed = await page.locator('[data-testid="application-confirmation"], .ashby-application-form-success')
          .first().isVisible().catch(() => false);
        return { ...base, confirmed: base.confirmed || confirmed };
      },
    },
  });
}
