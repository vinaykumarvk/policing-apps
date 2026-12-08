# Rules for every ADR-006 Phase 1 pipeline session (read before doing anything)

Constraints
- Scope is exactly your phase of docs/spec/adr006-p1/phased-plan.yaml. Do not start later phases. The plan's `decisions` (D-P1-1..6) and `global_rules` (G-P1-001..006) bind you verbatim.
- Never edit anything under docs/spec/pipeline-adr006-p1/. The oracle is pinned by checks/oracle.sha256; any edit turns the gate RED. You may read the checks to learn the exact contract they test.
- G-P1-001: never edit packages/api-integrations/src/platform-catalogue/** (frozen catalogues).
- G-P1-002: never edit or delete an existing migration file; add new forward-only files only, and only in the phases that plan it (P1-02, P1-03 additive in apps/platform-api/src/migrations; P1-05 the D-P1-7 NOT NULL relaxation only; P1-09 drops).
- G-P1-003: never connect to a shared, staging or production database, never deploy, never run docker or psql yourself. DB checks happen inside the oracle on a throwaway container.
- G-P1-004: never weaken or skip a test to get green. Delete a test only when this plan removes the behaviour it covers (local login, launch exchange, deny-lists, stepup_session, local MFA/OIDC), and list every deleted test file in your commit message.
- G-P1-005: no key, secret or token literal outside test fixtures; tests generate Ed25519 keys at run time (jose generateKeyPair).
- G-P1-006: UI work follows CLAUDE.md responsive rules and the app's existing i18n mechanism for any new visible string.
- Comments count for the oracle's static scans: remove or reword comments that name retired identifiers (platform-sso, kavach_session, JWT_SECRET, ...).
- Workspaces build to dist/ and other packages import the dist build: after changing packages/authz or packages/api-core run `npm --workspace packages/<name> run build` before testing dependants.
- dopams/forensic/social-media API suites need a migrated + seeded database (without one, DB-backed tests skip and the DB_READY tests fail): run them with `bash docs/spec/pipeline-adr006-p1/checks/testdb.sh <app> [vitest filter]`. The kavach suite starts its own throwaway container. Seeds must keep an active actor with username 'admin' (the test global setup probes it).
- Every claim cites path:line or command output. No prose-only "done".
- Run your phase's oracle (bash docs/spec/pipeline-adr006-p1/checks/<phase>.sh, lower-case id) as often as you like; GREEN there is the only definition of done. It needs Docker for DB phases and may take several minutes.
- Finish by committing only your phase's files: git add <files> && git commit -m "adr006-p1: <PHASE-ID> <name>" with a final line: Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>

Escalate (stop, append to docs/spec/adr006-p1/blockers.md with evidence, commit it, end the session) when
- the oracle cannot go GREEN without breaking a constraint above;
- a fact the plan assumes is false in the repo (name the plan line and the contradicting path:line);
- a destructive operation, a DB change outside your phase, or an edit outside your phase's files would be needed;
- the oracle command itself cannot be run from your session (do not work around a permission prompt).
