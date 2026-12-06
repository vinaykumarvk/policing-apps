# Kit 6 — Operator decisions still open (one-pager)

## 1. Purpose

The pre-production blockers PPB-001..007 are closed (manifest `pre_production_blockers`, 2026-12-06). Several of their
closure notes, and two findings recorded on 2026-12-06, leave a **residual decision** for the operator. None blocks
the single-host demo on synthetic data. Each must be decided, and recorded, before **production** or before the
deployment shape it affects. This page lists each decision, its options and a recommendation.

## 2. Who should do it

The operator (product owner for AP KAVACH), with the security lead. PPB-001 also needs the department's data
protection / privacy officer. PPB-005 needs the officer who allocates sign-off duties at state level.

## 3. Time estimate

One 60–90 minute decision meeting, plus about 15 minutes per item to record the outcome.

## 4. Inputs

`docs/spec/ap-kavach/manifest.json` (`pre_production_blockers[].closure`, `recorded_findings_2026_12_06`,
`accepted_risks`); `docs/spec/ap-kavach/lld/FR-015.md` (O-8); `docs/spec/ap-kavach/lld/FR-004.md` (AM-PPB001-4);
`docs/spec/ap-kavach/lld/FR-012-legacy-enforcement.md` §3.2 (unit rule); `docs/spec/ap-kavach/contracts/dependency-register.yaml`
(DEP-DATA-PII-WORDLISTS); `deploy/kavach-demo/RELEASE-CHECKLIST.md`.

## 5. Decisions

| # | Item | What is left | Options | Recommendation |
|---|---|---|---|---|
| 1 | **PPB-002 / O-8**: delegation store with more than one kavach-api replica | Deny-list and rate limits are shared in the DB. The `aud=kavach` delegation store (used for KAVACH → domain-app sign-off, FR-012, and the `/auth/me` display name) is still in process memory. With 2+ replicas a request can land on a replica without the token, which fails closed ("delegation unavailable"). | (a) Run **one replica** (as the demo bundle does). (b) **Sticky sessions** at the proxy. In open-source nginx that means `ip_hash`, which skews when many officers share one NAT address; cookie-based stickiness needs another proxy or nginx Plus. (c) **Move the store to the database**: a code and contract change; the stored tokens must be encrypted at rest and expire with the session. | **(a) now**; plan **(c)** before any multi-replica production deployment; use (b) only as a short stop-gap. Record the choice against O-8 in `lld/FR-015.md`. |
| 2 | **PPB-003**: domain `POST /auth/login` still returns the session token in the JSON body | Bearer sessions are now refused on domain routes (cookie-only). A script running in the page (XSS) could still read the token from the login response and replay it as a cookie from another machine. | (a) Accept until the next contract version. (b) **Contract change**: drop the token from the login body for browser clients. The same pattern already exists for the OIDC callback (`omitTokenInBody`, P12 R4). First check which clients read the body token (tests, any mobile client). | **(b) before production**: small, with a known pattern. Until then (a), with the risk recorded. |
| 3 | **PPB-004**: social-media `POST /api/v1/reports/generate` has no role guard | `/reports/generate/pdf` is now guarded, watermarked and audited. The markdown generator `/reports/generate` still lets any signed-in user ask the LLM for a case report. Its output is raised as an AI draft that needs sign-off before a report can use it, so the gap is about **who can trigger LLM processing of case data, and how often**, not about unsigned output. There is also no test for the audit-write-failure path. | (a) Accept: output is gated anyway. (b) Add the **same role guard and per-user rate limit** as `/pdf` (contract amendment), plus the missing audit-failure test. (c) Disable the route in production until needed. | **(b)** before production. Until then (c) if the social-media app goes live first. |
| 4 | **PPB-005**: unit-less ingestion classifications need a **state-level signer** | Alerts from non-REVIEWED classifications are AI drafts that need sign-off. Social-media ingestion items (`content_item`) have no unit, so their drafts sit at the state node `ap`. Only an officer posted at state level (rank ≥ 3, SR-SIGNER) can sign them. Without one, those drafts pile up unactioned. | (a) **Name and train state-level signers** (e.g. a state social-media monitoring cell), with a daily queue review. (b) Map content to a unit (e.g. by connector, geography or assignment): a change to `ai_gate_entity_unit` (gate amendment, DB + contract). (c) Stop auto-creating alerts from unit-less ingestion until (a) or (b). | **(a)** for the pilot, with a backlog metric in the daily report; decide **(b)** after a month of pilot data shows the volume. |
| 5 | **PPB-001**: accepted residual masking risks, and the open-dictionary option | Accepted (AM-PPB001-4): a Telugu name that is also an ordinary word or place, typed alone; lower-case Latin names outside the gazetteer; English words used as names; a lone Telugu given name in document text with no name evidence; hand-written word lists (DEP-DATA-PII-WORDLISTS). Open: importing an open-licence general Telugu lexicon (e.g. a Wiktionary extract, CC BY-SA 4.0). | Lexicon: (a) **do not import** (today); (b) import: fewer ordinary words masked (better answers), but **more names pass unmasked**, because the lexicon contains many words that are also given names (జ్యోతి, శాంతి, రాణి), and share-alike obligations apply. Real data: (c) synthetic only, as now; (d) real data to the cloud LLM with the accepted risks; (e) real data only to an on-premises model. | Lexicon **(a)**: over-masking costs accuracy, under-masking costs privacy. Real data **(c)** until the privacy officer signs the residual-risk note; then **(e)** as the target, rather than (d). Keep UD-001 (unmasked images) under review on the same basis. |
| 6 | **F-RL-MUTATION**: the 30/min mutation rate limit never applies | Pre-existing: the limit is set in an `onRoute` hook that runs after `@fastify/rate-limit` has registered its own, so mutations fall under the global 100/min. | (a) Accept 100/min. (b) **Fix**: set the per-route `config.rateLimit` when the route is declared (or register the hook before the plugin), with a test that the 31st mutation in a minute gets 429. | **(b)** before production: small change, restores a control the design assumed. |
| 7 | **F-RL-SIGNOFF-KEY**: domain sign-off rate limits are per IP, not per user | Pre-existing: the user is resolved in `preHandler`, after the limiter, so the key is the client IP. Officers behind one police-station NAT share one budget (one busy officer can lock out the station), and one user on several IPs gets several budgets. | (a) Accept. (b) **Key by user**: resolve the session before the limiter (e.g. verify the cookie in a `keyGenerator` or an `onRequest` hook), falling back to IP for unauthenticated calls. | **(b)** before production. With `TRUST_PROXY` set correctly (RELEASE-CHECKLIST A10) the IP key is at least the real client. |

