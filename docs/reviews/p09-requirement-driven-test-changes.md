# P09 — requirement-driven test changes (not oracle defects)

Recorded per AC-001-3 / phase-executor rules: no test was deleted, skipped or weakened to go green. Each change below
follows a requirement (contract) change, not a failing implementation.

| Date | Test | Change | Driver |
|---|---|---|---|
| 2026-12-03 | `apps/kavach-api/src/__tests__/platform-sso.test.ts` "TC-006 (kavach) valid exchange and session shape" | Previously asserted the 200 body's `token` equals the `kavach_session` cookie value; now asserts the body is `{ user }` only and does not contain the session token (the cookie assertions — HttpOnly, SameSite=Strict, Max-Age 900, Path=/kavach/, iss = aud = kavach, exp − iat ≤ 900 — are unchanged). Stricter, not weaker. | Contract amendment on `feat/ap-kavach-p01` (coordinator, 2026-12-03): the kavach SSO exchange (API-KAV-AUTH-001) returns only `user` — cookie-only session; security review M-2 |
| 2026-12-03 | `e2e/tests/kavach/kavach-fixtures.ts` (browser mock of kavach-api) | The mocked exchange answers `{ user }` plus Set-Cookie (was `{ user, token }`); the unused fake-token helper was removed. kavach-ui no longer reads any token (`apps/kavach-ui/src/auth/session.ts`). | Same amendment |
