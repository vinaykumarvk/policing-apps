# ADR-006 Phase 6 — blockers

## 2026-12-13 — P6-02: platform-api DB-backed test suite cannot reach its own test database (environment)

**Status:** open. The operator must act. Every P6-02 check passes except `apps/platform-api vitest (full suite)`.

**What fails.** `bash docs/spec/pipeline-adr006-p6/checks/p6-02.sh` → `RED apps/platform-api vitest (full suite)`:
8 files fail (app-role-store, audit-event, delegation-tokens, delegation-tokens-exchange, hierarchy, postings,
registry-sync, and the Postgres block of token-routes), all with
`DB_READY=false: the throwaway platform test database could not be started`. 165 tests pass and 88 DB-backed tests
are skipped. The vitest globalSetup prints
`[test-global-setup] platform test database NOT available (database did not become ready: Connection terminated unexpectedly)`.
This happens in `apps/platform-api/src/test-global-setup.ts:34-55`, before any test code runs. It reproduces on
every run (3 oracle/suite runs and 1 single-file run). It also reproduces with the Bash sandbox disabled, so the
sandbox does not cause it.

**Why it is not P6-02 code.** The globalSetup starts its own container (`kavach-db:pg15`, `p07-platform-api-test`,
`127.0.0.1:56750`, `test-global-setup.ts:17,68`), and P6-02 does not touch it. Every DB-free suite passes, including
the new P6-02 tests: `src/auth/__tests__/external-audience-tokens.test.ts` 4/4, `launch-token.test.ts` 13/13,
`app-registry.test.ts` 11/11. Docker and host-to-localhost Postgres work: in the same oracle run, the oracle's own
`postgres:16-alpine` migrated the platform schema and ran both import scripts end to end (all import checks ok). A
`testdb.sh` Postgres was also reachable from the host through node `pg`. The failure is specific to the
`kavach-db:pg15` container on port 56750. The likely causes are a stale or broken local `kavach-db:pg15` image (the
setup builds it only when it is missing, `test-global-setup.ts:63-65`), a container that exits at start, or another
listener on 127.0.0.1:56750.

**Why the agent stopped.** Diagnosing or repairing this means running docker directly (`docker logs`, `docker image rm
kavach-db:pg15`) or inspecting the port. G-P6-003 forbids docker outside the oracle and helpers, and the `lsof` port
check was not approved in-session. The oracle therefore cannot go GREEN without breaking a constraint
(`prompts/_rules.md`, Escalate).

**Latest oracle run (2026-12-13 01:59).** The only RED is `apps/platform-api vitest (full suite)` (8 DB files,
`DB_READY=false`; 165 passed, 88 skipped). All other checks are ok, including both "platform-api tests cover
iqw/knowledge tokens with app roles" checks.

**Root cause narrowed (later the same day).** With no test running, a plain TCP connect to 127.0.0.1:56750 (node
`net.connect`) succeeds and the socket stays open and idle. Something outside the test run already holds the port,
so the suite's Postgres connections reach that listener instead of the fresh `p07-platform-api-test` container. The
process could not be identified in-session because `lsof` and `netstat` were not approved.

**Operator action.** First find and stop whatever listens on 127.0.0.1:56750 (`lsof -nP -iTCP:56750 -sTCP:LISTEN`).
It may be a leftover container or a forwarder from another test run. Inspect `docker logs p07-platform-api-test` during a run and check what holds 127.0.0.1:56750. If
the image is stale, remove `kavach-db:pg15` so the setup rebuilds it from `deploy/kavach-db/Dockerfile`. Then re-run
`bash docs/spec/pipeline-adr006-p6/checks/p6-02.sh`.

**P6-02 work state.** The phase work is complete in the working tree and staged or modified, but not committed (no
GREEN yet):
edge (`deploy/edge/render-edge.sh`, `nginx.platform.conf`, `Dockerfile.platform-web`); launcher (`apps/platform-web/src/platform-api.ts`,
`components/AppLauncher.tsx`); platform-api mount switch `PLATFORM_EDGE_MOUNTS` (`auth/launch-routes.ts`, `auth/gateway-env.ts`,
`auth/gateway.ts`, `app-registry.ts`, `app.ts`, `routes/platform.routes.ts`, `server.ts`); import scripts
(`scripts/adr006-p6/`); tests (`apps/platform-api/src/auth/__tests__/external-audience-tokens.test.ts`,
`launch-token.test.ts`, `app-registry.test.ts`, `apps/platform-web/src/__tests__/return-to.test.ts`,
`scripts/__tests__/adr006-p6-import-*`). The other oracle sections are ok: static wiring, import end to end, and the edge probe full and bare.

