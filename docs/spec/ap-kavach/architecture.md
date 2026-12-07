# Architecture — AP KAVACH Phase 0 + Phase 1 (amendment to the policing platform)

Version 1.0 · 2026-12-02 · Inputs: `requirements.md` v1.6 (Gate A), `data-model/DATA_MODEL.md` (Gate B), existing `ARCHITECTURE_AND_DESIGN_v2.0.md`, `.claude/skills/policing-project-context/SKILL.md`.

This document amends the existing platform architecture; anything not stated here follows the existing conventions (npm workspaces, Fastify + `@puda/api-core`, React/Vite UIs, platform SSO).

## 1. System overview

KAVACH adds a query-and-analytics layer over CCTNS data to the existing policing platform. Officers launch it from the platform shell (SSO + MFA). It answers natural-language and image questions through the shared LLM gateway, streams FIR changes into an analytics store, runs crime-pattern models, shows maps and role dashboards scoped to the officer's place in the AP hierarchy, and holds every adverse-action-capable AI output for officer sign-off. External systems are simulated (CCTNS) behind connectors that can later switch to real endpoints.

```mermaid
flowchart LR
  subgraph Platform[existing platform]
    PW[platform-web\nshell + launcher + admin] --> PA[platform-api\nSSO, MFA, claims,\nhierarchy, postings]
  end
  subgraph Kavach[new]
    KUI[kavach-ui] --> KAPI[kavach-api]
    KAPI --> GW[(LLM gateway\napi-core llm-provider)]
    KAPI --> KDB[(kavach DB\nkavach + analytics\nPostGIS/pgvector/ltree)]
    AN[services/analytics\nPython] --> KDB
    KAPI <--> AN
    KAPI --> OBJ[(MinIO\nimages, documents)]
    TILES[Martin tile server] --> KDB
    KUI --> TILES
  end
  subgraph Sim[external, simulated]
    SIM[cctns-simulator API] --> CDB[(cctns_sim DB\nIIF-1..7, outbox, RLS)]
  end
  PA -- launch token --> KUI
  CONN[CCTNS connector\napi-integrations] -- changed-since --> SIM
  CONN -- cctns.fir.v1 --> K[(Apache Kafka)]
  K --> KAPI
  KAPI -- bind_scope + SET ROLE kavach_query\n(RLS) --> CDB
  GW --> LLM[(cloud LLM / vision /\nembedding APIs)]
  DOP[dopams / forensic / social-media APIs] --> SIGN[(ai_output / ai_signoff\npackages/ai-signoff)]
  KAPI --> SIGN
```

## 2. Technology choices

| Concern | Choice | Notes |
|---|---|---|
| New Node services | `apps/cctns-simulator`, `apps/kavach-api`: Node 22, TypeScript strict, Fastify via `createApp` (`packages/api-core/src/app-builder.ts:30`), `pg` | same as dopams/forensic/social-media |
| New UI | `apps/kavach-ui`: React 18 + Vite, TypeScript, `@puda/shared` design tokens, `@puda/nl-assistant` components | i18n en + te (BR-G5) |
| Analytics | `services/analytics`: Python 3.12, FastAPI, scikit-learn, statsmodels, Fairlearn, psycopg 3, pydantic | OSI licences (MIT/BSD/Apache; psycopg 3 is LGPL-3.0, used as a library — allowed by BR-G3) |
| Databases | Stock PostgreSQL 15 + PostGIS + pgvector + ltree — Google Cloud SQL for PostgreSQL 15 when deployed; image `deploy/kavach-db` (`postgres:15-bookworm` + PGDG packages) for local/test/demo — for `kavach` and `cctns_sim`; no TimescaleDB (AM-CLOUDSQL-NOTSDB, §11); existing Cloud SQL/compose Postgres for platform and apps | AIC-001 |
| Event stream | Apache Kafka 3.x in KRaft mode (single broker in compose); Node client `kafkajs` (MIT) | Redpanda excluded (BSL, AIC-006) |
| Object storage | MinIO (AGPL-3.0, separate container — allowed by BR-G3 as a separate process); S3 API via `@aws-sdk/client-s3` | images, documents |
| Maps | MapLibre GL JS (BSD-3); basemap: Protomaps PMTiles file for AP served as a static file (`pmtiles` JS, BSD-3); vector layers from PostGIS via Martin tile server (Apache-2/MIT) | AC-011-5 |
| SQL parsing for validation | `pgsql-ast-parser` or `libpg-query` (MIT/BSD) in kavach-api | AC-004-6 |
| Licence check | `license-checker` (npm, BSD) + `pip-licenses` (MIT) in CI with an allow-list | BR-G3 |

