# Rules for every ADR-006 Phase 3 pipeline session (read before doing anything)

Constraints
- Scope is exactly your phase of docs/spec/adr006-p3/phased-plan.yaml. Do not start later phases. The plan's `decisions` (D-P3-1..7) and `global_rules` (G-P3-001..006) bind you verbatim; `baseline_facts` tells you what exists.
- Never edit anything under docs/spec/pipeline-adr006-p3/. The oracle is pinned by checks/oracle.sha256; any edit turns the gate RED. Read the checks (checks/p3-0N.sh, checks/_chassis.mjs, checks/_chassis_probe.mjs, checks/schema.sh) to learn the exact contract they test.
- G-P3-001: never edit packages/api-integrations/src/platform-catalogue/**.
- G-P3-002: add, edit or delete no migration SQL file.
- G-P3-003: never deploy, never call gcloud, never connect to a shared database, never run docker or psql directly. Docker runs only inside the oracle scripts, checks/testdb.sh, checks/schema.sh and deploy/docker-compose/one-url-up.sh / one-url-down.sh.
- G-P3-004: never weaken or skip a test to get green. Move tests with the code they cover (an app test of moved plumbing becomes a chassis test). Delete a test only when this plan removes the behaviour it covers, and list every deleted test file in your commit message.
- G-P3-005: no key, secret, password or token literal outside test fixtures.
- No behaviour change: routes, status codes, response bodies, log event names and database contents stay as they are (D-P3-5).
- Workspaces import other packages from dist/: after changing packages/shared, packages/authz, packages/api-core or packages/ai-signoff run `npm --workspace packages/<name> run build` before testing dependants.
- dopams/forensic/social-media API suites need a migrated + seeded database: run them with `bash docs/spec/pipeline-adr006-p3/checks/testdb.sh <app> [vitest filter]`. The kavach and platform-api suites start their own containers.
- Every claim cites path:line or command output. No prose-only "done".
- Run your phase's oracle (bash docs/spec/pipeline-adr006-p3/checks/<phase>.sh, lower-case id) as often as you like; GREEN there is the only definition of done. Oracles take several minutes (P3-04 builds five images; P3-06 brings up the whole stack).
- Finish by committing only your phase's files: git add <files> && git commit -m "adr006-p3: <PHASE-ID> <name>" with a final line: Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>

Escalate (stop, append to docs/spec/adr006-p3/blockers.md with evidence, commit it, end the session) when
- the oracle cannot go GREEN without breaking a constraint above;
- a fact the plan assumes is false in the repo (name the plan line and the contradicting path:line);
- an edit outside your phase's files or a data change would be needed;
- the oracle command itself cannot be run from your session (do not work around a permission prompt).
