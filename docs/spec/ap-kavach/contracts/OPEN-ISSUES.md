# Contracts — open issues (AP KAVACH Phase 0 + 1, Stage 5)

v7 · 2026-12-02 · Raised while generating `docs/spec/ap-kavach/contracts/*.yaml` (v1). v2 applies the coordinator's decisions of 2026-12-02. Architecture records them as ADR-K8 … ADR-K11 and the coordinator also updated the DDL (`kavach_eval`, `evaluation_run.status`). Changed contract entries carry a bumped `version` (2 in v2, 2 or 3 in v3). Requirements, data model, architecture and code were not edited by the contracts stage.

**Status: all 25 RESOLVED, 0 OPEN for the contracts.** v7 applies the contract-side amendments of all 16 LLDs (FR-001…FR-016) and the operator decisions of 2026-12-02 (per-service DB logins, patrol-plan requesters, distinct signer codes, masking residual risk); changed entries carry a bumped version (contract files: api 7, auth-matrix 8, state-machines 8, error-taxonomy 8, integration-map 7, shared-utilities 8, testing 8, dependency-register 6, env 9). Items for other owners are listed below.

## Resolved

| ID | Decision (coordinator 2026-12-02, or contract wording) | Applied in |
|---|---|---|
| OI-01a | **Launch mints a delegation token too.** At launch platform-api mints, alongside the single-use launch token, an `aud=kavach` delegation token (TTL 900 s, `DELEGATION_LAUNCH_TTL_SECONDS`); both travel in the same fragment, `#sso=<launch>&dlg=<delegation>`. kavach-api checks `sub` = launch `u` (`DELEGATION_SUBJECT_MISMATCH`) and keeps the token server-side. `POST /api/v1/platform/delegation-tokens` accepts EITHER a platform session OR an RFC 8693-style exchange (body `subjectToken` = valid, unexpired `aud=kavach` token). Exchange mints 300 s tokens for dopams, forensic or social-media only (`DELEGATION_EXCHANGE_NOT_ALLOWED` otherwise) with the same claims (no widening; exp ≤ subject exp). | api `API-PLAT-008` v2, `API-PLAT-009` v2, `API-KAV-AUTH-001` v3; auth-matrix `SR-DELEGATION-ISSUE` v2, row v2; error-taxonomy (2 new codes); integration-map `INT-PLATFORM-DELEGATION` v2, `INT-PLATFORM-SSO` v3; `SU-DELEGATION-TOKEN` v2; env `DELEGATION_LAUNCH_TTL_SECONDS`; testing `TS-FR012-INT-02` v2 |
| OI-02a | **Keep `dg` for designation;** `d` stays the display name. ADR-K9 amended by the coordinator. | api `LaunchTokenClaims`, `INT-PLATFORM-SSO` (wording) |
| OI-09 | **Any officer at or above the alert's node may acknowledge or close it.** The worker auto-closes OPEN/ACKNOWLEDGED alerts with no activity for 7 days (`ALERT_AUTO_CLOSE_DAYS`), with audit actor `system`. "Activity" means the last of: raised, acknowledged, or a newer matching event. | `SM-ALERT` v2 (T-AL-01…05); api `API-KAV-ALERT-006/007` v2 (close now active); auth-matrix close/acknowledge rows open to all officer roles (scoped); env `ALERT_AUTO_CLOSE_DAYS`; testing `TS-FR011-INT-01` v3 |
| OI-17 | **`PLATFORM_DEMO_TOTP_CODE` is removed together with `PLATFORM_DEMO_ALLOW_PASSWORD_ONLY`** (AC-015-2 amended by the coordinator). Setting either has no effect. | env both `deprecated`, `required: removed`; testing `TS-FR015-INT-02` (asserts neither has any effect and neither is read) |
| OI-19 | **Forecast gate is MASE < 1.0** against the seasonal-naive baseline, per crime head × district, on the held-out period. | `THR-MODEL-FORECAST` v2 active |
| OI-21a | **ALL crime layers (points, heat, grid counts, hotspots) come from kavach-api, scoped per user; Martin serves only boundaries and basemap overlays, with no crime data.** | api new `GET /api/v1/map/grid-counts` (`API-KAV-MAP-006`, GeoJSON or MVT) + auth row; integration-map `INT-TILES` v3; env `TILE_SERVER_URL`, `MARTIN_DATABASE_URL` (boundary table only) |
| ENV | **`env-contract.yaml` is the authoritative env list** (architecture §6 points to it). Recorded as entry `ENV-AUTHORITY`; variables earlier marked "proposed (not in architecture §6)" are now `active`, except the later-phase `BHASHINI_*`. | env-contract `ENV-AUTHORITY`, contract v4 |
| OI-01 | **ADR-K8 platform delegation token.** `POST /api/v1/platform/delegation-tokens {audience}` returns a JWT with sub, aud, iat, exp, jti, jurisdiction, rank, rank_level, designation and roles. TTL 300 s, multi-use within TTL, accepted only on `/api/v1/ai-outputs*`. ~~Algorithm: HS256 with `PLATFORM_DELEGATION_SECRET`~~ — **superseded by Gate C att. 2 F-001: EdDSA (Ed25519) signed only by platform-api, verified via JWKS.** New principal `delegated_officer`. New codes `DELEGATION_TOKEN_INVALID / _EXPIRED / _AUDIENCE`, `DELEGATION_AUDIENCE_UNKNOWN`, `DELEGATION_UNAVAILABLE`. | api (`API-PLAT-009`; v2 of `API-SIGN-001..003`, `API-KAV-SIGN-001..003`), auth-matrix (`delegated_officer`, `SR-DELEGATED` v2, `SR-DELEGATION-ISSUE`), error-taxonomy, integration-map (`INT-PLATFORM-DELEGATION`, `INT-SIGNOFF-FEDERATION` v2), shared-utilities (`SU-DELEGATION-TOKEN`), env (`PLATFORM_DELEGATION_SECRET`, `DELEGATION_TOKEN_TTL_SECONDS`), testing (`TS-FR012-INT-02`) |
| OI-02 | **Launch and delegation tokens carry jurisdiction, rank, rank_level and designation.** Kavach and domain-app sessions last ≤ 15 min and are renewed through the platform; this is how AC-008-4 holds. Signer rank/node come only from token claims. `GET /api/v1/platform/me/scope` stays as UI display only. (Claim key: `dg`, OI-02a.) | api (`API-KAV-AUTH-001` v2, `API-PLAT-006` v2 active, `LaunchTokenClaims`), auth-matrix (`SR-NODE-DESC`, `SR-SIGNER`), `SU-SCOPE-BINDER` v2, `SU-AI-SIGNOFF` v2, `INT-PLATFORM-SSO` v2, env (`JWT_EXPIRES_IN` = 15m, `KAVACH_SCOPE_REFRESH_SECONDS` deprecated), `THR-FR008-SCOPE-LATENCY` v2 |
| OI-03 | **Keep the platform-api envelope.** Mapping documented. | error-taxonomy `MAP-PLATFORM-ENVELOPE`, `ENV-PLATFORM` v2 |
| OI-04 | *Contract wording.* `NL_TO_SQL`, `ANSWER_RATIONALE`, `HYBRID_ROUTER`, `DOCS_ANSWER` are new gateway use cases selected through opt-in hooks; `NL_QUERY` stays for PUDA. | integration-map `GW-*`, `SU-NL-QUERY-HOOKS` (unchanged) |
| OI-05 | **CCTNS connector runs in kavach-api `KAVACH_MODE=worker`** (same image, separate container). Worker mode also hosts the enrichment consumer and schedulers; api mode runs no background jobs. Env vars documented. | `INT-CCTNS-CONNECTOR` v2, `INT-KAFKA-FIR` v2, `INT-ANALYTICS` schedules, env (`KAVACH_MODE`; connector/Kafka vars scoped to worker) |
| OI-06 | *Contract rule.* Issuing a signed recommendation after `expires_at` is forbidden (application). A DB guard may follow per DATA_MODEL §10 CAV-B10. | `SM-RECOMMENDATION` v2 |
| OI-07 | **`evaluation_run.status`** added by the coordinator. Values follow the DDL: `RUNNING / COMPLETED / FAILED / ABORTED`; the verdict is in `passed` (COMPLETED only). FAILED = the run errored, ABORTED = cancelled or timed out (worker watchdog, `EVALUATION_RUN_TIMEOUT_S`). Neither changes model status, and both fail CI. | `SM-EVALUATION-RUN` v2, api `EvaluationRunStatus`, `AN-007` v2, testing, nfr |
| OI-08 | **Re-evaluating an APPROVED version** creates a new run. If that run COMPLETES with `passed = false`, the version goes APPROVED → REJECTED (T-MV-04). Serving then reinstates the most recent RETIRED version (T-MV-05), which keeps §5 row 8 true. | `SM-MODEL-VERSION` v2, `API-KAV-EVAL-003` v2 |
| OI-10 | *Contract wording.* The taxonomy follows the repo (validation = 400). `UNAUTHORIZED` is deprecated in favour of `AUTHENTICATION_REQUIRED`. api-core maps `FST_ERR_VALIDATION` → `VALIDATION_ERROR` and the rate-limit 429 → `RATE_LIMITED`. | error-taxonomy `ERR-UNAUTHORIZED` v2 |
| OI-11 | Resolved in v1: the kavach apply order includes the shared migrations (connector dead-letter table). | — |
| OI-12 | **Posting history is immutable once `effective_from` has passed,** except closing it via `effective_to`. SCHEDULED postings may be corrected or cancelled; ENDED postings are never changed or deleted. Enforced by platform-api. | `SM-USER-POSTING` v2, `POSTING_HISTORY_IMMUTABLE` v2 active, `API-PLAT-004/005` v2 |
| OI-13 | *Contract rule.* `role_template` must match the node level. Rank level is derived from `role_template` by `auth-matrix.yaml role_level_rules`. | `RLR-POSTING`, `POSTING_ROLE_LEVEL_MISMATCH` v2 active |
| OI-14 | **Role `kavach_eval`** (SELECT on `cctns_truth.*` and `cctns.*`), used only by the evaluation job via `CCTNS_TRUTH_DATABASE_URL`. Now present in `schema-cctns-sim.sql`. | `INT-ANALYTICS` v2, env `CCTNS_TRUTH_DATABASE_URL` v2 active |
| OI-15 | **Dashboards below district show the forecast of their containing district, labelled as such.** | `API-KAV-AN-001` v2 (`nodePath`, `forecastScope`), auth-matrix note, testing `TS-FR011-INT-01` v2 |
| OI-16 | **The query console is open to all officers at their own node plus Analysts** (coordinator decision; also answers UX handoff Q-001). The auth matrix is unchanged: officer roles and analyst are `scoped` (SR-SQL-RLS), Platform administrator is denied. Requirements §1 wording should follow. | auth-matrix `kavachAskQuestion` v2 note |
| OI-18 | **psycopg 3 (LGPL-3.0-only) is allowed** as an unmodified library. GEOS in shapely (LGPL-2.1) likewise. Licence recorded as LGPL-3.0-only. | dependency-register `DEP-POLICY` v2, `DEP-PY-PSYCOPG` v2, `DEP-PY-SHAPELY` v2 |
| OI-20 | **Follow the data model (`bind_scope`).** ADR-K2 is now fixed in architecture.md. | already applied in v1 (`SR-SQL-RLS`, `SU-SCOPE-BINDER`, `INT-CCTNS-QUERY-DB`) |
| OI-21 | **FIR-point and person-linked layers are served by kavach-api, scoped per user; Martin serves only non-crime layers** (ADR-K11); tightened by OI-21a. | `INT-TILES` v2, env `TILE_SERVER_URL`/`MARTIN_DATABASE_URL` v2 |
| OI-22 | *No change needed.* The DDL seeds six protected types (adds ESCALATION) against AC-012-1's five. This is a superset; the rank table lists all six. | — |

