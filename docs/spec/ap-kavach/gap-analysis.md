# Gap analysis — AP KAVACH Phase 0 + Phase 1 (Stage 5.5, brownfield)

Version 1.0 · 2026-12-02 · Branch `feat/ap-kavach-foundations` @ `a743fb5` (working tree: uncommitted edits only under `docs/spec/ap-kavach/`; no code changes).
Inputs: `requirements.md` v1.6 (Gate A, signed off), `data-model/DATA_MODEL.md` v1.1, `architecture.md` v1.0.
Requirements are unconsolidated (no `docs/requirements/consolidated/`), per `policing-review-context` §3.

## Method

- Each FR is classified per layer **against the code on the branch**, not against the design docs. DDL under `docs/spec/ap-kavach/data-model/*.sql` is design (no runner applies it) and counts as MISSING code.
- Layers: **DATA** (migrations/tables the FR needs), **API** (routes/services/server-side rules), **UI** (screens), **PARSER/INTEGRATION** (parsers, validators, connectors, gateways, infra/CI wiring).
- Verdicts: **EXISTS** (meets the ACs as is), **PARTIAL** (usable base, needs change), **MISSING** (new work), **CONFLICT** (existing code contradicts an AC/BR), **UNTESTED** (PARSER/INTEGRATION code exists but no test against a realistic fixture; planned fixtures in `docs/tests/fixture-coverage.md`), **N/A**.
- Every EXISTS/PARTIAL/CONFLICT/UNTESTED cell cites a `file:line` that was opened during this analysis (2026-12-02).
- Headline verdict per FR: **DONE** only if no layer is MISSING, UNTESTED or CONFLICT (none qualifies). Otherwise **BLOCKED (conflict)** if any CONFLICT, else **PARTIAL** if any PARTIAL/UNTESTED, else **NOT STARTED**.

## 1. Summary table

| FR | Title | DATA | API | UI | PARSER/INTEGRATION | Headline |
|---|---|---|---|---|---|---|
| FR-001 | Green test baseline | PARTIAL | PARTIAL | N/A | PARTIAL | PARTIAL |
| FR-002 | CCTNS schema + generator | MISSING | N/A | N/A | MISSING | NOT STARTED |
| FR-003 | CCTNS REST simulator | N/A | MISSING | N/A | MISSING | NOT STARTED |
| FR-004 | NL query over CCTNS | PARTIAL | **CONFLICT** | PARTIAL | UNTESTED | BLOCKED (conflict) |
| FR-005 | Hybrid answers (SQL + docs) | MISSING | MISSING | MISSING | **CONFLICT** | BLOCKED (conflict) |
| FR-006 | Image analysis | MISSING | MISSING | MISSING | **CONFLICT** | BLOCKED (conflict) |
| FR-007 | Demo bundle + rehearsal | MISSING | N/A | N/A | MISSING | NOT STARTED |
| FR-008 | AP hierarchy + scoping | PARTIAL | **CONFLICT** | PARTIAL | PARTIAL | BLOCKED (conflict) |
| FR-009 | Integration hub + event stream | PARTIAL | N/A | N/A | UNTESTED | PARTIAL |
| FR-010 | Crime pattern analytics | MISSING | MISSING | N/A | MISSING | NOT STARTED |
| FR-011 | Crime map + role dashboards | MISSING | MISSING | MISSING | MISSING | NOT STARTED |
| FR-012 | AI sign-off gate | MISSING | **CONFLICT** | PARTIAL | MISSING | BLOCKED (conflict) |
| FR-013 | Evaluation harness | MISSING | MISSING | MISSING | MISSING | NOT STARTED |
| FR-014 | Patrol + resource recs | MISSING | MISSING | MISSING | MISSING | NOT STARTED |
| FR-015 | Security baseline | PARTIAL | **CONFLICT** | **CONFLICT** | MISSING (+ UNTESTED sub-item) | BLOCKED (conflict) |
| FR-016 | Telugu everywhere | N/A | N/A | PARTIAL | MISSING | PARTIAL |

**Counts (64 cells):** EXISTS 0 · PARTIAL 12 · MISSING 31 · CONFLICT 7 · UNTESTED 2 · N/A 12. FR-015 PARSER/INTEGRATION is counted as MISSING (TLS) and also carries an UNTESTED sub-item (platform SSO launch-token consumption), listed in the fixture plan.

**Headlines:** DONE 0 · PARTIAL 3 (FR-001, FR-009, FR-016) · BLOCKED (conflict) 6 (FR-004, FR-005, FR-006, FR-008, FR-012, FR-015) · NOT STARTED 7.

## 2. CONFLICT register (resolve before new work, per gap-analysis rule)

