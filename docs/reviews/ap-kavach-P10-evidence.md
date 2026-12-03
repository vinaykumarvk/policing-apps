# AP KAVACH P10 — CCTNS connector, Kafka, enrichment worker (FR-009): evidence

Branch `ap-kavach-p10` (base `feat/ap-kavach-p01` @ `c7da672`). Executor: phase-executor (Claude Opus 5.5), 2026-12-03.

**Verdict from the executor:** every exit-criterion command (P10-X1..X4, P10-V) exits 0 on a fresh test environment
(§4). `checks/p10.sh` itself was **not** run end-to-end in this session: its first step
`docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kafka kavach-db cctns-simulator` would have
**recreated another executor's running `kavach-test-kavach-db-1`** (started from worktree `agent-a600c83…`, different
compose config hash `80b3ace…` vs this worktree's `4858970…`). Only `up -d kafka` (no dependency) was run; the
remaining criteria were run verbatim with the check's exports (§4). The conductor re-runs the check. One oracle
conflict is escalated as an amendment request (`docs/reviews/P10-escalation.md`, E-1, non-blocking for the check).

## 1. Phase-executor block

```text
objective: FR-009 — cursor-capable CCTNS connector + idempotent Kafka producer (SU-CONNECTOR-MODE), kavach worker
  (KAVACH_MODE=worker, kavach_worker login) FIR consumer with enrichment, DLQ, station scope; exactly-once under
  connector kill (THR-FR009-EXACTLY-ONCE) and NFR-2 lag.
changed_files: §3
tests_run: §4 (api-integrations unit 35; kavach-api events 48 + resilience 1 + perf 1; full kavach-api 121;
  dopams 420, forensic 435, social-media 578 on test-env, DB_READY in all)
results: P10-X1 ok, X2 ok (missing 0 / dup-after-dedup 0 / rolled-back 0), X3 ok (p95 4.8 s, max 5.1 s), X4 ok, V ok
traceability_updates: §6 (docs/spec/traceability.json does not exist; table here); manifest phase_runs.P10
remaining_risks: §8
verification_gaps: §9
```

## 2. Commits

| SHA | Subject |
|---|---|
| `87de91e` | CCTNS connector, cursor poller, cctns.fir.v1 events, Kafka factory, SU-CONNECTOR-MODE (FR-009 §4) |
| `99723f0` | kavach worker — enrichment consumer, readiness, job registry, operator scripts, migration 009 (FR-009 §5-§9) |
| `5991194` | worker, DLQ, R-1 resilience and P-1 lag suites; test compose simulator config |
| `b142eaa` | migrate order test lists 009_station_scope.sql; escalation E-1 |
| (this commit) | evidence + manifest |

## 3. Changed files → spec

| Area | Files | Spec |
|---|---|---|
| SU-CONNECTOR-MODE | `packages/api-integrations/src/connectors/{types,connector-mode}.ts`; DOPAMS `apps/dopams-api/src/connectors/{cctns,ecourts,ndps}-adapter.ts` (`readonly mode = resolveConnectorMode(this.name)`, behaviour unchanged) | LLD §4.1 |
| Connector | `packages/api-integrations/src/connectors/cctns-connector.ts` | §4.2 (token single-flight, 30 s margin, one refresh on 401, error table) |
| Events | `cctns-event.ts`, `schemas/cctns.fir.v1.json`, `schemas/cctns.fir.v1.dlq.json` (generated from integration-map `json_schema`, deep-equal asserted) | §4.3, D-9.3 |
| Poller | `cctns-poller.ts` | §4.4, D-9.4, D-9.6, D-9.7, A-6 STANDBY |
| Kafka | `kafka.ts`; `index.ts` exports; `package.json` (kafkajs ^2.2.4, ajv ^8.17.1, ajv-formats ^3.0.1, dev yaml); `tsconfig.json` (exclude `src/__tests__`) | §4.5; DEP-NPM-KAFKAJS, DEP-NPM-AJV-RUNTIME |
| Consumer | `apps/kavach-api/src/events/{fir-consumer,enrich,dlq,errors,alert-hook}.ts` | §5 |
| Worker | `src/worker.ts`, `src/worker/{job-registry,jobs,health-server}.ts`, `src/health/readiness.ts` (`src/index.ts` already branched on KAVACH_MODE, unchanged) | §8, §9, D-S10 |
| Scripts | `scripts/{load-station-scope,reset-connector-cursor,replay-dlq}.ts` | §6 |
| Migration | `migrations/009_station_scope.sql` (no-op on a DB built from 001, which already carries A-1) | §11 |
| Tests / config | `vitest.{config,resilience.config,perf.config}.ts`, `src/test-global-setup.ts`, `src/__tests__/{events.*,resilience/*,perf/*,helpers/*}` | FR-009-tests.md |
| Test infra | `deploy/kavach-demo/docker-compose.test.yml` cctns-simulator: migrator URL, token secret, `kavach-connector` client (scrypt hash of the LLD literal) — the service could not start before (migrate FATAL) | FR-007 §3.4 |
| Lock | `package-lock.json` (+kafkajs 2.2.4 only; ajv/yaml versions unchanged) | — |