## 3. Project structure (new and changed paths)

```
apps/
  cctns-simulator/            new  Fastify: OpenAPI contract, OAuth2 client-credentials, changed-since
    migrations/               new  = data-model/schema-cctns-sim.sql
    scripts/generate.ts       new  deterministic generator (--seed --firs --profile train|holdout)
    openapi.yaml              new  contract (Gate C)
  kavach-api/                 new  Fastify
    migrations/               new  = data-model/schema-kavach.sql
    src/routes/               new  query, image, documents, alerts, dashboards, recommendations, signoff, evaluation proxy
    src/query/                new  router (SQL/DOCS/BOTH), text-to-SQL via createNlQueryRoutes extension, SQL validator, scope binder
    src/events/               new  Kafka consumer: enrichment → analytics.fir_event, alert-rule evaluation
    scripts/rehearsal.ts      new  FR-007 scoring
  kavach-ui/                  new  React/Vite SPA (views listed in requirements §0.5)
  platform-api/               amend hierarchy + postings routes, role templates (dgp…sho, analyst), kavach registry entry, MFA-only login
  platform-web/               amend PostingEditor, LanguageSwitcher, locales en/te
  dopams-api, forensic-api,   amend platform claims → hierarchy scope; AUTH_DIRECT_LOGIN flag; record AI outputs via packages/ai-signoff;
  social-media-api                  migration runner also applies packages/api-core/src/migrations/shared + packages/ai-signoff/migrations
  dopams-ui, forensic-ui,     amend Login → platform redirect when direct login off; Forensic CaseDetail approve/reject
  social-media-ui
packages/
  ai-signoff/                 new  migrations (= data-model/schema-ai-signoff.sql), TS client: raiseOutput, signOff, assertUsable, list
  api-core/                   amend llm-provider: vision + embedding methods, new use cases; nl-query-routes: scope binder hook, post-execution rationale
  api-integrations/           amend connectors/types.ts `mode`; new connectors/cctns-connector.ts
  authz/                      amend JurisdictionClaim.scope += circle|subdivision|range; add `paths: string[]` (ltree) derived from postings
services/
  analytics/                  new  Python: kavach_analytics/{hotspots,trends,anomaly,risk,recommend,evaluate}.py, FastAPI app, pytest
deploy/
  kavach-db/Dockerfile        new
  kavach-demo/                new  docker-compose.yml (Phase 0 bundle) + README runbook
  docker-compose/policing-platform.yml  amend: add kavach services, Kafka, MinIO, Martin
```

## 4. Key flows

