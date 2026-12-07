# India MVP checkpoint — 2 December 2026

## Revised execution scope

Prioritize generic autofill and real Indian portal reconnaissance together.
Reuse tested Career Ops components; defer dashboard work, repository integration,
cloud portability and broad refactoring. The Mac results remain Mac results:
they have not been independently rerun inside the isolated WebCodex Runner.

## Experiment A: dynamic autofill — passed within bounded coverage

`autoapply/generic_autofill.mjs` reuses the pinned upstream `extractForm`,
`pickComboboxOption`, `isSensitiveQuestion`, `isAiDirectedField` and `toAnswers`.
The extractor discovers labels, required status, types and options, then tags
live controls with generated handles. The filling engine has no hardcoded native
field IDs or page-specific selectors. Known fields resolve from explicit facts;
unfamiliar questions can map only to supplied fact IDs or null through the
free-only OpenRouter client. Values are read back after filling.

The browser acceptance run used randomized native IDs, reordered controls and
both select/radio notice-period variants. The first job had an unknown required
AWS certification answer and remained blocked; two subsequent jobs were filled
and verified up to the final-action boundary. No actual review screen or final
submission was added to this experiment. The earlier separate application fixture
continues to hold the receipt/duplicate qualification evidence.

Observed dynamic result:

| Item | Result |
| --- | --- |
| Actual browser | Chrome 158.0.8127.89; Chrome sandbox enabled |
| Fields discovered | Text, email, number, native select, grouped radio |
| Deterministic resolution | Name, email, total experience, notice period |
| Unfamiliar wording | City question mapped to verified city fact |
| Unknown fact | Certification left unresolved |
| Model | `liquid/lfm-3-1.7b:free` |
| Successful run inference requests | 1 |
| Reported inference cost | 0 |
| Continue after blocked job | Passed |
| Final actions | 0 |
| Node unit suites | 6 free-probe tests passed previously; 13 generic/portal tests passed after authenticated classification changes |

An initial acceptance run failed to resolve unfamiliar fields when its model
path failed; known fields still filled and other jobs were attempted. Diagnostics
were added and the subsequent run passed with an independent answer oracle.
The successful run does not erase that observed network/validation fragility.

Coverage limits: custom comboboxes, dynamic multistep forms, nested frames and
contenteditable controls are not qualified. Files, credentials, consent, sensitive
questions, duplicate labels and unsupported options remain blocked in the generic
filler. Actual origin writes are intentionally disabled until a concrete portal
workflow and authorized candidate are established. Salary/CTC questions retain a
review requirement. The model is a semantic proposal source; fact-ID references
prevent invented values but cannot alone prove every semantic match is correct.

## Experiment B: Naukri reconnaissance — public and authenticated entry controls observed

Computer Use on the public Naukri site successfully traversed:

1. Homepage search: Data Engineer, Pune.
2. Public search results.
3. A full job-detail page selected from those results.
4. Header Login panel with email/username and password.
5. Alternate OTP panel with a 10-digit mobile-number field and Get OTP button.

The original unauthenticated detail page exposed Continue with Google. A temporary
inbox was subsequently opened and a signup draft prepared. The user completed the
registration/verification steps in native Chrome. A later browser check confirmed
the signed-in account homepage for the test profile. No password or OTP is retained
in this report. No employer file upload or application submission was performed.

Authenticated observations:

| Posting | Observed entry | What remains unknown |
| --- | --- | --- |
| Fractal Analytics, `120326501725` | Apply on company site | Redirect destination, data shared by the click, downstream form and final action |
| Bajaj Finance, `131026030335` | Apply | Whether the click opens questions/review or submits immediately |

Both job pages showed a preselected employer-follow option. Neither application
entry was activated. The profile route `/mnjuser/profile` rendered blank, including
after one reload; resume upload/replacement scope remains unverified. The signed-in
homepage was usable. This is authenticated entry-point compatibility evidence,
not a completed real application.

