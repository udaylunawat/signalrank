# Fresh continuation checkpoint — 2 December 2026

## Request and environment

The user supplied `career-ops-thread-learnings-2026-12-02.md` and
`career-ops-handoff-prompt-2026-12-02.md`, then explicitly requested continuation
of implementation from that checkpoint. Those files provide historical context;
they do not authorize employer applications or profile changes.

Freshly verified host: Darwin arm64, Node v26.13.1, system Python 3.11.6. Native
Chrome was used through Playwright 1.62.0 with browser sandboxing enabled. No
Linux machine or authenticated Linux run was used.

Actual original source:

```text
/Users/udaylunawat/Documents/ChatGPT/Safe WebCodex/workspace/projects/autoapply_2027
```

Recovered working source:

```text
/Users/udaylunawat/Projects/job_ranker/career_ops_continuation
```

Fifty-one original source/doc files and eight selected upstream files were
inventoried. An immutable local selected-source ZIP and its hashes are recorded
by `SOURCE_SNAPSHOT.json`. Private authentication, browser profiles, lab captures,
candidate fixtures and node_modules were not copied. Original selected-source
hashes were rechecked after implementation: no original files changed.

The original already contained the later partial radio-inspection helper, which
was retained. Its upstream checkout was clean and exactly revision
`3a8f03f34e6a5140743451e83db59264fc2b05c4`. Working imports now use packaged
`vendor/career_ops/` files with the MIT license and standard installed Playwright;
there is no dependency on the original private runtime's node_modules.

## Fresh live result: exported-state replay

An existing Naukri-only state export was read locally and passed in memory to a
new isolated, headed Chrome context. Its file was not modified or re-exported.
The original persistent Chrome profile was not opened or copied.

| Check | Fresh observed result |
| --- | --- |
| Homepage document | HTTP 200 |
| Authentication check | Open profile menu visible; authenticated |
| Profile document | HTTP 200 |
| Basic-details editor | Opened by observed Edit basic details control |
| State scope metadata | 21 cookies, one origin, one IndexedDB-bearing origin |
| Radio structure | Two explicit split groups detected and normalized |
| Region/city identity | Distinct IDs with reciprocal structural association |
| City widget after dynamic initialization | Combobox linked to one listbox; no initial options |
| Live field changes / saves / uploads / applications | Zero |
| Live model calls | Zero |
| Headless / Linux qualification | Not attempted; remains pending |

The first read-only capture proved authentication/editor metadata but its full-page
screenshot showed the background page rather than the drawer. The probe now
captures the unique editor form itself after scrolling it into view, with
animations disabled for the screenshot. The fresh targeted image was visually
inspected and showed the actual editor.

Local evidence, deliberately excluded from source exports:

```text
private/validation/headed-state-replay-summary.json
private/validation/headed-state-recapture-summary.json
private/career-ops-lab/state-replay-UaH0Ws/report.json
private/career-ops-lab/state-replay-DNresr/report.json
private/career-ops-lab/state-replay-DNresr/structure.json
private/career-ops-lab/state-replay-DNresr/editor.png
```

The account is the fictional test profile described in the supplied notes. It
must not be used for a genuine employer application. Its values were not changed
or sent to an inference provider. Headed replay of this export on this Mac does
not prove that another machine, headless browser or future session will work.

## Fresh bounded search-to-detail check

The existing authenticated headed recon script was run with the same exported
state, using the historical **Data Engineer/Pune** search solely as a portal-flow
check. This is not a candidate-matched Nikita shortlist. It found 20 unique
posting links and inspected three details, all HTTP 200: ARSR `301020500936` and
Drivetrain `070624501928` showed employer-site entries; Capgemini `271126010696`
showed native Apply. No entry, Follow, upload or application control was activated.
The request policy remained active and no model was called.

Evidence: `private/validation/fresh-recon-summary.json` and
`private/career-ops-lab/naukri-recon-result.json`. Labels establish entry types,
not whether activating them opens a questionnaire or immediately submits.

## Implemented control fixes

`autoapply/field_structure.mjs` reads explicit ARIA radio-group membership from
upstream-generated DOM handles. It creates virtual logical IDs without retagging
the live controls. It refuses inconsistent, missing or cross-form members.

Actual Naukri uses different native names for options in each explicit group.
The controlled filler therefore checks every member after selection and requires
exactly one checked option. Native `.check()` success alone is not accepted.

The nearest relevant row contains Work status and Current location groups with
different explicit ARIA labels, plus a separately labelled city input. The
normalizer can distinguish region/city identities only when same-form ownership,
one matching-labelled explicit group, one eligible text control, the complete
same-label cluster and reciprocal peer identities all agree. It never merges
unrelated fields merely because labels match.

