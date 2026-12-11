# read-side-api

Read side (ADR-006 Phase 5, decision D-P5-4; catalogue services `read-models` and `search`, deployable `read-side`).
Replaces platform-api's fixture Case360 (`platform.case360.v1`, removed in P5-04) with read models built purely from
events.

- Consumes (consumer id `read-models`, idempotent per topic by `event_key`, then version-gated):
  `cctns.fir.v1` (cases, highest `record_version` wins), `forensic.finding.v1` (findings on `fir:<fir_id>`),
  `entity.observed.v1` (source ref, status and case context only — never fingerprints), `entity.resolved.v1` (entity
  membership, highest `entity_version` wins, merged entities lose their members) and `entity.linked.v1` (open
  candidates). Kafka runner in process with `EVENT_TRANSPORT=kafka`; push routes `POST /internal/pubsub/<topic>`
  (Google OIDC) with `EVENT_TRANSPORT=pubsub`.
- Scope: envelope nodes `ps:<cd>` become the station path from `apps/cctns-simulator/data/ap-hierarchy.json`, ltree
  paths are kept, anything else is `ap`. Every query filters in SQL with the token's scope nodes.
- Every Case360 read (producer `read-models`) and every search (producer `search`) emits `audit.event.v1` through
  `read_side.event_outbox`; the actor is the reading officer.

API (platform access token, audience `read-models`, any role reads):

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/case360/:caseId` | `caseId` = `fir:<fir_id>`; `platform.case360.v2`; 404 `CASE_NOT_FOUND` when absent or out of scope |
| GET | `/api/v1/search?q=1..100&kind=fir\|finding\|entity&limit=1..50` | `{results:[{kind,id,title,case_id?,entity_id?,score}]}`; anything else 400 |

Env: `PORT`, `NODE_ENV`, `DATABASE_SSL`, `READSIDE_DATABASE_URL` (`READSIDE_MIGRATOR_DATABASE_URL` for migrations,
optional), `EVENT_TRANSPORT`, `KAFKA_BROKERS` / `PUBSUB_PROJECT_ID`, `OUTBOX_RELAY_INTERVAL_MS`,
`PLATFORM_TOKEN_PUBLIC_KEYS` or `PLATFORM_TOKEN_JWKS_URL`, `PLATFORM_LOGIN_URL`, `ALLOWED_ORIGINS`,
`INTERNAL_OIDC_AUDIENCE`, `INTERNAL_OIDC_ALLOWED_EMAILS`.

Tests: `bash docs/spec/pipeline-adr006-p5/checks/testdb.sh read-side` (throwaway Postgres + Kafka).
