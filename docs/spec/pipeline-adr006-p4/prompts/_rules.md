# Rules for every ADR-006 Phase 4 pipeline session (read before doing anything)

Constraints
- Scope is exactly your phase of docs/spec/adr006-p4/phased-plan.yaml. Do not start later phases. The plan's `decisions` (D-P4-1..7, which are the contract the oracles test, word for word) and `global_rules` (G-P4-001..007) bind you; `baseline_facts` tells you what exists; `catalogue_amendment_1_3_0` is already committed.
- Never edit anything under docs/spec/pipeline-adr006-p4/. The oracle is pinned by checks/oracle.sha256; any edit turns the gate RED. Read the checks (checks/p4-0N.sh, checks/_lib.sh, checks/_events_probe.mjs, checks/_cctns_stub.mjs, checks/_urlenv.mjs) to learn the exact contract they test.
- G-P4-001: never edit packages/api-integrations/src/platform-catalogue/** (topics, schemas, allowlist, conformance). If the catalogue is wrong for your phase, escalate.
- G-P4-002: never edit, rename or delete an existing migration file; add new files only (next free number in that directory). New migrations must run on a fresh Postgres where only the service's own login exists (create roles idempotently or guard grants), and twice in a row.
- G-P4-003: never deploy, never call gcloud, never connect to a shared database or cloud resource, never run docker or psql directly. Docker runs only inside the oracle scripts, checks/testdb.sh and deploy/docker-compose/one-url-up.sh / one-url-down.sh / one-url-fir-inject.sh (P4-06).
- G-P4-004: never weaken or skip a test to get green; never make a broker test skip when KAFKA_BROKERS / PUBSUB_EMULATOR_HOST are set. Move tests with the code they cover. Delete a test only when this plan removes the behaviour it covers, and list every deleted test file in your commit message.
- G-P4-005: no key, secret, password or token literal outside test fixtures.
- G-P4-007: add no service-to-service HTTP write. The only in-platform writes are the kavach FR-012 delegated sign-off commands already in apps/kavach-api/src/signoff/federation.ts.
- Behaviour outside the plan stays as it is: routes, status codes, response bodies, log event names and existing tables (the local audit tables and their hash chain included). Logs never contain a database URL.
- Workspaces import other packages from dist/: after changing packages/shared, packages/authz, packages/api-core, packages/api-integrations or packages/ai-signoff run `npm --workspace packages/<name> run build` before testing dependants.
- Test databases and brokers: `bash docs/spec/pipeline-adr006-p4/checks/testdb.sh <dopams|forensic|social-media|case-fir> [vitest filter]` gives a migrated (+ seeded) Postgres plus a throwaway Kafka (KAFKA_BROKERS) and Pub/Sub emulator (PUBSUB_EMULATOR_HOST, PUBSUB_PROJECT_ID). The kavach and platform-api suites start their own containers. For api-core, run `bash docs/spec/pipeline-adr006-p4/checks/p4-01.sh` (it brings the brokers).
- Every claim cites path:line or command output. No prose-only "done".
- Run your phase's oracle (bash docs/spec/pipeline-adr006-p4/checks/<phase>.sh, lower-case id) as often as you like; GREEN there is the only definition of done. Oracles take several minutes (P4-02 builds an image; P4-06 brings up the whole stack and re-runs every oracle).
- Finish by committing only your phase's files: git add <files> && git commit -m "adr006-p4: <PHASE-ID> <name>" with a final line: Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>

Escalate (stop, append to docs/spec/adr006-p4/blockers.md with evidence, commit it, end the session) when
- the oracle cannot go GREEN without breaking a constraint above;
- a fact the plan assumes is false in the repo (name the plan line and the contradicting path:line);
- a catalogue change, an edit outside your phase's files or a data change would be needed;
- the oracle command itself cannot be run from your session (do not work around a permission prompt).
