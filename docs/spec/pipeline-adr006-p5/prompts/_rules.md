# Rules for every ADR-006 Phase 5 pipeline session (read before doing anything)

Constraints
- Scope is exactly your phase of docs/spec/adr006-p5/phased-plan.yaml. Do not start later phases. The plan's `decisions` (D-P5-1..7, the contract the oracles test word for word), `operator_decisions` (OD-1..4) and `global_rules` (G-P5-001..008) bind you; `baseline_facts` tells you what exists; `catalogue_amendment_1_4_0` is already committed.
- Never edit anything under docs/spec/pipeline-adr006-p5/. The oracle is pinned by checks/oracle.sha256; any edit turns the gate RED. Read the checks (checks/p5-0N.sh, checks/_lib.sh, checks/_entity_probe.mjs, checks/_cctns_stub.mjs, checks/_edge_probe.mjs, checks/_events_probe.mjs) to learn the exact contract: paths, status codes, error codes, JSON fields and the container env.
- G-P5-001: never edit packages/api-integrations/src/platform-catalogue/**. If the catalogue is wrong for your phase, escalate.
- G-P5-002: never edit, rename or delete an existing migration file; add new files only (next free number). New migrations run on a fresh Postgres where only the service's own login exists, and twice in a row.
- G-P5-003: never deploy, call gcloud, connect to a shared database or cloud resource, or run docker or psql directly. Docker runs only inside the oracle scripts, checks/testdb.sh and deploy/docker-compose/one-url-*.sh (P5-06).
- G-P5-004: never weaken or skip a test to get green; never make a DB or broker test skip when its env is set. Move tests with the code they cover. Delete a test only when this plan removes its behaviour, and list every deleted test file in your commit message.
- G-P5-005: no key, secret, password or token literal outside test fixtures. Never commit a value for ENTITY_FINGERPRINT_KEY; tests generate one.
- G-P5-007: add no service-to-service HTTP write.
- G-P5-008 (OD-2): no raw phone, national id / Aadhaar, handle, person name or age in an event envelope, a log line, a registry or read-side table, or a registry / read-side response. Only the api-core chassis (D-P5-1) computes fingerprints. The registry and the read side never receive a raw value.
- OD-1: nothing merges entities automatically; only an officer's accept does.
- Behaviour outside the plan stays as it is: routes, status codes, response bodies, log event names, existing tables. Logs never contain a database URL.
- Workspaces import other packages from dist/: after changing packages/shared, packages/authz, packages/api-core or packages/api-integrations run `npm --workspace packages/<name> run build` before testing dependants.
- Test databases and brokers: `bash docs/spec/pipeline-adr006-p5/checks/testdb.sh <dopams|forensic|social-media|case-fir|entity-registry|read-side> [vitest filter]` gives a migrated (+ seeded) Postgres plus a throwaway Kafka (KAFKA_BROKERS) and Pub/Sub emulator. The kavach, platform-api and cctns-simulator suites start their own containers.
- When your change moves conformance results (new service code, new rules met), regenerate the committed baseline: `node scripts/check-platform-conformance.mjs --baseline > docs/spec/adr006-p0/conformance-baseline.json`; the conformance test suite requires `--baseline --check` to pass. apps/entity-registry-api and apps/read-side-api start as README-only placeholders: replace them.
- scripts/__tests__/adr006-inventory.test.mjs fails at base and is out of scope (D-P5-7); do not "fix" it by editing the inventory snapshot.
- Every claim cites path:line or command output. No prose-only "done".
- Run your phase's oracle (bash docs/spec/pipeline-adr006-p5/checks/<phase>.sh, lower-case id) as often as you like; GREEN there is the only definition of done. Oracles take minutes (image builds; P5-06 brings up the whole stack and re-runs every oracle).
- Finish by committing only your phase's files: git add <files> && git commit -m "adr006-p5: <PHASE-ID> <name>" with a final line: Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>

Escalate (stop, append to docs/spec/adr006-p5/blockers.md with evidence, commit it, end the session) when
- the oracle cannot go GREEN without breaking a constraint above;
- a fact the plan assumes is false in the repo (name the plan line and the contradicting path:line);
- a catalogue change, an edit outside your phase's files or a data change would be needed;
- the oracle command itself cannot be run from your session (do not work around a permission prompt).