## LLD contract amendments (all 16 LLDs) and operator decisions — v7

**Applied (contract side):**

| LLD | Applied |
|---|---|
| FR-002 | A-1, A-3 (earlier). |
| FR-003 | A-2 … A-6 (earlier). |
| FR-004 | A-1 SU-NL-QUERY-HOOKS v2 (hooks + `runNlQuery`). A-2/A-5 SQL validator schemas/functions. A-3 SU-PII-MASKER (origins, allowTerms, knownValues) + residual risk. A-4 `CCTNS_DB_UNAVAILABLE` on `kavachAskQuestion`. A-6 gateway `llmRoute`, `getSystemPromptVersioned`, content parts. A-9 prompt cache 60 s. |
| FR-005 | A-3 hybrid-router rule. A-4 embedding provider rule / `EMBEDDING@0`. A-6 pdfjs-dist. A-7 ingest limits. |
| FR-006 | A-2 SR-IMAGE-READ wording. A-3 `PII_ENCRYPTION_KEY` + kavach-api. A-5 image description. A-6 VisionRequest `imagePolicy` / `maskContext`. |
| FR-007 | A-2 MinIO container vars + KAFKA_ exemption rule. A-3/A-4 analytics and migrator URLs. A-5 rehearsal bundle command. A-6 topic creation by the worker. A-8 container pins (kafka 3.8.1, minio, mc, martin 0.15.0, nginx 1.27). |
| FR-008 | A-1 HIERARCHY_PATH_INVALID. A-2 `DELETE …/postings/{postingId}` (+ T-UP-06 operation). A-3 IST date / create rule. A-4 role-templates operation. A-5 `platformLaunchUrl` + env. A-6 `conflict` object. A-7 `j`/`postings` for every audience. |
| FR-009 | All contract items (earlier). |
| FR-010 | All contract items (earlier). |
| FR-011 | A-1 `kavachListHierarchyNodes`. A-2 h3-js. A-3 basemap glyphs/sprites (OFL-1.1, CC0-1.0 for sprites). A-4 MVT z/x/y. A-5 `editable`. A-6 Alert fields + OUT_OF_SCOPE. A-8 `k_div`. A-11 worker jobs. |
| FR-012 | A-1 signer code split (taxonomy, SU, SR-SIGNER). A-2/A-3 SU-AI-SIGNOFF options, audit, principalOf, exports, requestId. A-4 migration 003 / per-app list. A-5 OUT_OF_SCOPE codes. A-7 superseded by the operator's separate-URL decision (see below). |
| FR-013 | All contract items (earlier). |
| FR-014 | A-1 AN-005 stations. A-2 Recommendation `requestedBy` / `stations` / original allocation. A-4 expiry guard `enforced_by: db`. A-5 sdpo/acp/ci station view. |
| FR-015 | A-1 LOGIN_* codes + mapping. A-2 reverify + login/config/session/logout operations. A-3 generic `GET /domains/{app}` with step-up. A-4 launch-token `at`/`sa`/registered claims; MFA_REQUIRED step-up. A-5 IQW builder/verifier (IQW recorded as out-of-repo in env services). A-6 jose ^6.0.11 + packages/authz. A-7 SSO secret removed after R1; AUTH_DIRECT_LOGIN + kavach-api; JWT_EXPIRES_IN > 900 s refusal. A-8 migrator URLs. A-9 PII key + kavach-api. |
| FR-016 | A-1 second i18n check + fixture test. |
| FR-001 | No amendment section (its codes and routes were registered earlier). |

