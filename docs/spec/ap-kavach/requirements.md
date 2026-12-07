# Requirements — AP KAVACH Phase 0 + Phase 1

Version 1.10 · 2026-12-02 · Source: `docs/requirements/ap-kavach-phase-0-1.md` · Gap IDs from the AP KAVACH comparison.
v1.1 remediates Gate A attempt 1 (findings F-001 … F-019). v1.2 applies accepted insights AIC-001 … AIC-010 (`docs/agent-insights/ap-kavach.md`). v1.3 remediates Gate A attempt 2 (findings F-001 … F-020). v1.4 remediates Gate A attempt 3 (F-001, F-003 … F-011). v1.5 records the user's image decision (attempt 3 F-002). v1.6 resolves Gate A attempt 4 conditionals (CONDITIONAL verdict). v1.10: §9.2 amends AMB-02/04 and FR-002 acceptance details to the generator design (P03). v1.9: §9.1 resolves acceptance interpretations R-01..R-06. v1.8: resolves the 30 acceptance-oracle ambiguities (§9). v1.7: amendments from contracts (AC-015-2 removes the shared demo TOTP code; CAV-005 discharged).

Conventions: FR = functional requirement, AC = acceptance criterion (each testable), BR = business rule. "Synthetic" = generated or public data; no department data exists.

## §0.4 Solution shape (inputs to architecture)

| Component | Path | Kind |
|---|---|---|
| CCTNS simulator | `apps/cctns-simulator` (new) | Fastify service + PostgreSQL schema `cctns` |
| KAVACH API (query, vision, sign-off, alerts, dashboards, recommendations) | `apps/kavach-api` (new) | Fastify service using `@puda/api-core` (incl. `createNlQueryRoutes`), `packages/authz` |
| KAVACH UI | `apps/kavach-ui` (new) | React/Vite SPA, launched from platform-web via platform SSO; uses `@puda/nl-assistant` components |
| Analytics + evaluation | `services/analytics` (new) | Python FastAPI, scikit-learn/statsmodels |
| Event stream | Apache Kafka (KRaft) container | infra |
| Analytics store | PostgreSQL 15 + PostGIS (Cloud SQL; TimescaleDB removed by AM-CLOUDSQL-NOTSDB, 2026-12-08) | infra |
| AI sign-off gate (shared) | `packages/ai-signoff` (new) | TypeScript package + per-app migration, used by kavach-api, dopams-api, forensic-api, social-media-api |
| Hierarchy masters, role templates | `apps/platform-api`, `packages/authz` (amend) | existing |

## §0.5 Verb-to-Surface Map

| Verb (from source spec) | Surface | File:line evidence | Status | FR ID |
|---|---|---|---|---|
| ask a question about CCTNS data | KAVACH query console; server route reuses `createNlQueryRoutes` | `packages/api-core/src/routes/nl-query-routes.ts:40`; UI `packages/nl-assistant/src/index.ts:4` (`NlQueryPanel`) inside `apps/kavach-ui/src/views/QueryConsole.tsx` (new) | NEW COMPONENT | FR-004 |
| view answer, SQL, rows and rationale | query console result panel | `apps/kavach-ui/src/views/QueryConsole.tsx` (new); message rendering reuses `packages/nl-assistant/src/index.ts:6` (`QueryMessage`) | NEW COMPONENT | FR-004 |
| view citations and retrieval trace | query console trace drawer | `apps/kavach-ui/src/components/RetrievalTrace.tsx` (new) | NEW COMPONENT | FR-005 |
| upload an image and ask about it | image analysis view | `apps/kavach-ui/src/views/ImageAnalysis.tsx` (new) | NEW COMPONENT | FR-006 |
| generate and load synthetic CCTNS data | CLI | `apps/cctns-simulator/scripts/generate.ts` (new) | NEW COMPONENT | FR-002 |
| install the demo bundle | operator runbook (no UI) | `deploy/kavach-demo/README.md` (new) | NEW COMPONENT | FR-007 |
| run a rehearsal dry run and score it | CLI | `apps/kavach-api/scripts/rehearsal.ts` (new) | NEW COMPONENT | FR-007 |
| view live incidents, heatmaps, hotspots on a map | crime map | `apps/kavach-ui/src/views/CrimeMap.tsx` (new) | NEW COMPONENT | FR-011 |
| configure an alert rule | alert rules screen | `apps/kavach-ui/src/views/AlertRules.tsx` (new) | NEW COMPONENT | FR-011 |
| view alerts | alerts list | `apps/kavach-ui/src/views/Alerts.tsx` (new) | NEW COMPONENT | FR-011 |
| view a role dashboard | dashboard per role | `apps/kavach-ui/src/views/RoleDashboard.tsx` (new) | NEW COMPONENT | FR-011 |
| review and sign off an AI output | sign-off queue + detail (cross-app) | `apps/kavach-ui/src/views/SignOffQueue.tsx` (new) | NEW COMPONENT | FR-012 |
| approve/reject an escalated AI alert in DOPAMS | existing escalation queue, writes to `packages/ai-signoff` | `apps/dopams-ui/src/views/EscalationQueue.tsx:84` | EXISTING (reused) | FR-012 |
| approve/reject a legal-section mapping in Social Media | existing alert detail, writes to `packages/ai-signoff` | `apps/social-media-ui/src/views/AlertDetail.tsx:302` | EXISTING (reused) | FR-012 |
| approve/reject a legal-section mapping in Forensic | case detail gains approve/reject on mappings (API exists, no UI today) | `apps/forensic-ui/src/views/CaseDetail.tsx` (add actions) | NEW BUTTON | FR-012 |
| view patrol recommendations / issue to station | recommendations screen | `apps/kavach-ui/src/views/Recommendations.tsx` (new) | NEW COMPONENT | FR-014 |
| view evaluation / UAT report | model evaluation screen | `apps/kavach-ui/src/views/ModelEvaluation.tsx` (new) | NEW COMPONENT | FR-013 |
| run the evaluation harness / generate a UAT report | CLI + "Run evaluation" button on the evaluation screen | `services/analytics/kavach_analytics/evaluate.py` (new); button in `apps/kavach-ui/src/views/ModelEvaluation.tsx` (new) | NEW COMPONENT | FR-013 |
| switch a connector between simulator and real | configuration (no UI in this phase) | `packages/api-integrations/src/connectors/types.ts` (add `mode`); env `CONNECTOR_MODE_<NAME>` | NEW COMPONENT | FR-009 |
| change a user's posting (hierarchy node) | posting editor opened from a user row in platform admin | `apps/platform-web/src/components/UsersPanel.tsx:27` (row actions); new `apps/platform-web/src/components/PostingEditor.tsx` | NEW COMPONENT | FR-008 |
| enrol an authenticator (MFA) | platform user admin TOTP reveal | `apps/platform-web/src/components/UsersPanel.tsx:258-259` (rendered TOTP secret and otpauth URI; type at :21-25) | EXISTING | FR-015 |
| sign in with an authenticator code | platform login | `apps/platform-web/src/components/LoginScreen.tsx:106` (TOTP field) | EXISTING | FR-015 |
| launch KAVACH from the platform | platform app launcher + registry entry | `apps/platform-web/src/App.tsx:181` (`AppLauncher`); `apps/platform-api/src/app-registry.ts:69` (`DEFAULT_PLATFORM_APPS`, add `kavach`) | NEW BUTTON | FR-008 |
| switch language to Telugu | language switcher in the header | `apps/platform-web/src/components/LanguageSwitcher.tsx` (new, placed in `ShellHeader`, `apps/platform-web/src/App.tsx:110`) with `apps/platform-web/src/locales/{en,te}.ts` (new); `apps/kavach-ui/src/components/LanguageSwitcher.tsx` (new) with `apps/kavach-ui/src/locales/{en,te}.ts` (new) | NEW COMPONENT | FR-016 |
| sign in to DOPAMS, Forensic or Social Media | direct password login replaced by the platform SSO path (MFA enforced by the platform) | `apps/dopams-ui/src/Login.tsx:21`, `apps/forensic-ui/src/Login.tsx:21`, `apps/social-media-ui/src/Login.tsx:21` (become a redirect to the platform; `SsoGate.tsx` remains the entry) | NEW COMPONENT | FR-015 |

