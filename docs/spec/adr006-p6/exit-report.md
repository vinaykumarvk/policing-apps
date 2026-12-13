# ADR-006 Phase 6 (IQW and Knowledge join under the same contracts) — exit report

Phase: P6-09 of `docs/spec/adr006-p6/phased-plan.yaml`. Date: 2026-12-13. Monorepo branch `adr006-p6-run` (base tag
`adr006-p6-base`; P6-01 `a080d63`, P6-02 `33c94f7`, P6-09 this commit); IQW (`~/compliant-parser`) branch
`adr006-p6-iqw` (P6-03 `5eca4c3`, P6-04 `ba1cdba`, P6-05 `d856cf2`); Knowledge (`~/Generic-RAG-app`) branch
`adr006-p6-kb` (P6-06 `8dd2d5c` + `f4f8184`, P6-07 `dfe5376` + `78a8f50` + `a40ce54`, P6-08 `4a7b063` + `35d5f5a`, pool
hardening `e63fe22` from the P6-09 blocker B-P6-09-2). Neither
external branch has been pushed (pre-push guard); the two production rollouts are the human-run runbooks
`deploy-runbook-iqw.md` and `deploy-runbook-knowledge.md`, which have **not** been run (OD-4).

ADR exit criterion (`docs/adr/006-unified-police-platform-microservices.md`, row 6): "Contract tests green in both external
repos". In code: the vendored conformance kit is green against both app containers, all 8 CF (P6-05: IQW 85 ok, 0 FAIL;
P6-08: Knowledge 85 ok, 0 FAIL). The GitHub Actions evidence in each external repo follows the operator's push
(`operator_steps_after_exit`).

Verdict and the P6-09 oracle runs: section 2.

## 1. What changed, per phase, with evidence

All oracles: `docs/spec/pipeline-adr006-p6/checks/p6-0N.sh`. "GREEN in the aggregate" = the line
`ok aggregate: p6-0N still GREEN` (or `GREEN on retry`) in a P6-09 run (section 2), which re-runs every earlier oracle
in full. Blocker records: `docs/spec/adr006-p6/blockers.md`.

