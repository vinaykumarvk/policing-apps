# ADR-006: Unified Police Platform on Capability-Based Microservices

**Status**: Accepted  
**Date**: 2026-12-07  
**Deciders**: Operator standing instruction of 2026-12-07 ("keep all gates automatic without manual approval"); acceptance recorded automatically by the Phase 0 pipeline gate P0-06 ([decision record](../spec/adr006-p0/decision-record.md))

## Context

The policing estate is a set of separately built applications that officers open one by one:

| Application | Where it lives | Backend | Data |
|---|---|---|---|
| DOPAMS | `apps/dopams-api`, `apps/dopams-ui` | Fastify + pg | own Postgres (`dopams`) |
| Social Media | `apps/social-media-api`, `apps/social-media-ui` | Fastify + pg | own Postgres (`social_media`) |
| Forensic | `apps/forensic-api`, `apps/forensic-ui` | Fastify + pg | own Postgres (`forensic`) |
| AP KAVACH | `apps/kavach-api`, `apps/kavach-ui` | Fastify + pg + Kafka | own Postgres (`deploy/kavach-db`) |
| IQW | separate repo (`compliant-parser`, Python FastAPI); `domains/iqw-api` is only an auth adapter | FastAPI | own |
| Knowledge Hub / Case History | separate repo (`Generic-RAG-app`, deployed as `police-cases-kb`); `domains/knowledge` is a stub | Python | own |
| Platform shell | `apps/platform-api`, `apps/platform-web` | Node | identity, postings, registry |

What already points toward a single platform:

- **Separate deployables and separate databases.** Each domain has its own Dockerfile and its own Postgres.
- **Central token issuer.** `platform-api` signs EdDSA launch tokens (60 s) and delegation tokens (15 min). Services verify them against the platform JWKS (`packages/authz/src/delegation.ts`). There is no HMAC fallback.
- **App registry with launch gates.** `apps/platform-api/src/app-registry.ts` lists every domain with a `/domains/<app>` launch URL, a claim gate and an entitlement request.
- **Python services already follow the token contract.** `domains/iqw-api/src/middleware/platform_auth.py` verifies the same platform tokens.
- **A tested event pattern.** KAVACH consumes `cctns.fir.v1` from Kafka with at-least-once delivery, an idempotent `consumed_event` store and a DLQ (`apps/kavach-api/src/events/fir-consumer.ts`).

What keeps the estate from being one application:

1. **One login per app.** KAVACH runs its own sessions (`apps/kavach-api/src/auth/session.ts`), and DOPAMS, Social Media and Forensic each keep an `auth.ts`. An officer signs in again in every app, and jurisdiction scope is enforced differently in each.
2. **One UI per app.** `platform-web` launches the other apps; it does not host them. Navigation, search, alerts and design differ between apps.
3. **Point-to-point coupling.** Forensic pushes findings to DOPAMS by HTTP (`apps/forensic-api/src/services/dopams-sync.ts`, `DOPAMS_API_URL`). Kafka is used only inside KAVACH.
4. **Duplicated core data.** Accused persons, phone numbers, FIRs and evidence are modelled separately in each app. No shared identifier links "the same person" across DOPAMS, KAVACH, Social Media and Forensic.
5. **Copied service plumbing.** `logger.ts`, `redact.ts` and `auth.ts` are byte-identical across dopams-api, social-media-api and forensic-api. `migrate-runner.ts` and `ai-signoff-registry.ts` exist in all three as *diverged* copies, so fixes are already drifting apart.
6. **No live cross-app view.** Case360 (`apps/platform-api/src/services/case-projection.ts`) reads `fixtures/platform/cases.json`, not the domain services.
7. **Shared domain libraries.** `packages/case-core` and `packages/evidence-core` hold domain models compiled into several apps. A shared domain model as a library couples release cycles without giving anyone ownership of the data.

## Decision

The policing apps become **one police application**: one shell, one sign-in, one gateway and one event backbone. Behind it sit microservices cut by **capability**, not by the app they came from. Each service owns its own data.

### D1. Experience: one shell, domain micro-frontends

- `platform-web` is the only entry point: one URL, one sign-in, one navigation, one search box, one notification tray.
- Domain UIs mount inside it under `/dopams`, `/kavach`, `/social`, `/forensic`, `/iqw` and `/knowledge`. Start with route-mounted bundles served behind the gateway, then move to Vite Module Federation remotes once more than one UI ships independently.
- All UIs share `packages/shared` for design tokens, i18n and components. Domain UIs do not implement login, navigation chrome or session handling.

### D2. Edge: one API gateway