**Operator decisions applied:**
- **DB logins per service.** The runtime logins are `<app>_api` and `<app>_worker` (DML-only), plus `<app>_migrator` as owner. Registered `KAVACH_WORKER_DATABASE_URL`, `ANALYTICS_DATABASE_URL`, `KAVACH_MIGRATOR_DATABASE_URL`, `DOPAMS_` / `FORENSIC_` / `SM_MIGRATOR_DATABASE_URL`, and the `db_logins` rule.
  - This replaces LLD FR-012 A-7 ("same variable, different value").
  - The role names FR-007 / FR-012 / FR-013 / FR-015 use (`kavach_app_rt` vs `kavach_api_runtime` …, LLD FR-012 A-11) must be aligned to the operator's scheme by the DDL/LLD owners.
- **Patrol plans.** Created by the worker scheduler (`requested_by 'system'`) or by a district analyst / DSP through `POST /api/v1/recommendations`; the district SP/CP (rank 4) signs within the shift. Applied in api, auth-matrix (create: analyst, sdpo, acp, conditional) and SR-RECO-DISTRICT v2. **Resolves UX Q-013.**
  - The role templates have no district-level DSP: `sdpo`/`acp` are sub-division templates. "DSP posted at the district node" is therefore only reachable once a district-level posting is allowed for those templates (role_level_rules). Flagged for the requirements/UX owner.
- **Signer codes.** `SIGNER_POSTING_REQUIRED` and `AI_SIGNOFF_OUT_OF_SCOPE` are distinct.
- **Masking gap** (Telugu names without cue words, FR-004/005). Recorded as an accepted residual risk in SU-PII-MASKER, marked **blocker before real data**.

