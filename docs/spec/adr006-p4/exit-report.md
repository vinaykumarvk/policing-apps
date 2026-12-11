# ADR-006 Phase 4 (event backbone) — exit report

Phase: P4-06 of `docs/spec/adr006-p4/phased-plan.yaml`. Date: 2026-12-11. Branch `adr006-p4-run`
(base tag `adr006-p4-base` = `1e2f741`; P4-01 `c7a4542`, P4-02 `050e4c6`, P4-03 `46cd9b5`, P4-04 `a2b0487`,
P4-05 `c808cf7`, P4-06 this commit; operator oracle amendments `92472c9` and `f7d630e` (B-P4-06-2)).
Verdict: **Done in code and on the local one-URL stack.** CCTNS ingestion has one owner (case-fir), every producer
writes the platform envelope through its own transactional outbox, `dopams-sync.ts` no longer calls dopams over HTTP
(`forensic.finding.v1` instead), and the only service-to-service HTTP writes left are the registered kavach
delegated commands. The production rollout is the human-run `deploy-runbook.md`, which has **not** been run.

ADR exit criterion (`docs/adr/006-unified-police-platform-microservices.md`, row 4): "No service-to-service HTTP
writes remain other than registered delegated commands (D5 amendment 2026-12-11)".

## 1. What changed, per phase, with evidence

All oracles: `docs/spec/pipeline-adr006-p4/checks/p4-0N.sh`. "GREEN in the aggregate" = the line
`ok aggregate: p4-0N still GREEN` (or `GREEN on retry`) in the final P4-06 run (section 2), in which every earlier
oracle was re-run in full.

| Phase | Decision | What changed | Evidence |
|---|---|---|---|
| **P4-01** Event chassis | D-P4-1 | `packages/api-core/src/events/**`: `buildEnvelope` / `validatePlatformEvent` (catalogue validator, `EVENT_CONTRACT_INVALID`), `outboxDdl`, `enqueueEvent`, `createOutboxRelay` (FOR UPDATE SKIP LOCKED, per-key hold on failure), `kafkaTransport` / `pubsubTransport` / `memoryTransport` / `transportFromEnv`, `createEventConsumer` (idempotent by `event_key`, `<topic>.dlq`), `runKafkaConsumer`, `registerPubSubPush` (Google OIDC). Kafka and Pub/Sub emulator round trips in the api-core suite. | `c7a4542`; `p4-01.sh` (`_events_probe.mjs chassis`) GREEN in the aggregate |
| **P4-02** Case / FIR owns CCTNS ingestion | D-P4-2 | New `apps/case-fir-api` (database `case_fir`, `Dockerfile.case-fir-api`): cursor poller → `case_fir.event_outbox` → `cctns.fir.v1` on the platform envelope, cursor advanced in the same transaction; `POST /internal/cctns/poll` and `/internal/outbox/sweep` OIDC-guarded (`apps/case-fir-api/src/app.ts:57-61`). kavach no longer polls: worker = `createEventConsumer` (`kavach-fir`) on Kafka; api mode mounts `POST /internal/pubsub/cctns.fir.v1` with `EVENT_TRANSPORT=pubsub` (`apps/kavach-api/src/worker.ts:143-170`). Migration 017 copies `kavach.consumed_event` keys into `kavach.event_consumed` (R-P4-1). Tests moved with the poller; three deleted with the removed behaviour (listed in the `050e4c6` message). | `050e4c6`; `p4-02.sh` (image build, `_events_probe.mjs fir`) GREEN in the aggregate |
| **P4-03** `forensic.finding.v1` replaces **dopams-sync** | D-P4-3 | forensic migration 053 (outbox); a finding entering CONFIRMED / REVIEWED enqueues `forensic.finding.v1` on the transition's own client; `apps/forensic-api/src/services/dopams-sync.ts` lost `postToDopams` and every `DOPAMS_API_URL` read — a sync re-enqueues idempotently and records `dopams_sync_event` (QUEUED → SENT). dopams migrations 072 (outbox) and 073 `forensic_finding_link`; consumer `dopams-forensic-finding` (Kafka in-process, Pub/Sub push `/internal/pubsub/forensic.finding.v1`); read route `GET /api/v1/cases/:id/forensic-findings`. | `46cd9b5`; `p4-03.sh` GREEN in the aggregate; on the stack: `stack: dopams consumed forensic.finding.v1 into forensic_finding_link` (section 2) |
| **P4-04** Outbox + `audit.event.v1` in every producer | D-P4-4 | dopams, forensic, social-media (075), kavach (018), platform-api / identity-postings (009), case-fir: one `audit.event.v1` per existing local audit row, in the same transaction; in-process relay (kick after commit, `OUTBOX_RELAY_INTERVAL_MS`, OIDC sweep route). Local audit tables and ADR-005 hash chains unchanged. CI gate `--enforce CF-EVENT-ENVELOPE,CF-AUDIT,CF-NO-CROSS-DB` over the six services (`.github/workflows/ci.yml:247`). | `a2b0487`; `p4-04.sh` GREEN in the aggregate; on the stack: `stack: audit.event.v1 from identity-postings` and no outbox backlog in six databases (section 2) |
| **P4-05** HTTP gate | D-P4-5 | `scripts/check-platform-catalogue.mjs`: every `*_URL` env read (process.env / env / destructuring / `optUrl` / `need`) must match an allowlist entry whose `used_by` names the file; stale `used_by` fails. | `c808cf7`; `p4-05.sh` GREEN in the aggregate; independent scan `_urlenv.mjs`: `every *_URL env read is registered with a matching used_by (11 names)`, `no service-to-service allowlist entry left` |
| **P4-06** Exit | D-P4-6, D-P4-7 | One-URL stack (`deploy/docker-compose/one-url.yml`) gains `kafka` (apache/kafka:3.8.1, KRaft, auto-create off, loopback listener printed as `KAFKA_BROKERS=127.0.0.1:<port>`), `cctns-simulator` (database `cctns_sim`, migrated and loaded with the 1 000-FIR train dataset at start, token secret and two OAuth clients generated per run in `one-url-up.sh`), `case-fir-api` (database `case_fir`, `one-url-db-init.sql`), `kavach-worker`; `EVENT_TRANSPORT=kafka` and 2 s relay / poll intervals on every producer; healthchecks on every new service. `deploy/docker-compose/one-url-fir-inject.sh <count>` runs the simulator's injector in its container and prints `COMMITTED <fir_id> <record_version>` lines. This report, `deploy-runbook.md`, the ADR row 4 note. | this commit; `p4-06.sh` (section 2) |