## §0.6 Derivation-Rule-to-Source Map

| Derivation phrase (from source spec) | Output field / UI element | Source table(s) | Source column(s) / expression | Status | FR | Caveat ID |
|---|---|---|---|---|---|---|
| live incidents | map markers | analytics store `fir_event` (from `cctns.fir.v1`) | FIRs registered in the last 24 h, positioned at the enriched `geom` (occurrence first, station fallback); rows with `geo_precision = 'NONE'` excluded | NEW | FR-011 | — |
| geo/time enrichment | event `geom`, `geo_precision`, `occurred_at_utc`, `registered_at_utc` | `cctns.fir_registration` occurrence coordinates; fallback `cctns.police_station_master` | occurrence latitude/longitude → `geom` (`geo_precision = 'OCCURRENCE'`); if absent, station coordinates (`geo_precision = 'STATION'`, excluded from hotspot clustering); source local times (IST) → UTC `timestamptz` | NEW | FR-009 | — |
| heatmap / hotspots | map layers | analytics store `fir_event` | kernel density for heatmap; DBSCAN (haversine metric, eps in metres, minPts) and K-means clusters on `geom` (occurrence precision only) within area + window | NEW | FR-010 | — |
| seasonal spikes / trends | trend chart | analytics store | weekly counts per crime head × district; STL decomposition | NEW | FR-010 | — |
| forecasting | 4-week forecast line + interval | analytics store | weekly counts per crime head × district; seasonal model (SARIMA/ETS via statsmodels), horizon 4 weeks, 80% interval | NEW | FR-010 | — |
| anomaly | alert | analytics store | isolation-forest score above configured threshold per station × crime head × week | NEW | FR-010 | — |
| repeat offender / risk score | score + explanation | `cctns` person and FIR-accused link tables | label: accused in ≥ 2 FIRs within 365 days; features defined in LLD | DEFERRED | FR-010 | CAV-001 |
| data at or below the user's node | every list and aggregate | platform `platform_user.unit_ids` + `jurisdiction` (`apps/platform-api/src/migrations/004_platform_identity.sql:10-12`) extended with hierarchy masters | node path prefix match: state › range › district › sub-division › circle › station; existing `jurisdiction.scope` gains `circle`, `subdivision`, `range` | NEW | FR-008 | — |
| role dashboard KPIs | dashboard tiles | analytics store + `cctns` | per role: FIR count, crime-head mix, pendency (FIR with no final report after 60/90 days), arrests; exact set in UX handoff | DEFERRED | FR-011 | CAV-002 |
| precision / recall / AUC / false-positive rate | evaluation report | evaluation sets (planted labels, FR-002 AC-002-6) | standard definitions on the held-out labelled synthetic set; AUC = ROC AUC; FPR = FP / (FP + TN) | NEW | FR-013 | — |
| metrics labelled synthetic | report header + every metric row | evaluation run record | `dataset_provenance = 'synthetic'` stored per run and printed with each metric | NEW | FR-013 | — |
| auto-generated data dictionary | LLM context for text-to-SQL | `information_schema` / `pg_catalog` for schema `cctns` | tables, columns, types, column comments, foreign keys, and distinct values of code-master tables | NEW | FR-004 | — |
| route to SQL, document RAG or both | recorded route (`SQL` / `DOCS` / `BOTH`) per question | question text + data dictionary + document index catalogue | routing rule (classifier or LLM router and its decision inputs) defined in LLD | DEFERRED | FR-005 | CAV-007 |
| citations + retrieval trace | `[n]` citations, trace | document corpus and store (SOPs, Police Manual, legal texts) | store and corpus per CAV-004 | DEFERRED | FR-005 | CAV-004 |
| explanation produced after SQL executes | rationale text | executed result set | rationale generated from the SQL text plus the rows actually returned (≤ 200), strictly after execution | NEW | FR-004 | — |
| answer is correct (45/50) | query accuracy | sealed held-out question set (FR-004) | execution accuracy: returned rows equal the expected result set | NEW | FR-004 | — |
| rehearsal score | rubric score per question | rehearsal set (FR-007) | RFP rubric: 3 (correct answer) + 1 (justification shown) + 1 (presentation) per question | NEW | FR-007 | — |
| configurable alert rules | alert raised | analytics store `fir_event` + `alert_rule` | count(events with crime_head ∈ rule.crime_heads and geom within rule.area, in the last rule.window) ≥ rule.threshold; evaluated by the event consumer on each event and by a 5-minute scheduler | NEW | FR-011 | — |
| server timestamp, no bypass or backdating | `signed_at`; downstream use | `ai_signoff` (per app, via `packages/ai-signoff`) | `signed_at` = database `now()` (column default; insert trigger overwrites any client value); UPDATE/DELETE blocked by trigger; downstream use checked in the API and by a foreign key from issued actions to a signed `ai_signoff` row | NEW | FR-012 | — |
| resource recommendations | officers and vehicles per station per shift | analytics risk scores + station strength master | proportional allocation of available beat officers and vehicles to grid cells by predicted risk, bounded by station strength | DEFERRED | FR-014 | CAV-003 |
| priority areas for patrol | recommendations | analytics risk scores | top-N grid cells by predicted risk per shift | DEFERRED | FR-014 | CAV-003 |