| Phase | Decision | What changed | Evidence |
|---|---|---|---|
| **P6-01** Conformance kit | D-P6-1, OD-3 | `tools/platform-conformance-kit/` (Node 22, no workspace deps at run time): per-run Ed25519 test issuer + JWKS, Pub/Sub emulator subscriber, minimal OTLP/HTTP receiver, vendored envelope / topic schemas with sha256, the 8 CF checks (`ok|FAIL CF-<ID> <case>`, exit = FAIL count). `scripts/vendor-conformance-kit.mjs` copies it into `<repo>/.platform-conformance/` with VERSION and SHA256SUMS. Judged against the oracle-owned controls (`checks/_control.mjs`, 23 violating variants) and the read-side positive control (CF-TOKEN). | `a080d63`; `p6-01.sh` GREEN |
| **P6-02** Edge mounts, launcher, roles, user import | D-P6-2 | `deploy/edge/render-edge.sh` renders IQW (`/iqw/`, `/api/iqw/`) and KNOWLEDGE (`/knowledge/`, `/api/knowledge/`) from `IQW_*` / `KNOWLEDGE_*` hosts with the domain template; platform-api launch targets honour `PLATFORM_EDGE_MOUNTS`; at+jwt minted for audiences `iqw` / `knowledge` from `platform_app_role`; `scripts/adr006-p6/import-{iqw,kb}-users.mjs` (dry run by default, `--apply`, `unmatched_users` report; grant roles to existing platform users only, never copy passwords). | `33c94f7`; `p6-02.sh` GREEN (89 ok) after the environment blocker of 2026-12-13 was resolved by the operator (`f7e726e`) |
| **P6-03** IQW sign-in | D-P6-3, OD-1 | `platform_token.py` (PyJWT + PyJWKClient: EdDSA, kid, typ at+jwt, iss, aud `iqw`, time, `pp_at_iqw` cookie or Bearer); every local, HRMS, refresh, logout, sso, sso-token, password and support-reset route removed with SessionMiddleware, local JWTs, blacklist, lockout, `APP_ADMIN_*` and `PLATFORM_SSO_SECRET`; migration drops `users.password_hash`, `sso_launch_nonce`, `auth_support_requests` and adds `users.platform_username`; `index.html` under `/iqw/`, API `/api/iqw/v1/…`, 401 → platform login. Removed local-login tests named in the commit. | IQW `5eca4c3`; `p6-03.sh` GREEN |
| **P6-04** IQW scope, health, trace | D-P6-4 | `scope.py` (`is_within_scope`, `scope_clause`) on every case, document, analysis, dashboard and knowledge query; `police_stations.node_path` from `data/iqw-station-nodes.json` (unmapped → tenant root `ap`); the Zone_Officer empty-ids fail-open removed; `/health` liveness only, `/ready` database + DocAI configuration; OpenTelemetry FastAPI / httpx, W3C propagation, `X-Correlation-Id` accepted or generated and echoed. | IQW `ba1cdba`; `p6-04.sh` GREEN |
| **P6-05** IQW events, audit, KIS database, CI | D-P6-5 | `event_outbox.py` (transactional outbox, Pub/Sub relay, envelope `platform.event-envelope.v1`, producer `iqw`); `audit.py` emits `audit.event.v1` for denied requests, case and document writes, exports, status changes and personal-detail reads in the audit row's transaction; KIS reads only `KIS_DATABASE_URL` (startup refusal without it); `.github/workflows/ci.yml` (pytest, image, emulator, vendored kit); `.platform-conformance/**` vendored by script. | IQW `d856cf2`; `p6-05.sh` GREEN (full kit 85 ok, 0 FAIL; IQW pytest 582 passed) after the commit-permission blocker (`31d2776`, operator rule `6e46e14`) |
| **P6-06** Knowledge sign-in | D-P6-6, OD-1 | api-core auth middleware verifies with jose `createRemoteJWKSet` (`pp_at_knowledge` or Bearer); HS256 / `JWT_SECRET`, auth-routes (login, refresh, logout, ldap), oidc-routes, `POST /api/v1/users` with a password and the startup admin bootstrap with its default password removed; migration `036_platform_profiles.sql`; web: no LoginPage, Vite base `/knowledge/`, API base `/api/knowledge/`, D-P1-3 refresh-then-login. | KB `8dd2d5c`, `f4f8184`; `p6-06.sh` GREEN |
| **P6-07** Knowledge split corpus, clearance, trace | D-P6-7, OD-2 | Migration `037_split_corpus_scope.sql` (`document.corpus_class` reference \| case, `node_path` required for case); `apps/api/src/scope/document-scope.ts` `documentScopeClause` in every retrieval, graph, export and analytics path, including the vector-search pre-filter; clearance from roles; OpenTelemetry Node SDK; `traceparent` in `ingestion_job.metadata`, continued by the worker. Pre-existing duplicate `kg_extractor` helpers removed (operator-authorised, `78a8f50`). | KB `dfe5376`, `78a8f50`, `a40ce54`; `p6-07.sh` GREEN (kit CF-TOKEN, CF-NO-LOCAL-LOGIN, CF-SCOPE, CF-HEALTH, CF-TRACE 76 ok; worker pytest 114 passed). P6-09 run 2 found CF-HEALTH flaky (a checked-out pg client's unhandled `error` killed the API while the database was stopped, B-P6-09-2); fixed by the operator in KB `e63fe22` (api-core `hardenPool()`, regression test `packages/api-core/src/__tests__/db-harden.test.ts`; 4/4 runs 76 ok) |
| **P6-08** Knowledge events, audit, CI | D-P6-8 | Migration `038_event_outbox.sql`; API relay publishes `audit.event.v1` (producer `knowledge`) for API and worker rows; worker audits ingestion, dead-letters and deletions (`apps/worker/src/audit_events.py`); stale `scripts/setup-*cloudrun.sh` deleted; `.github/workflows/ci.yml`; vendored kit. One foreign DB env example removed from a `.claude` skill doc by the operator (`35d5f5a`). | KB `4a7b063`, `35d5f5a`; `p6-08.sh` GREEN (full kit 85 ok, 0 FAIL; worker pytest 124 passed) |
| **P6-09** Exit | D-P6-9 | One-URL stack (`deploy/docker-compose/one-url.yml`): services `iqw` (built from `${IQW_REPO}`), `knowledge-api`, `knowledge-web`, `knowledge-worker` (from `${KB_REPO}`) and `pubsub` (Google Pub/Sub emulator); databases `iqw`, `knowledge` (`one-url-db-init.sql`); the edge gets `IQW_UI_HOST` / `IQW_API_HOST` / `KNOWLEDGE_UI_HOST` / `KNOWLEDGE_API_HOST`; platform-api `PLATFORM_EDGE_MOUNTS=iqw,knowledge` and a second OTP user. `one-url-up.sh` starts the emulator first, creates topic `audit.event.v1`, prints `PUBSUB_EMULATOR_HOST` / `PUBSUB_PROJECT_ID` before `KAFKA_BROKERS` and `EDGE_URL` (last), seeds both users (`one-url-seed-user.cjs`: `ONE_URL_USER` state posting + IQW `Senior_Command` + Knowledge `editor`; `ONE_URL_STATION_USER`, default `oneurl.sho`, SHO posting at NTR PS 01 + IQW `SHO` + Knowledge `viewer`), IQW stations and cases (`one-url-seed-iqw.py`, through IQW's ORM) and Knowledge reference and case documents (`one-url-seed-knowledge.sql`) at NTR PS 01, NTR PS 05 (same district), the NTR district, Nellore PS 01 (another district) and the state root. The two runbooks, this report, the ADR row 6 note. | this commit; `p6-09.sh` (section 2) |

## 2. P6-09 oracle runs

Verdict: **GREEN** — run 4 (`== GREEN — P6-09 exit-criteria met ==`, exit 0; 156 ok lines, 0 RED). The two blockers
of run 2 (`blockers.md`, B-P6-09-1 and B-P6-09-2) were resolved by the operator before runs 3 and 4.

| Run | Date | Result | Notes |
|---|---|---|---|
| 1 | 2026-12-13 | RED (environment), stopped | Docs not yet written. `one-url-up.sh` image build failed on a network error inside `npm ci` of the unchanged `Dockerfile.entity-registry-api:57`; stopped and re-run. |
| 2 | 2026-12-13 | RED: 3 lines | 142 ok lines plus the aggregate. Every doc, ADR, compose, stack-health, P2/P3, Playwright, P4 and P5 journey and log-scan check `ok`; every `_journey6.mjs` sign-in, mount, token, scope and "state sees strictly more" check `ok`. RED: `iqw: audit.event.v1 arrives with the journey's correlation id (6 audit events seen)`, the same for `knowledge` (B-P6-09-1), and `aggregate: p6-07 RED` (Knowledge kit CF-HEALTH, B-P6-09-2). Aggregate p6-01, 02, 03, 04, 05, 06, 08 still GREEN. |
| 3 | 2026-12-13 | RED (environment): 1 line | After the operator resolved B-P6-09-1 (`0f36542`) and B-P6-09-2 (KB `e63fe22`). 101 ok. The only RED: `one-url-up.sh failed`, a network error in `npm ci` of the unchanged `Dockerfile.social-media-ui:17` after ~40 min of build ("npm error network … bad network settings"), so no stack check or journey ran. `down script removed the stack` ok. Aggregate: p6-01 … p6-08 **all still GREEN on the first attempt** (p6-07 included, so the CF-HEALTH fix holds). |
| 4 | 2026-12-13 | **GREEN**, exit 0 | 156 ok, 0 RED. Docs, ADR and compose checks; the stack up with `PUBSUB_EMULATOR_HOST` / `PUBSUB_PROJECT_ID` printed; iqw, knowledge-api, knowledge-web, knowledge-worker, pubsub, platform-api and read-side-api running healthy; every `_journey6.mjs` line ok for both users, including the edge-issued correlation id in `audit.event.v1` from both apps; P2/P3, Playwright, P4 and P5 journeys still green; no database URL in any stack log; the down script removed the stack; aggregate p6-01 … p6-08 all still GREEN on the first attempt. |

Run 4, the stack checks and the Phase 6 journey (`_journey6.mjs`) followed by the P2-P5 journeys, verbatim from the
oracle output (both users; the station user `oneurl.sho` holds an SHO posting at NTR PS 01):

```
  ok   one-URL stack up, EDGE_URL=https://localhost:9443
  ok   up script printed PUBSUB_EMULATOR_HOST and PUBSUB_PROJECT_ID
  ok   stack service iqw running (running healthy)
  ok   stack service knowledge-api running (running healthy)
  ok   stack service knowledge-web running (running healthy)
  ok   stack service knowledge-worker running (running healthy)
  ok   stack service pubsub running (running healthy)
  ok   stack service platform-api running (running healthy)
  ok   stack service read-side-api running (running healthy)
  ok   subscribed to audit.event.v1 on the stack's Pub/Sub emulator
  ok   oneurl.officer: one platform sign-in at the edge
  ok   oneurl.officer: /iqw/ opens
  ok   oneurl.officer: pp_at_iqw issued without a second sign-in
  ok   oneurl.officer: iqw token carries roles and scope nodes
  ok   oneurl.officer: iqw list through the edge
  ok   oneurl.officer: iqw returns records with a node
  ok   oneurl.officer: every iqw record lies inside the token scope
  ok   oneurl.officer: iqw audited action answers (403)
  ok   oneurl.officer: edge issues its own correlation id (X-Request-Id), not the client's
  ok   oneurl.officer: /knowledge/ opens
  ok   oneurl.officer: pp_at_knowledge issued without a second sign-in
  ok   oneurl.officer: knowledge token carries roles and scope nodes
  ok   oneurl.officer: knowledge list through the edge
  ok   oneurl.officer: knowledge returns records with a node
  ok   oneurl.officer: every knowledge record lies inside the token scope
  ok   oneurl.officer: knowledge serves reference documents (no node) as well
  ok   oneurl.officer: knowledge audited action answers (201)
  ok   oneurl.officer: edge issues its own correlation id (X-Request-Id), not the client's
  ok   oneurl.sho: one platform sign-in at the edge
  ok   oneurl.sho: /iqw/ opens
  ok   oneurl.sho: pp_at_iqw issued without a second sign-in
  ok   oneurl.sho: iqw token carries roles and scope nodes
  ok   oneurl.sho: iqw list through the edge
  ok   oneurl.sho: iqw returns records with a node
  ok   oneurl.sho: every iqw record lies inside the token scope
  ok   oneurl.sho: iqw audited action answers (403)
  ok   oneurl.sho: edge issues its own correlation id (X-Request-Id), not the client's
  ok   oneurl.sho: /knowledge/ opens
  ok   oneurl.sho: pp_at_knowledge issued without a second sign-in
  ok   oneurl.sho: knowledge token carries roles and scope nodes
  ok   oneurl.sho: knowledge list through the edge
  ok   oneurl.sho: knowledge returns records with a node
  ok   oneurl.sho: every knowledge record lies inside the token scope
  ok   oneurl.sho: knowledge serves reference documents (no node) as well
  ok   oneurl.sho: knowledge audited action answers (400)
  ok   oneurl.sho: edge issues its own correlation id (X-Request-Id), not the client's
  ok   iqw: the state user sees strictly more than the station user
  ok   knowledge: the state user sees strictly more than the station user
  ok   iqw: audit.event.v1 arrives with the edge-issued correlation id of a journey request
  ok   knowledge: audit.event.v1 arrives with the edge-issued correlation id of a journey request
  ok   P2/P3 journey still green
  ok   Playwright one-URL journey green
  ok   P4 event journey still green
  ok   P5 entity journey still green
  ok   stack logs checked for database URLs
  ok   down script removed the stack
```

## 3. Conformance results per app (every CF)

Source: the last full kit runs inside the phase oracles (P6-05 for IQW, P6-08 for Knowledge), re-run by the P6-09
aggregate (section 2). `ok` = every case of that requirement passed; the totals are the kit's own summary lines.

| CF | IQW (compliant-parser, `platform-conformance.yaml`) | Knowledge (Generic-RAG-app, `platform-conformance.yaml`) |
|---|---|---|
| CF-TOKEN | ok — valid token accepted; alg none, HS256 with the JWKS key, wrong typ / iss / aud, expired, nbf in the future, unknown kid, tampered payload, unlisted dlg+jwt actor → 401 | ok — same cases |
| CF-NO-LOCAL-LOGIN | ok — every credential path 404/405 (or 401 without a token), no session Set-Cookie; no `password*` column, no `*session*` / `*denylist*` / `*nonce*` / `*support_request*` table | ok — same; `auth_token_denylist`, `auth_session_activity`, `password_hash` gone (036) |
| CF-SCOPE | ok — station / district / state tokens get exactly the manifest ids, another district none (cases list) | ok — reference documents for every token, case documents by node (workspace document list) |
| CF-HEALTH | ok — `/health` 200 without flags; `/ready` 200, 503 with the database stopped | ok — same |
| CF-TRACE | ok — inbound `traceparent` comes back in an exported span; `X-Correlation-Id` echoed and in the audit event | ok — same, plus the API → worker job span continuation (P6-07) |
| CF-EVENT-ENVELOPE | ok — every `audit.event.v1` message validates against the envelope and topic schema | ok — same |
| CF-AUDIT | ok — the audited action (`POST /api/v1/cases/`) and a denied request each produce one `audit.event.v1` with actor, scope and the sent correlation id | ok — the audited action (`POST /api/v1/workspaces`) and a denied request (member add as viewer) likewise |
| CF-NO-CROSS-DB | ok — starts and is ready with only `DATABASE_URL`; static scan finds no other service's DB env name; KIS reads only `KIS_DATABASE_URL` | ok — same; stale `setup-*cloudrun.sh` removed |
| **Total** | **85 ok, 0 FAIL** (P6-05) | **85 ok, 0 FAIL** (P6-08) |

## 4. Operator decisions (OD-1..4) and how they hold

- **OD-1 (sign-in only through the platform):** both apps verify only platform access tokens; every local, HRMS, LDAP,
  refresh, password, session and support-reset route is gone (CF-NO-LOCAL-LOGIN ok in both); local user tables are
  profiles keyed by `platform_username` (IQW `users`, Knowledge `user_account`). Every user needs a platform account
  before cutover: both runbooks gate on the import dry run's `unmatched_users`.
- **OD-2 (Knowledge split corpus):** `corpus_class` reference documents are visible to every officer; case documents
  carry a `node_path` and are filtered by the token's scope in every retrieval path through one helper
  (`documentScopeClause`); the P6-09 journey checks a station officer sees reference documents and only their station's
  case documents through the edge.
- **OD-3 (one shared black-box kit):** `tools/platform-conformance-kit/` lives in the monorepo and is vendored
  byte-identical (SHA256SUMS) into `.platform-conformance/` of both repos; each repo's `.github/workflows/ci.yml` runs it
  against its own image beside its unit tests.
- **OD-4 (IQW first, then Knowledge):** the phases ran in that order; the rollouts are two separate runbooks, the
  Knowledge one requiring the IQW one to be done and verified, each with its own approval. Nothing was deployed.

## 5. Limits and risks (R-P6-1..6)

- **R-P6-1 (users without a platform account lose access):** import scripts report `unmatched_users` in a dry run;
  both runbooks block the cutover until the report is empty or the operator signs off the listed gaps.
- **R-P6-2 (IQW stations not mapped to AP nodes):** `data/iqw-station-nodes.json` maps today's five IQW seed stations
  (`ps-001` … `ps-005`, Hyderabad / Cyberabad samples) to the tenant root `ap` on purpose; an unmapped station is visible to
  state-level tokens only. The IQW runbook (section 2) counts unmapped stations before and after the cutover and
  blocks until the operator maps or accepts them.
- **R-P6-3 (absolute `/api/` paths in the 744 KB IQW UI):** P6-03's check scans `index.html` for any `/api/` call outside
  `/api/iqw/`; the P6-09 journey opens `/iqw/` through the edge and the IQW API answers through `/api/iqw/`. The IQW
  runbook's verification opens every top-level screen with the browser's network panel.
- **R-P6-4 (scope filter vs retrieval quality and latency):** the filter is a pre-filter inside the SQL of every path,
  including the vector search (never a post-filter). Retrieval **latency** on the seeded corpus (P6-07,
  `apps/api/scripts/scope-latency-bench.ts`; 1,300 documents — 400 reference / 900 case — 10,400 chunks, 25 runs, top-20
  rows each), lexical path:

  | Scope | median | p95 |
  |---|---|---|
  | base (no scope filter) | 10.95 ms | 14.77 ms |
  | station | 5.80 ms | 6.63 ms |
  | district | 6.09 ms | 6.97 ms |
  | state | 10.62 ms | 17.07 ms |

  The scope filter does not slow the lexical path (narrower scopes are faster). The **vector** path's before/after
  latency needs a pgvector server and was not measured in the pipeline (`blockers.md`, P6-07, open evidence item; the
  operator may run the benchmark command recorded there). The Knowledge runbook measures production latency before and
  after the cutover (verification step 3).
- **R-P6-5 (kit drift):** the vendored copies are byte-identical to the monorepo kit (VERSION 1.0.0, SHA256SUMS verified
  in P6-05 and P6-08); a kit change is a new VERSION re-vendored by `scripts/vendor-conformance-kit.mjs`.
- **R-P6-6 (HRMS login removal):** both runbooks require an announcement to every user at least one working day before
  the window (section 0.3) and keep the previous revision plus a database export for rollback via `update-traffic`.

Other limits:
- **OTLP:** the in-repo services (platform-api, the domain APIs, entity-registry-api, read-side-api) do **not** export
  OTLP spans yet; only IQW and Knowledge do (CF-TRACE). The kit's read-side positive control therefore covers CF-TOKEN only
  (pipeline amendment 2026-12-13).
- **Scope-exempt files:** none. `_scope_scan.py iqw` reports scoped data paths `api_v1.py`, `app.py`, `cases.py`,
  `senior_dashboard.py` and no `scope-exempt:` opt-out; `_scope_scan.py knowledge` reports 11 scoped data paths and no
  scope-exempt file (P6-07).
- **Old hosts:** neither app has the D-P2-5 `X-Platform-Edge` redirect, so police-complaints.adssoftek.com and
  puda-kbase.adssoftek.com cannot answer 301 to the mount yet; until a follow-up adds it, the old hosts funnel users to the
  platform login (no `pp_at_<aud>` cookie off the one URL). Both runbooks describe the interim and the later switch.
- **Shared Knowledge / KIS database in production:** repository notes in both external repos say the Knowledge secret and
  the IQW KIS secret both name database `police_kb` on `policing-db-v2`. If confirmed, that violates CF-NO-CROSS-DB in
  production (the kit cannot see it); the Knowledge runbook asks the operator to check it before the window.
- **Knowledge admin-route audit inserts (pre-existing defect, unchanged):** `apps/api/src/routes/admin-routes.ts:94,136`
  insert into `audit_log (… entity_id, detail)`, columns that do not exist, so those two admin actions write no audit
  row and no `audit.event.v1` today (found in P6-08, `blockers.md`). Behaviour outside the plan stays as it is; a
  follow-up should fix the column names and add the event.
- **Not done by the pipeline:** pushing the work branches, the GitHub Actions evidence, the two rollouts and the catalogue
  amendment that sets `external_contract.baseline_result` from CI evidence (`operator_steps_after_exit`).