## 2. P4-06 oracle runs

| Run | Result | Cause / fix |
|---|---|---|
| 1–2 | RED (stack) | B-P4-06-1: the platform-api production image exited at start, because `fastify` (an api-core peer) was missing. Fixed in `9004f62`. Run 1 also started before the documents existed. |
| 3 | RED (journey) | 0/3 FIRs in `analytics.fir_event`: the one-URL `kavach-worker` never loaded `kavach.station_scope`, so every FIR was dead-lettered as `STATION_NOT_MAPPED`. Fixed: the worker command runs `load-station-scope.js` first (`deploy/docker-compose/one-url.yml`). The oracle finding was refused by dopams (B-P4-06-2, below). |
| 4 | RED (journey, B-P4-06-2 only) | FIRs 3/3. The oracle's own `forensic.finding.v1` envelope used `actor.sub "oracle"`, which is not a catalogue serviceId, so dopams dead-lettered it. This was escalated, and the operator fixed the probe in `f7d630e`. |
| 5 (final) | **GREEN**, exit 0 | No P4-06 change after the amendment. |

The event journey section of the final run (`bash docs/spec/pipeline-adr006-p4/checks/p4-06.sh`, 2026-12-11).
Before it, the static, URL-env, stack-up, P2/P3 journey and Playwright lines are all `ok`:

