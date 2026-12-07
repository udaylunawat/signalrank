# Hirist Playbook

Load this playbook when discovering, preflighting, or applying on `hirist.com`.

## Preconditions
- Manual login completed in Chrome; `/myprofile` displays matching candidate name/email.
- Active batch in `pilot-ledger.json` authorizes `hirist` with remaining limit.

## Fast Path (Tier 0)
1. Confirm exact `h1` heading matches `expectedTitle` and posting is not already applied/expired.
2. Resolve the Apply control using the ordered selector ladder (`role-button-Apply-exact` → `button-hasText-Apply` → `button-hasText-ApplyNow` + any Harness²-promoted overrides in `selector_overrides.json`).
3. Verify confirmation toast and applied-history row binding (`postingId` + `Applied/Sent`).

## Known Hazards & Fail-Closed Rules
- **`/screening` redirect:** Multi-question recruiter screening forms fail closed intentionally; let the user complete manually or record verified answers before attempting similar flows.
- **Selector drift:** If fallback tier (`tierIndex > 0`) fires, `pilot_guard.mjs` logs `selector_drift`. Run `apply learn drift` and `apply evolve` offline to promote the healthier primary selector.
