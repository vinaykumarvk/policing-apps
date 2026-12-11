# ADR-006 Phase 5 pipeline — Entity Registry, Case360 read model and Search

Plan: `docs/spec/adr006-p5/phased-plan.yaml` (operator decisions OD-1..4 of 2026-12-11; catalogue amendment 1.4.0).
Driver: `run.sh` (generic, unchanged). One fresh agent session per phase; the driver runs each phase's oracle outside
the model; all gates `auto` (standing operator instruction). No phase deploys, touches a shared database or creates a
cloud resource; the cloud rollout is the P5-06 runbook, run later by the operator with explicit approval.

| Phase | Name | Oracle (exit_criteria) | What GREEN proves |
|---|---|---|---|
| P5-01 | Fingerprint chassis; new audiences | `checks/p5-01.sh` | `_entity_probe.mjs chassis`: every normalizer case, HMAC-SHA256 over `<kind>:<normalized>`, `fingerprints()` order/uniqueness, env fail-closed rules, envelope valid per the catalogue with event_key `<service>:<record_id>:<version>` and no raw value, a raw value refused; `entity-registry` and `read-models` mintable; platform-api grants; api-core, authz, platform-api suites |
| P5-02 | Producers | `checks/p5-02.sh` | case-fir image + oracle CCTNS stub (identifiers only under `cctns.person.identifiers.read`): one observation per accused per change, fingerprints equal the oracle's own HMAC, context/scope/version right, no victim/witness/complainant, no raw value in Kafka, logs or any case-fir table, nothing republished after restart, cctns.fir.v1 unchanged; dopams/social-media wiring, migration, POST /api/v1/actors, backfill scripts; six suites |
| P5-03 | Entity Registry | `checks/p5-03.sh` | registry image + Kafka + oracle test key: one entity per record, no automatic merge, strong/weak candidates with scores and bases, linked events, scope (ps:<cd> translation; both sides visible), roles (403 ENTITY_REVIEW_FORBIDDEN), reject + not-reopened + reopened, accept (survivor rule, resolved v2 manual), three-domain entity, revert + 409, idempotent replay, audit actions, no fingerprint in responses or logs; conformance + CI step; suite |
| P5-04 | Read side | `checks/p5-04.sh` | read-side image: Case360 v2 from FIR/finding/observation/resolved/linked events incl. stale replays, scope 404s, Search by FIR number / case number / entity id with scope filtering and 400s, audited reads, no fingerprint stored; fixture Case360 gone; conformance + CI step; suites |
| P5-05 | Shell and edge | `checks/p5-05.sh` | platform-web views + i18n + tests + build; real edge image on the echo stub: both new prefixes 401 without credentials, Bearer / own cookie proxied with prefix rewrite, other audience's cookie 401, claims stripped, domains unchanged, not routed without host variables |
| P5-06 | Exit | `checks/p5-06.sh` | one-URL stack: P2/P3 journey, Playwright, P4 event journey, and `_entity_probe.mjs journey` — injected FIR accused + DOPAMS subject + social actor → candidates only → officer accepts → one entity across case-fir, dopams, social-media → Case360 + Search → revert splits; no raw mobile/handle/name in registry or read-side tables, observation outboxes or Kafka; runbook / report / ADR; p5-01..05 re-run (one retry each, printed) |

Check-authoring gap: none. Every phase is `gate: auto` with a real oracle.

Validation done at planning time (2026-12-11):
- `_entity_probe.mjs chassis` against a scratch reference implementation of D-P5-1: every chassis check GREEN; the only
  REDs are the two audiences P5-01 adds (6 lines). On today's api-core: RED (missing exports).
- `_cctns_stub.mjs`: masked persons without the scope, unmasked with it, 400 for an unknown scope; stations in two districts.
- `_entity_probe.mjs fir` against a simulated case-fir (reference chassis, real Postgres + Kafka): GREEN (45 checks);
  RED on two weakenings — an extra victim observation (caught on Kafka and in the outbox count) and wrong fingerprints
  (every observation RED).
- `keygen` + `mintAccessToken` + `verifyAccessToken` with the oracle key: valid (dopams audience; the new audiences
  validate once P5-01 lands). `topics` creates all 20 topics on Kafka 3.8.1 with auto-create off.

Limits (honest):
- `registry`, `readside` and `journey` modes and `_edge_probe.mjs` cannot run before their services exist; they were
  reviewed against the plan, not executed. A contract mismatch found at run time is fixed by an operator amendment.
- DOPAMS and social-media producers are proven by their suites (P5-02) and end to end only on the stack (P5-06).
- Fingerprints are keyed hashes of low-entropy identifiers (R-P5-2): the oracle proves no raw value is stored or sent,
  not that the key is safe; key custody is a runbook item.

Usage
```
git tag adr006-p5-base <plan commit>
git switch -c adr006-p5-run
CLAUDE_FLAGS="--permission-mode acceptEdits --settings docs/spec/pipeline-adr006-p5/agent-settings.json" ./run.sh --execute
./run.sh --status
```
Amend an oracle only in a commit whose subject starts `adr006-p5 oracle amendment (operator):` touching docs/spec/ only.