```
  ok   Playwright one-URL journey green
  ok   FIR inject hook committed changes (3)
  ok   stack: cctns.fir.v1 envelope for FIR 1001 from case-fir
  ok   stack: cctns.fir.v1 envelope for FIR 1002 from case-fir
  ok   stack: cctns.fir.v1 envelope for FIR 1003 from case-fir
  ok   stack: kavach worker applied every injected FIR to analytics.fir_event (3/3)
  ok   stack: kavach no longer advances its own CCTNS cursor
  ok   stack: forensic has an event_outbox (public)
  ok   oracle finding envelope is catalogue-valid
  ok   stack: forensic relay published the finding to Kafka
  ok   stack: dopams consumed forensic.finding.v1 into forensic_finding_link
  ok   stack: every audit.event.v1 message is a catalogue-valid envelope (2)
  ok   stack: audit.event.v1 from identity-postings (producers seen: identity-postings,social-media)
  ok   stack: platform outbox has no backlog older than 60 s
  ok   stack: dopams outbox has no backlog older than 60 s
  ok   stack: forensic outbox has no backlog older than 60 s
  ok   stack: social_media outbox has no backlog older than 60 s
  ok   stack: kavach outbox has no backlog older than 60 s
  ok   stack: case_fir outbox has no backlog older than 60 s
  ok   stack logs checked for database URLs
  ok   down script removed the stack
  ok   aggregate: p4-01 still GREEN
  ok   aggregate: p4-02 still GREEN
  ok   aggregate: p4-03 still GREEN
  ok   aggregate: p4-04 still GREEN
  ok   aggregate: p4-05 still GREEN
== GREEN — P4-06 exit-criteria met ==
```

Every earlier oracle went GREEN on the first try in the aggregate. No `GREEN on retry` was needed.

## 3. The delegated-command exception

ADR D5 amendment 2026-12-11 (catalogue amendment 1.3.0, `http-allowlist.json` `current_phase: 4`): the only
service-to-service HTTP writes allowed are **delegated commands** — a user's own command executed one hop on that
user's behalf. Three entries remain, all from kavach's FR-012 federated sign-off
(`apps/kavach-api/src/signoff/federation.ts`): `DOPAMS_API_URL`, `FORENSIC_API_URL`, `SOCIAL_MEDIA_API_URL`, each
`used_by apps/kavach-api/src/config.ts`, kind `delegated-command`, with the guard "delegation token exchanged at
platform-api per officer and audience, one hop, 4000 ms timeout, no retry of a POST, audited by both apps". The
oracle's independent scan prints `delegated-command entries carry a guard (DOPAMS_API_URL,FORENSIC_API_URL,SOCIAL_MEDIA_API_URL)`
and `no service-to-service allowlist entry left`. The former forensic → dopams service-to-service exemption expired
with phase 4 and its code path is gone (P4-03). No new HTTP write was added in Phase 4 (G-P4-007).

## 4. Conformance status

`node scripts/check-platform-conformance.mjs --enforce CF-EVENT-ENVELOPE,CF-AUDIT,CF-NO-CROSS-DB --services dopams,forensic,social-media,kavach,identity-postings,case-fir`
(the CI step, `ci.yml:247`), run 2026-12-11 in this session: `ENFORCE OK`.

Report mode (`node scripts/check-platform-conformance.mjs`, same session):

| Service | CF-TOKEN | CF-NO-LOCAL-LOGIN | CF-SCOPE | CF-HEALTH | CF-TRACE | CF-EVENT-ENVELOPE | CF-AUDIT | CF-NO-CROSS-DB |
|---|---|---|---|---|---|---|---|---|
| case-fir | fail | unknown | fail | pass | fail | pass | pass | pass |
| dopams | pass | pass | fail | pass | fail | pass | pass | pass |
| forensic | pass | pass | fail | pass | fail | pass | pass | pass |
| identity-postings | pass | n/a | pass | pass | fail | pass | pass | unknown |
| kavach | pass | pass | pass | pass | fail | pass | pass | pass |
| social-media | pass | pass | fail | pass | fail | pass | pass | pass |