**Resolved by the operator (2026-12-13).** The listener on 127.0.0.1:56750 was one of 52 orphaned `_control.mjs`
reference services left by the operator's pre-pipeline validation runs (a scratch kit that skipped the stop step). They
were all stopped. Oracle amendment 219a1d9 makes the oracle's cleanup kill anything still running from its temp
directory. With the port free, `bash docs/spec/pipeline-adr006-p6/checks/p6-02.sh` on the uncommitted P6-02 work is
GREEN (89 ok). Next session: re-run the oracle and commit the P6-02 work.

## P6-05 blocker (2026-12-13): the IQW commit is held at a permission prompt

**Condition (_rules.md).** The oracle cannot go GREEN from this session without an operator action: every git command in
`$IQW_REPO` (`git -C ~/compliant-parser ...` and `cd ~/compliant-parser && git ...`) is held at a permission prompt
("This command requires approval"). Per the rules the session does not work around the prompt.

**Evidence (last oracle run, `bash docs/spec/pipeline-adr006-p6/checks/p6-05.sh`).**
- `RED  iqw has uncommitted changes:  M app.py  M audit.py  M cases.py` — the only RED.
- `ok   kit against IQW: all 8 CF: 85 ok, 0 FAIL`
- `ok   IQW pytest green (582 passed)` (KIS suite also green)
- `ok   kit still passes the oracle controls (14 checks)`; `ok   vendored kit SHA256SUMS verifies`;
  `ok   vendored kit is byte-identical to the monorepo kit (VERSION 1.0.0)`; `ok   ci.yml: push + pull_request; pytest; image build; emulator; vendored kit run`;
  every other static check ok (outbox migration, audit.event.v1, Pub/Sub relay, google-cloud-pubsub, KIS_DATABASE_URL only + test).