**For other owners (not contract files; not applied here):**
- **Acceptance owner:**
  - AT-FR015-11 still names `PLATFORM_SSO_SECRET`. With EdDSA the precondition is "neither `PLATFORM_TOKEN_JWKS_URL` nor `PLATFORM_TOKEN_PUBLIC_KEYS` set" (same expected 503).
  - AT-FR015-07 "fixture's test secret" → "test JWKS" (LLD FR-015 A-10).
  - AT-FR011-07 follows AMB-16: CI GNT1A and SHO PS1 are listed, SP Krishna is not (LLD FR-011 A-12).
  - AT-FR007-01: the "retrieval service" is the embedded pgvector store in kavach-db, not a separate container (LLD FR-007 A-7).
- **UX owner:**
  - SCR-002/003 copy keys `query.notice.RETRIEVAL_UNAVAILABLE`, `trace.route_reason.*`, `errors.retrieval_unavailable` (LLD FR-005 A-5).
  - SCR-004: drop the provenance-required rule and `image.reason.POLICY_RESTRICTED`; add `image.restricted_disabled`, `image.level.*`, `errors.image_policy_restricted` (LLD FR-006 A-4).
  - Q-013 resolved as above.
- **DDL owner:** FR-002 A-2; FR-003 A-1; FR-004 A-7, A-8; FR-005 A-1, A-2; FR-006 A-1; FR-007 A-1; FR-009 A-1, A-9; FR-010 A-2, A-4, A-6, A-10; FR-011 A-7; FR-012 A-6; FR-013 A-1; FR-014 A-3; the per-service role names.
- **LLD owners:** FR-010 §9 / FR-011 A-9 (`refresh_weekly_counts()`); FR-009 A-10; FR-012 A-8 … A-11; FR-014 A-6.
- **Requirements owner:** AC-007-1 wording (LLD FR-007 A-7).
- **Not applied, optional:** LLD FR-016 A-2 (a `lng` launch-token claim for carrying the platform language, UX Q-005) — not required by AC-016-1; left for a later decision.
- **Fixed in passing:** env-contract had a duplicated `AUTH_DIRECT_LOGIN` override, so the published entry had lost the AMB-21 startup-guard text since attempt 3. Fixed, and the generator now applies a second override layer instead of duplicate keys.

## Gate C attempt 3 findings (operator: fix all, targeted re-check)

| Finding | Fix | Applied in |
|---|---|---|
| F-001 BLOCK | SM-ALERT now matches SR-ALERT-RECIPIENT / AMB-16. A caller may see, acknowledge and close an alert when the alert node is under one of their postings, or one of their postings is inside the rule area. T-AL-01..03 carry the recipient actor and guard plus `scope_rule: SR-ALERT-RECIPIENT`. The forbidden row is "not a recipient → 404". The alert API summaries say the same. Tests: an in-area SHO is allowed; an out-of-area SHO gets an empty list and 404. | `SM-ALERT` v4, `API-KAV-ALERT-005..007`, `TS-FR011-INT-01` |
| F-002 BLOCK | T-LG-05 no longer covers reports (NEW_VERSION_PUB keeps the row approved). New **T-LG-10** handles report re-approval: the new output is raised unlinked, and the approving UPDATE swaps `ai_output_id` and re-stamps `approved_at` in one statement, which the gate checks against the new output. Swapping without re-approval is refused (`AI_GATE_LINK_FROZEN`). The report handlers' `apply()` sets `ai_output_id` to the signed output. Test case: publish → NEW_VERSION_PUB → edit → raise → sign → re-approve, plus swap-without-re-approval refused. *The DDL owner implements the matching trigger.* | `SM-LEGACY-GATE` v3, `SU-AI-SIGNOFF` v5, `TS-FR012-INT-03` |
| F-003 BLOCK | Analytics AN-001..007 are now service-only operations in api.openapi.yaml (`x-internal`, `analyticsServiceToken`, server `http://analytics:8000`); AN-008 is the public `/health`. Auth rows: `svc_kavach_api` allowed, everyone else denied. New scope rule **SR-SERVICE-SCOPE**: paths come only from kavach-api's verified caller scope or the worker scheduler at state level, never from user input. AN-004 is marked sensitive and audited. `validate.py` now requires every integration-map endpoint to have an operation and an auth row. | api, auth-matrix, integration-map, `TS-AN-AUTH-01` |
| F-005 | `createDelegationAuth(app, {jwks, routePrefix})`. The session principal and TS-FR012-INT-02 now say "j + postings[]". | shared-utilities, testing |
| F-006 | TS-FR015-INT-01 no longer claims a startup failure for `PLATFORM_DEMO_ALLOW_PASSWORD_ONLY` (it has no effect, OI-17). | testing |
| F-007 | NFR-4 install VM = AMB-10 (8 vCPU / 32 GB / 200 GB SSD / Ubuntu 24.04). New `TS-FR002-STATIC-01` covers AC-002-2 (naming lint, COMMENT ON data dictionary). AMB-21 startup guard is in env `AUTH_DIRECT_LOGIN` and TS-FR015-INT-01. AMB-26 CI triggers are on TS-FR010-EVAL-01 (PRs touching analytics or prompts, plus nightly; failures block merge). AMB-22 scoped unmask is in SU-PII-MASKER: a per-request server-side token→value map, unmasked only for values in the caller's scope. | nfr, testing, env, `SU-PII-MASKER` v2 |
| F-008 | `allow_list_separate_process` adds GPL-2.0-only, GPL-3.0-only/-or-later and AGPL-3.0-only/-or-later. | dependency-register |
| F-009 | The forbidden row now reads "AI/NULL → SLA/OFFICER while open (db)"; other directions sit under A-LG-04 (application). | `SM-LEGACY-GATE` |
| F-010 | Residual risk recorded: a compromised kavach-api can act for officers who launched within the last 900 s. Domain apps record the delegation jti and kavach request id in the sign-off audit. | `INT-PLATFORM-DELEGATION`, `INT-SIGNOFF-FEDERATION`, `SU-AI-SIGNOFF`, `SU-DELEGATION-TOKEN` |
| F-011 | 23502 added to the fallback. `organization_unit_unit_type_check` → VALIDATION_ERROR. A basis under 20 chars → VALIDATION_ERROR (schema); the word rule → AI_SIGNOFF_BASIS_INVALID. | error-taxonomy |
| F-012 | `JWT_SECRET` must be unique per service (deploy readiness check). Session JWTs carry iss = aud = the app id, and verifiers check both. | env, `SU-DELEGATION-TOKEN` |
| F-013 | API-triggered transitions carry `scope_rule`. `validate.py` resolves each trigger's method + path to its operation and requires the same scope rule as the auth row (mutation-tested). | state-machines, validate.py |
| Forecast | Operator decision: the forecast passes when the median series MASE < 1.0 AND ≥ 95 % of series have MASE < 1.0. | `THR-MODEL-FORECAST` v4 |

