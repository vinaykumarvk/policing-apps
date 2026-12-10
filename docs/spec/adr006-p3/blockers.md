# ADR-006 Phase 3 blockers

## B-P3-02-1 (2026-12-10) — P3-02 oracle requires a P3-03 export (registerHealthRoutes)

**Condition (prompts/_rules.md):** the oracle cannot go GREEN without breaking a constraint ("Scope is exactly your
phase ... Do not start later phases").

**Evidence**
- `docs/spec/pipeline-adr006-p3/checks/_chassis_probe.mjs:24` — `auth()` requires `registerHealthRoutes` among its
  exports and returns before any runtime check when it is missing; `:36` calls `core.registerHealthRoutes(app, {dbQuery})`.
- `docs/spec/adr006-p3/phased-plan.yaml:45-49` (D-P3-3) and `:101` (P3-03 files_expected
  `packages/api-core/src/routes/health-routes.ts`) place `registerHealthRoutes` in P3-03, not P3-02 (`:95`).
- Oracle run `bash docs/spec/pipeline-adr006-p3/checks/p3-02.sh` (2026-12-10): every line `ok` except
  `RED  api-core exports function registerHealthRoutes` and a kavach-api full-suite flake (below).
- With the probe pointed at a test-only wrapper module (real `packages/api-core/dist/index.js` + a throwaway
  `/health`,`/ready` stub, kept outside the repo), all 22 P3-02 runtime assertions are `ok` (401 TOKEN_MISSING, bad
  bearer 401, public /health and /ready?probe=1, no actor lookup on refusal, 403 STEP_UP_REQUIRED action=evidence_delete,
  fresh step-up 200 with currentStepUp() {stepupAt, sid}, stale 403, non-privileged 200, currentStepUp() outside = {}).

**Unrelated flake in the same run:** apps/kavach-api `src/__tests__/events.connector.test.ts > SQL invariants 1-8 hold`
(invariant 7: expected 0, got 1) failed in the full suite; rerun of that file alone: 9/9 passed; rerun of the full
suite (`npm --workspace apps/kavach-api run -s test`, same commit 307942e): Test Files 52 passed (52), Tests 1424 passed
(1424). kavach-api imports none of the code changed in P3-02. The only remaining RED is registerHealthRoutes.

**Operator options**
1. Amend the probe (operator amendment) so `auth` does not require `registerHealthRoutes` (e.g. register two literal
   routes instead), or
2. Authorise P3-02 to add `packages/api-core/src/routes/health-routes.ts` + export (adoption by createApp and the
   apps stays in P3-03), or
3. Run P3-03 and accept P3-02 as GREEN when re-run after P3-03 (the P3-06 aggregate re-runs p3-02).

P3-02 work itself is committed (registerPlatformAuth, api-core step-up module + tests, app.ts wiring, three
middleware/auth.ts deleted).

**Resolved 2026-12-10** by operator option 1 (commit 0eca328, probe registers literal /health,/ready). Re-run on
HEAD 0eca328: `bash docs/spec/pipeline-adr006-p3/checks/p3-02.sh` → `== GREEN — P3-02 exit-criteria met ==` (59 ok).
Two earlier re-runs in the same session went RED only on known load flakes, each green when re-run:
social-media `crud.test.ts:55` (500 on GET /api/v1/cases; file alone 14/14, full suite 672/672 via testdb.sh) and
kavach `events.connector.test.ts > TC-009-50` (60 s timeout under a 565 s full suite; file alone 9/9, 12.8 s).
Neither app's code is changed by P3-02. The kavach connector suite is flaky under load and should be tracked outside P3-02.
