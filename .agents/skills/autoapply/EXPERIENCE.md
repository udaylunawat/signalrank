# AutoApply Experience Library (Harness² Continual Memory)

This file stores transferable, contrastively verified lessons extracted from
past portal runs and offline Harness² (`Propose → Probe → Compose`) evolution
cycles. Proposers read this file before drafting edits to `SKILL.md`,
`playbooks/*.md`, or `playbooks/selector_overrides.json`.

> [!NOTE]
> Every entry below contains **structural knowledge only** — never candidate
> names, emails, phones, cookies, resume paths, or live private URLs.

---

<!-- EXPERIENCE_ENTRIES_START -->

### EXP-001: Naukri explicit ARIA radio groups & delayed linked listbox
- **portal:** `naukri`
- **cue:** Radio options with differing native `name` attributes or city autocomplete text box showing typed text without semantic selection
- **lesson:** Group split radios strictly via explicit `role="radiogroup"` / ARIA container identity rather than merging by label text. For linked autocomplete controls, wait for the dynamic `role="listbox"` bound via `aria-controls` and verify exact option selection + semantic readback; typed text alone never proves selection.
- **contrastive_evidence:** Verified on controlled loopback reproduction and live read-only Naukri basic-details inspection (`tests/structured_proposals.test.mjs`, `tests/field_structure.test.mjs`).
- **status:** `verified`
- **verified_at:** `2026-12-02T00:00:00Z`

### EXP-002: Hirist recruiter `/screening` redirect must fail closed
- **portal:** `hirist`
- **cue:** Clicking Apply redirects URL to `/screening` multi-question form instead of immediate confirmation toast
- **lesson:** Fail closed and mark posting as requiring manual screening instead of guessing unmapped free-text screening answers. Keep `apply_button` resilient across `Apply` and `Apply Now` button labels via ordered role/text selector tiers.
- **contrastive_evidence:** Verified in `tests/pilot_adapters.test.mjs` and `tests/self_healing.test.mjs`.
- **status:** `verified`
- **verified_at:** `2026-12-06T00:00:00Z`

### EXP-003: Shared-profile resume SHA-256 caching eliminates redundant uploads
- **portal:** `naukri,hirist,cutshort`
- **cue:** Repeated applications on shared-profile portals using an unchanged reviewed resume PDF
- **lesson:** Compare `resumeSha256` and hashed portal account identity against `sites.<portal>.uploaded_resume_sha256` before uploading. Skip upload when both match; automatically re-upload if PDF bytes or logged-in account change.
- **contrastive_evidence:** Eliminates upload latency and Cloudflare Turnstile triggers on Cutshort repeat runs (`tests/pilot_guard.test.mjs`).
- **status:** `verified`
- **verified_at:** `2026-12-06T00:00:00Z`

### EXP-004: ATS EEO, legal consent, and open-ended essays require explicit policy or handover
- **portal:** `greenhouse,lever,ashby,workday`
- **cue:** ATS application form contains EEO demographic dropdowns, GDPR/privacy checkboxes, or open-ended motivation textareas
- **lesson:** Never fabricate essay/cover-letter prose or silently assume demographic answers. Use explicit decline options only when policy allows, block on unknown sensitive/essay fields, and capture sanitized DOM fixtures for novel ATS field widgets.
- **contrastive_evidence:** Verified in `tests/ats_adapters.test.mjs` and `tests/workday_adapter.test.mjs`.
- **status:** `verified`
- **verified_at:** `2026-12-06T00:00:00Z`

<!-- EXPERIENCE_ENTRIES_END -->