### Late amendment from the DDL/LLD owner (LLD FR-012)
- **SU-AI-SIGNOFF v6:** `apply()` receives `ctx.outputId` (the signed output). Re-approvable tables set `ai_output_id` to it in the re-stamping UPDATE. `lazyRaise` links only when the row is NOT currently approved; otherwise it raises unlinked and the link is swapped at re-approval (T-LG-01, T-LG-10).
- **SM-LEGACY-GATE v4:** entering an approved state always counts as an approval event (unocross APPROVED, report_instance APPROVED/EXPORTED, forensic legal_mapping CONFIRMED, forensic report APPROVED/PUBLISHED). `published_at` is no longer an approval stamp.
- **Basis rule:** missing, < 20 or > 4000 chars → 400 `VALIDATION_ERROR` (schema); ≥ 20 chars failing the word rule → 400 `AI_SIGNOFF_BASIS_INVALID`. Applied to the taxonomy and TS-FR012-INT-03.

### LLD contract amendments applied
- **FR-002:** A-3 calibration small-share rule (< 1 % share → ≤ 0.1 pp absolute deviation); the monthly check reports `NOT_CALIBRATED`.
- **FR-003:**
  - A-2/A-8: `cctnsListChanges` documents the advisory lock.
  - A-3: 429/500/503 are covered by TS-FR003-INT-01.
  - A-4: contract-test dependency is active.
  - A-5: `CctnsChange.ps_cd` (required) and `fir_reg_num`.
  - A-6: `CCTNS_CONTRACT_*` env vars.
- **FR-009:**
  - A-3: ajv runtime registration.
  - A-4: custom partitioner on fir_id.
  - A-5: T-CC-06 triggers extended.
  - A-6: `STANDBY` state with T-CC-11/12.
  - A-7: dead-letter `external_id`.
  - Kafka topic auto-create is off (env + TS-FR009-INT-01).
- **FR-010:**
  - A-1: offline training job may use `kavach_eval`.
  - A-3: `ANALYTICS_ARTIFACT_DIR`.
  - A-5: `ANALYTICS_UNAVAILABLE` reasons `UPSTREAM_DOWN` / `NO_APPROVED_MODEL`.
  - A-7: AN-004 `threshold`.
  - A-8: joblib.
  - A-9: risk scoring moved to the kavach-api worker schedule.
- **FR-013:**
  - A-2: `ux_eval_run_running` → `EVALUATION_RUN_IN_PROGRESS`, also emitted by analytics.
  - A-3: AN-006 errors; analytics creates the RUNNING row.
  - A-4: T-ER-01 actor includes the LLM-route recorder; null-baseline rule.
  - A-5: `svc_ci` may list model versions.
  - A-6: yaml reuse noted.
  - `EVAL_SET_HASH_MISMATCH` registered as a reason string.
- **Not contract items (DDL/LLD owners):** FR-002 A-2; FR-003 A-1; FR-009 A-1, A-9; FR-010 A-2, A-4, A-6, A-10; FR-013 A-1; the SM report-swap trigger for F-002.

## Gate C attempt 2 findings (coordinator decisions, 2026-12-02)

