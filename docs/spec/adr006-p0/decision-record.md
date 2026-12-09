# ADR-006 Phase 0 decision record

Phase: P0-06 (ADR acceptance and decision record), plan `docs/spec/adr006-p0/phased-plan.yaml:218`.
Catalogue version: `1.0.0` (`packages/api-integrations/src/platform-catalogue/catalogue.lock.json:2`).

## 1. Decision

ADR-006 (`docs/adr/006-unified-police-platform-microservices.md`) moves from **Proposed** to **Accepted**.

- **Decided by:** the operator's standing instruction of 2026-12-07, "keep all gates automatic without manual approval" (`docs/spec/adr006-p0/phased-plan.yaml:21-22`, `gate_policy: auto-all`). No other approver signed off.
- **What the gate verifies:** the mechanics only: files exist, ADR links resolve, catalogue hashes match the lock, and P0-01..P0-05 still pass. It does not judge whether the decision is right (`docs/spec/adr006-p0/phased-plan.yaml:13-14`).
- **Evidence of done:** `bash docs/spec/pipeline-adr006-p0/checks/p0-06.sh` exits 0. That oracle also re-runs the P0-01..P0-05 oracles.
- **ADR edits made in this phase:**
  - the Status and Deciders lines;
  - one sentence in D4 stating the deployable-unit count;
  - a new section, "Catalogues (Phase 0 output)".

  No other decision text changed. The index row in `docs/adr/README.md:14` now shows Accepted.

## 2. Phase commits

| Phase | Commit | Output |
|---|---|---|
| P0-01 Current-state inventory | `1bdfb0c` | `scripts/adr006-inventory.mjs`, `docs/spec/adr006-p0/inventory.json` |
| P0-02 Service catalogue | `b89273e` | `packages/api-integrations/src/platform-catalogue/services.json` |
| P0-03 Event catalogue, envelope and topic schemas | `6bf07d2` | `.../platform-catalogue/events.json`, `schemas/platform.event-envelope.v1.json`, `schemas/topics/*.json` |
| P0-04 Conformance contract and baseline | `800a976` | `.../platform-catalogue/conformance.json`, `docs/spec/adr006-p0/conformance-baseline.json` |
| P0-05 Freeze guardrail in CI | `83dbe6b` | `.../platform-catalogue/http-allowlist.json`, `catalogue.lock.json`, `scripts/check-platform-catalogue.mjs`, `.github/workflows/ci.yml:230` |

Pipeline-harness commits that changed no catalogue content: `9281f4d`, `e98d2d2`, `624a7d8`.

## 3. Decisions taken in P0-02..P0-05

### P0-02: 15 services vs 8-12 deployable units (resolved: 11 units)

- **Two kinds of boundary.** `services.json` has 16 entries: 15 services plus the read tier. Each entry is a *contract* boundary. `deployable_unit` is a separate *deployment* boundary (`services.json:5`).
- **Why sharing a unit is safe.** Under ADR variant 4a, services in the same unit still keep separate databases or schemas. They talk only through events and APIs, so splitting a unit later changes deployment, not contracts.
- **Grouping rule** (`services.json:6`):
  - each existing domain backend stays its own unit;
  - the two external Python repos are each their own unit;
  - audit-ledger, notifications and documents-ocr share `platform-services`;
  - case-fir, entity-registry and evidence share `core-records`;
  - search and read-models share `read-side`;
  - identity-postings and ai-gateway stay alone, because they are the security and egress choke points.
- **Result: 11 deployable units.** This is inside the ADR D4 range of 8 to 12. The ADR D4 text now states it.
- **Single owner per data entity** (`services.json:7`). Each data entity has exactly one owning service. Other services hold only references or copies built from events.

### P0-03: event catalogue and the legacy FIR envelope

- **Envelope.** Every new topic uses the platform envelope `schemas/platform.event-envelope.v1.json` (`events.json:3`, `events.json:6`).
- **Legacy FIR topic.** `cctns.fir.v1` keeps its existing envelope for now: `envelope: legacy`, `migrate_in_phase: 4` (`events.json:17-23`).
  - Its schema stays at `packages/api-integrations/src/connectors/schemas/cctns.fir.v1.json`. The connector code is not touched in Phase 0 (rule G-P0-001).
  - KAVACH's live consumer (`apps/kavach-api/src/events/fir-consumer.ts`) keeps working unchanged.
  - The move to the platform envelope is deferred to Phase 4, when Case/FIR becomes a service.