Requirement-driven test changes (no assertion weakened): `startup-guard.test.ts` worker case now passes the FR-009 §8
required env (same `/Server listening/` + `[AUTH]` assertions); `migrate.test.ts` expected migration list/count gains
`009_station_scope.sql` (7 → 8).

Design notes for the reviewer:
- **Exactly-once argument (§7) ↔ code.** Watermark: simulator `/changes` (P03) filters `txid < xmin`, serialized by
  lock 7300201 (TC-009-49 green). Re-scan window: `cctns-poller.ts` `runOnce` starts at `cursor − CCTNS_RESCAN_WINDOW_SEQ`
  (1000) and skips keys in the LRU (`trackKey`/`evict`). Cursor after acks: `producer.send({acks:-1})` precedes the
  guarded `UPDATE … WHERE $1::bigint > cursor_value::bigint`. Key de-dup: `fir-consumer.ts` `isConsumed` +
  `consumed_event … ON CONFLICT DO NOTHING RETURNING` with rollback on lost race; offset commit only after
  `process()` returns (`eachMessage`). Additional: `initGroupOffsets` makes `from_beginning:false` durable before the
  poller publishes (closes the first-join window); D-9.5 shortcut (a stored version ≥ event version → record only the key).
- **kavach_worker:** all worker/test DB access uses the DML-only login (`inject("kavachDb").workerUrl`, CAV-B05);
  superuser is used only to empty FR-009 tables / build the cctns_sim DB in the throwaway container.
- **BR-G4:** `loadWorkerConfig` throws `FATAL: CONNECTOR_NOT_CONFIGURED: CONNECTOR_MODE_CCTNS=real is not available in
  this phase` before any I/O (TC-009-04 asserts exit 1, no simulator request, no event). No real CCTNS endpoint exists.
- Test simulator rate limit raised in-process (`rateLimitMax`) — R-1 fetches ~2 000 details/min against the 600/min default.
- R-1/P-1 empty the bulk-loaded D-SIM-1K outbox history in their throwaway sim DB; otherwise the re-scan window
  (D-9.4) republishes those older committed keys after the step-1 cursor reset (they are de-duplicated, but would show as "stray").

## 4. Exit criteria → output

Environment for the run: fresh `eval "$(bash docs/spec/ap-kavach/pipeline/checks/lib/test-env.sh up)"`, then the
check's own exports (no extra variables): `KAVACH_DATABASE_URL=postgres://kavach_worker:test@localhost:55432/kavach`,
`CCTNS_SIM_DATABASE_URL=postgres://cctns_sim_api:test@localhost:55432/cctns_sim`, `KAFKA_BROKERS=localhost:9092`
(compose `kafka`, started with `docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kafka`),
`CONNECTOR_MODE_CCTNS=simulator`. The suites self-provision TH-DB-READY throwaway databases (`p09-kavach-api-test`,
kavach DB as kavach_worker + a cctns_sim DB and an in-process simulator); Kafka = `KAFKA_BROKERS`, or a throwaway
`p10-kafka-test` (127.0.0.1:57093) when unset. Nothing else needs exporting.

