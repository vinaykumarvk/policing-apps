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

## B-P3-04-1 — platform-api suite RED on a pre-existing sso-cross-domain expectation (hotfix 3617062), not on P3-04 (2026-12-10)

**Condition (_rules.md):** the oracle cannot go GREEN without an edit outside P3-04's files (a test expectation in
`apps/platform-api/src/__tests__/sso-cross-domain.test.ts`, which P3-04 neither owns nor touches).

**Oracle run** `bash docs/spec/pipeline-adr006-p3/checks/p3-04.sh` (working tree = P3-04 commit below): every line `ok`
(93) — chassis copies/migrate, `schema.sh verify` GREEN, `schema.sh image` GREEN (all five images build; dopams,
forensic, social-media, platform, kavach byte-identical to fixtures and idempotent), api-core typecheck + full suite,
platform-api typecheck, dopams/forensic/social-media migrate + seed + typecheck + full suite, kavach typecheck + full
suite — except one line:
`RED  apps/platform-api vitest (full suite)` — Test Files 1 failed | 25 passed (26), Tests 1 failed | 239 passed (240):
`src/__tests__/sso-cross-domain.test.ts:238` (forensic /auth/me)
`-   "userId": "user-forensic_analyst"` / `+   "userId": "36ba83c8-5cc1-55dd-92a0-9ca1e71a98f9"`. Deterministic
(same result in three runs; the oracle's retry also RED).

**Cause (pre-existing, in the Phase 3 base):** hotfix `3617062` "fix(api-core): map platform subs to a UUID actor id
on first sight" changed `usernameMappedUpsertActor` to insert `platformSubToActorId(sub)`
(`packages/api-core/src/auth/platform-token-auth.ts:116,144`): `user-<uuid>` → `<uuid>`, anything else → a stable v5
UUID. The test's sub is `user-forensic_analyst` (not a UUID), its stubbed `INSERT INTO user_account` returns
`user_id = params[0]` (test lines 33-38), so forensic now reports the v5 UUID while the test still expects the sub
(comment at line 237: "the actor is inserted with user_id = sub", i.e. the pre-hotfix D-P1-8 contract).
`git merge-base --is-ancestor 3617062 adr006-p3-base` → true. No P3 oracle before P3-04 runs the platform-api suite
(`grep platform-api checks/p3-0*.sh` → only p3-04.sh:12 and p3-06.sh), so it surfaced here first.
P3-04 changes nothing on the test's path: `git diff HEAD --stat` over apps/{dopams,forensic,social-media}-api,
packages/api-core/src/auth, packages/authz, apps/platform-api/src/auth shows only package.json "migrate" lines and the
deleted migrate-runner/scripts/migrate copies; the test mocks every domain `db` module and imports `app.ts` (unchanged).

**Operator options**
1. Authorise updating the expectation in `sso-cross-domain.test.ts` to the hotfix contract (forensic/dopams/
   social-media actor id = `platformSubToActorId(sub)`, i.e. a UUID; the sub stays asserted via the token claims), in
   P3-04 or as an operator fix; or
2. Change the test fixture's platform sub to the platform's real `user-<uuid>` form so the mapping is observable
   (`userId` = the uuid); or
3. Accept P3-04 as GREEN on the remaining evidence and fix the test before P3-06 (whose aggregate re-runs p3-04).

P3-04 work itself is committed with this entry.

**Resolved 2026-12-10** within P3-04 (files_expected lists "kavach/platform tests"), option 1. The expectation in
`apps/platform-api/src/__tests__/sso-cross-domain.test.ts` now asserts the hotfix contract exactly:
`userId = platformSubToActorId(sub)` (ACTOR_ID, also asserted to be a UUID); the sub is still asserted on every token
(`[...subs]` = [USER_ID]). The failing audience was the first domain in the loop (all three domains use
usernameMappedUpsertActor). File alone: Tests 1 passed (1). Re-run of `bash docs/spec/pipeline-adr006-p3/checks/p3-04.sh`:
`== GREEN — P3-04 exit-criteria met ==` (schema parity verify GREEN, image GREEN; platform-api full suite ok;
social-media GREEN on retry, the known crud.test.ts GET /api/v1/cases load flake from B-P3-02-1).

## B-P3-05-1 — frozen catalogue still lists the deleted ai-signoff-registry.ts files (2026-12-10; non-blocking for the P3-05 oracle)

**Conflict in the plan:** D-P3-6 and the P3-05 oracle (`_chassis.mjs copies signoff`, CATS.signoff = `ai-signoff-registry.ts`)
require that no `apps/*-api/src/ai-signoff-registry.ts` exists. G-P3-001 freezes
`packages/api-integrations/src/platform-catalogue/**`, and `services.json:55-57` (service `ai-gateway`,
`origin.refs`) still lists `apps/{dopams,forensic,social-media}-api/src/ai-signoff-registry.ts`.

**Effect:** `packages/api-integrations/src/__tests__/platform-catalogue.services.test.ts:58` ("repo-path origins exist on
disk") fails: `AssertionError: ai-gateway apps/dopams-api/src/ai-signoff-registry.ts: expected false to be true`
(`npx vitest run src/__tests__/platform-catalogue.services.test.ts` → Tests 1 failed | 8 passed). No P3 oracle runs the
api-integrations suite (`grep -rn api-integrations docs/spec/pipeline-adr006-p3/checks/` → only `_lib.sh:8` CAT path).
`node scripts/check-platform-catalogue.mjs` (frozen_guard) stays OK. The test was neither edited nor skipped (G-P3-004).
The handlers now live in `apps/*-api/src/ai-signoff-handlers.ts`; the plumbing in `packages/ai-signoff/src/domain.ts`.

Pre-existing, same class: `node --test scripts/__tests__/adr006-inventory.test.mjs` was already RED (5 failing, incl.
"migrate-runner.ts and ai-signoff-registry.ts are recorded as diverged") after P3-01/P3-04 deleted logger.ts /
migrate-runner.ts; it re-scans the live tree against the committed Phase 0 inventory.

**Operator options**
1. A catalogue amendment (operator only) replacing the three refs with `apps/*-api/src/ai-signoff-handlers.ts` (or
   dropping them in favour of `packages/ai-signoff`), with the catalogue lock re-pinned; or
2. Record it in the P3-06 exit report as a known catalogue drift and amend in Phase 4.