- All traffic enters through `/api/{domain}/*` on a single host.
- The gateway terminates TLS, checks the platform token, applies rate limits and issues a correlation id. That id is propagated to every service and every event, and is recorded in the audit ledger.
- The gateway holds no business logic. The claims-issuer gateway in `apps/platform-api/src/auth/gateway.ts` is the starting point.

### D3. Identity and access: platform-api is the only issuer

- `platform-api` (Identity & Postings) is the only place a user authenticates: password, TOTP, step-up, postings, hierarchy, delegation.
- Every service, in any language, **only verifies** platform tokens against the published JWKS. Per-app login, session and user tables are removed.
- Jurisdiction scope (posting, hierarchy node) is carried in the token. Each service enforces it on every query (`packages/authz` scope helpers in Node, an equivalent middleware in Python).
- Service-to-service calls use delegation tokens that act on behalf of the user. Background workers use dedicated service identities.

### D4. Service boundaries by capability

| Tier | Service | Owns | Origin |
|---|---|---|---|
| Platform | Identity & Postings | users, roles, postings, hierarchy, delegation keys | `platform-api` (exists) |
| Platform | Audit Ledger | tamper-evident chain (ADR-005), cross-service audit queries | `packages/audit-ledger` → service |
| Platform | AI Gateway | model routing, redaction, AI sign-off, cost and usage | `ai-signoff`, `nl-assistant`, per-app registries → service |
| Platform | Notifications | SMS, email, in-app, escalation | new, from per-app senders |
| Platform | Documents & OCR | file storage, OCR, extraction | new, from per-app parsers |
| Core | Case / FIR | the single CCTNS ingestion point; publishes `cctns.fir.v1` | KAVACH connector + `case-core` → service |
| Core | Person & Entity Registry | canonical person, phone, vehicle and account ids; entity resolution and links | new; the main cross-app value |
| Core | Evidence | evidence items, chain of custody, hashes | `evidence-core` → service |
| Core | Search | cross-domain index built from events, scoped by token | new |
| Domain | DOPAMS | narcotics intelligence workflows | `dopams-api` |
| Domain | Social Media Monitoring | connectors, posts, takedown workflow | `social-media-api` |
| Domain | Forensic | analysis jobs, findings | `forensic-api` |
| Domain | KAVACH | KAVACH alerts, analytics, dashboards | `kavach-api` (minus FIR ingestion) |
| Domain | IQW | query parsing / compliance (Python) | `compliant-parser` repo |
| Domain | Knowledge Hub / Case History | RAG over case documents (Python) | `Generic-RAG-app` repo |
| Read | Case360 and dashboards | read models only, rebuilt from events | `platform-api` case projection |

Rule of thumb: aim for about 8 to 12 deployable units. Services are not split below the level of a capability that one team owns. The Phase 0 service catalogue groups the 16 entries above into 11 deployable units.

### D5. Communication: events by default, synchronous calls for queries

- **Kafka is the platform backbone**, extending the KAVACH pattern: at-least-once delivery, an idempotent consumer table, a DLQ for each topic, and offsets committed after the DB transaction.
- **Transactional outbox** for every producer. The domain write and the outbox row commit together, and a relay publishes them. No service publishes from inside a request without the outbox.
- **Versioned event contracts** live in one package (`packages/api-integrations`, which already exports `FIR_TOPIC` and `validateFirEvent`) with a schema registry. A breaking change gets a new `.vN` topic.
- **Synchronous HTTP only for reads** that need a fresh answer (for example, "resolve this entity id"). Synchronous calls never chain more than one hop, and always carry a timeout and a fallback.
- **Delegated user commands** (amendment 2026-12-11, Phase 4): the one allowed synchronous write between services is a user's own command executed one hop on the user's behalf with an on-behalf-of token, a timeout, no retry of the write, and audit in both services — today only the KAVACH federated AI sign-off (FR-012). Each such call is registered in `http-allowlist.json` as kind `delegated-command`.
- **Transport** (amendment 2026-12-11, Phase 4): the outbox relay and the consumer base sit behind one transport interface. Cloud deployments use **Google Pub/Sub** (one Pub/Sub topic per catalogue topic plus `<topic>.dlq`, push subscriptions to the consuming service); local, CI and on-prem deployments use **Kafka**. The event envelope, keys and idempotency rules are identical on both; ordering per key uses Pub/Sub ordering keys.
- Initial event catalogue:

| Topic | Producer | Typical consumers |
|---|---|---|
| `cctns.fir.v1` | Case / FIR | KAVACH, DOPAMS, Entity Registry, Search, Case360 |
| `entity.resolved.v1` / `entity.linked.v1` | Entity Registry | all domains, Search, Case360 |
| `evidence.registered.v1` / `evidence.custody.v1` | Evidence | Forensic, DOPAMS, Audit |
| `forensic.finding.v1` | Forensic | DOPAMS (replaces `dopams-sync.ts`), Entity Registry |
| `social.post.flagged.v1` | Social Media | DOPAMS, KAVACH, Entity Registry |
| `alert.raised.v1` | any domain | Notifications, Case360 |
| `audit.event.v1` | every service | Audit Ledger |