| Finding | Decision / fix | Applied in |
|---|---|---|
| F-001 BLOCK | **Asymmetric token signing.** platform-api signs BOTH launch and delegation tokens with Ed25519, `alg` pinned to EdDSA and `kid` required. The private key lives only in platform-api (`PLATFORM_TOKEN_SIGNING_KEY`). Verifiers use the public JWKS: new public operation `GET /api/v1/platform/.well-known/jwks.json` (`API-PLAT-010`, with an auth row), or `PLATFORM_TOKEN_JWKS_URL` / `PLATFORM_TOKEN_PUBLIC_KEYS`. Rotation keeps at most two active kids. `PLATFORM_DELEGATION_SECRET` is removed everywhere; `PLATFORM_SSO_SECRET` is deprecated and removed in the same release. jose (MIT) is registered. Negative tests: HS256, alg=none, missing/unknown kid and foreign keys are all rejected by every app and by the exchange. | api (`API-KAV-AUTH-001`, `API-PLAT-008/009/010`, security schemes, schemas), env, `SU-DELEGATION-TOKEN` v4, `INT-PLATFORM-SSO` v5, `INT-PLATFORM-DELEGATION` v4, `DEP-NPM-JOSE`, `TS-FR012-INT-02` |
| F-002 BLOCK | sm_alert rewritten to match the DDL (`gate_alert_escalation_fn`) and LLD decision 4. An escalation is **open** when `pending_approval` is true or the state is `ESCALATED*`. While one is open, any `escalation_source` change is refused (`AI_GATE_ORIGIN_ONE_WAY`). When none is open, a new request states its source (T-LG-08 SLA/OFFICER, T-LG-09 AI). SLA escalations (S-2) raise nothing and are not gated. The stale "in parallel" note is dropped. | `SM-LEGACY-GATE` v2, `TS-FR012-INT-03` (refused while open, allowed after close) |
| F-003 BLOCK | Registered `PII_ENCRYPTION_KEY` (dopams/forensic/social-media; secret; required; a random test value is generated per run). Replaced `SOCIAL_MEDIA_DATABASE_URL` with `SM_DATABASE_URL`. `validate.py` now fails on any env var read in `apps/*/src`, `packages/*/src` or `services/*`, or set in an LLD harness command, that env-contract does not list. PUDA apps are excluded per project rules; an explicit ignore list covers the rest. This surfaced and registered 61 existing variables plus `CCTNS_SIM_MIGRATOR_DATABASE_URL` (LLD FR-002 A-1), `POSTGRES_PASSWORD` and `KAFKA_AUTO_CREATE_TOPICS_ENABLE` (container env). | env-contract v7 (`scan_scope`), validate.py, `TG-ENV-CLOSURE` |
| F-004 | Contract authoritative. The registry is looked up before insert; a missing entry is `INTERNAL_ERROR`, and a startup check `assertRegistryComplete` covers every gated table. `NO_LEGACY_STATE` is allowed only for kavach or a NULL `subject_ref`. lazyRaise runs in the same transaction for every caller. T-SO-01 now covers `signOffAndApply()` for all callers. **REJECT keeps the link:** new state `AI_REJECTED` (T-LG-06), and a new output can later be linked (T-LG-07). | `SU-AI-SIGNOFF` v4, `SM-AI-SIGNOFF`, `SM-LEGACY-GATE` |
| F-005 | Each operation now declares a response for the HTTP status of every listed error code (missing ones added). `forensicListAlertRules` no longer lists FORBIDDEN. `validate.py` enforces this. | api, validate.py |
| F-006 | Fallback: unmapped 23505/23514/23503/23P01 → 500 `INTERNAL_ERROR` plus an error log, never the raw message. `constraint_map` names every constraint an API body can reach (`ux_*_ai_output` → `AI_GATE_OUTPUT_CONSUMED`; `ai_signoff_output_id_key` → `AI_SIGNOFF_NOT_PENDING`; `sm_alert_escalation_source_check` / `legal_mapping_mapping_source_check` / hierarchy constraints → `VALIDATION_ERROR`; role_template → `ROLE_TEMPLATE_UNKNOWN`; image checks → `IMAGE_REJECTED`; and more). `validate.py` checks every mapped code. | error-taxonomy `MAP-DB-EXCEPTIONS` v2 |
| F-007 | Forecast passes only if every series row (`series_key` `<crime_head>\|<district>`) has MASE < 1.0; the aggregate `ALL` row stores the max. The `Metric` schema gains `seriesKey` and `MIXED_BOTH_CITED`. | `THR-MODEL-FORECAST` v3, `THR-MODEL-LLM-ROUTES` v2, api `Metric` |
| F-008 | Forensic report reads: a user with no unit gets an empty list / 404; platform_administrator is denied. Legacy exact-unit scoping is accepted and recorded (`SR-LEGACY-UNIT`). | api `API-FR001-002/003`, auth-matrix |
| F-009 | Registered argon2 ^0.41.1 (MIT, platform-api) and jose ^5.9.6 (MIT). | dependency-register |
| F-010 | Session mode mints aud=kavach only. App audiences come only from the exchange (service credential + subjectToken); a session-mode app audience gets `DELEGATION_EXCHANGE_NOT_ALLOWED`. | `API-PLAT-009`, `SR-DELEGATION-ISSUE` v4, `INT-PLATFORM-DELEGATION` |
| F-011 | Added `GET /api/v1/legal/mappings/{entityType}/{entityId}` (returns status, mapping_source, ai_output_id; `API-LEG-018`). Added generic subject route `POST /api/v1/ai-outputs/subjects/{subjectRef}/signoff` (`API-SIGN-006`), which lazily raises inside `signOffAndApply`. | api, auth-matrix, `TS-FR012-INT-04` |
| F-012 | Added `POST /api/v1/evaluation/runs/{evalRunId}/cancel` (platform_administrator) → ABORTED; cancelling a finished run → 409. | `API-KAV-EVAL-006`, `SM-EVALUATION-RUN` |
| F-013 / F-014 | F-013: manifest handled by the coordinator. F-014: the checker's text was not available in the repo. An editorial sweep removed stale HMAC/shared-secret, "in parallel" and "POLICY_RESTRICTED" wording, and superseded algorithm notes are marked. | all files |
| F-015 | `signerFromClaims` considers only postings that have a rank; it takes the longest covering one and never widens. | `SU-AI-SIGNOFF`, `SR-SIGNER`, api `signOffAiOutput` |

## Requirements v1.8 §9 (acceptance-oracle resolutions) reflected

