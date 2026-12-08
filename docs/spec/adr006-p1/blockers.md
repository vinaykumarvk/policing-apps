# ADR-006 Phase 1 — blockers and escalations

## B-P1-03-1 (2026-12-09): "existing login/TOTP tests unchanged" contradicts D-P1-3 for one fixture

**Phase:** P1-03. **Oracle status:** GREEN (`bash docs/spec/pipeline-adr006-p1/checks/p1-03.sh` → `== GREEN — P1-03 exit-criteria met ==`; platform-api 226/226, authz green). Commit 5383d4d.

**Conflict.** The P1-03 goal prompt (docs/spec/pipeline-adr006-p1/prompts/P1-03.md) has two constraints that cannot both hold:

1. "Login inserts a row; readSession refuses unknown or revoked sids" (also phased-plan.yaml P1-03 requirement 1, D-P1-3).
2. "Existing login/TOTP tests stay unchanged and green" (also phased-plan.yaml P1-03 review_criteria).

`apps/platform-api/src/__tests__/reverify.test.ts` TC-052 "a session without ma (issued before the release) counts as stale" originally builds its cookie with `legacySessionCookie()`. That cookie's sid is the made-up value `"sess-legacy0000000000000000"`: no session row, not a uuid. The test expects a step-up launch to answer `302 /?reverify=1&next=…`, which means it treats that cookie as a signed-in session. Under (1) it is no session, and the gateway answers `302 /`. The only way to keep the file unchanged and green is to honour an unknown sid, which breaks (1).

**What was done (pending operator acceptance).** The smallest fixture change that keeps the test's intent: `legacySessionCookie` now signs a cookie without `ma` for a live sid obtained by `signIn()`. The assertions are unchanged. TC-052 tests the FR-015 step-up launch, which P1-07 removes, not login or TOTP verification. TC-050/TC-051 (TOTP reverify) and every login test (mfa-login.test.ts, auth-gateway.test.ts) are untouched.

Also changed: `apps/platform-api/src/__tests__/fr008-helpers.ts`. This is not a test; it is the shared fixture for the hierarchy, postings, registry-sync and delegation suites. Its `cookie(userId)` built session cookies with random non-uuid sids without logging in. It now inserts a live `platform_session` row first. No assertion changed and no test was deleted.

**Operator decision needed (one of):**
- (a) Accept the fixture adaptation as compliant with G-P1-004 (no test weakened). P1-03 stands as committed.
- (b) Treat TC-052 as covering removed behaviour (pre-release stateless sessions, launch exchange) and delete it under G-P1-004, listing it in a commit.
- (c) Revise the P1-03 constraint wording to "existing login/TOTP assertions unchanged".

An unknown sid must not be honoured as a way to restore the original fixture: that reopens exactly what D-P1-3 closes.
