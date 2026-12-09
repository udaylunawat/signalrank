# Cutshort Playbook

Load this playbook when discovering, preflighting, or applying on `cutshort.io`.

## Preconditions
- Manual login completed in Chrome (`https://cutshort.io/profile/candidate-dashboard`).
- Verified `sites.cutshort` facts populated in `pilot-ledger.json` if Step 2 Talent Card onboarding modal may appear.

## Fast Path (Tier 0)
1. After the first confirmed resume upload, skip redundant dashboard resume re-uploads (`uploaded_resume_sha256` cache + `skipDashboardResumeUpload`).
2. Submit directly via the `"You are applying for ..."` dialog `Send` button and verify receipt state.
3. Post-apply screening questionnaires resolve both choice and text inputs from `saved_form_answers` + deterministic facts, and pause via `requestHandover` when `handoverPostApply: true`.
4. If a posting presents an external company-portal redirect and `allowExternalRedirect: true` is enabled, return the structured `external_company_portal` handoff without claiming a Cutshort submit attempt.

## Known Hazards & Fail-Closed Rules
- **Cloudflare Turnstile / anti-bot challenge:** Never attempt to solve or bypass Turnstile. Pause immediately, ask the user to complete verification manually in Chrome, then resume.
- **HTTP 400 / modal stuck open:** Inspect redacted evidence JSON (`modal_resume_upload`, `post_save_responses`) and resolve missing confirmed candidate facts before retrying.