| ID | Command (verbatim from p10.sh) | Result |
|---|---|---|
| P10-X1 | `KAVACH_MODE=worker npm --workspace apps/kavach-api run test -- events` | exit 0, `Tests 48 passed (48)` (5 files) |
| P10-X2 | `npm --workspace apps/kavach-api run test:resilience -- connector-kill` | exit 0; `[R-1] {"end_seq":"9835","expected_keys":7845,"committed_lines":1802,"rolled_back_lines":198,"topic_messages":8652,"duplicates_before_dedup":807,"missing":0,"stray":0,"duplicates_after_dedup":0,"not_consumed":0,"rolled_back_events":0}` |
| P10-X3 | `npm --workspace apps/kavach-api run test:perf -- event-lag` | exit 0; `[P-1] {"firs":500,"samples":500,"p50_s":2.555,"p95_s":4.817,"max_s":5.072,"poll_interval_ms":5000}` (NFR-2: max ≤ 60, p95 ≤ 30) |
| P10-X4 | `npm --workspace packages/api-integrations run test && npm run test:dopams` | exit 0; `Tests 35 passed (35)`; dopams `Tests 420 passed (420)`, DB-backed tests ran |
| P10-V | `npm --workspace packages/api-integrations run typecheck && npx tsc --noEmit -p apps/kavach-api/tsconfig.json` | exit 0 |
| extra | `npm --workspace apps/kavach-api run test` (P09 regression) | 121/121 after the migrate-list update (first run: 2 expected failures in `migrate.test.ts` listing 7 migrations → fixed `b142eaa`, re-run 7/7) |
| extra | `npm run test:forensic && npm run test:social-media` (TS-FR001-INT-01) | 435/435, 578/578, DB_READY |

Earlier standalone runs (same results): R-1 `missing 0 … duplicates_before_dedup 805`; P-1 p95 4.822 s, max 5.085 s.

## 5. Last output of `bash docs/spec/ap-kavach/pipeline/checks/p10.sh`

Not produced in this session (see the verdict: running it would recreate a concurrently used
`kavach-test-kavach-db-1`). The criteria above were run with the identical commands and exports. The image the
check's `up -d … cctns-simulator` needs builds (`docker compose … build cctns-simulator` → `Image kavach-test-cctns-simulator Built`).

## 6. Traceability (TC / acceptance → test file:line)

`I/` = `packages/api-integrations/src/__tests__/`, `K/` = `apps/kavach-api/src/__tests__/`.