| AMB | Contract change |
|---|---|
| AMB-05 | Route accuracy ≥ 90% on the routed evaluation set (`THR-FR005-MIXED` v2, `TS-FR005-ACC-01`). |
| AMB-06 | New `RETRIEVAL_UNAVAILABLE` (503). DOCS-only questions fail with it; SQL-routable questions are answered and carry `notices: [RETRIEVAL_UNAVAILABLE]`. |
| AMB-08 | New `IMAGE_POLICY_RESTRICTED` (403). The restricted policy refuses all images before any external call; `POLICY_RESTRICTED` removed from IMAGE_REJECTED reasons; config `uploadsAllowed`. |
| AMB-09 | Image read: the uploader, plus officers whose posting covers the uploader's node at upload time (`SR-IMAGE-READ`). |
| AMB-14 | New `CONNECTOR_NOT_CONFIGURED` (startup failure; never falls back to the simulator). |
| AMB-15 | Hotspot metric on H3 resolution-8 cells; precision = top-decile cells with ≥ 1 held-out FIR; PAI ≥ 2.0. |
| AMB-16 | Alert recipients: postings covering the alert node, plus officers posted inside the rule's area (`SR-ALERT-RECIPIENT`); applies to list, acknowledge and close. |
| AMB-17 | No service, system or batch principal can create a sign-off (`SR-SIGNER`, `SM-AI-SIGNOFF` forbidden row, API text, tests). |
| AMB-18 | `SM-AI-OUTPUT.usable_payload`: CONCUR → original payload; MODIFY → only the modified payload; REJECT/EXPIRED → never usable. |
| AMB-19 | `TS-FR015-OPS-02`: only 443 (and 80 for a redirect) is published; Kafka, PostgreSQL and MinIO are never published. |
| AMB-25 | `LOAD-PROFILE`: 5 min warm-up, 15 min measured, ≥ 1,000 requests per endpoint; request mixes for NFR-1 and NFR-3. |
| AMB-29 | Shifts in Asia/Kolkata (MORNING 06–14, EVENING 14–22, NIGHT 22–06); expiry is the shift end (api `Shift`, `SM-RECOMMENDATION`). |

Also registered from the new LLDs: DLQ/log reason strings (`CRIME_DETAILS_MISSING`, `STATION_NOT_MAPPED`, `VERSION_BEHIND`, `CONNECTOR_MODE_MISMATCH`, `GEO_OCCURRENCE_FALLBACK`) under `REASON-CODES`. These are sub-codes, never top-level API errors.

## Gate C attempt 1 findings (coordinator decisions, 2026-12-02)

| Finding | Decision / fix | Applied in |
|---|---|---|
| F-001 | One parameterised machine **SM-LEGACY-GATE**. It has a per-table predicate table covering 12 tables: approval event, origin marker, unit source and legacy states. DB rules (`enforced_by: db`) each carry their exact `AI_GATE_*` code: origin one-way, link frozen, signoff required, type/subject/unit mismatch, output consumed, ledger append-only, TRUNCATE ban. Application rules from the LLD: forensic confirm sets CONFIRMED; D-4 re-escalate is a CONFLICT; AUTO_ESCALATE is raise-only; `escalation_source` AI\|SLA\|OFFICER is one-way and only AI is gated; FALSE_POSITIVE is a REJECT sign-off; contentHash is checked; MODIFY is limited by type; workflow 409s pass through. | state-machines `SM-LEGACY-GATE` |
| F-002 | **Single write path `signOffAndApply()`** with a `legacyStateRegistry` keyed by `subject_ref` table. The generic, federated and legacy sign-offs all insert `ai_signoff` AND apply the legacy state in one transaction. `signOff()` is internal; a static test forbids any other `INSERT INTO ai_signoff`. | `SU-AI-SIGNOFF` v3; `API-SIGN-003` v3 and `API-KAV-SIGN-003` v3 (all `AI_GATE_*` codes, CONFLICT, `AI_SIGNOFF_MODIFY_NOT_ALLOWED`); `SM-AI-OUTPUT` v2 side effects; `INT-SIGNOFF-FEDERATION` v3; `TS-FR012-INT-03` |
| F-003 | One operation for every changed legacy endpoint in LLD §5: `API-LEG-001…017` (17 operations covering D-1…D-14, F-1…F-7, S-1…S-14). All are marked `x-breaking-change: true`. Bodies reuse the sign-off fields; responses include 409/422 and the full `AI_SIGNOFF_*` / `AI_GATE_*` / CONFLICT / SIGNER_POSTING_REQUIRED code lists. `/reports/generate` returns `outputId`, and report create/save accepts it. Each has an auth-matrix row: the existing role guard (new scope rule `SR-LEGACY-GUARD`), plus `SR-SIGNER` for decisions. | api, auth-matrix |
| F-004 | The taxonomy is authoritative. `db_source` of the seven gate codes is now `ai_gate_enforce`, and `AI_GATE_USE_APPEND_ONLY` is now `ai_output_use_append_only_fn`. `CONFLICT` is also emitted by dopams/forensic/social-media. **The LLD was already amended** to the taxonomy statuses (400 basis, 403 unit mismatch, 409 append-only); `validate.py` now warns on any future drift. | error-taxonomy v4 |
| F-005 | Delegation exchange requires BOTH kavach-api's service credential (HTTP Basic, `KAVACH_SERVICE_CLIENT_ID` / `_SECRET`; platform-api holds `_SECRET_HASH`) AND the subjectToken. New code `DELEGATION_EXCHANGE_UNAUTHENTICATED`. kavach-api's `/api/v1/ai-outputs*` accept kavach sessions only. kavach-ui strips the fragment with `history.replaceState` before any other script. TTL texts are fixed: launch-minted aud=kavach 900 s; exchanged min(300 s, subject exp). Negative tests are added. | `API-PLAT-009` v3, security scheme `kavachServiceClient`, `INT-PLATFORM-DELEGATION` v3, `INT-PLATFORM-SSO` v4 (`fragment_hygiene`), env, `TS-FR012-INT-02` v3 |
| F-006 | Tokens carry `postings: [{path, rank, rank_level, designation, additionalCharge}]`, replacing r/rl/dg; `j` stays as the scope paths. `signerFromClaims` takes the longest covering path, with ties going to the highest rank_level. Exchange copies postings unchanged. | `PostingClaim`, `LaunchTokenClaims`, `DelegationTokenClaims`, `SessionUser`; `SR-SIGNER` v2; `SU-DELEGATION-TOKEN` v3 |
| F-007 | T-AL-02…05 set `closed_by` / `closed_at` (DDL now has them); the stale note is dropped. | `SM-ALERT` v3 |
| F-009 | The contract test uses `CCTNS_SIM_BASE_URL`. | `TS-FR003-CONTRACT-01` v2 |
| F-010 | `pip-licenses --from=mixed --partial-match --allow-only=…` (allow_list_linked); UNKNOWN fails. | `DEP-POLICY` v3, `TG-LICENCE` v2 |
| F-011 | Registered i18next ^25.8.4 / react-i18next ^16.5.4, recharts ^3.8.0 (MIT) and Noto Sans Telugu via `@fontsource/noto-sans-telugu` ^5.1.0 (OFL-1.1, fonts only). OFL-1.1 added to the policy as `allow_list_fonts`. | dependency-register |
| F-012 | `document_sha256_key` (23505) maps to new `DOCUMENT_DUPLICATE` (409); `fk_issue_signoff` (23503) maps to `RECOMMENDATION_OUTPUT_MISMATCH`. | error-taxonomy; `API-KAV-DOC-002` v2 |
| F-013 | `validate.py` now scans `lld/*.md`. Unknown error codes FAIL; states written as `state_id='X'` / `status→X` must exist in a state machine (incl. SM-LEGACY-GATE predicate states), else FAIL. HTTP-status drift from the taxonomy is a WARN. Mutation-tested. | validate.py |
| F-014 | Pinned counts removed (auth-matrix suite derives cells at test time; the verify.sh pass count is not pinned). | `TS-AUTHZ-01` v3, `TG-DATA-MODEL` v2 |
| F-016 | The federated queue uses per-source keyset cursors combined into one composite cursor; an unavailable source keeps its cursor. **Logout: no jti deny-list** (decision recorded). Minted tokens live until TTL (≤ 300 s for apps, ≤ 900 s for aud=kavach), and the aud=kavach token is useless without kavach-api's service credential. | `API-KAV-SIGN-001` v3, `SignoffQueue.nextCursor`, `INT-SIGNOFF-FEDERATION.paging`, `INT-PLATFORM-DELEGATION.logout` |

