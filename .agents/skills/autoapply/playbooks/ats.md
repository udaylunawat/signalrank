# ATS & HiringCafe Playbook (Greenhouse, Lever, Ashby, Workday)

Load this playbook when running `--enable-ats` for company ATS forms or HiringCafe discovery.

## Preconditions
- Explicit `--enable-ats` flag enabled.
- Tailored/reviewed local resume PDF path + `resumeSha256` specified (each ATS application attaches its own resume — shared-profile resume caching does NOT apply).
- `candidate_facts` populated in `pilot-ledger.json` (`first_name`, `last_name`, `email`, `phone`, `city`, `linkedin_url`, compensation, notice, work authorization).

## Fast Path (Tier 0 → Tier 1 → Tier 2)
1. **Discovery (`hiringcafe`):** Filter out excluded companies, excluded title keywords, and below-threshold salary before enqueueing to `jobs.jsonl`.
2. **Tier 0 deterministic fill:** Resolve standard fields (`name`, `email`, `phone`, `resume`, `linkedin`, `saved_form_answers`).
3. **Tier 1 schema-only mapping:** Only field labels/types/options are sent (never candidate values), cached by `factKeysHash`.
4. **Tier 2 handover:** EEO questions without explicit policy, custom essays/cover letters, or novel multi-step Workday widgets pause cleanly for human review/confirmation.

## Evolution Priority
Whenever an ATS form introduces a new Submit/Apply CTA pattern or custom widget, capture a sanitized loopback fixture via `apply snapshot` and run `apply evolve` to compile it into a deterministic Tier-0 rule.
