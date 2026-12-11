# entity-registry-api

Person & Entity Registry (ADR-006 Phase 5, decision D-P5-3; catalogue service `entity-registry`, deployable
`core-records`).

- Consumes `entity.observed.v1` (consumer id `entity-registry`): Kafka runner in process with `EVENT_TRANSPORT=kafka`,
  push route `POST /internal/pubsub/entity.observed.v1` (Google OIDC) with `EVENT_TRANSPORT=pubsub`.
- One entity per source record. Matching only **proposes** candidates (OD-1): strong (shared phone / national id / handle
  fingerprint, score 0.9) or weak (same name key, age bands at most 5 apart, score 0.5). Only an officer's accept merges;
  every merge is reversible.
- Publishes `entity.resolved.v1`, `entity.linked.v1` and `audit.event.v1` through `entity_registry.event_outbox`.
- Never receives, stores, logs or returns a raw identifier, name or age (OD-2): fingerprints are compared, never computed.

API (platform access token, audience `entity-registry`; role `viewer` reads, role `reviewer` decides):

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/candidates?status=open\|accepted\|rejected&basis=strong\|weak\|all&limit=1..200` | visible only when both sides are |
| POST | `/api/v1/candidates/:id/accept` | `{reason}` 3..500 chars; 409 `CANDIDATE_NOT_OPEN` |
| POST | `/api/v1/candidates/:id/reject` | `{reason}`; 409 when not open |
| POST | `/api/v1/merges/:id/revert` | `{reason}`; 409 `MERGE_ALREADY_REVERTED` |
| GET | `/api/v1/entities/:id` | visible members only |
| GET | `/api/v1/entities/by-source/:service/:recordId` | a merged entity resolves to its survivor |

Env: `PORT`, `NODE_ENV`, `DATABASE_SSL`, `ENTITY_DATABASE_URL` (`ENTITY_MIGRATOR_DATABASE_URL` for migrations, optional),
`EVENT_TRANSPORT`, `KAFKA_BROKERS` / `PUBSUB_PROJECT_ID`, `OUTBOX_RELAY_INTERVAL_MS`, `PLATFORM_TOKEN_PUBLIC_KEYS` or
`PLATFORM_TOKEN_JWKS_URL`, `ALLOWED_ORIGINS`, `INTERNAL_OIDC_AUDIENCE`, `INTERNAL_OIDC_ALLOWED_EMAILS`.

Tests: `bash docs/spec/pipeline-adr006-p5/checks/testdb.sh entity-registry` (throwaway Postgres + Kafka).
