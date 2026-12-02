# AP KAVACH P08 — escalation

*Branch `ap-kavach-p08` (base `1f10ff6`, sandbox, not pushed). Date 2026-12-02. Executor: phase-executor (Claude Opus 5.5).*

## Trigger

`escalate_when`: "An oracle (test, acceptance case, contract, LLD) appears wrong or contradicts another". Exit criterion **P08-X2** (`npm --workspace apps/api run test` → exit 0, "PUDA unaffected") cannot go green inside this phase's scope, because the PUDA suite already fails on the base commit for reasons unrelated to P08. All other criteria are green (see `docs/reviews/ap-kavach-P08-evidence.md` §4).

## Failing check

`bash docs/spec/ap-kavach/pipeline/checks/p08.sh` → `RED P08-X2` only (log `docs/spec/ap-kavach/pipeline/logs/checks/p08-20261202-142717/P08-X2.log`):
`Test Files 4 failed | 27 passed (31)`, `Tests 11 failed | 821 passed | 151 skipped (983)`.

## Evidence that the failure is pre-existing (not caused by P08)

Same throwaway DB (container `p08-db`, kavach-db:dev, port 56810; `puda` freshly migrated + seeded with `npm --workspace apps/api run migrate && … seed`, reset from a template before each run), same env (`NODE_ENV=test VITEST=true JWT_SECRET=<test> RATE_LIMIT_MAX=10000 ALLOWED_ORIGINS=http://localhost:5173 AADHAR_OTP_DEV_BYPASS=false`, as `.github/workflows/ci.yml` job `api-tests`):

| Code under test | Result |
|---|---|
| base `1f10ff6` (`packages/api-core`, `packages/nl-assistant` checked out from the base, dist rebuilt) | `Tests 11 failed \| 821 passed \| 151 skipped (983)` |
| P08 HEAD | `Tests 11 failed \| 821 passed \| 151 skipped (983)` |

The 11 failing tests are the same set in both runs (`src/api.test.ts` 2. Auth ×2, 11. Error cases ×3 + the dependent describe blocks 4–10; `src/ai.contract.test.ts` ×3; `src/profile.read-schema.test.ts` ×1; `src/submission.validation.integration.test.ts` ×2).

Root cause (hypothesis H-1, strongest): `apps/api/src/routes/auth.routes.ts:231-240` — `POST /api/v1/auth/login` now returns `{ user }` and sets the token only as a cookie (`setAuthCookie`); the tests read `body.token` (e.g. `apps/api/src/api.test.ts:172-176` "expect(body.token).toBeDefined()"), so every follow-up request is sent without a bearer token and answers 401 (`expected 401 to be 400/200`). The login-route change predates P08 (`git log -- apps/api/src/routes/auth.routes.ts`: `1757457`, `9764351`). P08 does not touch `apps/api` at all.

H-2 (rejected): file parallelism. Running only the four failing files gives the same 11 failures.

## Why not fixed here

- Making the tests read the cookie, or changing PUDA's login response, is PUDA auth behaviour outside P08's files_expected and outside "implementation-only" for this phase; editing the test assertions would be changing an oracle.
- The criterion as written ("exit 0") contradicts the base state; the intent ("PUDA unaffected") is met: identical results before and after, plus `nl-query-routes.puda.test.ts` (TC-004-01) green before and after the nl-query-routes change.

## Second, related oracle conflict (for the operator)

`docs/spec/ap-kavach/pipeline/checks/lib/fr001-verify.sh` (P01-X1) asserts `select count(*) from _migrations where filename like 'shared/%'` = **4**. P08's plan mandates `shared/011_prediction_log_route.sql`, so after P08 the count is **5** on app DBs (observed: `[MIGRATE] Applied: shared/011_prediction_log_route.sql` on dopams, forensic, social_media). A re-run of `checks/p01.sh` on top of P08 would go RED on that line. Not edited (pipeline harness is the independent oracle).

## Decision requested

1. P08-X2: accept "same result as base" as satisfying "PUDA unaffected", **or** schedule the PUDA login/test drift (H-1) as a separate repair item and re-run P08-X2 after it.
2. fr001-verify.sh: amend the shared-migration count to `>= 4` (or 5) once P08 is accepted.

Attempts: 1 implementation run; the P08-X2 result is unchanged by any P08 code (no retry would change it).
