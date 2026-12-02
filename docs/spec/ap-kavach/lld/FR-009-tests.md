# Test Specification: FR-009 — Integration hub and event stream
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-009.md` | Suites: TS-FR009-INT-01, TS-FR009-INT-02, TS-FR009-INT-03 (+ package unit suite) | Date: 2026-12-02*

Every case below must pass before FR-009 merges. DB-backed suites follow TH-DB-READY: in CI `DB_READY=false` is a failure, not a skip. Kafka-backed suites need the test compose (`deploy/kavach-demo/docker-compose.test.yml`, services `kafka` (KRaft, `KAFKA_AUTO_CREATE_TOPICS_ENABLE=false`), `kavach-db`, `cctns-simulator`).

## Environment and commands

```bash
# 0. infra (from repo root)
docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kafka kavach-db cctns-simulator
export KAVACH_DATABASE_URL=postgres://kavach_worker:test@localhost:55432/kavach
export CCTNS_SIM_DATABASE_URL=postgres://cctns_sim_api:test@localhost:55432/cctns_sim
export KAFKA_BROKERS=localhost:9092 CONNECTOR_MODE_CCTNS=simulator
export CCTNS_SIM_BASE_URL=http://localhost:8090/cctns/v1 CCTNS_SIM_CLIENT_ID=kavach-connector
export CCTNS_SIM_CLIENT_SECRET=test-secret-0123456789abcdef0123456789 CCTNS_POLL_INTERVAL_MS=1000 DATABASE_SSL=false
npm --workspace apps/kavach-api run migrate
npx tsx apps/kavach-api/scripts/load-station-scope.ts --file apps/cctns-simulator/data/ap-hierarchy.json

# 1. unit — connector package (no infra)
npm --workspace packages/api-integrations run test -- cctns connector-mode

# 2. TS-FR009-INT-01 — integration
KAVACH_MODE=worker npm --workspace apps/kavach-api run test -- events

# 3. TS-FR009-INT-02 — resilience (AC-009-5)
npm --workspace apps/kavach-api run test:resilience -- connector-kill

# 4. TS-FR009-INT-03 — NFR-2 lag
npm --workspace apps/kavach-api run test:perf -- event-lag

