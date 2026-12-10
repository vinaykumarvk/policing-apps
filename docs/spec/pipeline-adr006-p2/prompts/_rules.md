# Rules for every ADR-006 Phase 2 pipeline session (read before doing anything)

Constraints
- Scope is exactly your phase of docs/spec/adr006-p2/phased-plan.yaml. Do not start later phases. The plan's `decisions` (D-P2-1..8) and `global_rules` (G-P2-001..006) bind you verbatim.
- Never edit anything under docs/spec/pipeline-adr006-p2/. The oracle is pinned by checks/oracle.sha256; any edit turns the gate RED. Read the checks and probes (checks/_*.mjs) to learn the exact contract they test.
- G-P2-001: never edit packages/api-integrations/src/platform-catalogue/**.
- G-P2-002: add, edit or delete no migration file anywhere.
- G-P2-003: never deploy, never call gcloud, never connect to a shared database, never run docker or psql directly. Docker runs only inside the oracle and, in P2-06, inside deploy/docker-compose/one-url-up.sh / one-url-down.sh.
- G-P2-004: never weaken or skip a test to get green. Delete a test only when this plan removes the behaviour it covers, and list every deleted test file in your commit message.
- G-P2-005: no key, secret, password or token literal outside test fixtures.
- G-P2-006: UI work follows CLAUDE.md responsive rules (touch targets >= 2.75rem, :active with every :hover, rem breakpoints, dvh) and the app's existing i18n mechanism (apps/<ui>/src/locales/*.ts) for any new visible string.
- Workspaces import other packages from dist/: after changing packages/shared, packages/authz or packages/api-core run `npm --workspace packages/<name> run build` before testing dependants.
- dopams/forensic/social-media API suites need a migrated + seeded database: run them with `bash docs/spec/pipeline-adr006-p2/checks/testdb.sh <app> [vitest filter]`. The kavach suite starts its own throwaway container.
- Every claim cites path:line or command output. No prose-only "done".
- Run your phase's oracle (bash docs/spec/pipeline-adr006-p2/checks/<phase>.sh, lower-case id) as often as you like; GREEN there is the only definition of done. Image-building phases take several minutes.
- Finish by committing only your phase's files: git add <files> && git commit -m "adr006-p2: <PHASE-ID> <name>" with a final line: Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>

Escalate (stop, append to docs/spec/adr006-p2/blockers.md with evidence, commit it, end the session) when
- the oracle cannot go GREEN without breaking a constraint above;
- a fact the plan assumes is false in the repo (name the plan line and the contradicting path:line);
- an edit outside your phase's files or a data change would be needed;
- the oracle command itself cannot be run from your session (do not work around a permission prompt).