Generic `discover`, `propose` and `fillVerified` now consume this structure.
Fingerprints include associations/member identities as well as field wording,
type, options and required state. A changed structure blocks stale proposals.
`work_status` and `residence_region` require their own explicit facts; neither
is inferred from experience, current city, nationality or citizenship.

## Autocomplete: qualified structure, unqualified real selection

The saved historical capture had a plain suggestor input without an explicit
ARIA association. A fresh capture after widget initialization exposed a combobox
linked to one listbox. This is additional live discovery evidence, not proof that
typing a value establishes the correct portal city selection.

Saved public component code separately corroborates that selecting a suggestion
records a taxonomy ID and label, while typing and blurring can clear that ID.
The dynamically loaded suggestor plugin's real selection/readback behavior is
still not qualified. Do not treat input text equality as sufficient proof.

The implementation supports an explicit linked-listbox subtype on controlled
pages: type only in a permitted local fixture, choose one exact enabled option,
then require unique `aria-selected` and exact input readback. It also handles an
initially empty dynamic listbox rather than treating it as an empty native select.
Unassociated suggestors remain blocked. Both fill paths remain HTTP-loopback-only,
so this feature does not permit live Naukri editing by itself.

## Privacy and request guards

`mapUnfamiliar` previously serialized the caller's fact dictionary, potentially
including real values. Requests now contain only validated fact IDs, types and
fixed descriptions. Requirement categories use an internal structural vocabulary
rather than arbitrary caller values. Known/protected fields avoid inference;
exact response keys/references and free-model/zero-cost checks remain mandatory.
Privacy tests inspect controlled request payloads; no live OpenRouter call was
made and no API-key file was read in this run.

The exact profile-configuration POST exception is now permitted once per browser
context through `createObservationPolicy()`. The existing session/recon/observer
scripts and the new probe instantiate that policy once per context. Query variants,
other write methods, application/upload/verification routes and sockets remain
blocked. A cache/render failure is reported rather than fixed by broad POST access.

## Current validation

Latest fixes and source audit: [remaining-issues report](REMAINING_ISSUES_FIXES_2026-12-02.md).
The latest suite passes 66 Node and 24 Python tests, plus 16 structural and six
integrated Chrome cases. The counts below describe the earlier checkpoint.

Baseline before changes: 38 Node tests and 18 Python tests passed. These overlap
the final suite and must not be added to final totals.

Current commands/evidence:

```text
just check
  -> private/validation/final-check.log
node scripts/structural_browser_check.mjs
  -> private/validation/structural-browser-check.json
node scripts/structured_generic_check.mjs
  -> private/validation/structured-generic-check.json
```

Final check: 62 Node tests and 18 Python tests passed. Controlled real Chrome
checks passed ten structural cases and six integrated discovery/proposal/fill
cases. The sets overlap in functionality; they are separate validation views,
not an end-to-end application throughput benchmark. All controlled checks had
zero model calls, application requests and real-origin writes. The sanitized source
ZIP was also extracted into a fresh temporary directory, installed from the local
offline npm cache and passed the same 62 Node and 18 Python checks. No private
runtime files were required for those checks.

Coverage includes random IDs/order, duplicate/ambiguous labels, a component that
fails radio mutual exclusion, missing/disabled/duplicate autocomplete choices,
false text-only selection, changed group/association, empty dynamic options,
missing facts and continued independent filling. Guard tests cover Naukri-only
auth-state scope/permissions, private-value omission and one-shot request budgets.

## Pending work and next execution order

1. Preserve this verified headed path; do not repeat blocked headless access or
   transfer auth to Linux without the specific environment/operator prerequisites.
2. Observe actual suggestor option rendering/selection identity read-only where
   possible. Any actual profile edit needs separate authorization; do not use a
   synthetic ARIA fixture as proof of Naukri's selected taxonomy behavior.
3. Native Apply request semantics are now established from public source without
   clicking: an authenticated workflow POST precedes any questionnaire decision,
   and Follow company can be a separate write. Observation blocks these routes
   and activation query flags. Actual server outcomes still require a genuine,
   explicitly authorized application; see the latest fixes report.
4. Before a genuine application, confirm the intended real candidate/account,
   verified answers, exact posting, reviewed résumé hash and explicit destination/
   batch authorization. Keep the fictional profile separate from Nikita's data.
5. Bind real platform duplicate/outcome reconciliation to one durable ledger and
   one executor. The local ledger tests do not qualify real employer receipt.
6. Keep Simplify optional and agent-operated if useful. No recurring user autofill
   clicks, paid application services, dashboard/SignalRank integration or cloud
   infrastructure are required for this next milestone.

The overall India application MVP remains incomplete. Fresh headed state replay
and structural discovery now have live evidence; actual portal writes, genuine
application/receipt, headless and Linux support do not.
