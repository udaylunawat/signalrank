# Hirist Playbook

Load this playbook when discovering, preflighting, or applying on `hirist.com` or `hirist.tech`.

## Preconditions
- Manual login completed in Chrome; `/myprofile` displays matching candidate name/email.
- Active batch in `pilot-ledger.json` authorizes `hirist` with remaining limit.

## Fast Path (Tier 0)
1. Confirm exact `h1` heading matches `expectedTitle` and posting is not already applied/expired.
2. Resolve the Apply control using the ordered selector ladder (`role-button-Apply-exact` → `button-hasText-Apply` → `button-hasText-ApplyNow` + any Harness²-promoted overrides in `selector_overrides.json`).
3. If an external company-portal button/link is present instead of native Apply and `allowExternalRedirect: true` is enabled, return the structured `external_company_portal` handoff without claiming a Hirist submit attempt.
4. Verify confirmation toast and applied-history row binding (`postingId` + `Applied/Sent`).

## Known Hazards & Fail-Closed Rules
- **`/screening` redirect:** Multi-question recruiter screening forms fail closed by default (recording `evidence.screening_detected = true`). Pass `handoverScreening: true` with `requestHandover` to pause for manual completion in Chrome before checking receipt state.
- **Selector drift:** If fallback tier (`tierIndex > 0`) fires, `pilot_guard.mjs` logs `selector_drift`. Run `apply learn drift` and `apply evolve` offline to promote the healthier primary selector.