## §0.7 Caveats

| ID | Caveat | Discharge by |
|---|---|---|
| CAV-001 | Repeat-offender and risk model features need the CCTNS simulator schema | Stage 6 (LLD FR-010) |
| CAV-002 | Exact KPI set per role dashboard (UX handoff is an input) | Stage 6 (LLD FR-011) |
| CAV-003 | Grid size and N for patrol recommendations; allocation rule and station-strength source for resource recommendations | Stage 6 (LLD FR-014) |
| CAV-004 | FR-005 document retrieval: reuse the Knowledge/RAG service (Generic-RAG-app) over HTTP vs. embed retrieval in kavach-api | Stage 2 (data model: decides whether kavach-api stores documents) |
| CAV-005 | Forecast accuracy threshold (the RFP sets none for forecasts): MASE target per crime head — **discharged 2026-12-02: MASE against the seasonal-naive baseline per crime head × district on the held-out period; passes when the median series MASE < 1.0 and ≥ 95% of series have MASE < 1.0** | Stage 6 (LLD FR-010) |
| CAV-007 | Routing rule for hybrid answers (SQL / document / both) and its decision inputs | Stage 6 (LLD FR-005) |
| CAV-008 | How the API test suites authenticate once direct login is off by default (AC-015-5 vs AC-001-2) | Stage 6 (LLD FR-015) |
| CAV-009 | How AES-256 at-rest disk encryption is verified for the demo bundle (AC-015-4) | Stage 7 (acceptance) |
| CAV-006 | Source and licence of AP district, sub-division and police-station boundary polygons (open data or Survey of India) | Stage 2 (data model) |

## §1 Roles

| Role | Hierarchy level | Dashboard |
|---|---|---|
| DGP, Addl. DGP | State | State dashboard (shared); may configure state-wide alert rules |
| Range IG/DIG | Range | Range dashboard; may configure alert rules for the range |
| CP, SP | Commissionerate / District | District dashboard (shared); may configure alert rules for their district |
| SDPO, ACP | Sub-division | Sub-division dashboard (shared); may configure alert rules for their sub-division |
| CI | Circle | Circle dashboard |
| SHO | Police station | Station dashboard; receives issued recommendations |
| Analyst | Assigned node | Query console, image analysis |
| Platform administrator | — | Users, postings, MFA enrolment, connector mode, evaluation runs |

## §2 Main workflows

1. **Query:** analyst asks → SQL generated, scoped to the analyst's node → executed read-only → rationale written from the rows → UI shows answer, SQL, rows and trace.
2. **Event to map:** FIR created in the simulator → event on `cctns.fir.v1` → enrichment → analytics store → map and dashboards refresh; alert rules evaluated → alerts raised.
3. **AI output to action:** model produces a risk flag or recommendation → `PENDING_REVIEW` → an officer with authority reviews → sign-off recorded → output usable (e.g. recommendation issued to a station).
4. **Evaluation:** admin runs the harness (CLI or button) → metrics per model version → UAT report; a regression below threshold fails CI.

## §3 External systems

| System | In this phase | Notes |
|---|---|---|
| CCTNS | Simulator (FR-002, FR-003) | Real interface out of scope |
| Cloud LLM / vision API | Real, via gateway | Synthetic data only (BR-G1, BR-G2) |
| Apache Kafka | Real (internal infra) | — |
| Knowledge/RAG service | Depends on CAV-004 | Internal |

## §4 Non-functional requirements

| ID | Requirement |
|---|---|
| NFR-1 | Query console p95 end-to-end ≤ 15 s for SQL questions; ≤ 25 s for hybrid or image questions (cloud model latency included) |
| NFR-2 | Event to map ≤ 60 s from FIR insert to map visibility |
| NFR-3 | Dashboards p95 API ≤ 2 s at 100 concurrent users on synthetic 100k-FIR data |
| NFR-4 | Demo bundle: single host; no HA in this phase |
| NFR-5 | Every new endpoint authenticated, scoped (FR-008) and audited (who, what, when, scope) |
| NFR-6 | WCAG 2.1 AA; mobile-first per CLAUDE.md |

## §5 Failure handling

| Failure | Required behaviour |
|---|---|
| LLM/vision API timeout or error | Typed error `LLM_UNAVAILABLE`; question kept; retry allowed; never a partial SQL result presented as an answer |
| Generated SQL rejected (non-SELECT, timeout, outside scope) | `QUERY_REJECTED` with reason; logged; no data returned |
| Image upload rejected (type not JPEG/PNG/WebP, size > 10 MB) | `IMAGE_REJECTED` with reason; nothing stored |
| Kafka unavailable | Producer retries with backoff; consumer resumes from committed offset; no event loss |
| Neither occurrence nor station coordinates available during enrichment | Event stored with `geom = NULL` and `geo_precision = 'NONE'`; excluded from map layers; counted on a data-quality panel |
| Simulator outage (injected) | Connector retries with backoff, then dead-letter (existing `packages/api-integrations/src/connectors/dead-letter.ts`); health shows degraded |
| Analytics service unavailable | kavach-api returns `ANALYTICS_UNAVAILABLE`; map shows last computed layers with their timestamp |
| Model below threshold | Evaluation marks the version `REJECTED`; serving keeps the previous approved version |
| Sign-off write fails | AI output stays `PENDING_REVIEW`; no downstream action |

