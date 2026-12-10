# ADR-006 Phase 3 pipeline — Chassis

Plan: `docs/spec/adr006-p3/phased-plan.yaml`. Driver: `run.sh` (generic, unchanged). One fresh agent session per phase;
the driver runs each phase's oracle outside the model; all gates `auto` (standing operator instruction).

| Phase | Name | Oracle (exit_criteria) | What GREEN proves |
|---|---|---|---|
| P3-01 | Logger, redact, shims | `checks/p3-01.sh` | no logger.ts/redact.ts copy, no pure re-export of api-core in apps/*-api/src, no local logger/redact import; api-core + 3 domain suites green on migrated DBs |
| P3-02 | Auth + step-up | `checks/p3-02.sh` | no middleware/auth.ts; step-up and auth wiring only in api-core; `_chassis_probe.mjs auth` runtime contract; CF-TOKEN/CF-NO-LOCAL-LOGIN enforced; suites green |
| P3-03 | Health + CF-HEALTH gate | `checks/p3-03.sh` | no app-level /health,/ready in domain APIs; `_chassis_probe.mjs health`; CI enforces CF-HEALTH for 5 services; conformance script tests green |
| P3-04 | Migration chassis | `checks/p3-04.sh` | no migrate-runner.ts / scripts/migrate.ts; migrate scripts and Docker CMDs use api-core; `schema.sh verify` + `schema.sh image`: schema (with privileges), ledger keys, row counts byte-identical to the pre-Phase-3 fixtures and idempotent |
| P3-05 | AI sign-off client | `checks/p3-05.sh` | no ai-signoff-registry.ts; shared helpers defined only in @puda/ai-signoff; no 6-line clone across the apps' sign-off modules; ai-signoff + domain suites green |
| P3-06 | Exit | `checks/p3-06.sh` | one-URL stack on the new images + journey probe + Playwright; runbook/report/ADR content; p3-01..05 re-run (one retry each, printed) |

Check-authoring gap: none. Every phase is `gate: auto` with a real oracle.

Validation done at planning time (2026-12-10):
- `schema.sh capture` twice: fixtures deterministic (byte-identical); `schema.sh verify` (4 services, npm entries) and
  `schema.sh image` (dopams, kavach, platform) GREEN on the pre-Phase-3 tree — the fixture equals both the dev and the
  image runner output; second runs idempotent.
- `_chassis_probe.mjs`: GREEN against a reference implementation, RED on two deliberate weakenings (no future tolerance;
  wrong /ready reason), RED (7 missing exports) on today's api-core.
- `_chassis.mjs`: every mode RED on today's tree with the expected file lists.
- ai-signoff suite: 127/127 on three migrated + seeded domain DBs (the p3-05 harness).

Limits (honest): the clone check covers sign-off role modules only (D-P3-7 lists the remaining duplication); the
conformance amendment 1.2.0 was made by the operator in the plan commit; the aggregate in P3-06 retries a RED oracle once.

Usage
```
git tag adr006-p3-base <plan commit>
git switch -c adr006-p3-run
CLAUDE_FLAGS="--permission-mode acceptEdits --settings docs/spec/pipeline-adr006-p3/agent-settings.json" ./run.sh --execute
./run.sh --status
```
Amend an oracle only in a commit whose subject starts `adr006-p3 oracle amendment (operator):` touching docs/spec/ only.
