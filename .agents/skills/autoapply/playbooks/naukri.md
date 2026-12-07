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

## Known Hazards & Fail-Closed Rules
- **Native Apply is NOT a preview:** On public/live postings, clicking Apply can immediately trigger submission and Follow-company actions. Always run `--dry-run` first to verify heading (`h1`) and job suitability.
- **Split radio groups & delayed listbox:** Never infer country/region from city. Wait for linked `role="listbox"` before confirming autocomplete selection.
- **Unknown chatbot question:** Do not guess. Pause for handover, confirm truth with the user, save via `apply learn answer --site naukri ...`, and continue.
- **Uncertain submit (`unconfirmed`):** Inspect the live posting URL once and record `reconcile` (`not_applied_observed` or `submitted_observed`) before retrying.