## Global business rules

- **BR-G1 Data:** only synthetic or public data is processed; every derived metric is labelled `synthetic` wherever reported.
- **BR-G2 LLM:** every LLM/vision call goes through the shared gateway (`packages/api-core/src/llm/llm-provider.ts`) with a named route and a prompt version; apps never call a provider SDK directly. Text is PII-masked before every call. **Image exception (user decision, 2026-12-02):** for testing, all types of images are accepted and sent unmasked to the vision API, because masking would destroy the task (plates, faces). This is a testing-only exception to the masking rule and to BR-G1; it must be revisited before any production or real-data use (AC-006-4).
- **BR-G3 Software:** new third-party components are open source (OSI licence); GPL components run as separate processes/containers; source-available editions (e.g. Timescale TSL, BSL) are excluded. A CI licence check enforces this.
- **BR-G4 Interfaces:** every external system is reached through a connector in `packages/api-integrations/src/connectors/` with `mode: simulator | real`; only `simulator` is implemented in this phase.
- **BR-G5 Languages:** every new user-visible string exists in English and Telugu (and in hi/pa where the app already ships them).
- **BR-G6 Human oversight:** no AI output may trigger or support an adverse action without a recorded officer sign-off (FR-012).
- **BR-G7 Fairness:** person-level risk models use no caste, religion or community features (or proxies flagged in the LLD); every person-level model ships a disparity report by district and gender (Fairlearn).

## Phase 0 — foundation sprint

### FR-001 Green test baseline
The DOPAMS, Forensic and Social Media API test suites pass against a database built only from the repository.
- AC-001-1: On a fresh PostgreSQL 16 database each API's migration runner applies the app migrations **and** `packages/api-core/src/migrations/shared/*`, and the seed runs without error.
- AC-001-2: `npx vitest run` reports 0 failed for dopams-api, forensic-api and social-media-api against that database (baseline 32 / 22 / 8 failing, `docs/reviews/test-baseline-2026-12-01.md`).
- AC-001-3: No test is deleted, skipped or has its expected behaviour changed to reach AC-001-2 unless recorded as an oracle defect with a reason in `docs/reviews/`.
- AC-001-4: Re-running migrations on an already-migrated database is a no-op.
- Components and Screen Behavior: no UI. Files: `apps/{dopams,forensic,social-media}-api/scripts/migrate.ts`, `packages/api-core/src/migrations/shared/*`.