# 5. typecheck
npm --workspace packages/api-integrations run typecheck && npx tsc --noEmit -p apps/kavach-api/tsconfig.json
```

Test files:
| File | Suite |
|---|---|
| `packages/api-integrations/src/__tests__/connector-mode.test.ts` | unit |
| `packages/api-integrations/src/__tests__/cctns-connector.test.ts` | unit (mocked `fetchImpl`, fixtures `src/__tests__/fixtures/cctns/changes-page-{1,2,empty,bad}.json`, `fault-profile.json`) |
| `packages/api-integrations/src/__tests__/cctns-poller.test.ts` | unit (fake kafkajs producer, stub `pg.Pool`/client recording SQL, fake timers) |
| `packages/api-integrations/src/__tests__/cctns-event.test.ts` | unit |
| `apps/kavach-api/src/__tests__/events.enrich.test.ts` | unit (pure) |
| `apps/kavach-api/src/__tests__/events.consumer.test.ts` | integration (real Kafka + kavach DB + simulator) |
| `apps/kavach-api/src/__tests__/events.connector.test.ts` | integration |
| `apps/kavach-api/src/__tests__/events.dlq.test.ts` | integration |
| `apps/kavach-api/src/__tests__/events.worker.test.ts` | integration (job registry, `/health`, `/ready`) |
| `apps/kavach-api/src/__tests__/resilience/connector-kill.test.ts` | resilience (`vitest.resilience.config.ts`, timeout 600 s) |
| `apps/kavach-api/src/__tests__/perf/event-lag.test.ts` | performance (`vitest.perf.config.ts`, timeout 900 s) |

Helpers (`apps/kavach-api/src/__tests__/helpers/events.ts`): `simInsertFir(opts)` and `simUpdateFir(firId)` write through `CCTNS_SIM_DATABASE_URL` (cctns_writer login) in their own transactions; `simOpenTxn()` returns a client with an open transaction for late-commit cases; `readTopicKeys(topic)` reads all messages of a topic with a fresh group id up to the high watermark captured at call time; `startWorkerProcess(env)` spawns `node dist/index.js` with `KAVACH_MODE=worker` as a child process (so it can be SIGKILLed); `waitFor(fn, timeoutMs)`.

## Test cases

| TC | Scenario | Type | Input | Expected outcome |
|----|----------|------|-------|-----------------|
| TC-009-01 | `resolveConnectorMode` default | Unit | env without `CONNECTOR_MODE_CCTNS` | `"simulator"` |
| TC-009-02 | `resolveConnectorMode` switch is config-only (AC-009-1, FX-009-10) | Unit | `CONNECTOR_MODE_CCTNS=real` | `"real"`; `new CctnsConnector({...mode})` has `mode === "real"`, same class/code path |
| TC-009-03 | invalid mode value | Unit | `CONNECTOR_MODE_CCTNS=live` | throws `FATAL: CONNECTOR_MODE_CCTNS must be 'simulator' or 'real'`; message has no other env values |
| TC-009-04 | worker refuses real mode this phase | Integration | `startWorkerProcess({CONNECTOR_MODE_CCTNS:"real"})` | exit code 1, stderr contains `CONNECTOR_MODE_CCTNS=real is not available` |
| TC-009-05 | token cached and reused | Unit | two `listChanges` calls, token `expires_in: 900` | exactly 1 POST `/oauth/token`; Basic header = base64(`id:secret`); body `grant_type=client_credentials&scope=cctns.changes.read%20cctns.fir.read` |
| TC-009-06 | token refreshed 30 s before expiry | Unit | `expires_in: 60`, clock +31 s | second call issues a new token |
| TC-009-07 | 401 `CCTNS_TOKEN_INVALID` → refresh once (T-CC-10) | Unit | first `/changes` 401, second 200 | 2 token requests, 2 `/changes` requests, result returned; a second consecutive 401 throws `CctnsHttpError(401,'CCTNS_TOKEN_INVALID')` |
| TC-009-08 | HTTP error mapping | Unit | 400 `CCTNS_CURSOR_INVALID`, 403 `CCTNS_SCOPE_INSUFFICIENT`, 404 `CCTNS_NOT_FOUND`, 429 + `Retry-After: 2`, 500, 503 + `Retry-After: 5`, abort | `CctnsHttpError` with status/code per LLD §4.2 table; `retryAfterS` 2 / 5; abort → `(0,'CCTNS_UNAVAILABLE')` |
| TC-009-09 | OAuth errors | Unit | token endpoint 401 `{error:"invalid_client"}`, 400 `invalid_scope` | `CctnsHttpError(401,'invalid_client')`, `(400,'invalid_scope')` |
| TC-009-10 | event matches `cctns.fir.v1` schema | Unit | `buildFirEvent(change, "simulator", now)` | `validateFirEvent` ok; `event_key = "<fir_id>:<record_version>"`; `data_classification = "synthetic"`; `source = {connector:"cctns", mode:"simulator"}` |
| TC-009-11 | schema files equal the contract | Unit | `schemas/cctns.fir.v1.json`, `.dlq.json` vs `integration-map.yaml` `json_schema` (parsed with `yaml`) | deep-equal |
| TC-009-12 | invalid event rejected | Unit | event missing `ps_cd`; extra property; `event_key: "abc"` | `validateFirEvent` → `ok:false` |
| TC-009-13 | partitioner keeps versions of a FIR together (D-9.3) | Unit | keys `104233:1`, `104233:2`, `104233:7`, 3 partitions | same partition for all three; distribution over 1000 fir_ids uses all 3 partitions |
| TC-009-14 | happy page sequence (FX-009-01) | Unit | pages 1, 2, empty; fake producer acks | messages sent in `change_seq` order; cursor UPDATE after each page with that page's `next_after`; state IDLE |
| TC-009-15 | cursor not advanced when send fails (T-CC-06/08, §5 row 4) | Unit | producer `send` rejects 4× | no cursor UPDATE; dead-letter enqueue `source='cctns-publish'`, `external_id` = first `change_seq`, error starts `KAFKA_UNAVAILABLE`; state DEGRADED; next tick after ≥ 30 s |
| TC-009-16 | transient 503 then success (FX-009-03) | Unit | `/changes` 503,503,200 (fault-profile) | 3 HTTP calls with backoff delays from `calculateDelay` (≥ Retry-After); one publish; no dead letter |
| TC-009-17 | persistent outage → dead letter, degraded (FX-009-04, §5 row 6) | Unit | `/changes` always 503 | after 4 attempts: `connector_dead_letter` enqueue (`source='cctns-changes'`, `external_id = after+1`), `status().state = DEGRADED`, `checkConnectorInProcess` → `degraded` |
| TC-009-18 | dead-letter upsert on repeat failure (FX-009-05) | Integration | outage over two cycles | one row, `retry_count = 1` |
| TC-009-19 | dead letter auto-resolved (FX-009-06, D-9.6) | Integration | outage, then simulator back | after next successful cycle the row is deleted; events for the range published once (count by key) |
| TC-009-20 | cursor never decreases (T-CC-05 guard) | Unit | page whose `next_after` < stored cursor | UPDATE affects 0 rows; in-memory cursor unchanged |
| TC-009-21 | re-scan window publishes only unseen keys (D-9.4) | Unit | cursor 5000; page returns seqs 4001..5010 with keys 4001..5000 in LRU | only 10 messages sent |
| TC-009-22 | second worker does not poll (FX-009-07, SM forbidden) | Integration | two pollers on the same DB | one `POLLING`, the other `STANDBY`; `/changes` called only by the lock holder; killing the holder lets the other take over within 2 intervals |
| TC-009-23 | cursor mode mismatch | Integration | cursor row `mode='real'`, worker `simulator` | poller STANDBY, `/ready` `cctns_connector: down`, no `/changes` call; `reset-connector-cursor.ts --mode simulator --to 0` restores polling and writes audit `connector.cursor.reset` |
| TC-009-24 | geo OCCURRENCE (§0.6) | Unit | `occ_geo_prec_cd='O'`, occ 16.5062/80.6480 | `geo_precision='OCCURRENCE'`, lon/lat = occurrence |
| TC-009-25 | geo STATION fallback | Unit | `occ_geo_prec_cd='S'`, occ null; station 16.3/80.4 | `STATION`, station point |
| TC-009-26 | geo NONE (§5 row 5) | Unit | no occurrence, station coords null | `NONE`, lon/lat null; `kavach_fir_geo_unresolved_total` logged with code `GEO_UNRESOLVED` |
| TC-009-27 | occurrence code O but coords outside AP | Unit | `O`, 28.6/77.2 | `STATION`; warn `GEO_OCCURRENCE_FALLBACK` |
| TC-009-28 | IST → UTC | Unit | `2026-11-30T15:45:00`, `2026-01-01T00:10:00.250` | `2026-11-30T10:15:00.000Z`, `2025-12-31T18:40:00.250Z`; `2026-11-30 15:45` (space) and `…+05:30` throw |
| TC-009-29 | end-to-end store (AC-009-3) | Integration | `simInsertFir` with occurrence coords | within 30 s: one `analytics.fir_event` row (`registered_at_utc` = IST−5:30, `node_path` = station's path from `kavach.station_scope`, geom set), one `consumed_event` row with the key |
| TC-009-30 | duplicate event skipped (T-EV-01) | Integration | publish the same event value twice (test producer) | one `fir_event`, one `consumed_event`, offset committed past both; duplicate metric logged once |
| TC-009-31 | concurrent duplicate on two partitions | Integration | same key sent to partitions 0 and 1 (explicit partition) | exactly one `consumed_event` row; no error; both offsets committed |
| TC-009-32 | fetched version newer than event (D-9.5) | Integration | insert FIR (v1), update (v2) before the consumer runs | after both events: `fir_event` rows for v2 only (v1 event stored v2 content under version 2) or v1+v2 if consumed in between; `consumed_event` has `<id>:1` and `<id>:2`; `fir_current` = v2 |
| TC-009-33 | version behind → retry then DLQ | Integration | stub detail returns `record_version` lower than event (simulator test hook `X-Test-Stale-Version`, or a test-only fake HTTP server on `CCTNS_SIM_BASE_URL`) | 5 attempts, then DLQ record `error_code=EVENT_ENRICHMENT_FAILED`, `attempts=5`, `error_message` contains `VERSION_BEHIND`; offset committed |
| TC-009-34 | schema-invalid message → DLQ, replayable (AC-009-4, FX-009-09) | Integration | raw value `{"fir_id": "x"}` on `cctns.fir.v1` | DLQ record validates against `cctns.fir.v1.dlq` schema, `error_code=VALIDATION_ERROR`, `attempts=1`, `original_value` = raw text; following valid messages still processed |
| TC-009-35 | FIR 404 → DLQ non-retryable | Integration | event for fir_id 999999999 | 1 attempt, DLQ `error_code=CCTNS_NOT_FOUND` |
| TC-009-36 | unmapped station → DLQ, replay after load (T-EV-08) | Integration | delete one `kavach.station_scope` row, insert FIR at that station; then reload hierarchy; run `replay-dlq.ts --actor admin --key <key>` | first: DLQ `EVENT_ENRICHMENT_FAILED`/`STATION_NOT_MAPPED`; after replay: `fir_event` row exists; audit row `action='dlq.replay'`; replaying again adds nothing (de-dup) |
| TC-009-37 | simulator 503 during enrichment → retry succeeds | Integration | `CCTNS_SIM_OUTAGE_WINDOWS` covering 3 s | event stored after retries; no DLQ |
| TC-009-38 | DB failure inside store txn rolls back all | Integration | alert hook stub throws once | no `fir_event`/`consumed_event` from the failed attempt; second attempt stores both; offset committed once after success |
| TC-009-39 | alert hook runs only for a newly inserted row | Integration | spy hook; same version stored twice via two keys (D-9.5 path) | hook called once |
| TC-009-40 | offset committed only after DB commit (SM forbidden) | Integration | kill the worker process (SIGKILL) inside the hook (hook sleeps 10 s, kill at 2 s) | after restart: event processed, exactly one `consumed_event`; committed offset never ahead of stored rows (checked via `admin.fetchOffsets`) |
| TC-009-41 | Kafka down → producer backoff, consumer resumes (§5 row 4) | Integration | `docker compose stop kafka` 20 s, insert 10 FIRs, start kafka | `/ready` shows `kafka: down` then `up`; cursor unchanged while down; all 10 FIRs stored after recovery; no DLQ |
| TC-009-42 | worker `/health` and `/ready` | Integration | worker running | `/health` 200 `{status:"ok"}`; `/ready` 200 `{status:"ok", checks:{db:"up", kafka:"up", cctns_connector:"up"}}` (validates against `ReadyResponse`); DB stopped → 503 `status:"down"` |
| TC-009-43 | api-mode connector check from DB | Integration | `checkConnectorFromDb` with fresh heartbeat; with `updated_at` 90 s old; with one dead letter | `up`; `degraded`; `degraded` |
| TC-009-44 | job registry | Unit | register two jobs, one throws; duplicate name | throwing job logged and recorded in `status()`, other job keeps running; overlapping tick skipped; duplicate register throws |
| TC-009-45 | job runs once across two workers | Integration | two registries, same job, interval 500 ms, 5 s | job body executed ≤ 1 time per tick window (advisory xact lock); total runs ≈ 10 ± 1 |
| TC-009-46 | api mode starts no background work | Integration | start kavach-api with `KAVACH_MODE=api` | no consumer group member in `kavach-enrichment` (`admin.describeGroups`), no `/changes` call on the simulator, no job runs |
| TC-009-47 | station scope loader | Integration | run twice on the same file; file with a station lacking a DISTRICT ancestor | idempotent (same row count, `loaded_at` updated); defective file → exit 1, nothing written |
| TC-009-48 | rolled-back FIR produces no event (FX-009-08) | Integration | `simOpenTxn()` inserts a FIR then `ROLLBACK` | no outbox row; after 3 poll intervals no topic key for that fir_id |
| TC-009-49 | late commit not skipped (F-010) | Integration | txn B opens and inserts FIR; txn A then inserts FIR (blocks on the FR-003 outbox lock 7300201) ; wait 3 poll intervals; B commits, A commits | during the wait `/changes` returns neither key and the cursor does not pass them; afterwards both keys on the topic, both stored, `change_seq(B) < change_seq(A)` |
| TC-009-50 | child-table write emits a new version (F-011, via LLD FR-002 trigger) | Integration | insert `t_arrest` for an existing FIR | new outbox row (record_version +1), new event key, `fir_current` record_version incremented |
| TC-009-51 | AC-009-5 kill and restart | Resilience | see procedure R-1 | THR-FR009-EXACTLY-ONCE: missing 0, duplicates-after-dedup 0, rolled-back events 0 |
| TC-009-52 | NFR-2 event-to-map lag | Performance | see procedure P-1 | max ≤ 60 s, p95 ≤ 30 s; last 20 FIRs visible in `GET /api/v1/map/incidents` (when FR-011 exists; until then assert `fir_event` presence) |
| TC-009-53 | accused facts stored with the event (LLD FR-010 D-5) | Integration | event for a FIR with 2 accused (one with `weapon_used` set, occurrence 23:30 IST) | 2 `analytics.fir_accused_event` rows for that (fir_id, record_version): `co_accused_count` = 1 each, `weapon_flag` true, `night_flag` true, `gender_cd`/`age_yrs` as in the detail; duplicate delivery adds no rows; a FIR with no accused adds none |

## Procedures

### R-1 Kill-and-restart (TS-FR009-INT-02, `connector-kill.test.ts`)
1. Fresh topics (delete + `ensureTopics`), cursor reset to the current max `change_seq`, consumer group offsets reset to latest.
2. Writer (background): `npx tsx apps/cctns-simulator/scripts/inject.ts --count 2000 --per-minute 2000 --update-ratio 0.2 --rollback-ratio 0.1 --seed 9` (LLD FR-002); parse its stdout lines `COMMITTED <fir_id> <version>` and `ROLLED_BACK <fir_reg_num>`. In parallel, `simOpenTxn()` holds 20 FIR inserts open for 3 s each (late-commit cases).
3. Start the worker child process; at t = 15 s, 30 s and 45 s `SIGKILL` it and restart within 1 s.
4. After the writer finishes, wait until the poller cursor ≥ max outbox `change_seq` and consumer lag = 0 (timeout 120 s).
5. Assertions:
   ```sql
   -- cctns_sim: expected keys
   SELECT fir_id || ':' || record_version AS k FROM cctns_outbox.fir_change WHERE change_seq > :start_seq;
   ```
   - `expected \ distinct(topic keys) = ∅` (missing 0); `distinct(topic keys) \ expected = ∅` (no stray events, so rolled-back fir_ids absent).
   - `SELECT event_key, count(*) FROM kavach.consumed_event GROUP BY 1 HAVING count(*) > 1` → 0 rows (PK).
   - every expected key in `kavach.consumed_event`.
   - no topic event has `fir_reg_num = ANY(:rolled_back_reg_nums)` (from the `ROLLED_BACK` lines) and `SELECT count(*) FROM cctns.t_fir_registration WHERE fir_reg_num = ANY(:rolled_back_reg_nums)` = 0 (simulator DB).
   - Topic duplicates are allowed and reported (`duplicates_before_dedup`), not asserted.

### P-1 Event lag (TS-FR009-INT-03, `event-lag.test.ts`)
Worker running with `CCTNS_POLL_INTERVAL_MS=5000` (default). Run `npx tsx apps/cctns-simulator/scripts/inject.ts --count 500 --per-minute 50 --update-ratio 0 --rollback-ratio 0 --seed 11` (500 FIRs over 10 minutes). For each: `lag = fir_event.enriched_at − cctns_outbox.fir_change.changed_at` (join on fir_id + record_version across the two DBs in the test). Assert `max(lag) ≤ 60 s` and `p95 ≤ 30 s`; write the distribution to `docs/reviews/` only when run manually with `--reporter=json` (CI asserts only).

## SQL invariant queries (must return 0 / pass after every integration test)

```sql
-- 1. every stored event has its consumed key (kavach)
SELECT count(*) FROM analytics.fir_event e
 WHERE NOT EXISTS (SELECT 1 FROM kavach.consumed_event c
                    WHERE split_part(c.event_key, ':', 1)::bigint = e.fir_id);                       -- expected 0