### D6. Data ownership

- Each service owns its own database or schema, with its own credentials. **No service reads another service's tables**, and this is enforced by DB roles (`deploy/db-roles`).
- Cross-app views (Case360, person 360, district dashboards) are **read models built from events** (CQRS), not joins across databases. Case360 moves off fixtures as part of this.
- Every event carries the correlation id, the acting principal and the jurisdiction scope, so audit and access stay intact downstream.

### D7. Service chassis

- `packages/api-core` becomes the Node service chassis: logger, redaction, auth middleware (token verify and scope), migrate runner, health and readiness endpoints, OpenTelemetry, outbox relay, Kafka consumer base, and the AI sign-off client.
- Removing the copies of `logger.ts`, `redact.ts`, `auth.ts`, `migrate-runner.ts` and `ai-signoff-registry.ts` from the domain APIs is part of this ADR.
- Python services do not share code. They conform to the same **contract**: JWKS token verification, W3C trace headers, the event envelope and the health endpoints.

### D8. Repositories

The monorepo is not a requirement. IQW and Knowledge may stay in their own repositories. Membership of the platform is defined by the contracts above (token, event envelope, health, telemetry), which are verified by contract tests in CI.

## Migration (strangler, no big-bang)

| Phase | Scope | Exit criterion |
|---|---|---|
| 0 | Accept this ADR; freeze the service catalogue and the event catalogue | ADR status Accepted; catalogue checked into `packages/api-integrations` |
| 1 | **Single sign-on.** Every domain accepts only platform tokens; local login and session code is removed | No `/login` route outside `platform-api`; per-app session tables dropped. *Status: Done (in-repo domains), 2026-12-09, see [exit report](../spec/adr006-p1/exit-report.md).* |
| 2 | **One URL.** Gateway in front; domain UIs mounted inside `platform-web` | An officer reaches every domain without a second sign-in or a second host. *Status: Done (in-repo domains), 2026-12-10, see [exit report](../spec/adr006-p2/exit-report.md).* |
| 3 | **Chassis.** Duplicated plumbing moves into `api-core` | Zero copies of the five files listed in D7 in `apps/*-api/src`. *Status: Done, 2026-12-10; live in production 2026-12-11 (see [exit report](../spec/adr006-p3/exit-report.md) and the deploy record addendum 2026-12-10/11).* |
| 4 | **Event backbone.** Case/FIR service owns CCTNS ingestion; outbox in every producer; `dopams-sync.ts` replaced by `forensic.finding.v1` | No service-to-service HTTP writes remain other than registered delegated commands (D5 amendment 2026-12-11). *Status: Done, 2026-12-11; live in production 2026-12-11 on Google Pub/Sub (see [exit report](../spec/adr006-p4/exit-report.md) and the deploy record addendum 2026-12-11).* |
| 5 | **Entity Registry and Case360 read model** | Case360 served from events; one person id resolvable across ≥ 3 domains. *Status: Done in code and on the local one-URL stack, 2026-12-11 (CCTNS accused, DOPAMS subjects and social-media actors; every merge officer-reviewed and reversible); live in production 2026-12-11 (see [exit report](../spec/adr006-p5/exit-report.md) and the deploy record addendum 2026-12-11).* |
| 6 | **IQW and Knowledge join** under the same contracts | Contract tests green in both external repos. *Note (phase 1): IQW and Knowledge adopt the platform access-token contract (`at+jwt`, audiences `iqw` / `knowledge`) here.* *Status: Done, 2026-12-13; live in production 2026-12-13. The vendored conformance kit passed against both apps (all 8 CF) and the exit check is green: one platform sign-in opens both apps, station scope holds, and both publish `audit.event.v1`. IQW is served at `/iqw/` and Knowledge at `/knowledge/` behind the one URL; both old hosts answer 301. Knowledge moved to its own database (`police_knowledge`). See the [exit report](../spec/adr006-p6/exit-report.md) and the deploy record addenda 2026-12-13.* |
| 7 | **Operations.** Per-service CI/CD, end-to-end tracing across gateway and events, mTLS between services, the same manifests for Cloud Run now and on-prem Kubernetes later | One trace follows a request from the shell to a Kafka consumer. *Status: Done in code, on the local one-URL stack and on a local kind cluster (Knative + Istio STRICT mTLS), 2026-12-14: one trace runs platform-shell → platform-web → dopams-api (outbox insert, PRODUCER `entity.observed.v1`) → entity-registry-api CONSUMER with one correlation id. Stage 1 (code, tracing, collector → Cloud Trace) live in production 2026-12-23; stage 2 (caller auth, internal ingress, VPC egress, GitHub Workload Identity and the `production` environment) is not, see the runbook. See the [exit report](../spec/adr006-p7/exit-report.md).* |

