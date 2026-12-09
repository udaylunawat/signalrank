# ATS & External Company Portal Playbook (Simplify-First + AutoApply Residual)

Load this playbook when running `--enable-ats` for company ATS forms, HiringCafe discovery, or Naukri external company-portal redirects.

## Preconditions
- Explicit `--enable-ats` flag enabled (or routed via Naukri external-company-portal handoff).
- Tailored/reviewed local resume PDF path + `resumeSha256` specified for Tier-1/Workday submissions (each ATS application attaches its own resume — shared-profile resume caching does NOT apply).
- `candidate_facts` populated in `pilot-ledger.json` (`first_name`, `last_name`, `email`, `phone`, `city`, `linkedin_url`, compensation, notice, work authorization).
- Optional (recommended): Chrome launched with CDP (`127.0.0.1:9222`) and the Simplify Copilot extension (`pbanhockgagggenencehbnadejlgchfc`) installed and signed in. Check readiness via `probeSimplifyExtension` / `apply doctor`.

## Fast Path (Simplify Copilot First → Tier 0 → Tier 1 → Tier 2)
1. **Discovery (`hiringcafe` / Naukri external redirect):** Filter out excluded companies, excluded title keywords, and below-threshold salary before routing or enqueueing.
2. **Simplify Copilot First (`simplifyFirst: true`, default on):**
   - Fast presence detection across Light DOM, open Shadow DOM, and Simplify iframes (<10ms when absent; zero wasted sleep).
   - Takes a strictly PII-free pre-fill field snapshot (non-reversible value hashes + validity).
   - Expands minimized Simplify launcher if needed, triggers **"Autofill this page"**, and dynamically waits for DOM mutations / field values to settle.
   - Takes a post-fill snapshot and marks every validly Simplify-filled field as handled so AutoApply **never overwrites** valid Simplify values.
   - On multi-step **Workday** wizards, Simplify-first re-runs automatically on **each wizard step**.
   - Disable per-run with `simplifyFirst: false` (`--no-simplify`) if needed.
3. **AutoApply Residual — Tier 0 deterministic fill:** Fills ONLY remaining unfilled or invalid fields (`saved_form_answers`, standard identity/ATS facts, Workday-specific facts, combobox/radio/toggle/file controls).
4. **AutoApply Residual — Tier 1 schema-only mapping:** Only scrubbed field labels/types/options are sent (never candidate values or PII), cached by `factKeysHash`.
5. **AutoApply Residual — Tier 2 handover:** EEO questions without explicit policy, required legal consents, custom essays/cover letters, or unknown required fields pause cleanly for human answer + crystallization.

## Tier-2 Assisted ATS & Generic Company Portals (Draft/Review Only)
- Platforms: `icims`, `taleo`, `successfactors`, `smartrecruiters`, `bamboohr`, `workable`, plus generic external company career portals (`company_portal`, including redirects from Naukri).
- Handled by `runExternalPortalAutofill` (Simplify-first → AutoApply residual).
- **Hard Safety Invariant:** Strictly **draft/assisted-only** (`autonomous_submit_allowed: false`). Never autonomously clicks Submit, never creates employer accounts, and never uploads resumes before explicit user review.

## Workday Safety Rules
- Multi-step wizard supports Simplify-first on every step.
- Sign-in / account creation always pauses for human handover (`allowAccountCreation` defaults to `false`; passwords are never fabricated or auto-filled).

## Evolution Priority
Whenever an ATS form introduces a new Submit/Apply CTA pattern or custom widget, capture a sanitized loopback fixture via `apply snapshot` and run `apply evolve` to compile it into a deterministic Tier-0 rule.