-- 2. geo consistency
SELECT count(*) FROM analytics.fir_event
 WHERE (geo_precision = 'NONE') <> (geom IS NULL);                                                     -- expected 0
-- 3. node path resolves to the station mapping
SELECT count(*) FROM analytics.fir_event e
  LEFT JOIN kavach.station_scope s ON s.ps_cd = e.ps_cd
 WHERE s.ps_cd IS NULL OR s.node_path <> e.node_path;                                                   -- expected 0 (no hierarchy reload in tests)
-- 4. points inside the AP bounding box
SELECT count(*) FROM analytics.fir_event
 WHERE geom IS NOT NULL AND NOT (ST_Y(geom) BETWEEN 12.5 AND 19.5 AND ST_X(geom) BETWEEN 76.5 AND 85.0);  -- expected 0
-- 5. cursor is numeric and not ahead of the simulator (cross-DB, test computes max_seq)
SELECT count(*) FROM kavach.connector_cursor
 WHERE connector = 'cctns' AND (cursor_value !~ '^[0-9]+$' OR cursor_value::bigint > :max_seq);         -- expected 0
-- 6. consumed keys are well-formed
SELECT count(*) FROM kavach.consumed_event WHERE event_key !~ '^[0-9]+:[0-9]+$' OR topic <> 'cctns.fir.v1';  -- expected 0
-- 7. no resolved connector dead letter left behind
SELECT count(*) FROM connector_dead_letter d, kavach.connector_cursor c
 WHERE c.connector = 'cctns' AND d.connector_name = 'cctns'
   AND d.external_id ~ '^[0-9]+$' AND d.external_id::bigint <= c.cursor_value::bigint;                 -- expected 0
