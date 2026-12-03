# Remaining issues fixed — 2 December 2026

## Implemented

- Autocomplete waits within a bounded deadline for nonempty, nonbusy linked
  options. It rejects readonly/disabled controls, changed linkage, ambiguous
  options and detached or closed selected-option nodes. Typed text alone never
  establishes selection. Radio execution rechecks the question and disabled state.
- The SQLite ledger independently fetches loopback fixture receipts, with proxy
  use and redirects disabled, a deadline and response-size bound. Receipt identity,
  attempt, package digest and every package field must match the persisted submit
  intent. Immutable evidence and its digest are committed atomically with verified
  status. Repeated matching evidence is idempotent; conflicting evidence is rejected.
  Historical reconciliation uses the submitted revision, not today's candidate facts.
- Observed Applied labels are recorded as requiring reconciliation, never as an
  independently verified receipt. Authentication walls take precedence.
- Read-only observation blocks application workflow and showAcp routes, including
  GET variants; follow writes remain blocked. Navigation and accepted observer
  URLs reject showLB, regToApply, regToS2J and redirectTo query keys, case-insensitively.

## Native Apply source audit

A fresh headed, read-only job-page observation returned HTTP 200. No Apply button
was clicked. The publicly served lazy workflow chunk was fetched without browser
credentials and inspected as text. Native Apply immediately POSTs with credentials
included to `/cloudgateway-workflow/workflow-services/apply-workflow/v1/apply`.
Only the response decides whether a chatbot/questionnaire or direct redirect follows.
HTTP success is processed before that decision and is not an application receipt.
A 401 path may check login status and retry. Parent query flags can auto-activate
handlers. Both native and external Apply handlers can also initiate Follow company.
The external route can construct a 202 application-response redirect; that is not
independent evidence of employer receipt.

Source: https://static.naukimg.com/s/9/121/_next/static/chunks/nkworkflowutility.93cf0c49ad6c7e94.js

SHA-256: `b572b93e92c4ef2de3e9478806be93a84d87e31898ed4604d1e1d575d453e481`.
This is a dated client-code observation, not proof of a particular server outcome.
Private page captures and authentication files are excluded from the bundle.

## Validation

- `just check`: 66 Node tests and 24 Python tests passed.
- `just browser-check`: 16 structural and six integrated Chrome cases passed.
- Controlled browser checks recorded zero model requests, application requests
  and real-origin writes. Python receipt tests use actual local HTTP and SQLite.
- Local evidence: `private/validation/remaining-issues-check.log` and
  `private/validation/remaining-issues-browser.log` (not distributed).

## Remaining live qualification

Actual Naukri city selection and taxonomy readback, saved profile edits, reviewed
resume uploads, genuine application outcomes and employer receipt reconciliation
remain unqualified. Neither controlled fixtures nor public client code proves them.
Headless and Linux access also remain unqualified. Real-origin filling stays blocked;
there is no production submission executor enabled by these changes.

The available fictional profile must remain separate from Nikita's application
identity. A live application pilot requires the genuine candidate/account, verified
answers, reviewed resume hash, exact destination and explicit batch authorization.
Keep the existing headed Mac access path, Naukri priority and free tooling. Company
sites and Simplify remain optional. No original project or private auth state was
modified, and no application, upload, saved profile edit or paid inference was run.