Observed job URL:

https://www.naukri.com/job-listings-data-engineer-senior-data-engineer-azure-digiops-fractal-analytics-ltd-pune-2-to-5-years-120326501725

Posting identity: `naukri:120326501725`.

`autoapply/naukri.mjs` implements URL identity extraction, tracking/slug duplicate
normalization and conservative classification of login, native Apply and external
company-site entry controls. Login gates take precedence and all classifications
keep automatic submission disabled with unverified final-action semantics.
It does not crawl Naukri, sign in or click Apply. The module is based on observed
URL/control structure; it is not a qualified portal application adapter.

## Current milestone status

| Acceptance criterion | Status |
| --- | --- |
| Discover and fill unfamiliar form without native-ID selectors | Passed for the listed controls on controlled forms |
| Use supplied facts; preserve unknowns | Passed in bounded deterministic/model tests |
| Mandatory paid API calls avoided | Passed for the successful run |
| Continue after individual failure/block | Passed in the bounded queue |
| Authentication completed on a real portal | Passed; user completed verification, signed-in account homepage observed |
| India-relevant real portal application workflow | Pending authenticated inspection and permitted execution |
| Real portal duplicate/outcome verification | Pending observed platform receipt semantics |
| Persistent autonomous processing across restarts | Partial; the dynamic queue is sequential and in-process |

## Next concrete steps

**Latest Mac continuation:** saved authentication was reused to discover 20
postings and inspect three job pages. Profile configuration capture and opening
the basic-details editor now work; JavaScript placeholder URLs no longer crash
the observer. Thirty Node tests pass. No profile changes, employer uploads or
applications were performed. The actual radio/autocomplete extraction gaps,
cached configuration limitation and model semantic error are documented in
`NAUKRI_EXECUTION_PLAN.md`. The numbered list below is the earlier checkpoint;
session reuse and initial profile inspection have since been implemented.

1. Preserve the existing signed-in Chrome session; do not export its cookies or
   assume a fresh Playwright browser will inherit it.
2. Resolve the blank profile route and inspect resume replacement/upload scope.
   Establish application-entry side effects before activating native or redirect
   controls; the current account is a test profile.
3. Pick one suitable posting and identify the exact missing component from its
   observed controls. Extend only that gap; do not replace working upstream pieces.
4. Prepare a review packet of candidate facts, document hash, job identity and
   destination before any real employer upload or final application action.
5. Validate one actual workflow, then connect its observed duplicate/receipt
   behavior to the existing attempt ledger. Preserve uncertainty on lost outcomes.

No dashboard, cloud infrastructure, deployment, real account creation or employer
submission was performed in this turn.

## Reproduce the dynamic experiment on Mac

From the project root, with Node 26 and the existing pinned vendor checkout:

```bash
node --test tests/free_probe.test.mjs tests/generic_autofill.test.mjs
node scripts/career_ops_dynamic_browser.mjs --key-file /absolute/path/to/private-openrouter.env
```

Chrome may need the same specific command-sandbox exception approved for the
earlier browser run. Chrome's own sandbox remains enabled. The key is read locally
and sent only to OpenRouter; only synthetic facts and questions enter that call.
Sanitized results are in `private/career-ops-lab/dynamic-browser-result.json`.

For a fresh checkout of this source bundle, recreate the dependencies first:

```bash
git clone https://github.com/career-ops-hq/career-ops.git private/vendor-checkouts/career-ops
git -C private/vendor-checkouts/career-ops checkout --detach 3a8f03f34e6a5140743451e83db59264fc2b05c4
npm install --prefix private/mac-runtime --cache private/mac-runtime/npm-cache --ignore-scripts --no-audit --no-fund playwright@1.62.0
```

The bundle contains explicitly selected fictional profile data; credentials,
databases, browser profiles, vendor code and dependency caches are excluded.