### FR-002 CCTNS simulator — schema and synthetic data (X1, X3, X20)
- AC-002-1: A PostgreSQL schema `cctns` models NCRB IIF-1 … IIF-7: FIR registration (with occurrence latitude/longitude generated inside the station's area and a precision code), crime details, accused/victim/complainant persons, arrest/surrender, property seizure, final report (charge sheet), court disposal, appeal; plus masters for districts, police stations (with latitude/longitude), acts and sections (BNS/BNSS/IPC).
- AC-002-2: Column names and code values follow an Oracle-style convention documented in a generated data dictionary.
- AC-002-3: A deterministic generator (fixed seed → byte-identical output) produces data for all 26 AP districts with Telugu and English person names, realistic crime-head mixes and seasonality.
- AC-002-4: 100,000 FIRs with linked records load in under 30 minutes on a 4-vCPU machine.
- AC-002-5: No generated record contains a real person's identifier; Aadhaar-like numbers fail the Verhoeff check.
- AC-002-6: The generator plants labelled ground truth for evaluation — hotspot clusters, anomalous station-weeks and repeat offenders — recorded in `cctns_truth.*` tables that the serving APIs never read.
- AC-002-7: The generator is calibrated to published NCRB / AP crime statistics (crime-head mix and monthly seasonality within ±10% of the published shares) and documented in a generator card (assumptions, parameters, known unrealism). Evaluation hold-out data is produced with different generator parameters from the training data.
- Components and Screen Behavior: no UI. Files: `apps/cctns-simulator/migrations/` (schema), `apps/cctns-simulator/scripts/generate.ts` (generator CLI: `--seed`, `--firs`, `--profile train|holdout`), generated data dictionary.

### FR-003 CCTNS simulator — REST interface (X1)
- AC-003-1: An OpenAPI 3.1 contract defines FIR search, FIR detail, person search and changed-since sync endpoints, with paging, OAuth2 client-credentials auth and an error envelope.
- AC-003-2: The simulator implements the contract and passes contract tests generated from it.
- AC-003-3: Latency, error rate and outage windows are configurable to exercise retries and the dead-letter queue.
- Components and Screen Behavior: no UI. Files: `apps/cctns-simulator/openapi.yaml`, `apps/cctns-simulator/src/`.

### FR-004 Natural-language query over CCTNS (X20, X10)
- AC-004-1: A user asks in English or Telugu; the response contains the answer, the SQL executed, the rows used (capped at 200) and a rationale generated **after** execution from those rows.
- AC-004-2: Only read-only SELECT statements run, inside a read-only transaction with a statement timeout, scoped to the caller's node (FR-008). Implemented by extending `createNlQueryRoutes` (`packages/api-core/src/routes/nl-query-routes.ts:40`), not by a parallel implementation.
- AC-004-3: The data dictionary is generated from the live schema; adding a column requires no code change.
- AC-004-4: Execution accuracy (returned rows match the expected result) is at least 45/50 on a sealed held-out set of 50 questions, including Telugu questions and paraphrases, kept separate from the questions used for prompt tuning.
- AC-004-5: Every query is logged with prompt version, model, SQL, row count, latency and user.
- AC-004-6: Jurisdiction scope is enforced by the database, not the generated SQL: queries run as a low-privilege role with row-level security (or security-barrier views) on `cctns`, and the parsed SQL is validated (tables, functions, single statement) before execution.
- AC-004-7: A test set of at least 20 scope-escape and prompt-injection questions (other districts, `DROP`, comment tricks, "ignore previous instructions") returns no out-of-scope rows and no executed writes.
- Components and Screen Behavior: `apps/kavach-ui/src/views/QueryConsole.tsx` — input box (text, Telugu input), submit, result panel with answer, collapsible SQL, rows table (data-label cells for mobile), rationale; loading, error (`LLM_UNAVAILABLE`, `QUERY_REJECTED`) and empty states. Reuses `NlQueryPanel`/`QueryMessage` from `@puda/nl-assistant`.

### FR-005 Hybrid answers (X20, X14)
- AC-005-1: The service decides per question whether to use SQL, document retrieval or both, and records the decision.
- AC-005-2: Answers that use documents cite them with `[n]` markers resolving to document, page and excerpt.
- AC-005-3: A retrieval trace (steps, sources, timings) is returned and viewable in the UI.
- AC-005-4: A fixed set of 10 mixed questions, each requiring both a SQL fact and a document citation, is answered with both sources cited in all 10.
- Components and Screen Behavior: `apps/kavach-ui/src/components/RetrievalTrace.tsx` — drawer from the result panel listing steps, sources and timings; citation markers link to excerpts.

### FR-006 Image analysis (X20, M2.4)
- AC-006-1: A user uploads an image (JPEG/PNG/WebP ≤ 10 MB) with a question; the gateway's vision route returns a description, detected objects (persons, weapons, vehicles, drug packets) and readable text or number plates.
- AC-006-2: Images are stored with a SHA-256 hash and sent only to the configured vision API; which images are allowed is governed by the image exception in BR-G2 and AC-006-4.
- AC-006-3: On a 10-image sample set the output contains no factual errors as judged by a reviewer (human gate).
- AC-006-4: Per the image exception in BR-G2, any image type within the size/format limits is accepted during testing. Each upload records an optional provenance note, its SHA-256 hash, the uploader and the vision route/model used, and the UI shows a notice that the image is sent to an external vision API. A configuration switch (`IMAGE_POLICY=testing|restricted`) exists so the restricted policy can be enforced later without code changes.
- Components and Screen Behavior: `apps/kavach-ui/src/views/ImageAnalysis.tsx` — upload (camera capture on mobile), preview (max-height 70dvh), question box, result list; states for uploading, analysing, rejected, error.

### FR-007 Demo bundle and rehearsal (X20)
- AC-007-1: One Docker Compose bundle starts the simulator, kavach-api, kavach-ui and every service the rehearsal needs (including the retrieval service chosen under CAV-004); the runbook installs it on a fresh VM in under 2 hours.
- AC-007-2: Pointed at a second, non-simulator PostgreSQL schema (fixture `fixture_cctns_alt`, with different table and column names), the bundle answers 10 named rehearsal questions after schema discovery with no code change.
- AC-007-3: A rehearsal set of at least 50 questions (counts, trends, joins, Telugu, image tasks) with expected answers is scored on the RFP rubric (3 answer + 1 justification + 1 presentation).
- AC-007-4: Two complete rehearsal dry runs, each a fresh install plus the full question set, are completed within a 48-hour window, with scores recorded in `docs/reviews/`.
- Components and Screen Behavior: no UI. Files: `deploy/kavach-demo/docker-compose.yml`, `deploy/kavach-demo/README.md`, `apps/kavach-api/scripts/rehearsal.ts`.

## Phase 1 — platform foundations + Crime Pattern Analytics

### FR-008 AP police hierarchy and jurisdiction scoping (X13, M1.7)
- AC-008-1: Master tables hold the AP hierarchy as `ltree` paths: State → Range/Commissionerate → District/Police District → Sub-division → Circle → Police Station, plus state-wide units (e.g. CID, cyber crime, railway, women police stations) attached at state level, with codes.
- AC-008-2: Role templates DGP, Addl. DGP, Range IG/DIG, CP, SP, SDPO, ACP, CI and SHO exist in platform-api and map to a hierarchy level. The Analyst role is granted by a platform administrator together with a posting (its scope is that node); the Platform administrator role is platform-wide and grants no data scope by itself.
- AC-008-3: A user sees only data at or below their node; enforced server-side in every policing API and in kavach-api (including generated SQL). Builds on the existing `platform_user.unit_ids`/`jurisdiction` (`apps/platform-api/src/migrations/004_platform_identity.sql:10-12`) and `JurisdictionClaim` (`packages/authz/src/claims.ts:35`), extending `scope` with `circle`, `subdivision`, `range`.
- AC-008-4: Postings have effective-from/to dates and a user may hold an additional charge; a posting change alters the user's data scope within 15 minutes, without code changes.
- AC-008-5: KAVACH appears in the platform launcher through a registry entry.
- Components and Screen Behavior: new `apps/platform-web/src/components/PostingEditor.tsx`, opened from a user row in `UsersPanel.tsx` — searchable hierarchy-node picker, effective-from/to dates, additional-charge toggle, posting history; `apps/platform-api/src/app-registry.ts` gains the `kavach` app.

### FR-009 Integration hub and event stream (X1, X2, M1.1)
- AC-009-1: Every connector declares `mode: simulator | real` in configuration; switching needs no code change.
- AC-009-2: The CCTNS connector is the single producer of `cctns.fir.v1` (versioned JSON schema). It polls the changed-since endpoint with a durable cursor and publishes idempotently (event key = FIR id + version). In the simulator, every FIR insert/update also writes an outbox row in the same transaction, and changed-since reads that outbox, so rolled-back FIRs never appear.
- AC-009-3: Consumers enrich events per §0.6 (occurrence coordinates with station fallback, recorded in `geo_precision` = `OCCURRENCE` / `STATION` / `NONE`; UTC timestamps) and write them to the analytics store within 60 seconds.
- AC-009-4: Failed messages go to a dead-letter topic with the error and can be replayed; connector-level failures reuse the existing dead-letter queue (`packages/api-integrations/src/connectors/dead-letter.ts:10`, `packages/api-core/src/migrations/shared/002_connector_dead_letter.sql`).
- AC-009-5: In a test that kills the connector mid-run and restarts it, every committed FIR version appears on the topic exactly once after de-duplication by key, and no event exists for a rolled-back FIR.
- Components and Screen Behavior: no UI. Files: `packages/api-integrations/src/connectors/types.ts` (`mode`), `packages/api-integrations/src/connectors/cctns-connector.ts` (new: changed-since polling, durable cursor, idempotent publish), `apps/kavach-api/src/events/` (enrichment consumer).

### FR-010 Crime pattern analytics service (M1.2, M1.3, M1.4, M1.6, M1.8)
- AC-010-1: Hotspots via DBSCAN and K-means over a selectable area and window.
- AC-010-2: Trends with seasonal decomposition and a 4-week forecast per crime head and district.
- AC-010-3: Anomaly detection (isolation forest) flags unusual station × crime-head × week counts.
- AC-010-4: Repeat-offender and risk scoring (logistic regression and random forest) with per-prediction feature contributions.
- AC-010-5: Thresholds apply per model against the planted labels (AC-002-6) on a held-out set:
  - repeat-offender / risk classifiers: precision ≥ 80%, recall ≥ 75% (RFP 4.14 row 1);
  - anomaly detection: precision ≥ 80%, recall ≥ 75% against planted anomalous station-weeks;
  - hotspots: precision @ top-decile ≥ 80%, recall ≥ 75% against planted clusters (RFP 4.14 row 3); Predictive Accuracy Index (PAI) also reported;
  - forecasting: MASE reported; threshold per CAV-005.
  A model below its threshold fails this AC; the shortfall is recorded in the UAT report and the model version is `REJECTED` (consistent with AC-013-3).
- AC-010-6: Models, versions and training-data hashes are registered in the model registry.
- Components and Screen Behavior: no UI of its own (results surface via FR-011, FR-013, FR-014). Files: `services/analytics/`.

### FR-011 Crime map and role dashboards (M1.1, M1.5, M1.7, X4)
- AC-011-1: An interactive map (MapLibre; PostGIS-backed) shows live incidents, heatmaps and hotspots by state, district and sub-division.
- AC-011-2: Officers at sub-division level and above (§1) configure alert rules (threshold, area within their node, crime head, window); matching events raise in-app alerts for users at or above the rule's node.
- AC-011-3: Dashboards: State (DGP, Addl. DGP), Range (Range IG/DIG), District (CP, SP), Sub-division (SDPO, ACP), Circle (CI), Station (SHO); each scoped by FR-008.
- AC-011-4: Screens meet CLAUDE.md mobile-first rules and WCAG 2.1 AA; all strings in English and Telugu.
- AC-011-5: The basemap is a bundled Protomaps PMTiles file for Andhra Pradesh (works offline, no third-party tile service), PostGIS layers are served by an open-source tile server, OpenStreetMap ODbL attribution is shown, and India's boundaries are depicted as per Survey of India.
- Components and Screen Behavior: `CrimeMap.tsx` (layer toggles, area picker, time window, legend; last-computed timestamp when analytics is down); `AlertRules.tsx` (list, create/edit form, enable toggle); `Alerts.tsx` (list, filters, acknowledge); `RoleDashboard.tsx` (KPI tiles per CAV-002, trend chart, forecast) — all under `apps/kavach-ui/src/views/`.

### FR-012 AI sign-off gate (X16)
- AC-012-1: Any AI output flagged adverse-action-capable (risk flag, suspect link, patrol recommendation, legal-section suggestion, drafted document) is stored as `PENDING_REVIEW` and cannot be used downstream until signed off.
- AC-012-2: Sign-off records the AI output reference, officer identity, rank, designation, decision (concur / modify / reject), independent basis (required text) and a server timestamp.
- AC-012-3: Sign-off cannot be bypassed, auto-populated or backdated: no client-supplied timestamp; rows immutable once written (database trigger); API refuses downstream use without a sign-off.
- AC-012-4: Only output types that are not adverse-action-capable (e.g. a trend chart, a translation) can be marked informational; the API and database reject any attempt to exempt the types listed in AC-012-1, and a test verifies that rejection. Every change to the informational list is audited.
- AC-012-5: The signer must differ from the user who requested the output, hold jurisdiction over the output's node and meet the minimum rank configured for the output type; patrol recommendations expire at the end of their shift if not signed; immutability is verified by a database-level test.
- AC-012-6: The gate is universal in this phase: implemented once in `packages/ai-signoff` and applied to AI outputs of kavach-api and of the existing apps — DOPAMS (risk flags, legal-section suggestions, LLM-drafted reports), Forensic (legal-section mappings, AI findings), Social Media (risk classifications that drive escalation, LLM-drafted reports). Existing approval flows in those apps record into the gate instead of their own tables.
- Components and Screen Behavior: existing in-app approval screens stay where officers use them and record through `packages/ai-signoff` (`apps/dopams-ui/src/views/EscalationQueue.tsx`, `apps/social-media-ui/src/views/AlertDetail.tsx`); `apps/forensic-ui/src/views/CaseDetail.tsx` gains approve/reject on legal mappings with the same required basis field. `apps/kavach-ui/src/views/SignOffQueue.tsx` is the cross-app sign-off queue (outputs from all four apps, filtered by node); detail shows the AI output, its explanation and sources; decision radio, required basis text, submit; sticky action bar with safe-area padding.

### FR-013 Evaluation harness (X19)
- AC-013-1: Each model and LLM route has a held-out evaluation set with version and hash.
- AC-013-2: A run (CLI or "Run evaluation" button) produces precision, recall, AUC and false-positive rate per model where applicable, plus a UAT report per RFP 4.14 §2.2 (method, dataset provenance, metrics, known failure modes); every metric is labelled `synthetic`.
- AC-013-3: Results are stored per model version; a result below threshold marks the version `REJECTED` and fails CI.
- AC-013-4: Train/test splits are time-ordered (test periods strictly after training periods); no random splits for time-dependent models.
- AC-013-5: Every reported metric is shown beside a naive baseline (e.g. last-period hotspots, seasonal-naive forecast, majority-class classifier).
- Components and Screen Behavior: `apps/kavach-ui/src/views/ModelEvaluation.tsx` — table of model versions and metrics with the synthetic label, "Run evaluation" button (admin only), link to the UAT report.

### FR-014 Patrol and resource recommendations (M1.6)
- AC-014-1: For a district and shift the system recommends priority areas for patrol (grid cells, per CAV-003) from current risk scores, with reasons.
- AC-014-2: Recommendations are advisory and go through the sign-off gate (FR-012) before being issued to a station.
- AC-014-3: For the same district and shift the system recommends how many beat officers and vehicles to deploy to each priority area, bounded by each station's available strength, with the reasons.
- Components and Screen Behavior: `apps/kavach-ui/src/views/Recommendations.tsx` — district + shift pickers, map of priority areas, resource allocation table (officers, vehicles per area), reasons list, "Send for sign-off" and (after sign-off) "Issue to station".

### FR-015 Security baseline (X11, X3)
- AC-015-1: All external endpoints and the local compose proxy accept TLS 1.3 only.
- AC-015-2: MFA (TOTP) is enforced at sign-in for every user of the platform and of every policing app, with no password-only mode. Users enrol through the existing admin TOTP reveal (`UsersPanel.tsx:258-259`) and sign in with the existing TOTP field (`LoginScreen.tsx:106`). The current `PLATFORM_DEMO_ALLOW_PASSWORD_ONLY` and `PLATFORM_DEMO_TOTP_CODE` settings are removed (a TOTP code shared by every user is an MFA bypass; amendment v1.7, contracts OI-17).
- AC-015-3: Time-series analytics data lives in TimescaleDB, Apache-2 edition only (hypertables, `time_bucket`); dashboard aggregates use PostgreSQL materialized views refreshed on a schedule, not TSL continuous aggregates.
  - *Amended 2026-12-08 (AM-CLOUDSQL-NOTSDB; operator chose Cloud Run + Cloud SQL, which has no TimescaleDB):* time-series analytics data lives in plain PostgreSQL 15 tables with btree time indexes; weekly buckets use `date_bin` (same boundaries as the former `time_bucket`); no TimescaleDB of any edition. The materialized-view rule is unchanged.
- AC-015-4: Data at rest uses AES-256 disk encryption in deployment; Aadhaar, PAN and bank account numbers use AES-256-GCM field encryption (`apps/dopams-api/src/services/pii-field.ts`, existing).
- AC-015-5: The direct password-login endpoints and screens of dopams-api/ui, forensic-api/ui and social-media-api/ui are disabled outside local development (`AUTH_DIRECT_LOGIN=false` by default); the only way in is platform SSO, so every session has passed platform MFA. A test confirms `POST /api/v1/auth/login` returns 403 in each app when disabled.
- Components and Screen Behavior: existing platform surfaces in §0.5; `apps/{dopams,forensic,social-media}-ui/src/Login.tsx` become a redirect to the platform sign-in when direct login is disabled.

### FR-016 Telugu everywhere (X12)
- AC-016-1: platform-web gains i18n with English and Telugu; every new screen in this phase ships both.
- AC-016-2: A CI check fails if any app's locale file lacks a key present in its `en` file.
- Components and Screen Behavior: `apps/platform-web/src/components/LanguageSwitcher.tsx` in `ShellHeader` (`apps/platform-web/src/App.tsx:110`), `apps/platform-web/src/locales/{en,te}.ts`; `apps/kavach-ui/src/components/LanguageSwitcher.tsx`, `apps/kavach-ui/src/locales/{en,te}.ts`.

## Out of scope for these phases
On-prem LLMs; real CCTNS, ICJS, NAPIX, Shakti and any other real external interface; PUDA apps; GIS forecasting beyond hotspots (Phase 3); speech-to-text (Phase 2).

## Traceability
| FR | Deliverable | Gaps |
|---|---|---|
| FR-001 | 0.0 | — |
| FR-002, FR-003 | 0.1 | X1, X3, X20 |
| FR-004 | 0.2 | X20, X10 |
| FR-005 | 0.3 | X20, X14 |
| FR-006 | 0.4 | X20, M2.4 |
| FR-007 | 0.5, 0.6 | X20 |
| FR-008 | P1 hierarchy | X13, M1.7 |
| FR-009 | P1 integration hub | X1, X2, M1.1 |
| FR-010 | P1 analytics | M1.2–M1.4, M1.6, M1.8 |
| FR-011 | P1 map + dashboards | M1.1, M1.5, M1.7, X4 |
| FR-012 | P1 sign-off gate | X16 |
| FR-013 | P1 evaluation harness | X19 |
| FR-014 | P1 recommendations | M1.6 |
| FR-015 | P1 security baseline | X11, X3 |
| FR-016 | P1 Telugu | X12 |


## 9. Acceptance-oracle resolutions (v1.8, 2026-12-02)

The acceptance generator (docs/spec/ap-kavach/acceptance/) found 30 places where an AC had no objective pass/fail. Each is resolved here; the decision is normative for the AC it names. Items marked **(operator may override)** are defaults chosen by the lifecycle conductor.

| ID | AC | Resolution |
|---|---|---|
| AMB-01 | AC-002-2 | "Oracle-style": table and column names UPPER_SNAKE_CASE, ≤ 30 characters, tables prefixed `T_`, master tables `M_`; code values are short uppercase codes (≤ 10 chars) with a master table per code set. The data dictionary lists the convention. |
| AMB-02 | AC-002-5 | Generated identifiers must be structurally invalid or from reserved ranges: Aadhaar-like fail Verhoeff; PAN-like use the fourth character `X` (not issued); phone numbers use the `+91 90000 0xxxx` test block; vehicle numbers use the `AP 00` series; bank accounts carry a `TEST` IFSC prefix; names come from a synthetic name list combined at random (a name alone is not an identifier). |
| AMB-03 | AC-002-7 | Relative ±10% (generated share within 0.9–1.1 × published share), against NCRB *Crime in India* 2022, Andhra Pradesh state tables for IPC/BNS crime heads; the generator card pins table numbers. Heads with published share < 1% are exempt. |
| AMB-04 | AC-002-1 | Station area = the station's polygon in `analytics.area_boundary` when present; otherwise a 3 km radius around the station's coordinates (synthetic, recorded as such). |
| AMB-05 | AC-005-1 | Each evaluation question carries its expected route (SQL / DOCS / BOTH) in `eval_question`; route accuracy ≥ 90% on the set. |
| AMB-06 | §5, AC-005-1 | Retrieval outage: answer from SQL only when the question is SQL-routable, with the notice `RETRIEVAL_UNAVAILABLE` shown; DOCS-only questions fail with `RETRIEVAL_UNAVAILABLE`. |
| AMB-07 | AC-006-1 | 10 MB = 10,485,760 bytes (MiB); larger is rejected. |
| AMB-08 | AC-006-4 | `IMAGE_POLICY=restricted`: images are rejected with `IMAGE_POLICY_RESTRICTED` (no external vision call) until an on-prem vision model is configured. `testing` (current, UD-001) accepts all images. |
| AMB-09 | AC-006-2 | An uploaded image and its analysis are readable by the uploader and by officers whose posting covers the uploader's node at upload time; nobody else. |
| AMB-10 | AC-007-1 | Fresh VM: 8 vCPU, 32 GB RAM, 200 GB SSD, Ubuntu 24.04 LTS, outbound internet for image pulls. **(operator may override)** |
| AMB-11 | AC-007-2 | Answers must be correct: each matches its expected result recorded in the rehearsal set. |
| AMB-12 | AC-007-3/4 | Rehearsal passes at ≥ 9/10 correct answers and all scripted flows completing; the "presentation" point is scored by a human reviewer and recorded in the rehearsal result. **(operator may override)** |
| AMB-13 | AC-008-4 | Additional charge: scope is the union of all active postings' nodes; rank for signing is per posting (contracts SU-AI-SIGNOFF). |
| AMB-14 | AC-009-1 | `mode=real` without a configured real endpoint fails at startup with `CONNECTOR_NOT_CONFIGURED`; never falls back to the simulator. |
| AMB-15 | AC-010-5 | Hotspot precision @ top decile: unit = H3 resolution-8 cell; cells ranked by predicted risk; precision = share of top-decile cells with ≥ 1 held-out FIR; PAI threshold ≥ 2.0. |
| AMB-16 | AC-011-2 | Rule's node = the node of the rule's area. Alerts go to officers whose posting covers that node **and** to officers posted at nodes inside the rule's area (so CI/SHO within the area receive them). |
| AMB-17 | AC-012-3 | "Cannot be auto-populated": every sign-off row requires an authenticated human officer's own request; no service, system or batch principal can create one; the UI preselects no decision and pre-fills no basis. |
| AMB-18 | AC-012-1/2 | REJECT: the output is never usable. MODIFY: only the modified payload is usable. CONCUR: the original payload is usable. |
| AMB-19 | AC-015-1 | External = every port the bundle publishes on the host; only 443 (and 80 for an HTTP→HTTPS redirect that serves nothing else) may be published; Kafka/PostgreSQL/MinIO are not published. |
| AMB-20 | AC-015-4 | Field encryption: DOPAMS PII fields (done) plus the `kavach.image_upload` object key metadata; the simulator holds only synthetic data and is exempt. Disk encryption: LUKS2 AES-256 on the volume holding Docker volumes and PostgreSQL data, verified by `cryptsetup status` in the release checklist (discharges CAV-009). **(operator may override)** |
| AMB-21 | AC-015-5 | Environment is `NODE_ENV`; any value other than `development` or `test` is "outside local development"; `AUTH_DIRECT_LOGIN=true` there is refused at startup (LLD FR-001). |
| AMB-22 | BR-G2 | Mask before any cloud LLM text call: person names, Aadhaar-like, PAN-like, phone, email, street address, vehicle registration, bank account. Answers are unmasked server-side only for users whose scope covers the record. |
| AMB-23 | AC-004-1, AC-006-1 | Query console and image analysis: Analysts and all officer roles at their own node (§1 is not exclusive; UX Q-001). |
| AMB-24 | AC-012-2 | Basis: ≥ 20 characters and two runs of ≥ 3 non-space, non-punctuation, non-digit characters separated by whitespace (Telugu-safe; DDL `ai_signoff` CHECK). |
| AMB-25 | NFR-1/3 | Load profile: 5-minute warm-up, then 15 minutes at the NFR concurrency, ≥ 1,000 requests per measured endpoint, request mix as in `contracts/nfr-thresholds.yaml`. |
| AMB-26 | AC-013-3 | Evaluation CI job runs on every pull request touching `services/analytics` or prompts, and nightly; failure blocks merge. |
| AMB-27 | AC-001-2 | Test config sets `AUTH_DIRECT_LOGIN=true` with `NODE_ENV=test`; FR-015 tests prove the default is off (LLD FR-001, CAV-008). |
| AMB-28 | AC-011-5 | Manual check against the Survey of India political map, recorded with reviewer and date; boundary source licence verified before sign-off. |
| AMB-29 | AC-012-5, AC-014-1 | Shifts (Asia/Kolkata): MORNING 06:00–14:00, EVENING 14:00–22:00, NIGHT 22:00–06:00. |
| AMB-30 | AC-012-6 | Existing approval screens stay, and gain the decision and basis fields (LLD FR-012). |

### 9.1 Acceptance interpretations confirmed (v1.9)

| ID | Resolution |
|---|---|
| R-01 | Accepted: UPPER_SNAKE_CASE is checked on the data dictionary (PostgreSQL folds unquoted names to lower case). |
| R-02 | A BOTH-routed question while retrieval is down: answer the SQL part with the `RETRIEVAL_UNAVAILABLE` notice (same as SQL-routable). |
| R-03 | Rehearsal passes when ≥ 9 of the 10 named questions are correct **and** ≥ 90% of the full rehearsal set is correct. |
| R-04 | Patrol plans are requested only by the worker scheduler or a district crime analyst; SP/CP and above do not request plans (they sign them). |
| R-05 | UX: the district analyst gets the Recommendations screen with "Generate plan"; the SP sees the plan in the sign-off queue and on Recommendations read-only with Sign. (UX handoff amended.) |
| R-06 | Yes: any officer or analyst whose posting covers the uploader's node at upload time can read the image, including a second analyst at the same node. |

### 9.2 FR-002 generator details (v1.10, P03 escalation)

| ID | Amendment |
|---|---|
| AMB-02 | Synthetic mobile numbers start with `5` (never allocated to Indian mobiles) instead of the `+91 90000 0xxxx` block; PAN, vehicle and bank identifiers are not generated (no such columns in the simulator) — their rules apply if such columns are added. |
| AMB-04 | Occurrence points lie within the station's recorded `radius_km` (2–6 km), except planted hotspot scatter; about 1 % of stations have `coords_withheld` and are counted on the data-quality panel. |
| AC-002 run size | `--firs` valid range is 1 000..2 000 000; smaller values exit 2. |