-- 8. station_scope rows sit inside their district
SELECT count(*) FROM kavach.station_scope WHERE NOT (node_path <@ district_path);                      -- expected 0
```

## UI test scenarios
None (FR-009 has no UI; the map and data-quality panel are FR-011).

## Coverage checklist
- [x] Happy path (TC-009-14, 29)
- [x] Every error code used: `KAFKA_UNAVAILABLE` (15, 41), `EVENT_ENRICHMENT_FAILED` (33, 36), `CONNECTOR_DEAD_LETTERED` (17), `GEO_UNRESOLVED` (26), `CCTNS_TOKEN_INVALID` (7), `CCTNS_AUTH_REQUIRED` (7 variant), `CCTNS_SCOPE_INSUFFICIENT` / `CCTNS_CURSOR_INVALID` / `RATE_LIMITED` / `INTERNAL_ERROR` / `CCTNS_UNAVAILABLE` (8), `CCTNS_NOT_FOUND` (35), `VALIDATION_ERROR` (34), `invalid_client` / `invalid_scope` (9)
- [x] Auth: OAuth2 client credentials, token refresh (5–7); no user-facing endpoint besides health
- [x] Validation: event schema (10–12), DLQ schema (34)
- [x] State transitions valid: T-CC-01..10 (14–17, 20, 22), T-EV-01..08 (29–38)
- [x] Forbidden transitions: cursor decrease (20), concurrent pollers (22), offset before DB commit (40), same key stored twice (31)
- [x] External failure: simulator outage (16, 17, 37), Kafka down (41)
- [x] Concurrency: duplicate keys across partitions (31), two workers (22, 45), late commit (49)
- [x] AC-009-5 resilience (51), NFR-2 (52)
- [x] SQL invariants defined