1. **SSO launch** — platform-web → platform-api mints a single-use launch token (existing, hardened 2026-12-01) → kavach-ui `#sso=` → kavach-api `/api/v1/auth/platform-sso` → local session carrying claims incl. `jurisdiction.paths`. KAVACH appears in the launcher only once its registry gate passes (`launch_requires_platform_claim_gate_ck`, live `platform.app_registry`).
2. **NL query (FR-004/005)** — kavach-api: (a) router decides SQL / DOCS / BOTH (LLM use case `HYBRID_ROUTER`, rule in LLD per CAV-007); (b) SQL path: data dictionary from `information_schema` + code masters → LLM `NL_TO_SQL` → AST validation (single SELECT, allowed schema `cctns`, allow-listed functions — a second layer) → as the query-service login: `BEGIN; SELECT cctns_scope.bind_scope(<paths>); SET LOCAL ROLE kavach_query; SET LOCAL statement_timeout = '10s'` → generated SQL → rows (≤ 200) → `COMMIT`. Scope is enforced by RLS on the bound transaction scope, not by the SQL (DATA_MODEL §3, §3.2) → LLM `ANSWER_RATIONALE` with SQL + rows; (c) DOCS path: hybrid search (pgvector cosine + tsvector) over `kavach.document_chunk` → cited answer; (d) `query_log` row. PII masking (existing IQW-style masker ported to `packages/api-core`) runs on every text sent to the LLM, including returned rows.
3. **Image (FR-006)** — upload → MinIO + `image_upload` (sha256) → gateway use case `VISION_ANALYSIS` → structured result. `IMAGE_POLICY=testing` (UD-001).
4. **Events (FR-009)** — CCTNS connector polls `GET /changes?after=<change_seq>`, publishes `cctns.fir.v1` keyed `<fir_id>:<version>`, then advances `connector_cursor` (at-least-once). kavach-api consumer: skip if `consumed_event` has the key; fetch FIR detail; enrich (§0.6 geo/time rule, `station_scope` path); insert `analytics.fir_event`; evaluate alert rules; record `consumed_event` — one transaction. Dead letters: topic `cctns.fir.v1.dlq` + existing connector dead-letter table.
5. **Analytics (FR-010/013/014)** — `services/analytics` runs on schedule and on demand (kavach-api proxies admin calls): reads `analytics.fir_current`, writes result tables and `model_version`; evaluation reads hold-out sets and `cctns_truth` via the `kavach_eval` role (DDL in `schema-cctns-sim.sql`), used only by the evaluation job; dashboards below district level show their containing district's forecast, labelled as such; risk scores and recommendations are raised as `ai_output` through kavach-api (so the sign-off gate applies).
6. **Sign-off (FR-012)** — each app raises outputs with `packages/ai-signoff.raiseOutput()` in its own DB; kavach-api aggregates the cross-app queue by calling each app's `/api/v1/ai-outputs?status=PENDING_REVIEW` (scoped) and forwards sign-offs to the owning app; DB triggers enforce the rules (DATA_MODEL §3).

7. **Org-unit → hierarchy mapping (CAV-B04)** — `platform.hierarchy_node` is the master. Each domain app gets a one-off data-repair migration that fills the new nullable `organization_unit.hierarchy_path` from a reviewed mapping file `deploy/hierarchy/org-unit-map.csv` (app, unit code → node code); it touches only that column, is idempotent, and logs unmapped units instead of guessing. Until a unit is mapped, AI outputs from that unit are raised at the state node (visible only to state-level signers), so nothing becomes signable by the wrong officer.
8. **Federated sign-off queue (CAV-B04)** — there is no cross-database query. kavach-api calls each app's `GET /api/v1/ai-outputs?status=PENDING_REVIEW` with the officer's platform token (each app applies its own scope), merges the lists by `created_at`, and tags each item with its owning app. `POST` sign-offs are forwarded to the owning app's `POST /api/v1/ai-outputs/:id/signoff`, which inserts `ai_signoff` in its own DB (triggers enforce the rules). If an app is down, the queue shows the others plus a per-app "unavailable" banner.

## 5. API design and cross-cutting concerns

- REST + JSON under `/api/v1/` per service; errors use the existing envelope (`sendError`, `packages/api-core/src/errors.ts:5`): `{ error: CODE, message, statusCode }`. New codes: `LLM_UNAVAILABLE`, `QUERY_REJECTED`, `IMAGE_REJECTED`, `ANALYTICS_UNAVAILABLE`, `AI_SIGNOFF_*` (mapped 1:1 from DB exceptions), `PLATFORM_SSO_*` (existing).
- Auth: `createAuthMiddleware` (`packages/api-core/src/middleware/auth-middleware.ts:39`) with platform claims; every handler resolves `request.scope = claims.jurisdiction.paths` and passes it to queries. No endpoint returns data outside scope (NFR-5).
- Logging: pino JSON with correlation id; every LLM call logged by the gateway prediction log; audit events through the existing hash-chained audit.
- Rate limits: query and image endpoints 20/min/user; sign-off 60/min.
- CORS: `ALLOWED_ORIGINS` env, validated at startup (existing pattern).

## 6. Configuration and secrets