Phases 1, 2 and 4 provide most of the value. A phase can ship while later phases are still open.

## Options Considered

### 1. Keep the federation of apps behind a launcher (rejected)
This is the current state. It is cheap, but officers keep several logins and UIs, data stays siloed, and point-to-point integrations grow quadratically as apps are added.

### 2. Merge everything into one monolith (rejected)
One codebase and one database give a single UI and easy joins. But this reverses existing database separation, couples the release cycles of unrelated domains, cannot absorb the Python services, and makes a fault in one domain an outage for all of them.

### 3. Microservices along the existing app lines (rejected)
The least disruptive route, but each app keeps its own copy of persons, FIRs and evidence. The silos become services, and the cross-app linking that justifies the platform never happens.

### 4. Capability-based microservices behind one shell (chosen)
Shared capabilities (identity, case/FIR, entity, evidence, audit, AI) become owned services, and domain apps keep only their specific logic. This builds on what already exists: the token issuer, the registry, separate databases and the KAVACH event pattern.

### 4a. Allowed variant: modular monolith first
If the team is too small to run around ten deployables, the domain services may share **one deployment** at first, provided they keep separate databases and communicate only through events and APIs. Splitting them later is then a deployment change, not a contract change.

## Consequences

### Positive
- One sign-in, one UI and one search across all policing domains.
- One canonical person and case identity, which makes cross-app linking possible (for example, an accused in DOPAMS flagged on social media and named in a KAVACH FIR).
- Jurisdiction scope and audit are enforced the same way everywhere.
- A new domain joins by meeting the contracts, without bespoke integrations.
- A fault in one domain stays in that domain. Services scale independently, which matters for Social Media connectors and RAG workloads.

### Negative
- Kafka, the schema registry and the outbox relay become critical infrastructure, needing on-call and capacity planning, including on-prem.
- Read models are eventually consistent. Screens must show when data was last updated, and any flow that needs fresh data must make a synchronous read.
- Entity resolution is a hard problem in its own right. False merges carry legal weight, so merges need review, reversibility and audit.
- Distributed tracing and contract testing become mandatory, not optional.

### Risks and mitigations
| Risk | Mitigation |
|---|---|
| Too many services for the team | Variant 4a; the ceiling of about 12 units in D4 |
| Event schema drift | Schema registry, versioned topics, contract tests in CI |
| Scope leaks through events or read models | Scope travels on every event; read models filter by token scope; covered by security review |
| Migration stalls halfway | Each phase has a measurable exit criterion and delivers value on its own |

## Catalogues (Phase 0 output)

The decisions above are checked in as validated data and enforced in CI by `npm run check:platform-catalogue`. How the catalogues resolve the open points is recorded in the [Phase 0 decision record](../spec/adr006-p0/decision-record.md).

| Catalogue | Data | Schema |
|---|---|---|
| Services and deployable units (D4, D6) | [services.json](../../packages/api-integrations/src/platform-catalogue/services.json) | [services.schema.json](../../packages/api-integrations/src/platform-catalogue/schemas/services.schema.json) |
| Events and topics (D5) | [events.json](../../packages/api-integrations/src/platform-catalogue/events.json) | [events.schema.json](../../packages/api-integrations/src/platform-catalogue/schemas/events.schema.json), [platform.event-envelope.v1.json](../../packages/api-integrations/src/platform-catalogue/schemas/platform.event-envelope.v1.json) |
| Service conformance contract (D3, D7) | [conformance.json](../../packages/api-integrations/src/platform-catalogue/conformance.json) | [conformance.schema.json](../../packages/api-integrations/src/platform-catalogue/schemas/conformance.schema.json) |
| Allowlisted HTTP calls (D5) | [http-allowlist.json](../../packages/api-integrations/src/platform-catalogue/http-allowlist.json) | - |
| Catalogue version lock | [catalogue.lock.json](../../packages/api-integrations/src/platform-catalogue/catalogue.lock.json) | - |

Supporting evidence: [current-state inventory](../spec/adr006-p0/inventory.json), [conformance baseline](../spec/adr006-p0/conformance-baseline.json), [Phase 0 manifest](../spec/adr006-p0/manifest.json).

## Related
- ADR-003 JWT revocation strategy (applies to platform tokens)
- ADR-004 Provider abstraction with stubs (applies to Kafka, OCR and LLM adapters)
- ADR-005 Tamper-evident audit chain (becomes the Audit Ledger service)
