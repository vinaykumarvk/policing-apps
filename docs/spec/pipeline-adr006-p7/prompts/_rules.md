# Rules for every ADR-006 Phase 7 pipeline session (read before doing anything)

Repository
- This monorepo (policing-apps, your working directory) on branch adr006-p7-run. No other repository changes in Phase 7.

Constraints
- Scope is exactly your phase of docs/spec/adr006-p7/phased-plan.yaml. Do not start later phases. Its `decisions`
  (D-P7-1..9), `operator_decisions` (OD-P7-1..5) and `global_rules` (G-P7-001..007) bind you. `baseline_facts` tells
  you what exists. Where the plan and docs/spec/pipeline-adr006-p7/checks/p7-contract.md differ in detail, the
  contract wins.
- Never edit anything under docs/spec/pipeline-adr006-p7/. The oracle is pinned by checks/oracle.sha256, and any edit
  turns the gate RED. Read your phase's check (checks/p7-0N.sh) and the files it sources or runs (_lib.sh, _jaeger.mjs
  and the _*.mjs probes) to learn the exact contract.
- G-P7-001: never edit packages/api-integrations/src/platform-catalogue/**. Regenerating
  docs/spec/adr006-p0/conformance-baseline.json with `node scripts/check-platform-conformance.mjs --baseline` is allowed.
- G-P7-002: never edit, rename or delete an existing migration. New migrations are additive and run twice cleanly.
- G-P7-003: never deploy, call gcloud, push to any remote, or connect to a shared or production database or cloud
  resource. Never run docker, kind or psql directly: Docker runs only inside the oracle, the helpers below, the
  deploy/docker-compose scripts and deploy/kind/{up,down}.sh. kubectl only as `kubectl --context kind-adr006-p7 …`.
- G-P7-004: never weaken, skip or delete a test.
- G-P7-005: no key, secret, password or token literal outside test fixtures. No JSON service-account key anywhere:
  GitHub uses Workload Identity Federation. No Cloud Run snapshot or other live-configuration export is committed,
  because the repository is public. The snapshots live in ~/.cache/adr006-p7/snapshots; read them, never copy them in.
- G-P7-006: behaviour outside the plan stays as it is (routes, status codes, bodies, tables, the D-P2-2 ids).
- G-P7-007: add no service-to-service HTTP write beyond the registered delegated commands.
- Keep existing exported api-core signatures compatible: add options and fields, never remove or rename them.
- Write grep-able code. The oracles use macOS `git grep -E`, where `\s` does not mean whitespace. Keep literal names
  the contract fixes (e.g. `createInternalCallerGuard`, `SpanKind.PRODUCER`) on one line.
- Separate GRANTs on event_outbox from UPDATE statements (P4/P5 lesson): grant through a regclass variable plus
  EXECUTE format, so the no_outbox_copies grep stays clean.

Helpers (they run Docker for you; use them instead of docker, psql or kind)
- `bash docs/spec/pipeline-adr006-p7/checks/testdb.sh <command...>`: a throwaway Postgres (TEST_PG_BASE_URL), Kafka
  (KAFKA_BROKERS) and Jaeger (JAEGER_URL, OTLP_HTTP_URL).
- `bash docs/spec/pipeline-adr006-p7/checks/probe.sh <otel|events|guard|callers|manifests|workflows>`: one probe,
  exactly as the oracle runs it.
- `bash docs/spec/pipeline-adr006-p7/checks/tools.sh <otelcol <cfg>|kubeconform <dir>|actionlint|disk>`: the pinned
  dockerised tools.
- `bash deploy/docker-compose/one-url-up.sh` / `one-url-down.sh`: the local one-URL stack.
- `bash deploy/kind/up.sh` / `down.sh`: the kind cluster, from P7-07 on.

Done
- Every claim cites path:line or command output. No prose-only "done".
- Run your phase's oracle (`bash docs/spec/pipeline-adr006-p7/checks/<phase>.sh`, lower-case id) as often as you like.
  GREEN there is the only definition of done. Oracles take minutes; P7-04, P7-07 and P7-09 take an hour or more.
- Before a long oracle run, check the Docker disk (`bash docs/spec/pipeline-adr006-p7/checks/tools.sh disk`), and stop
  any stack or cluster you started.
- Commit only your phase's files: message `adr006-p7: <PHASE-ID> <name>`, ending with the line
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>

Escalate (stop, append to docs/spec/adr006-p7/blockers.md with evidence, commit it, end the session) when
- the oracle cannot go GREEN without breaking a constraint above;
- a fact the plan or the contract assumes is false (name the line and the contradicting path:line);
- a catalogue change, an edit outside your phase's files, or a data change would be needed;
- an operator prerequisite is missing (P7-06 snapshots, Docker disk);
- the oracle command itself cannot be run from your session (do not work around a permission prompt).
After committing a blocker, end the session at once. Never wait or poll for the operator to act: the driver re-runs
the oracle when the session ends, and the operator resumes the run.
