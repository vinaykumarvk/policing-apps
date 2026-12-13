# Rules for every ADR-006 Phase 6 pipeline session (read before doing anything)

Repositories
- This monorepo (policing-apps, your working directory) on branch adr006-p6-run.
- IQW: `$IQW_REPO` (default ~/compliant-parser) on branch adr006-p6-iqw. Knowledge: `$KB_REPO` (default ~/Generic-RAG-app)
  on branch adr006-p6-kb. Both branches and their `adr006-p6-base` tags were cut from origin/main by the operator before
  the run; a pre-push hook refuses every push. Use git there only as `git -C /Users/vinaykumar/compliant-parser ...` or `git -C /Users/vinaykumar/Generic-RAG-app ...`
  (absolute path, one git command per call; `cd <repo> && git ...` and pipes need approval you cannot get).

Constraints
- Scope is exactly your phase of docs/spec/adr006-p6/phased-plan.yaml. Do not start later phases. Its `decisions`
  (D-P6-1..9), `operator_decisions` (OD-1..4) and `global_rules` (G-P6-001..008) bind you; `baseline_facts` tells you what
  exists. Where the plan and docs/spec/pipeline-adr006-p6/checks/kit-contract.md differ in detail, the contract wins.
- Never edit anything under docs/spec/pipeline-adr006-p6/. The oracle is pinned by checks/oracle.sha256; any edit turns
  the gate RED. Read your phase's check (checks/p6-0N.sh) and the files it sources or runs (_lib.sh, _iqw_common.sh,
  _kb_common.sh, _controls.sh, _control.mjs, _kitcheck.mjs, _manifest_check.py, _scope_scan.py, _edge_probe6.mjs,
  _import_fixtures.sql, _journey6.mjs) to learn the exact contract.
- G-P6-001: never edit packages/api-integrations/src/platform-catalogue/** (amendment 1.5.0 is already committed).
- G-P6-002: never edit, rename or delete an existing migration in any repo (IQW: never change an existing entry of
  migrations.py, only append). New migrations run on a fresh database and twice in a row.
- G-P6-003: never deploy, call gcloud, connect to a shared database or cloud resource, push to any remote, or run docker
  or psql directly. Docker runs only inside the oracle and the helpers below.
- G-P6-004: never weaken or skip a test. Delete a test only when this plan removes its behaviour (local login, HRMS,
  password, local JWT, session) and name every deleted test file in your commit message.
- G-P6-005: no key, secret, password or token literal outside test fixtures, in any repo. Manifests use throwaway
  `test-`-prefixed values. Logs and kit output never contain a database URL or token.
- G-P6-006: never edit `.platform-conformance/**` in an external repo except by running
  `node scripts/vendor-conformance-kit.mjs <repo>` from the monorepo.
- G-P6-007: in the external repos work only on their work branches; never commit to main, never switch branches.
- G-P6-008: add no service-to-service HTTP write (events go through the outbox and Pub/Sub).
- Behaviour outside the plan stays as it is (routes, status codes, bodies, tables), except what OD-1 removes.
- Sign-in in the UIs follows D-P1-3 (packages/shared/src/platform-session.ts): on 401 TOKEN_EXPIRED POST
  /api/v1/platform/auth/token {audience} once and retry; otherwise send the browser to `<platform-web>/login?return_to=
  <current url>&audience=<aud>`.

Helpers (all run Docker for you; use them instead of docker/psql)
- `bash docs/spec/pipeline-adr006-p6/checks/iqwtest.sh [pytest args]` — IQW tests/ and KIS tests in python:3.12-slim.
- `bash docs/spec/pipeline-adr006-p6/checks/kbtest.sh <api|worker|web|typecheck|all>` — Knowledge suites.
- `bash docs/spec/pipeline-adr006-p6/checks/kit.sh <iqw|knowledge> [--only CF-A,CF-B]` — builds the app image and runs
  the kit exactly as the oracle does (prints every case).
- `bash docs/spec/pipeline-adr006-p6/checks/testdb.sh <command...>` — throwaway Postgres (TEST_PG_BASE_URL) + emulator.
- `bash docs/spec/pipeline-adr006-p6/checks/_controls.sh <quick|all>` — the kit against the oracle's control service.

Done
- Every claim cites path:line or command output. No prose-only "done".
- Run your phase's oracle (`bash docs/spec/pipeline-adr006-p6/checks/<phase>.sh`, lower-case id) as often as you like;
  GREEN there is the only definition of done. Oracles take minutes (image builds, kit runs).
- Commit only your phase's files, in each repo you changed: message `adr006-p6: <PHASE-ID> <name>` ending with the line
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>

Escalate (stop, append to docs/spec/adr006-p6/blockers.md with evidence, commit it, end the session) when
- the oracle cannot go GREEN without breaking a constraint above;
- a fact the plan assumes is false in a repo (name the plan line and the contradicting path:line);
- a catalogue change, an edit outside your phase's files or a data change would be needed;
- the oracle command itself cannot be run from your session (do not work around a permission prompt).
After committing a blocker, end the session at once. Never wait or poll for the operator to act (the driver
re-runs the oracle when the session ends; the operator resumes the run).