- **CF-EVENT-ENVELOPE, CF-AUDIT, CF-NO-CROSS-DB** (hard gate phase 4): pass for all six producers and enforced in CI.
  identity-postings CF-NO-CROSS-DB is `unknown` (no positive evidence rule for platform-api's single `DATABASE_URL`);
  the enforce step accepts it, as at base.
- **CF-SCOPE gap:** hard gate phase 1 but never enforced — dopams, forensic, social-media (and case-fir) do not import an
  `@policing-platform/authz` scope helper ("scope is enforced (if at all) by app-local code"). Out of scope here (D-P4-7);
  unchanged since the Phase 0 baseline (`phased-plan.yaml` `conformance_gaps_at_base`).
- **CF-TOKEN for case-fir** fails because case-fir has no user API at all (out of scope, D-P4-7). **CF-TRACE** is
  phase 7.

## 5. Out of scope (D-P4-7)

- **Audit Ledger**, Notifications, Documents/OCR and Evidence services: catalogue `introduced_in_phase 4` but not in ADR
  row 4. `audit.event.v1` is produced by all six producers and retained on the topic for the Pub/Sub maximum
  (runbook §1.1: 31 days) for the ledger; the local audit tables stay the system of record.
- Consumers of `alert.raised.v1` / `social.post.flagged.v1`.
- CF-TOKEN for case-fir (no user API); CF-SCOPE (section 4).
- Dropping `kavach.consumed_event` and forensic `dopams_sync_event` (cleanup, section 6).
- Any cloud resource: nothing was created, deployed or connected to (G-P4-003); the runbook is for an operator.

## 6. Cleanup left

| Item | Why it stays now | When it can go |
|---|---|---|
| `kavach.consumed_event` | its keys were copied into `kavach.event_consumed` by migration 017 (R-P4-1); a pre-P4 kavach rollback target still reads it | after production has run the Phase 4 kavach image past the rollback window: a new migration drops it |
| forensic `dopams_sync_event` | the sync routes still record an OUTBOUND row whose status follows the outbox (P4-03); UI history reads it | when the sync UI reads the outbox / finding state instead |
| `kavach.connector_cursor` | read once by the runbook (§3.3) to seed `case_fir.connector_cursor`; kavach no longer advances it (stack check `kavach no longer advances its own CCTNS cursor`) | with the `consumed_event` drop |
| `DOPAMS_API_URL` on the forensic-api Cloud Run service | no code reads it after P4-03; removing it is an env change (`--remove-env-vars`) better done after the rollback window | cleanup release (runbook §11) |

## 7. Residual risks

Plan risks (`phased-plan.yaml` `risks`) and where each one stands:

| Risk | Mitigation in code | Proven | Still open |
|---|---|---|---|
| R-P4-1 double-applied FIRs after the move | consumer idempotent by `event_key`; kavach migration 017 copies `consumed_event` keys; runbook §3.3 seeds the case-fir cursor from `kavach.connector_cursor` | P4-02 oracle (`_events_probe.mjs fir`); stack: every injected FIR applied exactly once, kavach cursor untouched | the production cursor copy is a manual step (§3.3) and has not been run |
| R-P4-2 relay starved on Cloud Run (CPU throttled) | kick-after-commit inside the request; `POST /internal/outbox/sweep` per producer from Cloud Scheduler; intervals 0 on Cloud Run | stack: no outbox backlog older than 60 s in six databases (with 2 s intervals, not the Cloud Run setting) | Cloud Run behaviour is unproven until the runbook runs; runbook §10.2 is the backlog check |
| R-P4-3 Pub/Sub ordering and duplicates | ordering key = catalogue key; consumers idempotent by `event_key`; `<topic>.dlq` with 5 attempts | P4-01 Pub/Sub emulator round trip | real push delivery, ordering and dead-lettering only after runbook §6 |
| R-P4-4 audit volume through the outbox | one `audit.event.v1` per existing audit row, no new audit points | P4-04 oracle | production volume unmeasured |
| R-P4-5 internet-reachable push endpoints | Google OIDC check of the push service account and audience, 401 otherwise | P4-01 unit tests; runbook probes expect 401 without a token | — |
| R-P4-6 broker suites slow/flaky | oracle-provided brokers, one retry printed | section 2 records every retry | — |

New in P4-06:

- **Pub/Sub retention below the catalogue classes.** `events.json` `retention_classes` give audit 90 d and replay
  365 d (Kafka days); a Pub/Sub topic holds at most 31 d, so the runbook sets 31 d on all three topics. Until a Kafka
  backbone or the Audit Ledger exists, a replay older than 31 days needs the producer's outbox (the relay marks rows `published_at`, it never deletes them:
  `packages/api-core/src/events/outbox.ts:152`) or the
  local audit tables.
- **Local stack ≠ production transport.** The one-URL stack proves the journey on Kafka; production runs Pub/Sub push.
  The two share the chassis and the consumer code (`createEventConsumer`), but the push path has been exercised only
  against the emulator.
