# Naukri Playbook

Load this playbook when discovering, preflighting, or applying on `naukri.com`.

## Preconditions
- Manual login completed in Chrome (`https://www.naukri.com/mnjuser/profile` loads cleanly).
- Candidate profile name/email in `pilot-ledger.json` matches the logged-in Naukri profile (unless explicitly overridden for an authorized test).
- Reviewed PDF path + `resumeSha256` verified.

## Fast Path (Tier 0)
1. Reuse cached session identity across jobs in the same run; invalidate immediately on login wall.
2. Reuse shared profile resume automatically when `uploaded_resume_sha256` and account hash match.
3. Answer chatbot questions deterministically via `resolveDeterministicFact`, `resolveOptionSelection`, and `saved_form_answers`.

## External Company-Portal Redirects (`Apply on company site`)
- When `allowExternalRedirect: true` is passed, `naukri.mjs` detects inline buttons (`#company-site-button`, `"Apply on company site"`, `"Apply on company website"`, `"Apply externally"`), external `<a href>` links, `data-url`/`onclick` URLs, same-tab redirects, and popup tabs.
- Static off-Naukri URLs are extracted passively without clicking; dynamic JS buttons are clicked while listening for popup tabs (`context.waitForEvent('page')`) or same-tab navigation off `naukri.com`.
- Destinations are classified via `classifyExternalPortalUrl` into:
  - **Tier-1 automated ATS:** `greenhouse`, `lever`, `ashby`, `workday` (`portalType: 'tier1_ats'`).
  - **Tier-2 assisted-queue ATS:** `icims`, `taleo`, `successfactors`, `smartrecruiters`, `bamboohr`, `workable` (`portalType: 'tier2_ats'`, draft/assisted-only).
  - **Generic company career portal:** `company_portal` (`portalType: 'company_portal'`, draft/assisted-only).
- **No premature Naukri attempt claim:** Naukri returns `{ status: 'external_company_portal', sourceKey, targetUrl, destination, popupOpened, targetPage, ... }` without claiming a `naukri` submission attempt so the orchestrator can route it through Simplify Copilot first and AutoApply for residual fields while propagating `source_key`.
- When `allowExternalRedirect` is omitted or `false`, strict legacy behavior is preserved (dry-run returns `ready` with passive `external_redirect_preview`; `execute: true` fails closed with `employer_redirect_entry`).

## Known Hazards & Fail-Closed Rules
- **Native Apply is NOT a preview:** On public/live postings, clicking Apply can immediately trigger submission and Follow-company actions. Always run `--dry-run` first to verify heading (`h1`) and job suitability.
- **Split radio groups & delayed listbox:** Never infer country/region from city. Wait for linked `role="listbox"` before confirming autocomplete selection.
- **Unknown chatbot question:** Do not guess. Pause for handover, confirm truth with the user, save via `apply learn answer --site naukri ...`, and continue.
- **Uncertain submit (`unconfirmed`):** Inspect the live posting URL once and record `reconcile` (`not_applied_observed` or `submitted_observed`) before retrying.
- **Unsafe redirect targets:** Non-`https:` (except explicit loopback test override), credential-bearing, or same-portal URLs fail closed without handing off.
