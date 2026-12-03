# Naukri compatibility plan — 2 December 2026

## Goal and evidence

Reuse the authenticated dedicated Chrome profile to automate a bounded real
Naukri search-to-job inspection. Observe actual controls and browser-delivered
code before adding portal-specific behavior. The test account must not send an
application or resume to an employer.

Already verified: the real login survives a full browser restart; four captured
registration controls were classified by `liquid/lfm-3-1.7b:free` with reported
cost zero. Generic discovery/readback and the local receipt/duplicate fixture
have separate passing evidence. None proves a real application has succeeded.

## Implementation sequence

| Step | Deliverable | Acceptance |
| --- | --- | --- |
| 1 | Saved-session search-to-detail runner | Discover posting links from a real search page; deduplicate by posting ID; inspect at most three jobs; continue after an individual inspection fails |
| 2 | Bounded observation request policy | Block application/upload/profile mutations and sockets; permit the exact observed POST used to retrieve profile page configuration |
| 3 | Profile diagnostics | Capture rendered controls, request status/schema metadata and browser error summaries; identify a specific blocker if profile still does not render |
| 4 | Free-model interpretation | Send field wording/types/options only; validate a bounded classification batch; retain unknowns and do not execute model-proposed side effects |
| 5 | Validation and checkpoint | Run focused tests, real authenticated observation and the bounded search runner; record exact outcomes and runnable commands |

## Request-policy rationale

The previous profile capture returned HTTP 200 but only the navigation header.
It blocked `POST /cloudgateway-ccs/inventory-management-services/v2/page/pagename/ni-desktop-profile`.
Captured widget code (`9dc615672b38a1a5.js`) calls this page-data endpoint with
page state and cached-set metadata, then renders widgets. This supports treating
the exact initial page-data request as a configuration read. The exception does
not include partial/update query variants, `/sets`, arbitrary POSTs, resume or
application endpoints. Its purpose is to test this diagnosis, not assume success.

## Execution constraints

- Use the existing dedicated profile; one browser owner at a time.
- Discover links and controls from live pages. Do not click Apply, Save, Follow,
  Upload, Verify or profile-save controls.
- Keep authentication and page captures private and ignored by Git. Never send
  cookies, candidate field values or full page code to OpenRouter.
- Classifications describe observed entry controls; a click/HTTP 200 is not a
  submission receipt. Keep application semantics explicitly unverified.
- A blocked page is an individual outcome, not a reason to stop the queue.
- No dashboard, repository integration, cloud infrastructure or paid model path.

## Pending after this implementation

The MVP still needs an observed application questionnaire and final-action
semantics, verified candidate facts and a reviewed resume, permitted application
execution, independent portal receipt reconciliation, and real-portal duplicate
handling tied to the existing ledger. The fictional test account cannot qualify
an employer submission. External email verification and unattended restart
recovery remain separate work after the portal workflow is understood.

## Run

```bash
node --test tests/naukri_recon.test.mjs tests/generic_autofill.test.mjs tests/portal_observer.test.mjs
node scripts/career_ops_naukri_recon.mjs
node scripts/career_ops_portal_observer.mjs --session --no-model --url https://www.naukri.com/mnjuser/profile
node scripts/career_ops_interpret_observation.mjs private/career-ops-lab/OBSERVATION/structure.json /absolute/path/to/private-openrouter.env --limit 8
```

## Actual Mac validation

The Mac reconnected and the bounded native Chrome execution was approved.
The earlier unavailable-environment/launch-policy blocker no longer describes
the successful runs below. All runs used the dedicated persistent test profile;
no application, upload or profile-save action was performed.

| Check | Observed result |
| --- | --- |
| Environment | Darwin; existing local project and persistent profile present |
| Authentication | Reused successfully after opening Chrome |
| Search | HTTP 200; 20 unique Data Engineer/Pune posting links discovered |
| Three job pages | All HTTP 200; two company-site application entries, one native Apply entry |
| ARSR Technologies | `naukri:301020500936`, Apply on company site |
| Drivetrain | `naukri:070624501928`, Apply on company site |
| Capgemini | `naukri:271126010696`, native Apply |
| Per-job failure continuation | Verified by focused queue test; no real page failed in the three-page run |
| Profile configuration | Exact initial configuration POST allowed once; actual resume/editor controls rendered |
| Profile recapture | Completed after URL sanitizer fix and explicit editor render wait |
| Basic-details inspection | Opened Edit basic details; observed Name, Work status, Current location and Save controls; did not fill/save |
| Free-model profile interpretation | Three-control batch returned valid JSON, reported cost zero; one semantic misclassification remained |
| Focused unit validation | 30 Node tests passed, zero failures |
| Final actions | Zero |

Private evidence: `naukri-recon-result.json`; profile snapshots
`portal-observation-VjYh1i` and `portal-observation-erLI9K`;
`profile-requirements-and-interactions.json`, all under
`private/career-ops-lab/` and excluded from the deliverable bundle.

## Observed gaps, fixes and next work

The first full profile rendered but reporting failed on JavaScript placeholder
links (`javascript:void(0)`/`javascript:;`). URL validation now returns false
instead of throwing, non-HTTP control links are omitted, and a regression test
covers this real failure. The successful recapture verifies the fix in Chrome.

The site also makes cached configuration requests with `partial`, `rules` and
`sync` query parameters. Those variants remain blocked by the exact exception.
The page nevertheless rendered from cached configuration during the later runs;
this is bounded compatibility, not proof of every cache state. An explicit wait
for the observed Edit basic details control now prevents early header-only capture.

The upstream extractor split Work status into two radio fields and Current
location into two radio fields plus a text field, sharing labels. The generic
engine's duplicate-label guard keeps those ambiguous controls blocked. Next,
inspect their actual DOM grouping and autocomplete semantics, then extend only
that demonstrated gap and verify value readback in a controlled reproduction.
Do not merge same-label controls without structural evidence.

The six-control model batch exceeded its output budget and was rejected. A
smaller three-control batch passed schema/cost validation: Upload resume mapped
to resume_file and Edit basic details to profile_update. Edit key skills was
misclassified as experience. This is a valid response with an incorrect semantic
proposal, not a full interpretation pass. No model-proposed control was executed.

After those discovery gaps, establish the native Apply handler and actual
questionnaire/final-action semantics without sending a fictional application.
Then prepare genuine verified facts, a reviewed resume and a specific permitted
posting before employer execution. Portal receipt reconciliation and persistent
duplicate/restart handling remain unqualified.

To reproduce the editor capture without saving:

```bash
node scripts/career_ops_portal_observer.mjs --session --no-model --inspect-basic-details --url https://www.naukri.com/mnjuser/profile
```