| ID | FR / layer | Existing code (verified) | Contradicts |
|---|---|---|---|
| C-01 | FR-004 API | `packages/api-core/src/routes/nl-query-routes.ts:140-184` — one LLM call returns `{sql, summary, citations}` (prompt l.158); the SQL runs afterwards at l.183 and the pre-execution `summary` is returned at l.71. Same pattern in `apps/dopams-api/src/services/nl-query.ts:285-317` (summary from `llmResult.data` l.304, `query(safeSql)` l.317). | AC-004-1 (rationale generated **after** execution from the rows); §0.6 row "explanation produced after SQL executes". |
| C-02 | FR-004 API | `nl-query-routes.ts:138,157` — scope is a text instruction in the prompt (`scopeRestrictions` → "Always apply this scope filter"); l.183 `queryFn(safeSql)` runs on the app pool with no read-only transaction, role switch or `statement_timeout`. | AC-004-2 (read-only txn + timeout), AC-004-6 (scope enforced by the DB, not by generated SQL; ADR-K2). |
| C-03 | FR-004 API | `nl-query-routes.ts:78-83,115` — LLM failure is swallowed and falls back to regex, then returns HTTP 200 "I couldn't find an answer"; unsafe SQL returns `null` (l.176-178) and also ends in the 200 fallback. | §5 failure handling: typed `LLM_UNAVAILABLE` and `QUERY_REJECTED` with reason. |
| C-04 | FR-005 / FR-006 INTEGRATION | `packages/api-core/src/llm/llm-provider.ts:30-33` — `LlmMessage.content: string` only (no image parts); `LlmProvider` interface l.316-326 has no embedding or vision method; `LlmUseCase` l.18-28 has no `VISION_ANALYSIS`/embedding use case; no PII masker anywhere in `apps/`/`packages/` (searched `maskPii|piiMask|redactPii`). | BR-G2 (every LLM **and vision** call through the gateway, with prompt version, text PII-masked), AC-006-1 (gateway vision route), DATA_MODEL §4 CAV-004 (embeddings via the gateway's embedding route). |
| C-05 | FR-008 API | `packages/authz/src/claims.ts:40` (`scope: "station" \| "district" \| "state" \| "national"`), l.115 `JURISDICTION_SCOPES`, l.355-357 — a claim with `scope: "circle"` gets the issue "jurisdiction.scope must be station, district, state, or national" (claim rejected as malformed) and is coerced to `"station"` (l.364). `packages/authz/src/entitlements.ts:226-245` decides by district/station lists only (no path prefix). | AC-008-3 (extend `scope` with `circle`, `subdivision`, `range`; node-path scoping), §0.6 "data at or below the user's node". |
| C-06 | FR-012 API | Existing approval endpoints change AI-output state with no basis, no signer≠requester check, no rank/jurisdiction check: `apps/forensic-api/src/routes/legal.routes.ts:102` (`PATCH /legal/mappings/:id/confirm`, any authenticated user), l.177-201 (approve, `rationale` optional); same confirm route in `apps/dopams-api/src/routes/legal.routes.ts:104` and `apps/social-media-api/src/routes/legal.routes.ts:101`; `apps/dopams-api/src/routes/escalation.routes.ts:57-78` (approve updates `alert` with no basis or self-approval check). | AC-012-2 (independent basis required), AC-012-3 (API refuses downstream use without a sign-off; no bypass), AC-012-5 (signer ≠ requester, jurisdiction, min rank), AC-012-6. |
| C-07 | FR-015 API | `apps/platform-api/src/server.ts:23` reads `PLATFORM_DEMO_ALLOW_PASSWORD_ONLY`; `apps/platform-api/src/auth/gateway.ts:181-183,199-201` accepts login without TOTP when it is set (session marked `password`, l.225); l.195-198 accepts a static shared `PLATFORM_DEMO_TOTP_CODE` (server.ts:38) for every user. The live service has the flag set out of band (`project.config.yaml:262`). Domain apps: `packages/api-core/src/routes/auth-routes.ts:50-70` registers `POST /api/v1/auth/login` unconditionally (MFA only if the user's `mfa_enabled`, `packages/api-core/src/auth/local-auth.ts:67`), used by `apps/dopams-api/src/routes/auth.routes.ts:14`, `apps/forensic-api/src/routes/auth.routes.ts:12`, `apps/social-media-api/src/routes/auth.routes.ts:12`; LDAP password login when `LDAP_URL` set (`apps/dopams-api/src/app.ts:290`). | AC-015-2 (TOTP enforced for every user, no password-only mode, flag removed), AC-015-5 (`AUTH_DIRECT_LOGIN=false` by default, login returns 403). |
| C-08 | FR-015 UI | `apps/platform-web/src/components/LoginScreen.tsx:29-33,104` hides the TOTP field when the server reports `password_only_login`; `apps/{dopams,forensic,social-media}-ui/src/Login.tsx:10,25` render a username/password form posting to `/api/v1/auth/login` (`useAuth.ts:74/76/74`). | AC-015-2, AC-015-5 (Login becomes a redirect to the platform). |

The C-IDs map to 7 CONFLICT cells: C-01..C-03 form FR-004 API; C-04 covers FR-005 and FR-006 INTEGRATION; C-05, C-06, C-07, C-08 one cell each.

## 3. Requirements that conflict with another app's existing behaviour

| # | Requirement | Affected app / behaviour (verified) | Consequence for the build plan |
|---|---|---|---|
| X-01 | AC-004-2 "extend `createNlQueryRoutes`" | Its only consumer is **PUDA** `apps/api/src/app.ts:818-821` (no `scopeRestrictions` passed — PUDA runs LLM SQL unscoped on its main pool). The PUDA assistant UI (`packages/nl-assistant/src/hooks/useNlQuery.ts:28-38`) expects `{summary, data, citations}`. The policing apps do **not** use it; they have their own services (`apps/{dopams,forensic,social-media}-api/src/services/nl-query.ts`; forensic and social-media are regex-only). | Post-execution rationale, RLS scope binder and typed errors must be opt-in hooks (default off) so PUDA keeps its response contract; add a PUDA regression test first, since `createNlQueryRoutes` has no test today. |
| X-02 | AC-015-5 direct login off by default | All three domain API test suites authenticate with `getAuthToken(app, "admin", "password")` (for example `apps/social-media-api/src/__tests__/four-eyes.test.ts:16`); the LDAP stub test exercises a password path; dopams/forensic/social-media `user_account` rows remain the SSO mapping target (`apps/dopams-api/src/routes/auth.routes.ts:91-99`, username match). | CAV-008 must be settled in LLD FR-015 (test-only `AUTH_DIRECT_LOGIN=true` or a test SSO minting helper) before FR-001's "0 failed" can coexist with FR-015. |
| X-03 | AC-015-2 remove `PLATFORM_DEMO_ALLOW_PASSWORD_ONLY` | The deployed demo relies on it (`project.config.yaml:262`; `.claude/skills/policing-deploy/SKILL.md:109`); `apps/platform-api/src/__tests__/auth-gateway.test.ts:200` asserts password-only works in demo mode. `PLATFORM_DEMO_TOTP_CODE` is a second bypass the requirement does not name. | Demo users need enrolled authenticators before the switch; the test at l.200 changes expected behaviour and must be recorded (AC-001-3 style) as a requirement change, not an oracle defect. Remove both bypasses. |
| X-04 | AC-008-3 scope enum + path scoping | `packages/authz` is consumed by platform-api, the three domain APIs (`apps/*-api/src/middleware/platform-auth.ts`) and `domains/knowledge/api`. Domain middleware evaluates a fixed Punjab request (`apps/dopams-api/src/middleware/platform-auth.ts:17-33`, state `PB`, Mohali). Role templates only know PB/KL/TG (`apps/platform-api/src/auth/role-templates.ts:48-70,190`); there is no AP profile. | Widen the enum additively (keep the four values valid), add `paths`, and add an AP state profile; re-run authz, platform-api and knowledge tests. |
| X-05 | AC-012-6 existing approval flows record into the gate | DOPAMS escalation approval writes `alert.pending_approval/approved_by` (`apps/dopams-api/src/routes/escalation.routes.ts:72-76`); the table the data model links (`escalation_request`, `apps/dopams-api/migrations/054_feature_port_tables.sql:287`) is used by **no** source file. Forensic/DOPAMS/Social Media `confirm` endpoints (C-06) are a second write path. | LLD FR-012 must either link the gate to `alert` or move the flow onto `escalation_request`; the `schema-ai-signoff-links.sql` link for DOPAMS escalation is currently on a dead table. Close or route the `confirm` endpoints through the gate. |
| X-06 | BR-G2 all LLM calls via the shared gateway | DOPAMS and Social Media ship their own copies (`apps/dopams-api/src/services/llm-provider.ts:1-12`, `apps/social-media-api/src/services/llm-provider.ts`). The shared gateway logs to `model_prediction_log(provider, model_name, …)` (`llm-provider.ts:429-439`), but the apps' table of the same name has `model_id NOT NULL REFERENCES model_registry` (`apps/dopams-api/migrations/018_model_governance.sql:35-44`). | Moving an app onto the shared gateway silently loses prediction logs (insert fails, caught at l.440). Rename the gateway log table or reconcile in LLD. |
| X-07 | AC-001-1 apply `shared/*` to app DBs | Same-name tables with different columns: `nl_query_log` (shared `010_nl_assistant.sql:4-15`: `question, summary, source`; apps `014_nl_query.sql:3-15`: `query_text, result_summary, status`), `model_prediction_log` (X-06), `llm_provider_config` (social-media `059_llm_provider_config.sql:5`), `connector_dead_letter` (dopams `030_ingestion_pipeline.sql:37`). All use `CREATE TABLE IF NOT EXISTS`. | Shared files must run **after** the app migrations (then they are no-ops for those tables); run first, they would create the wrong shape and the app's own migration would silently skip. Record the order in LLD FR-001. |

## 4. Per-FR detail

### FR-001 Green test baseline — PARTIAL

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | PARTIAL | App migrations exist and are tracked (`apps/dopams-api/scripts/migrate.ts:16-41`). Schema drift: the baseline lists objects no migration creates (`docs/reviews/test-baseline-2026-12-01.md:13-38`), for example DOPAMS code uses `organization_unit.unit_name/parent_id` (`apps/dopams-api/src/services/jurisdiction.ts:46-50`), but `002_rbac.sql:2-7` creates `name/parent_unit_id`, and `036_jurisdiction_watchlist.sql:54` refers to `parent_id` inside `refresh_jurisdiction_cache()`. `config_governance` exists only in `packages/api-core/src/migrations/shared/001_config_governance.sql:3`. |
| API | PARTIAL | Tests run: vitest `globalSetup` probes the DB once (`apps/dopams-api/vitest.config.ts:7`, `apps/dopams-api/src/test-global-setup.ts:4-12`). Baseline 32 / 22 / 8 failing (dopams / forensic / social-media), 62 total (`test-baseline-2026-12-01.md:5-11`). |
| UI | N/A | — |
| PARSER/INTEGRATION | PARTIAL | Runners read only `<app>/migrations` (`apps/dopams-api/scripts/migrate.ts:10,23-24`, same in forensic/social-media l.10). No runner, Dockerfile or script mentions `migrations/shared` (repo-wide search). Re-run is a no-op through `_migrations` (l.27-35), which meets AC-001-4 for app files. Each file runs outside a transaction (l.37-38), so a failing file leaves a half-applied state. |

**Reuse:** `apps/*-api/scripts/migrate.ts` (add a second source dir, after the app dir; see X-07); `apps/*-api/src/test-global-setup.ts`; failing-test list in `docs/reviews/test-baseline-2026-12-01.md`. The same runner extension later applies `packages/ai-signoff/migrations` (DATA_MODEL §6).
**Notes:** AC-001-3 forbids changing test expectations; X-03 is a legitimate requirement-driven change and should be recorded separately.

### FR-002 CCTNS simulator — schema and synthetic data — NOT STARTED

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | MISSING | No `apps/cctns-simulator/` (apps listing); design only in `docs/spec/ap-kavach/data-model/schema-cctns-sim.sql`. |
| API | N/A | — |
| UI | N/A | — |
| PARSER/INTEGRATION | MISSING | No generator (`apps/cctns-simulator/scripts/generate.ts` absent); no Verhoeff, calibration or `cctns_truth` code. |

**Reuse:** `deploy/kavach-db/Dockerfile:3-14` (PG16 + PostGIS + pgvector + TimescaleDB OSS image, committed in a743fb5); `docs/spec/ap-kavach/data-model/schema-cctns-sim.sql` + `verify.sh` as the migration source; seeding idioms in `apps/dopams-api/scripts/seed-crime-history.sql` (synthetic FIR-like history, PB-centric — reference only).
**Note:** `apps/dopams-api/src/connectors/cctns-adapter.ts:9-34` is a stub named "CCTNS" that returns no items. It is not a simulator and must not be mistaken for FR-002/003 progress.

### FR-003 CCTNS simulator — REST interface — NOT STARTED

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | N/A | Covered by FR-002 / FR-009 (outbox). |
| API | MISSING | No simulator service, no `openapi.yaml`. |
| UI | N/A | — |
| PARSER/INTEGRATION | MISSING | No OAuth2 client-credentials, no contract tests, no latency/outage injection. |

**Reuse:** `packages/api-core/src/app-builder.ts:30` (`createApp`); `packages/api-core/src/errors.ts:5` (`sendError` envelope); OpenAPI checking pattern in `apps/api/scripts/check-openapi-contract.ts`; retry/backoff in `packages/api-integrations/src/connectors/retry.ts:8-40` (client side).

### FR-004 Natural-language query over CCTNS — BLOCKED (C-01, C-02, C-03)

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | PARTIAL | `nl_query_log` exists (`packages/api-core/src/migrations/shared/010_nl_assistant.sql:4-15`; app variant `apps/dopams-api/migrations/014_nl_query.sql:3-15`), but it has no prompt version, model or row count (AC-004-5), and the two shapes differ (X-07). No `cctns` RLS, no `kavach_query` role, no data dictionary. |
| API | CONFLICT | C-01, C-02, C-03. Also: the response omits the SQL (`nl-query-routes.ts:70-76`) and caps rows at 100 in the prompt (l.155), against the AC-004-1 cap of 200. No Telugu handling. |
| UI | PARTIAL | `packages/nl-assistant/src/components/NlQueryPanel.tsx:13-16` (input + `useNlQuery`), `QueryResultTable.tsx:24` (`data-label` cells for mobile), `QueryMessage.tsx:18-19`. No SQL disclosure, rationale, or `LLM_UNAVAILABLE`/`QUERY_REJECTED` states; no `apps/kavach-ui`. |
| PARSER/INTEGRATION | UNTESTED | SQL "validation" is three regexes (`nl-query-routes.ts:35-38,176`; DOPAMS `validateReadOnlySQL` in `apps/dopams-api/src/services/nl-query.ts:307`). There is no test of either validator (repo search) and no parser. AC-004-6 needs an AST validator (table/function allow-list incl. `set_config`, DATA_MODEL §8 F-012). LLM text path exists (`llm-provider.ts:444-492`, use case `NL_QUERY` l.27) but has no prompt version or masking. Planned fixtures: FX-004-* in `docs/tests/fixture-coverage.md`. |

**Reuse:** `createNlQueryRoutes` (`packages/api-core/src/routes/nl-query-routes.ts:40`), extended with hooks: `executeScoped(sql, scope)`, `rationaleAfterExecution`, `errorMode: "typed"` (all opt-in for PUDA, X-01). `llmCompleteJson` with repair retry (`llm-provider.ts:495-534`). DOPAMS `ensureLimit` / methodology-stripping (`apps/dopams-api/src/services/nl-query.ts:313,345-349`) as reference. UI: `@puda/nl-assistant` components.

### FR-005 Hybrid answers — BLOCKED (C-04)

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | MISSING | No document/chunk tables or vector columns in any migration (searched `vector(`/`embedding`; only `tsvector` search columns, e.g. `apps/dopams-api/migrations/012_search.sql:6`). |
| API | MISSING | No router (SQL/DOCS/BOTH), no retrieval, no trace. |
| UI | MISSING | No `RetrievalTrace`. `packages/nl-assistant/src/components/CitationLink.tsx` links entity citations only. |
| PARSER/INTEGRATION | CONFLICT | C-04: the gateway has no embedding route. |

**Reuse:** `pgvector/pgvector:pg16` already in `deploy/docker-compose/policing-platform.yml:25`; `deploy/kavach-db/Dockerfile` has pgvector; citation scoping and filtering in `domains/knowledge/api/src/platform-scope.ts:77,132,143` (`buildPreRetrievalScope`, `filterCandidatesForSearch`, `filterCitations`); `tsvector` + GIN pattern from `012_search.sql`.

### FR-006 Image analysis — BLOCKED (C-04)

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | MISSING | No `image_upload` table. |
| API | MISSING | No multipart handling in any policing API (forensic evidence takes base64 JSON, `apps/forensic-api/src/routes/evidence.routes.ts:36`); no `IMAGE_POLICY`, no `IMAGE_REJECTED`. |
| UI | MISSING | No image analysis view. |
| PARSER/INTEGRATION | CONFLICT | C-04: `LlmMessage.content` is a string; no vision use case. |

**Reuse:** `@fastify/multipart` + storage adapters in PUDA (`apps/api/package.json:39`; `apps/api/src/storage.ts:13,30,153`, Local + S3 adapters, S3 works against the MinIO already in compose `policing-platform.yml:54`); SHA-256 helpers (`apps/forensic-api/src/services/import-executor.ts:19`, `packages/api-integrations/src/evidence/evidence-packager.ts:29`); provider adapters for OpenAI/Claude/Gemini/Ollama (`llm-provider.ts:238-242`). Add image parts there.

### FR-007 Demo bundle and rehearsal — NOT STARTED

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | MISSING | No `rehearsal_result`, no `fixture_cctns_alt` schema. |
| API | N/A | CLI only. |
| UI | N/A | — |
| PARSER/INTEGRATION | MISSING | No `deploy/kavach-demo/` (listing of `deploy/`: `docker-compose`, `kavach-db`, `nginx`); no `rehearsal.ts`; no schema-discovery path that tolerates different table names (depends on FR-004 data dictionary). |

**Reuse:** `deploy/docker-compose/policing-platform.yml` (service layout, MinIO, Redis), `deploy/kavach-db/Dockerfile`, `scripts/smoke-platform-local.sh` (smoke pattern).

### FR-008 AP police hierarchy and jurisdiction scoping — BLOCKED (C-05)

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | PARTIAL | `platform.platform_user.unit_ids` / `jurisdiction` JSONB exist (`apps/platform-api/src/migrations/004_platform_identity.sql:10-12`). No `hierarchy_node`, no `user_posting`, no ltree. DOPAMS `organization_unit.unit_type` CHECK is `STATE, ZONE, DISTRICT, POLICE_STATION, UNIT` (`apps/dopams-api/migrations/036_jurisdiction_watchlist.sql:5-6`), and its hierarchy code is broken on a fresh DB (FR-001 DATA). Social Media has `tier_level` (`apps/social-media-api/migrations/051_tiered_access.sql:5`). |
| API | CONFLICT | C-05. No role templates DGP…SHO; templates are pilot personas (`apps/platform-api/src/auth/role-templates.ts:183-306`) for PB/KL/TG only (l.48-70). No posting routes. Domain apps take their scope from local `user_account.unit_id`; the SSO token carries no jurisdiction (`apps/platform-api/src/auth/launch-routes.ts:45-51`). |
| UI | PARTIAL | `apps/platform-web/src/components/UsersPanel.tsx:88-150` (user table with Disable / Reset authenticator / Reset password row actions — the place to add "Edit posting"); `AppLauncher.tsx:63`. No `PostingEditor`. |
| PARSER/INTEGRATION | PARTIAL | Registry and launch exist and are tested: `apps/platform-api/src/app-registry.ts:69-243` (6 apps, no `kavach`); launch gate `launch-routes.ts:100-160` (`createLaunchRouter`); tests `apps/platform-api/src/__tests__/app-registry.test.ts:84`, `state-tenancy.test.ts:175`; claim fixtures `docs/spec/auth-claim-fixtures.json` used by `apps/dopams-api/src/__tests__/platform-auth.test.ts:4`. Gap: no `kavach` entry, no SSO redirect builder for it (`launch-routes.ts:30-35`), no claim refresh within 15 min of a posting change (claim max age is 15 min, `packages/authz/src/claims.ts:2`). |

**Reuse:** `packages/authz` (`claims.ts`, `entitlements.ts:73` `evaluateEntitlement`) — extend, do not fork; `platform-api` migrate runner (`apps/platform-api/src/migrate-runner.ts`) for `hierarchy_node`/`user_posting`; admin routes (`apps/platform-api/src/auth/admin-routes.ts:136-216`, role-template listing and user creation); state-profile mechanism (`role-templates.ts:48-87`), adding `andhra-pradesh`; domain platform-auth middlewares (`apps/*-api/src/middleware/platform-auth.ts`) as the hook point for path scoping.

### FR-009 Integration hub and event stream — PARTIAL

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | PARTIAL | `connector_dead_letter` exists (`packages/api-core/src/migrations/shared/002_connector_dead_letter.sql:2-12`; DOPAMS copy `apps/dopams-api/migrations/030_ingestion_pipeline.sql:37-47`). No outbox, cursor, `consumed_event`, `fir_event` hypertable. |
| API | N/A | No user-facing API (consumer and connector only). |
| UI | N/A | — |
| PARSER/INTEGRATION | UNTESTED | Connector framework exists: `packages/api-integrations/src/connectors/types.ts:21-39` (no `mode`), `connector-scheduler.ts:35-66` (advisory lock and retry, but it calls `connector.fetch()` with **no cursor**, l.48, so there is no durable cursor), `retry.ts:8-40`, `dead-letter.ts:10-51` (no replay to a topic; `retry` only deletes the row, l.35-41). Package has **no tests** (no `*.test.ts` under `packages/api-integrations`); the DOPAMS dead-letter route test fails on a fresh DB (`test-baseline-2026-12-01.md`, "GET /api/v1/ingestion/dead-letter"). No Kafka client in the repo (only a transitive `@opentelemetry/instrumentation-kafkajs` in `package-lock.json:2730`). No CCTNS connector (DOPAMS stub, FR-002 note). Planned fixtures: FX-009-*. |

**Reuse:** `createConnectorScheduler`, `createRetryHandler`, `createDeadLetterQueue` (exported via `packages/api-integrations/src/index.ts`; consumers `apps/dopams-api/src/connector-scheduler.ts`, `apps/social-media-api/src/connector-scheduler.ts`); add `mode` and a cursor-store to `ExternalConnector`. Mocked-fetch connector test style in `apps/social-media-api/src/__tests__/connectors.unit.test.ts:182-378` (Reddit/YouTube/Twitter).

### FR-010 Crime pattern analytics service — NOT STARTED

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | MISSING | No analytics result tables or `kavach.model_version`. Apps have `model_registry` (`apps/dopams-api/migrations/018_model_governance.sql:1-13`) with DRAFT/TESTING/ACTIVE/… statuses (no REJECTED); DATA_MODEL §3 keeps KAVACH's registry separate. |
| API | MISSING | No proxy routes. |
| UI | N/A | — |
| PARSER/INTEGRATION | MISSING | No `services/` directory; no Python in the stack; no DBSCAN/K-means/STL/isolation-forest code (repo search). |

**Reuse:** pattern only. Model registry routes in `apps/forensic-api/src/routes/model.routes.ts:12-223` (register, evaluations, predictions, performance) as an API shape reference.

### FR-011 Crime map and role dashboards — NOT STARTED

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | MISSING | No PostGIS objects in app migrations (DOPAMS `geofence`, `016_geofence.sql:5`, is non-spatial); no `alert_rule`/`alert` for KAVACH; no materialized views. |
| API | MISSING | — |
| UI | MISSING | No map library in any `package.json` (searched maplibre/leaflet/mapbox/openlayers/pmtiles). `apps/dopams-ui/src/views/GeoDashboard.tsx:136` renders a table, not a map. |
| PARSER/INTEGRATION | MISSING | No Kafka consumer, no tile server, no PMTiles. |

**Reuse:** dashboard shells and filters (`apps/dopams-ui/src/views/{DashboardHub,SupervisorDashboard,LeadershipDashboard}.tsx`, `apps/dopams-ui/src/components/DashboardFilters`); alert-rule engine pattern `apps/forensic-api/src/services/alert-engine.ts:15,60` (`evaluateAlertRules`, `fireAlerts`); scheduler pattern `packages/api-core/src/scheduler/sla-scheduler.ts:15`; `@puda/shared` design tokens.

### FR-012 AI sign-off gate — BLOCKED (C-06)

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | MISSING | No `ai_output`/`ai_signoff` in any migration; `packages/ai-signoff` does not exist. Design + 40 passing rule tests exist only in `docs/spec/ap-kavach/data-model/` (`verify.sh`). |
| API | CONFLICT | C-06. Some guards exist to reuse: self-approval denial in `apps/dopams-api/src/routes/unocross.routes.ts:541`; role check in forensic approve (`legal.routes.ts:194`). |
| UI | PARTIAL | `apps/dopams-ui/src/views/EscalationQueue.tsx:84-85` (approve/reject, offline-disabled), `apps/social-media-ui/src/views/AlertDetail.tsx:300-303` (mapping approve/reject). `apps/forensic-ui/src/views/CaseDetail.tsx:100-198` lists legal mappings with **no** actions. No basis field anywhere; no `SignOffQueue`. |
| PARSER/INTEGRATION | MISSING | No `/api/v1/ai-outputs` in any app; no federated queue; no expiry scheduler. |

**Reuse:** existing approval screens (record through the gate); `docs/spec/ap-kavach/data-model/schema-ai-signoff*.sql` → `packages/ai-signoff/migrations`; FR-001 runner extension to apply them. See X-05 (`escalation_request` is unused by code).

### FR-013 Evaluation harness — NOT STARTED

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | MISSING | No KAVACH evaluation tables. (Forensic has `model_evaluation` with free-form `metrics` JSONB, `apps/forensic-api/migrations/018_model_governance.sql:22-32`, in another DB.) |
| API | MISSING | — |
| UI | MISSING | No ModelEvaluation view (`apps/dopams-ui/src/views/ModelAdmin.tsx` is a reference). |
| PARSER/INTEGRATION | MISSING | No harness, no CI gate step in `.github/workflows/ci.yml`. |

**Reuse:** forensic `POST /api/v1/models/:modelId/evaluations` shape (`apps/forensic-api/src/routes/model.routes.ts:153-181`); `ModelAdmin.tsx` table layout.

### FR-014 Patrol and resource recommendations — NOT STARTED

All four layers MISSING (no recommendation, station-strength or shift concepts in any app; repo search). **Reuse:** gate from FR-012 (`raiseOutput`/`assertUsable`), map from FR-011, risk scores from FR-010.

### FR-015 Security baseline — BLOCKED (C-07, C-08)

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | PARTIAL | AES-256-GCM field encryption exists for DOPAMS (`apps/dopams-api/src/services/pii-field.ts:73-90`, tests `apps/dopams-api/src/__tests__/pii-field.test.ts:30-45`) and `pii-crypto.ts` in forensic (l.3) and social-media. TimescaleDB Apache-only image exists (`deploy/kavach-db/Dockerfile:11,14`), but no hypertables or materialized views in code. Disk encryption: nothing in repo (CAV-009). |
| API | CONFLICT | C-07. Positive: TOTP verification exists (`gateway.ts:199-205`), lockout (l.188-216), single-use SSO nonce on mint (`launch-routes.ts:71`) and consume (`apps/dopams-api/src/routes/auth.routes.ts:75-85`, commit 1757457). |
| UI | CONFLICT | C-08. TOTP enrolment reveal (`UsersPanel.tsx:258-259`) and TOTP field (`LoginScreen.tsx:106-112`) exist and are reused. |
| PARSER/INTEGRATION | MISSING (+ UNTESTED) | TLS: local proxy listens on plain HTTP (`deploy/nginx/policing-platform.local.conf:44`, `listen 8080`; no `ssl_protocols` anywhere in `deploy/`). **UNTESTED sub-item:** domain-side SSO launch-token consumption (`apps/{dopams,forensic,social-media}-api/src/routes/auth.routes.ts` `POST /api/v1/auth/platform-sso`) has no test in any app (search for `platform-sso` in `__tests__`); only the mint side is tested (`state-tenancy.test.ts:175`). Planned fixtures: FX-015-*. |

**Reuse:** `apps/platform-api/src/auth/gateway.ts` TOTP path (delete only the bypass branches); `UsersPanel` reveal; `SsoGate.tsx` in each domain UI as the only entry; `pii-field.ts` unchanged.

### FR-016 Telugu everywhere — PARTIAL

| Layer | Verdict | Evidence |
|---|---|---|
| DATA | N/A | — |
| API | N/A | — |
| UI | PARTIAL | Telugu already ships in the three policing UIs: `apps/dopams-ui/src/i18n.ts:9,26` (`te` lazy-loaded), `apps/{dopams,forensic,social-media}-ui/src/locales/te.ts`. A key-set comparison against `en.ts` found 0 missing keys in every app/locale (this check is not in CI). platform-web has no i18n at all (no `i18n`/`useTranslation` under `apps/platform-web/src`; hard-coded English, e.g. `UsersPanel.tsx:90-95`). |
| PARSER/INTEGRATION | MISSING | No locale parity check in `.github/workflows/ci.yml` or `scripts/`. |

**Reuse:** `apps/dopams-ui/src/i18n.ts` (react-i18next set-up with lazy locales) as the template for platform-web and kavach-ui; the existing `te.ts` files.

## 5. Surprises and risks

1. **Existing DOPAMS "CCTNS" adapter is a stub** (`apps/dopams-api/src/connectors/cctns-adapter.ts:25-28`, returns empty). Harmless, but `CCTNS_ENDPOINT_URL` set in env would enable a connector that reports healthy and fetches nothing (l.30-34).
2. **The sign-off link targets a dead table:** `dopams.escalation_request` is linked by the data model but unused by code (X-05).
3. **Shared vs app schema collisions** on four tables (X-07) and an incompatible `model_prediction_log` (X-06). Applying shared migrations in the wrong order breaks NL query logging silently.
4. **Two MFA bypasses, not one:** besides `PLATFORM_DEMO_ALLOW_PASSWORD_ONLY`, `PLATFORM_DEMO_TOTP_CODE` accepts a shared static code for every user (`gateway.ts:195-198`).
5. **PUDA runs unscoped LLM-generated SQL** (`apps/api/src/app.ts:818-821`, no `scopeRestrictions`) on its main pool. This is out of scope for KAVACH, but it is the only consumer of the function AC-004-2 says to extend.
6. **DOPAMS jurisdiction hierarchy is broken on a fresh DB** (column drift, FR-001 DATA). FR-008 cannot build on DOPAMS unit hierarchy until FR-001 fixes it.
7. **Platform state model has no Andhra Pradesh:** PB/KL/TG profiles only; domain platform-auth uses a fixed Punjab entitlement request.
8. The scheduler in `@puda/api-integrations` cannot carry a cursor (`connector-scheduler.ts:48`), so AC-009-2's durable cursor needs an interface change, not just a new connector.

## 6. Suggested ordering input for the phased plan

1. Conflicts first: C-07/C-08 together with CAV-008 (test auth), C-05 (authz enum, additive), C-01..C-03 (opt-in hooks on `createNlQueryRoutes` with PUDA regression test), C-04 (gateway vision/embedding/masking/prompt version), C-06 (route `confirm`/approve through the gate once FR-012 DATA lands).
2. FR-001 (runner + drift), which unblocks the `packages/ai-signoff` migration path.
3. New components in dependency order: FR-002 → FR-003 → FR-009 → FR-004/005/006 → FR-007; FR-008 → FR-012 → FR-010 → FR-011/013/014; FR-016 alongside each UI.