## 6. Results form

| # | Item | Decision (option) | Conditions / due date | Decided by | Date |
|---|---|---|---|---|---|
| 1 | PPB-002 O-8 | | | | |
| 2 | PPB-003 login token in body | | | | |
| 3 | PPB-004 `/reports/generate` role guard | | | | |
| 4 | PPB-005 state-level signer | | | | |
| 5a | PPB-001 open-dictionary option | | | | |
| 5b | PPB-001 real data to a cloud LLM | | | | |
| 6 | F-RL-MUTATION | | | | |
| 7 | F-RL-SIGNOFF-KEY | | | | |

## 7. Pass criteria

Every row has a decision, an owner and, for "fix" decisions, a due point (before pilot / before production). Any "fix"
becomes a work item: a contract amendment where the API changes (items 2, 3, 4b), otherwise an ordinary change with
a test (items 6, 7, 1c).

## 8. How the result closes the item

| | |
|---|---|
| File | `docs/reviews/kavach-operator-decisions-<YYYY-MM-DD>.md` (section 6 filled) |
| Check | **No machine check reads it.** |
| Where to record | The operator (or the conductor on the operator's instruction) adds one line per decision to the manifest: the PPB closure notes, `accepted_risks` for anything accepted, and `recorded_findings_2026_12_06` dispositions for F-RL-*. `deploy/kavach-demo/RELEASE-CHECKLIST.md` §C/§F should be brought up to date in the same change (see the README of these kits). |

## 9. What to send back

The filled section 6, with the name of the decision-maker for each row. For PPB-001, include the privacy officer's
sign-off, or a note that it is pending.
