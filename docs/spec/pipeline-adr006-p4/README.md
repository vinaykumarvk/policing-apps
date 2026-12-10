# ADR-006 Phase 4 pipeline — Event backbone

Plan: `docs/spec/adr006-p4/phased-plan.yaml`. Driver: `run.sh` (generic, unchanged). One fresh agent session per phase;
the driver runs each phase's oracle outside the model; all gates `auto` (standing operator instruction). No phase
deploys, touches a shared database or creates a cloud resource; the cloud rollout is the P4-06 runbook, run later by the
operator with explicit approval.

| Phase | Name | Oracle (exit_criteria) | What GREEN proves |
|---|---|---|---|
| P4-01 | Event chassis in api-core | `checks/p4-01.sh` | `_events_probe.mjs chassis` (75 checks) against throwaway Postgres + Kafka (auto-create off) + Pub/Sub emulator: envelope valid per the catalogue validator, outbox DDL/enqueue in the caller's txn, relay order + per-key blocking + retry, Kafka and Pub/Sub round trips with ordering keys, consumer processed/duplicate/rollback/DLQ, push 401/400/204; api-core suite green with brokers; dependants typecheck |
| P4-02 | Case/FIR owns CCTNS ingestion | `checks/p4-02.sh` | case-fir image boots with exactly the D-P4-2 env, polls the oracle's CCTNS stub, publishes 3 catalogue-valid `cctns.fir.v1` envelopes to Kafka, cursor = last change_seq, nothing twice after a restart; internal routes 401 without OIDC; kavach has no poller and consumes through `createEventConsumer`; kavach migration copies consumed keys; conformance for case-fir; case-fir, api-integrations, kavach suites |
| P4-03 | forensic.finding.v1 replaces dopams-sync | `checks/p4-03.sh` | no DOPAMS_API_URL / HTTP push in forensic (static + independent scan); producer + consumer + read route + migrations present; tests on both sides; forensic and dopams suites |
| P4-04 | Outbox + audit.event.v1 everywhere; CI gates | `checks/p4-04.sh` | six producers: audit enqueue, relay, sweep route, outbox migration, tests; relay SQL only in api-core; conformance `--enforce CF-EVENT-ENVELOPE,CF-AUDIT,CF-NO-CROSS-DB` for six services and in CI; all suites |
| P4-05 | HTTP gate | `checks/p4-05.sh` | oracle's independent `_urlenv.mjs` scan (all *_URL reads incl. env[...] / destructuring / optUrl / need; used_by file or dir prefix; stale entries; no service-to-service entry; guarded delegated commands) + repo checker + its tests + 6 negative fixtures rejected with UNLISTED_HTTP_ENV |
| P4-06 | Exit | `checks/p4-06.sh` | one-URL stack with kafka, cctns-simulator, case-fir, kavach worker; P2/P3 journey + Playwright; `_events_probe.mjs journey`: injected FIRs on Kafka and in kavach `analytics.fir_event`, an oracle-written finding relayed by forensic into dopams `forensic_finding_link`, platform audit events, no outbox backlog > 60 s in six databases; runbook / report / ADR content; p4-01..05 re-run (one retry each, printed) |

Check-authoring gap: none. Every phase is `gate: auto` with a real oracle.

Validation done at planning time (2026-12-11):
- `_events_probe.mjs chassis`: RED (13 missing exports) on today's api-core; GREEN (75/75) against a scratch reference
  implementation of D-P4-1 on real Postgres, Kafka 3.8.1 and the Pub/Sub emulator; RED on three deliberate weakenings
  (no per-key blocking in the relay; no duplicate detection in the consumer; push without OIDC check).
- `_cctns_stub.mjs` + `_events_probe.mjs fir`: GREEN against a simulated case-fir (reference chassis) including the
  restart re-run; container networking verified (a container on the oracle network reaches the host stub via
  host.docker.internal, Kafka's INTERNAL listener and Postgres by alias).
- `_urlenv.mjs` on today's tree: exactly two REDs, both phase work — forensic's DOPAMS_API_URL read (P4-03) and the
  case-fir used_by prefix with no reader yet (P4-02).
- `kafka_up` / `pubsub_up` helpers start and clean up; catalogue 1.3.0 checker, api-integrations (60/60) and every
  scripts/__tests__ file green.

Limits (honest):
- Per-service audit behaviour (P4-04) is proven by each service's own suite (tests required by the oracle) plus the
  string-level conformance rules; on the stack the oracle requires audit events from identity-postings only, because
  the P2/P3 journey makes no audited domain write.
- The forensic transition -> outbox step (P4-03) is proven by forensic's suite; on the stack the oracle injects the
  finding into forensic's outbox and proves relay + dopams consumption.
- The kavach envelope consumer is proven by kavach's suite (P4-02) and on the stack by FIR rows in analytics.fir_event (P4-06).
- `_events_probe.mjs journey` cannot be run before P4-06 builds the stack; it was reviewed, not executed.
- The aggregate in P4-06 retries a RED oracle once.

Usage
```
git tag adr006-p4-base <plan commit>
git switch -c adr006-p4-run
CLAUDE_FLAGS="--permission-mode acceptEdits --settings docs/spec/pipeline-adr006-p4/agent-settings.json" ./run.sh --execute
./run.sh --status
```
Amend an oracle only in a commit whose subject starts `adr006-p4 oracle amendment (operator):` touching docs/spec/ only.