Authoritative list: `docs/spec/ap-kavach/contracts/env-contract.yaml` (78 variables). Main new env (secrets via Secret Manager in cloud, `.env` locally): `KAVACH_DATABASE_URL`, `CCTNS_QUERY_DATABASE_URL` (login that can `SET ROLE kavach_query`), `KAFKA_BROKERS`, `CONNECTOR_MODE_CCTNS=simulator|real`, `CCTNS_SIM_CLIENT_ID/SECRET`, `MINIO_*`, `IMAGE_POLICY=testing|restricted`, `ANALYTICS_URL`, `TILE_SERVER_URL`, LLM provider keys (existing), `AUTH_DIRECT_LOGIN=false` (dopams/forensic/social-media; `true` only in local dev and test, CAV-008).

## 7. Observability

`/health` and `/ready` on every new service (existing convention); `/ready` checks DB, Kafka (kavach-api), tile server reachability. Metrics logged: query latency p95 (NFR-1), event lag FIR-insert→`fir_event` (NFR-2), dashboard API p95 (NFR-3), consumer lag, DLQ size.

## 8. Testing strategy

| Layer | Tooling |
|---|---|
| Node unit + integration | vitest against a real Postgres (DB_READY harness, commit e410f62) |
| Contract | simulator OpenAPI → generated contract tests run against simulator (and later the real endpoint) |
| Python | pytest; models evaluated by `evaluate.py` on hold-out sets (time-ordered) |
| Accuracy | sealed question set (FR-004), mixed set (FR-005), scope-escape set (AC-004-7) as automated suites |
| UI / E2E | Playwright (existing `e2e/`), mobile + desktop viewports, en/te |
| Licence | CI allow-list check (BR-G3) |

## 9. Deployment

- **Phase 0 demo bundle** (`deploy/kavach-demo`): single-host Docker Compose — cctns-sim DB + simulator, kavach DB, kafka, minio, martin, kavach-api, kavach-ui, analytics; one command up; runbook targets a fresh VM (AC-007-1). Disk encryption verified by runbook check (CAV-009).
- **Platform environment**: `deploy/docker-compose/policing-platform.yml` gains the same services. Cloud Run remains the target for stateless services (kavach-api, kavach-ui, cctns-simulator, analytics); Kafka and MinIO need a VM or managed equivalents; the PostGIS/pgvector database is Cloud SQL for PostgreSQL 15 (operator decision 2026-12-08, AM-CLOUDSQL-NOTSDB).
- Migrations run in each container's start command (existing convention for policing APIs).

## 10. Decisions (ADR summary)

| ID | Decision | Alternatives rejected |
|---|---|---|
| ADR-K1 | CCTNS simulator as a separate DB + service | tables inside kavach DB (would hide integration seams) |
| ADR-K2 | Scope for generated SQL enforced by RLS on a per-transaction scope bound by `cctns_scope.bind_scope()` (not a settable variable; DATA_MODEL §3, §3.2) | WHERE-clause injection by the LLM (AIC-002); a `SET LOCAL` GUC (generated SQL could rewrite it — Gate B attempt 2) |
| ADR-K3 | Kafka KRaft + kafkajs; connector polling with outbox-backed changed-since | DB triggers publishing directly (dual write); Redpanda (licence) |
| ADR-K4 | Embedded pgvector retrieval in kavach (CAV-004) | calling Generic-RAG-app (bundle complexity) |
| ADR-K5 | Universal sign-off as a shared package + per-app tables; cross-app queue aggregated by kavach-api | one central sign-off DB (cross-DB FKs impossible; apps must stay independently deployable) |
| ADR-K6 | Analytics in Python as a separate service | models in Node (weaker ML ecosystem) |
| ADR-K7 | Domain apps lose direct password login outside local/test; platform SSO is the only path (AC-015-5) | adding TOTP to three separate login screens |
| ADR-K8 | Platform delegation token: `POST /api/v1/platform/delegation-tokens` mints a 300-second, audience-bound, multi-use JWT carrying the officer's jurisdiction paths, rank, rank level, designation and roles; kavach-api uses it to read and forward sign-offs to each app on the officer's behalf | reusing single-use launch tokens; apps calling back to the platform per request |
| ADR-K9 | Launch and delegation tokens carry jurisdiction (`j`), rank (`r`, `rl`) and designation (`dg`; `d` stays the existing display-name claim) from active postings; app sessions expire after ≤ 15 minutes and refresh through the platform, which is how posting changes take effect within 15 minutes (AC-008-4). Signer rank/node for `ai_signoff` come only from these server-verified claims | a `/me/scope` call per request; client-supplied rank |
| ADR-K8a | At launch the platform also delivers a 900-second `aud=kavach` delegation token in the `#sso=` fragment; kavach-api exchanges it at `POST /api/v1/platform/delegation-tokens` (RFC 8693-style) for 300-second tokens per app, with identical claims (no widening) | kavach-api holding a platform session |
| ADR-K10 | CCTNS connector runs inside the kavach-api image in worker mode (`KAVACH_MODE=worker`) | a separate connector service |
| ADR-K11 | All crime layers (points, heat, grid counts) are served by kavach-api, scoped per user; Martin serves only boundaries and basemap overlays | Martin for any crime layer (it cannot apply per-user scope, NFR-5) |