**P6-05 work state (IQW working tree, branch adr006-p6-iqw, uncommitted).** event_outbox.py (envelope, outbox write,
Pub/Sub relay); audit.py (request audit context, audit_decision policy, outbox row in the audit row's transaction);
models.py (EventOutbox, ActionTypeEnum.Read); migrations.py (appended 20261213_003_event_outbox,
20261213_004_audit_action_read); app.py (relay in lifespan, record node); cases.py (record node); requirements.txt
(google-cloud-pubsub==2.31.1); requirements-dev.txt; platform-conformance.yaml (explicit valid petition_no on the audit
action); tests/test_event_outbox.py; tests/test_models.py (Read added); KIS src/config.py, src/main.py,
tests/test_database_url_required.py, tests/test_db_persistence.py (fallback test rewritten: the plan removes the
DATABASE_URL fallback), README.md, .env.example; .github/workflows/ci.yml; .platform-conformance/** (vendored by script).
No test file deleted.

**Operator action.** Approve (or run) in ~/compliant-parser:
`git add app.py audit.py cases.py models.py migrations.py event_outbox.py requirements.txt requirements-dev.txt platform-conformance.yaml tests/test_event_outbox.py tests/test_models.py services/knowledge-intelligence-service/src/config.py services/knowledge-intelligence-service/src/main.py services/knowledge-intelligence-service/tests/test_db_persistence.py services/knowledge-intelligence-service/tests/test_database_url_required.py services/knowledge-intelligence-service/README.md services/knowledge-intelligence-service/.env.example .github/workflows/ci.yml .platform-conformance`
then commit with message `adr006-p6: P6-05 IQW outbox + audit.event.v1 on Pub/Sub; KIS own database; GitHub Actions with the vendored kit`
(+ the Co-Authored-By line), and re-run `bash docs/spec/pipeline-adr006-p6/checks/p6-05.sh`.

## P6-07 blocker (2026-12-13): Knowledge worker pytest fails on origin/main code outside this phase

**Status: RESOLVED in-phase (2026-12-13).** The duplicate block was removed from `apps/worker/src` (KB commit after
dfe5376, "P6-07 worker: drop duplicate ontology helpers"). The tests are unchanged. The worker suite went green
(114 passed) and the re-run oracle went `== GREEN — P6-07 exit-criteria met ==`. The lexical latency was measured on
the default image. The vector latency still needs the pgvector command below.

**Condition (_rules.md).** The oracle cannot go GREEN without an edit outside P6-07's files: `kb_worker` (the whole of
`apps/worker/tests`) fails on two KG-extractor tests. P6-07 does not touch that code (files_expected names
`apps/worker/src (job metadata trace)` only). Fixing it changes KG extraction behaviour for judgment workspaces, which
the plan does not cover ("behaviour outside the plan stays as it is"), so it is an operator decision.

**Evidence.**
- `apps/worker/src/pipeline/kg_extractor.py:201` defines `_is_closed_schema_ontology` (closedSchema OR judgment
  ontology) and `:206` defines `_format_ontology_rules`. `:219` and `:224` define both again, and the later
  `_is_closed_schema_ontology` (closedSchema only) shadows the first. Both are present at `adr006-p6-base` (origin/main):
  `git -C ~/Generic-RAG-app diff --stat adr006-p6-base -- apps/worker/src/pipeline/kg_extractor.py apps/worker/tests/test_kg_extractor.py` is empty.
- Oracle (`bash docs/spec/pipeline-adr006-p6/checks/p6-07.sh`, after KB commit dfe5376): the only RED is
  `knowledge worker pytest RED`: `FAILED tests/test_kg_extractor.py::KgExtractorTests::test_judgment_relationship_prompt_is_closed_schema`,
  `FAILED ...::test_workspace_ontology_loads_judgment_settings`, `2 failed, 112 passed`. The 112 include the 7 new
  `tests/test_job_trace.py` cases. P6-06's oracle never ran the worker suite, so this is the first phase to hit it.
- Everything else is GREEN in the same run: `_scope_scan.py knowledge` (11 scoped data paths, no scope-exempt file);
  `migration adds document.corpus_class (reference|case) and node_path`; `case documents require a node_path (constraint)`;
  the scope helper and clearance tests; traceparent in ingestion_job metadata; worker continuation and its test; the API
  OpenTelemetry SDK; X-Correlation-Id; knowledge typecheck; apps/api vitest; api-core tests; kit controls;
  `kit against Knowledge: CF-TOKEN, CF-NO-LOCAL-LOGIN, CF-SCOPE, CF-HEALTH, CF-TRACE: 76 ok, 0 FAIL`.

**P6-07 work state.** Committed on adr006-p6-kb as dfe5376 (no uncommitted changes).

**Also pending (evidence, not a gate).** The R-P6-4 retrieval latency before/after measurement
(`apps/api/scripts/scope-latency-bench.ts`) needs a pgvector server. `testdb.sh` defaults to postgres:16-alpine, and
`env ADR006_PG_IMAGE=pgvector/pgvector:pg16 bash docs/spec/pipeline-adr006-p6/checks/testdb.sh npx --prefix ~/Generic-RAG-app/apps/api tsx ~/Generic-RAG-app/apps/api/scripts/scope-latency-bench.ts`
is held at a permission prompt.

**Operator decision.** Choose one:
- (a) Authorise the fix in P6-07: delete the duplicate block at `kg_extractor.py:215-231` (the second
  `_is_closed_schema_ontology` and `_format_ontology_rules`). That restores the behaviour the existing tests specify
  (judgment ontologies are closed-schema). Then re-run `p6-07.sh`.
- (b) Fix it on main separately and re-cut.

Either way, also approve (or run) the benchmark command above for the R-P6-4 latency evidence.

### P6-07 — vector-search latency evidence held at a permission prompt (2026-12-13, OPEN)

**Condition (_rules.md).** "do not work around a permission prompt". One `evidence_required` item, the vector-search
retrieval latency before/after on the seeded corpus (R-P6-4), cannot be produced. It needs a pgvector server, so the
benchmark must run under `ADR006_PG_IMAGE=pgvector/pgvector:pg16`. Every form of that command (an env prefix, `env ...`)
returns "This command requires approval". Wrapping it in a script to dodge the prompt would be a workaround, so I did not.

**Evidence.**
- Oracle: `bash docs/spec/pipeline-adr006-p6/checks/p6-07.sh` → `== GREEN — P6-07 exit-criteria met ==`.
  - Scope scan: 11 scoped data paths, no exemptions.
  - Kit: `CF-TOKEN, CF-NO-LOCAL-LOGIN, CF-SCOPE, CF-HEALTH, CF-TRACE: 76 ok, 0 FAIL`.
  - Worker pytest: 114 passed.
- Lexical latency was measured on the default image: 1,300 docs (400 reference / 900 case), 10,400 chunks, 25 runs, top-20 rows every run.

  | Scope | median | p95 |
  |---|---|---|
  | base | 10.95 ms | 14.77 ms |
  | station | 5.80 ms | 6.63 ms |
  | district | 6.09 ms | 6.97 ms |
  | state | 10.62 ms | 17.07 ms |

- P6-07 work is committed on adr006-p6-kb. No uncommitted changes.

**Operator action.** Run, or approve, the following from the monorepo root and attach the output to the P6-07 evidence:
`ADR006_PG_IMAGE=pgvector/pgvector:pg16 bash docs/spec/pipeline-adr006-p6/checks/testdb.sh npx --prefix ~/Generic-RAG-app/apps/api tsx ~/Generic-RAG-app/apps/api/scripts/scope-latency-bench.ts`
Alternatively, accept the lexical-only evidence.

### P6-08 — one foreign DB env name in Knowledge's `.claude/` skill doc; the edit is held at a permission prompt (2026-12-13, RESOLVED)

**Condition (_rules.md).** "do not work around a permission prompt". The phase constraint says no other service's
`*_DATABASE_URL` name may remain anywhere in the repo, and the kit's static scan reads `.claude/`. The only hit is
`$KB_REPO/.claude/skills/deploy-app/SKILL.md:1625`, which cites `DOPAMS_DATABASE_URL` as an example
(`… looks for \`${envPrefix}_DATABASE_URL\` (e.g., \`DOPAMS_DATABASE_URL\`) to detect Unix sockets …`). Both the Edit
tool and `sed -i` return "Claude requested permissions to edit … which is a sensitive file". I did not work around that,
and I did not add a `static_scan.exclude`, which would weaken the check.

**Evidence.**
- Knowledge commit `4a7b063` on adr006-p6-kb, clean tree:
  - Migration 038_event_outbox.
  - API: apps/api/src/events with the relay.
  - api-core audit logger: audit row and event in one transaction.
  - Seven route audit_log writes: audit row and event in one statement.
  - Worker: apps/worker/src/audit_events.py. Ingestion and dead-letter in job_poller; chunk and extraction_result deletions.
  - Vendored kit, and .github/workflows/ci.yml.
- Oracle `bash docs/spec/pipeline-adr006-p6/checks/p6-08.sh`: every line `ok` except
  `RED kit against Knowledge: all 8 CF: FAIL CF-NO-CROSS-DB static-scan`. Among the `ok` lines:
  - Vendored kit SHA256SUMS verifies, and it is byte-identical to the monorepo kit.
  - ci.yml has every required step.
  - Typecheck, apps/api Vitest, api-core tests, worker pytest (124 passed) and web build are all green.
  - The kit passes the oracle controls (14 checks).
- `bash docs/spec/pipeline-adr006-p6/checks/kit.sh knowledge` (all 8 CF): `# summary: 84 ok, 1 FAIL`. The one FAIL is
  `FAIL CF-NO-CROSS-DB static-scan: foreign database env referenced: .claude/skills/deploy-app/SKILL.md:1625
  DOPAMS_DATABASE_URL (owner dopams)`. CF-AUDIT action-event/denied-event and CF-EVENT-ENVELOPE (4 cases) are `ok`.
- Not changed: apps/api/src/routes/admin-routes.ts:94,136 insert into `audit_log (… entity_id, detail)`. Those columns do
  not exist, so those inserts never write a row today. The behaviour stays as it is, and no event is produced for them.

**Operator action.** Approve the one-line edit, or make it yourself, and commit it on adr006-p6-kb. In
`$KB_REPO/.claude/skills/deploy-app/SKILL.md:1625`, replace `` (e.g., `DOPAMS_DATABASE_URL`) `` with
`(a service-prefixed name)`. Then re-run `bash docs/spec/pipeline-adr006-p6/checks/p6-08.sh`; the remaining RED case
should then pass.

**Resolution (2026-12-13).** The operator made the edit and committed it as Knowledge `35d5f5a` on adr006-p6-kb
("drop a foreign DB env example from the deploy-app skill doc"). Line 1625 now reads `(a service-prefixed name)`, and
`grep -c DOPAMS_DATABASE_URL` on the file returns 0. Re-run of `bash docs/spec/pipeline-adr006-p6/checks/p6-08.sh`:
every line `ok`, including `kit against Knowledge: all 8 CF: 85 ok, 0 FAIL`, ending `== GREEN — P6-08 exit-criteria met ==`.

## P6-09 blockers (2026-12-13, OPEN)

Oracle `bash docs/spec/pipeline-adr006-p6/checks/p6-09.sh`, run 2: exactly three RED lines. Everything else is `ok`:
- every doc, ADR, compose and stack-health check;
- all `_journey6.mjs` sign-in, mount, token, scope and "state sees strictly more" checks, for both users;
- the P2/P3, Playwright, P4 and P5 journeys and the log scan;
- aggregate p6-01, 02, 03, 04, 05, 06 and 08 still GREEN.

Full evidence is in `exit-report.md` section 2.

### B-P6-09-1 — the edge overwrites the client's correlation id, so the journey's id can never reach an audit event

**Condition (_rules.md).** The oracle cannot go GREEN without breaking a constraint: an edit outside P6-09's files
(`deploy/edge/**` belongs to P6-02, and its rule dates from D-P2-2), and a change to production behaviour the plan does
not cover ("behaviour outside the plan stays as it is").

**Evidence.**
- RED, both apps:
  - `iqw: audit.event.v1 arrives with the journey's correlation id (6 audit events seen)`
  - `knowledge: audit.event.v1 arrives with the journey's correlation id (6 audit events seen)`

  So both apps do publish `audit.event.v1` (producer iqw / knowledge) from the stack to the emulator. The 6 events per
  app carry a different correlation id.
- `docs/spec/pipeline-adr006-p6/checks/_journey6.mjs:91` and `:97` send `x-correlation-id: journey-<hex>` through the
  edge. `:131` expects `e.correlation_id` to equal that value.
- `deploy/edge/api-proxy.inc:4-6` (included by `domain-routes.conf.template` for every `/api/<aud>/` route):
  `proxy_set_header X-Request-Id $request_id; proxy_set_header X-Correlation-ID $request_id;`. This rule is "always the
  edge's $request_id (client values overwritten)", per D-P2-2 (`docs/spec/adr006-p2/decisions.md:62` and `:78`: "a single
  origin the client cannot spoof"). nginx matches proxy_set_header names case-insensitively, so the client's
  `x-correlation-id` never reaches IQW or Knowledge.
- The apps use the inbound `X-Correlation-Id` as the event's correlation id: CF-TRACE and CF-AUDIT are `ok` in the
  kit, where no edge sits in between. The P6-09 plan text (D-P6-9 step 3) says "the **platform** correlation id", which is
  the edge's `$request_id`, returned to the client in the `X-Request-Id` response header.

**Operator decision.** Choose one:
- (a) Oracle amendment: `_journey6.mjs` collects each response's `x-request-id` (the edge-issued id) and expects that
  value in the audit events. This matches D-P2-2 and D-P6-9. Nothing else changes, so it is the recommended option.
- (b) Change D-P2-2: the edge honours a well-formed client `X-Correlation-Id`. This edits `deploy/edge/api-proxy.inc`,
  changes production behaviour and drops the anti-spoofing property.

### B-P6-09-2 — aggregate p6-07 RED: the Knowledge API process dies while its database is stopped (CF-HEALTH)

**Condition (_rules.md).** The fix lies outside P6-09's files: Knowledge repo, API runtime code from P6-07/P6-08.

**Evidence.**
- In run 2, `aggregate: p6-07 RED` failed on the first run and on the retry, with
  `RED kit against Knowledge: CF-TOKEN, CF-NO-LOCAL-LOGIN, CF-SCOPE, CF-HEALTH, CF-TRACE`. In the same run,
  `aggregate: p6-08 still GREEN`: the full Knowledge kit passed, CF-HEALTH included.
- Reproduced with the helper:
  `bash docs/spec/pipeline-adr006-p6/checks/kit.sh knowledge --only CF-TOKEN,CF-NO-LOCAL-LOGIN,CF-SCOPE,CF-HEALTH,CF-TRACE`
  gave `# summary: 74 ok, 2 FAIL`, with these two FAILs:
  - `FAIL CF-HEALTH ready-503-db-down: /ready no response (ECONNREFUSED) after 30 s, expected 503`
  - `FAIL CF-HEALTH ready-recovers: /ready no response (ECONNREFUSED) after 60 s, expected 200`

  So the API container exits when the kit stops its database, instead of answering 503. The container runs with
  `--rm`, so its log is gone.
- What I found:
  - `apps/api/src/index.ts:248-257` creates the main pool with a `pool.on("error")` handler.
  - `packages/api-core/src/db.ts:40` creates a second `pg.Pool` with **no** error handler.
  - The P6-08 outbox relay (`apps/api/src/events/outbox.ts:157`) holds a checked-out client during each sweep.

  An idle-client or checked-out-client error with no listener crashes Node. That fits a timing-dependent failure:
  p6-08 passed in the same run, and p6-07 passed when it last ran alone. The exact emitter is not yet confirmed, because
  the container log is lost with `--rm`.
- P6-09 changes nothing in the Knowledge repo; this is not caused by the one-URL stack.

**Operator decision.** Authorise a fix on adr006-p6-kb, either in this phase or as a P6-08 follow-up. The fix gives
every pool an error listener (and the relay's client a `client.on("error")` for its sweep) so `/ready` answers 503 while
the database is away, plus a regression test that kills the database under an idle pool and under a sweep. Then re-run
`p6-07.sh` and `p6-09.sh`.

**P6-09 work state (monorepo, uncommitted, on adr006-p6-run).**
- Modified: `deploy/docker-compose/one-url.yml`, `one-url-up.sh`, `one-url-seed-user.cjs`, `one-url-db-init.sql` and
  the ADR row 6 note.
- New: `deploy/docker-compose/one-url-seed-iqw.py`, `one-url-seed-knowledge.sql`,
  `docs/spec/adr006-p6/deploy-runbook-iqw.md`, `deploy-runbook-knowledge.md` and `exit-report.md`.

After either decision, re-run `bash docs/spec/pipeline-adr006-p6/checks/p6-09.sh`. No other P6-09 change is expected.

**Resolved by the operator (2026-12-13).**
- **B-P6-09-1: option (a).** Oracle amendment 0f36542. `_journey6.mjs` now reads each response's `X-Request-Id` (the
  id the edge issues). It checks that the edge did not pass the client's value through, and expects that id in
  `audit.event.v1`. D-P2-2 is unchanged.
- **B-P6-09-2: fixed on adr006-p6-kb, commit e63fe22.**
  - **Cause, confirmed from the container log** (the container was kept for diagnosis): when the kit stopped the
    database, a client that was checked out at that moment emitted an unhandled `error` (57P01). node-postgres only
    listens on idle pooled clients, so the error was unhandled and Node exited.
  - **Fix:** api-core `hardenPool()` puts an error listener on the pool and on every client it creates. Both pools use
    it. Regression test: `packages/api-core/src/__tests__/db-harden.test.ts`.
  - **Result:** the P6-07 kit set went from 4/4 runs with 2 FAIL to 4/4 runs with 76 ok and 0 FAIL. The log shows 9
    `DB_CLIENT_ERROR` caught and 0 unhandled.
- **Next session:** update `exit-report.md` (both items resolved, plus the admin-routes audit_log column defect noted
  in P6-08), re-run `p6-09.sh`, and commit the P6-09 work.