| Case | Test |
|---|---|
| TC-009-01, 02, 03; AT-FR009-02 | `I/connector-mode.test.ts:11`, `:16`, `:26`, `:38` |
| TC-009-04; AT-FR009-01 | `K/events.worker.test.ts:102` (real), `:114` (simulator) |
| TC-009-05..09 | `I/cctns-connector.test.ts:42`, `:58`, `:65`, `:78`, `:112`, `:122`, `:142` |
| TC-009-10..13 | `I/cctns-event.test.ts:23`, `:36`, `:45`, `:75` |
| TC-009-14; AT-FR009-05 | `I/cctns-poller.test.ts:117`, `:141` |
| TC-009-15, 16, 17 | `I/cctns-poller.test.ts:158`, `:176`, `:197`, `:222` |
| TC-009-17 (health), 18, 19; AT-FR009-14, -17, -18 (DL upsert) | `K/events.connector.test.ts:90`, `:107` |
| TC-009-20, 21 | `I/cctns-poller.test.ts:245`, `:258` |
| TC-009-22; AT-FR009-18 (lock) | `K/events.connector.test.ts:195`; unit `I/cctns-poller.test.ts:281` |
| TC-009-23 | `K/events.connector.test.ts:232`; unit `I/cctns-poller.test.ts:290` |
| TC-009-24..28 | `K/events.enrich.test.ts:33`, `:37`, `:41`, `:47`, `:54` |
| TC-009-29; AT-FR009-12 | `K/events.consumer.test.ts:83` |
| AT-FR009-09 | `K/events.consumer.test.ts:104` |
| AT-FR009-04; AT-FR009-03 | `K/events.consumer.test.ts:118`; `K/events.worker.test.ts:114` |
| TC-009-30, 31, 32 | `K/events.consumer.test.ts:145`, `:157`, `:172` |
| TC-009-33, 37 | `K/events.dlq.test.ts:91`, `:111` |
| TC-009-34; AT-FR009-06 (consumer side; connector side → E-1) | `K/events.consumer.test.ts:189`; `I/cctns-poller.test.ts:300` |
| TC-009-35 | `K/events.consumer.test.ts:203` |
| TC-009-36; AT-FR009-13 | `K/events.dlq.test.ts:125` |
| TC-009-38, 39, 53 | `K/events.consumer.test.ts:215`, `:229`, `:239` |
| TC-009-40, 41 (AT-FR009-16), 42, 43 | `K/events.worker.test.ts:158`, `:190`, `:114`+`:131`, `:222` |
| TC-009-44, 45, 46, 47 | `K/events.enrich.test.ts:144`; `K/events.worker.test.ts:245`, `:269`, `:295` |
| TC-009-48; AT-FR009-07 | `K/events.connector.test.ts:147` |
| TC-009-49 (F-010) | `K/events.connector.test.ts:160` |
| TC-009-50 (F-011) | `K/events.connector.test.ts:185` |
| AT-FR009-08 | `K/events.connector.test.ts:78` |
| TC-009-51; AT-FR009-15 (TS-FR009-INT-02) | `K/resilience/connector-kill.test.ts:92` |
| TC-009-52 (TS-FR009-INT-03, NFR-2) | `K/perf/event-lag.test.ts:60` |
| SQL invariants 1-8 | `K/helpers/events.ts` `assertInvariants`, run at the end of each integration file |
| AT-FR009-10, -11 | not in P10: map/hotspot endpoints are FR-011/FR-010 (P15/P13) |

## 7. Exactly-once / review criteria
See §3 design notes. Worker login: `KAVACH_WORKER_DATABASE_URL` → kavach_worker everywhere in the suites;
`migrate.test.ts` (P09) proves kavach_worker owns nothing and cannot CREATE.

## 8. Remaining risks
- `/changes` + one `GET /firs/{id}` per event: at sustained > 600 events/min the simulator's per-client rate limit
  (FR-003, 600/min) triggers 429 retries; the D-9.5 shortcut removes most fetches for multi-version bursts.
- A brand-new consumer group whose partitions get offsets initialised by `initGroupOffsets` uses `setOffsets`, which
  fails silently if another worker is active (then that worker's commits exist) — single active worker assumed.
- Topic duplicates after restarts (≤ 1000 per restart, re-scan) are by design; consumer de-dup absorbs them.
- kafkajs prints Node 22+ `TimeoutNegativeWarning` (library issue, harmless).

## 9. Verification gaps
- `checks/p10.sh` not executed end-to-end (§5); P10-ENV compose bring-up of `kavach-db` + `cctns-simulator` not
  exercised (image build verified; compose simulator config rendered with `docker compose config`, not started).
- AT-FR009-16 asks for a 2-minute Kafka outage; TC-009-41 pauses the broker ~20 s (50 FIRs, worker restarted once).
- AT-FR009-15 scale/timing (500 + 100, kill at ~50 %, 30 s down) differs from R-1 (implemented); outcome identical.
- AT-FR009-03 asserted as "no other producer header/source on the topic" (no Kafka ACLs in the test broker).
- api-mode `/ready` does not yet include `kafka` / `cctns_connector` (`checkKafka`, `checkConnectorFromDb` exist;
  wiring them would change the P09 skeleton's asserted body — left to the skeleton/FR-011 owner).
- AT-FR009-10/11 belong to P13/P15.

## 10. Operator items
- Amendment E-1 (AT-FR009-06) — `docs/reviews/P10-escalation.md`.
- `reset-connector-cursor.ts` / `replay-dlq.ts` on any deployed stack are operator actions (plan rollback_retry); they
  were run only against throwaway test containers.
- LLD contract notes still open (not applied here): A-2 is satisfied by the simulator; A-4/A-5/A-6/A-7/A-8 wording.