## 11. Amendments

### AM-CLOUDSQL-NOTSDB — remove TimescaleDB (2026-12-08)

- **Reason.** The operator chose Cloud Run + Cloud SQL for deployment. Cloud SQL for PostgreSQL 15 supports `postgis`, `vector` (pgvector) and `ltree` but not `timescaledb`, and gives no true superuser (the `postgres` admin is a `cloudsqlsuperuser` member: CREATEROLE, CREATEDB). Only the Apache-2 TimescaleDB features were ever used (`create_hypertable` on two tables, `time_bucket('7 days', …)` in one materialized view); no TSL feature (continuous aggregates, compression, retention/reorder policies, jobs). No KAVACH database had been deployed anywhere persistent, so the migrations were edited in place (the runner records filenames only — no checksums — so an existing local database built before this change must be rebuilt, not re-migrated).
- **Schema.** `analytics.fir_event` and `analytics.fir_accused_event` are plain tables. Their primary keys had carried `registered_at_utc` only because a hypertable's unique indexes must include the partition column; they are now the natural keys `(fir_id, record_version)` and `(fir_id, record_version, person_ref)` (the FR-009 consumer's `ON CONFLICT` target follows). The time index a hypertable created implicitly is explicit: `ix_fir_event_time`, `ix_fir_accused_time` on `(registered_at_utc DESC)`; `ix_fir_event_head_time (crime_head_cd, registered_at_utc DESC)` is unchanged.
- **Week buckets.** `time_bucket('7 days', ts)` → `date_bin('7 days', ts, TIMESTAMPTZ '2000-01-03 00:00:00+00')` (TimescaleDB's default origin for timestamptz is Monday 2000-01-03 00:00 UTC). Equivalence evidence (2026-12-08, TimescaleDB 2.29.2 in a throwaway container): 647 080 instants (every hour 1990–2040 + 200 000 random instants 1970–2050 + boundary cases) compared in `UTC`, `Asia/Kolkata` and `America/New_York` sessions — 0 differences. `apps/kavach-api/src/__tests__/migrate.test.ts` pins the boundaries on known dates.
- **Images and tooling.** `deploy/kavach-db` = `postgres:15-bookworm` + `postgresql-15-postgis-3` + `postgresql-15-pgvector`, no preload library; the local/test tag is `kavach-db:pg15` (a stale `kavach-db:dev` TimescaleDB image is never reused). `scripts/check-no-timescale.mjs` replaces `check-timescale-apache.mjs` (CI `kavach-static-checks`, compose-lint, P19-X2). `DEP-SVC-TIMESCALEDB-APACHE` is removed from the dependency register.
- **Cloud SQL privilege model.** `deploy/db-roles/bootstrap.sql` runs as the Cloud SQL admin: a non-superuser admin first joins the migrator role, because on PostgreSQL 15 `ALTER … OWNER TO` requires membership of the new owner (covered by `migrate.test.ts`, which emulates the admin as NOSUPERUSER CREATEROLE CREATEDB). The admin must create `ltree`, `postgis`, `vector` in the `kavach` database before the bootstrap; the migrator cannot.
- **Requirements touched.** AC-015-3 / AT-FR015-16 now mean "no TimescaleDB; time-series data in plain PostgreSQL tables with btree time indexes; dashboard aggregates are materialized views refreshed on a schedule". BR-G3 is unaffected (fewer components).