- **Retention classes** (`events.json:10`):
  - `audit`: 90 days;
  - `replay`: 365 days, for facts that read models are rebuilt from;
  - `standard`: 30 days.
- **Dead-letter queues.** Every topic has a `<topic>.dlq`.

### P0-04: conformance contract, report mode

- **Eight requirements.** `conformance.json:125-277` defines eight CF requirements, each with a detection rule and a `hard_gate_phase`.
- **Report mode.** In Phase 0 the baseline only records results; it does not block anything (`conformance.json:6`). Each requirement becomes a hard gate in the phase named on it.
- **Who is assessed.** The baseline (`docs/spec/adr006-p0/conformance-baseline.json`) assesses 7 services:
  - 5 in-repo backends: dopams, forensic, identity-postings, kavach, social-media;
  - 2 external repos, recorded as `unknown`: iqw, knowledge.
- **Who is not assessed yet.** 9 catalogue entries have no deployable backend. Each is listed under `not_assessed`, with the phase in which it gets assessed.

### P0-05: freeze guardrail and the allowlisted HTTP push

- **Freeze check.** `scripts/check-platform-catalogue.mjs` runs in CI (`.github/workflows/ci.yml:230`). It validates every catalogue against its schema and the lock hashes in `catalogue.lock.json`.
- **Allowlisted service-to-service URLs.** `http-allowlist.json` lists the only `*_API_URL` / `*_BASE_URL` environment variables allowed.
- **`DOPAMS_API_URL` is allowlisted until Phase 4** (`http-allowlist.json:7-9`).
  - Kind: `service-to-service`.
  - Used by: `apps/forensic-api/src/services/dopams-sync.ts`.
  - The current HTTP push from forensic to DOPAMS is a temporary exemption. It is replaced by topic `forensic.finding.v1` (forensic → dopams, `events.json:73`) in Phase 4. The exemption ends when `current_phase` (`http-allowlist.json:4`, now 0) reaches 4.
- **External endpoints.** `NIDAAN_API_URL` and `OPENAI_BASE_URL` are allowlisted as `external`. OpenAI traffic is later routed through ai-gateway.

## 4. Known gaps carried into Phase 1 and later

Source: `docs/spec/adr006-p0/conformance-baseline.json` (`summary`). Target phase = `hard_gate_phase` in `conformance.json`. Every CF id that fails for at least one service is listed below.

| CF id | Fails in | Target phase | Phase 1 action |
|---|---|---|---|
| CF-TOKEN | dopams, forensic, kavach, social-media (4) | **1** (`conformance.json:130`) | Verify platform tokens through the JWKS in every in-repo backend |
| CF-NO-LOCAL-LOGIN | dopams, forensic, kavach, social-media (4) | **1** (`conformance.json:165`) | Remove per-app login, sessions and user tables (KAVACH `apps/kavach-api/src/auth/session.ts`) |
| CF-SCOPE | dopams, forensic, social-media (3) | **1** (`conformance.json:188`) | Enforce jurisdiction scope from the token on every query |
| CF-EVENT-ENVELOPE | dopams, forensic, identity-postings, kavach, social-media (5) | 4 (`conformance.json:243`) | Carry forward; tracked in report mode |
| CF-AUDIT | dopams, forensic, identity-postings, kavach, social-media (5) | 4 (`conformance.json:260`) | Carry forward; tracked in report mode |
| CF-NO-CROSS-DB | kavach (1) | 4 (`conformance.json:277`) | Carry forward; tracked in report mode |
| CF-TRACE | dopams, forensic, identity-postings, kavach, social-media (5) | 7 (`conformance.json:226`) | Carry forward; tracked in report mode |

**Not failing anywhere:** CF-HEALTH passes in all 5 assessed in-repo backends. Its target phase is 3 (`conformance.json:212`).

**Unknown status:**

- `iqw` and `knowledge` are `unknown` for all eight CF ids. They are external repos (`compliant-parser`, `Generic-RAG-app`), and the baseline had no access to them. They must be assessed in their own repos before they are onboarded in Phase 6.
- `identity-postings` is `unknown` for CF-NO-CROSS-DB.

**Other carried items:**

- `cctns.fir.v1` moves from the legacy envelope to the platform envelope in Phase 4.
- The `DOPAMS_API_URL` allowlist entry expires in Phase 4.