### Note for the UX owner (SCR-015 / SCR-017) — consequence of F-002
- Concurring on an output in the **cross-app sign-off queue (SCR-017)** now applies the legacy action immediately. A DOPAMS/SM ESCALATION concur escalates the alert (state ESCALATED, unit moved to the parent). A legal-section concur confirms the mapping (forensic: CONFIRMED). A report concur approves the report. REJECT applies the legacy reject state (mapping REJECTED, escalation request cleared, finding FALSE_POSITIVE).
- The decision sheet must therefore state the consequence before submit, e.g. "Concurring will escalate alert A-123 to <parent unit>". It must also show the legacy target (table and id from `subject_ref`).
- The in-app screens (SCR-015: EscalationQueue, AlertDetail, CaseDetail, legal confirm, finding/report transition buttons) and the queue are equivalent. Whichever is used first wins, and the other then shows the item as already decided (`AI_SIGNOFF_NOT_PENDING`, 409). Both need a refresh/"already decided" state.
- The old one-click approve buttons stop working (their requests now need `decision` + `basis`; marked `x-breaking-change`). UI and API must ship in the same release (LLD §6 step 5).
- MODIFY is offered only for legal-section suggestions (single statute replacement) and patrol recommendations; other types show Concur / Reject only.

### FR-001 LLD inputs (source_requirement FR-001)
- **Error codes registered:** `INVALID_STATE` and `TRANSITION_NOT_FOUND` (409, workflow engine, D-4); `INVALID_TRANSITION` (deprecated 400, oracle defect TX-08); `REPORT_NOT_FOUND` (404); `SUPERVISOR_REQUIRED` (403); `MANDATORY_FIELDS_MISSING` (400); `INVALID_FILE_TYPE` (400); `CUSTODY_EVENT_TYPE_REQUIRED` (500, 23502 trigger).
- **Validation policy `VAL-POLICY`:** an unknown property returns 400 `VALIDATION_ERROR` (`removeAdditional: false`); limit > 200 or offset < 0 returns 400, with no clamping.
- **New Forensic routes, each with an auth-matrix row (`SR-LEGACY-GUARD`):** `GET /api/v1/alert-rules` and `POST /api/v1/alert-rules` (FX-20); `GET /api/v1/reports` and `GET /api/v1/reports/{id}` (FX-21). The LLD lists four route operations; the coordinator's "3" counted alert-rules once. The two alert-rules operations are keyed `/alert-rules` under server base `http://forensic-api:3012/api/v1` (with `x-full-path`), because OpenAPI cannot hold two `GET /api/v1/alert-rules` operations (kavach-api owns that key).

## Added in v2 from the UX handoff (`docs/spec/ap-kavach/ux/handoff.md`)

| Handoff item | Contract change |
|---|---|
| Q-004 (the image notice needs the policy and model before upload) | `GET /api/v1/kavach/config` (`API-KAV-CFG-001`, authenticated) returns imagePolicy, visionModel, visionRoute, maxImageBytes; env `LLM_VISION_MODEL` v2 active |
| Q-008 (no crime-head list) | `GET /api/v1/kavach/crime-heads` (`API-KAV-CFG-002`, authenticated) from `cctns.m_crime_head`; new code `CCTNS_DB_UNAVAILABLE` |
| Q-007 (the domain UI must know direct login is off) | `GET /api/v1/auth/config` on dopams/forensic/social-media (`API-DOM-AUTH-002`, public) returns directLogin, platformLoginUrl; new env `PLATFORM_LOGIN_URL` |

Still tracked elsewhere and only referenced: gap-analysis C-01…C-08 and X-01…X-07; DATA_MODEL §10 CAV-B05…CAV-B11.
