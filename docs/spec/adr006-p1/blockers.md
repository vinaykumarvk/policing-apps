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

## B-P1-05-1 (2026-12-09): user_account.password_hash is NOT NULL, so actors cannot be created without a password

**Phase:** P1-05. **Oracle status:** not run to completion. No P1-05 code change was made. The cutover cannot go GREEN without breaking a constraint, so I stopped before editing.

**The plan's assumption.** phased-plan.yaml P1-04 says "Actor upsert: INSERT ... ON CONFLICT (user_id) DO UPDATE on user_account (no password column written)". P1-05 says "seed scripts that set passwords (they seed actors only)". The P1-05 prompt adds "Seeds create actors only (no password, lockout or MFA columns)". D-P1-6 drops `password_hash` only in P1-09. All of these assume that a `user_account` row can exist without `password_hash` before P1-09.

**What the repo says.** `password_hash` is `NOT NULL` with no default in all three domains:
- `apps/dopams-api/migrations/001_init.sql:11`: `password_hash VARCHAR(256) NOT NULL,`
- `apps/forensic-api/migrations/001_init.sql:10`: same
- `apps/social-media-api/migrations/001_init.sql:19`: same

No later migration relaxes it. `grep -rln password_hash apps/{dopams,forensic,social-media}-api --include=*.sql` lists only the three `001_init.sql` files.

**Evidence (throwaway DB).** I ran a scratch probe through `bash docs/spec/pipeline-adr006-p1/checks/testdb.sh dopams zz-scratch-upsert` (fresh migrate and seed; the probe file was deleted afterwards and never committed). It ran api-core `DEFAULT_ACTOR_UPSERT_SQL` (`packages/api-core/src/auth/platform-token-auth.ts:80-83`):
```
SCRATCH upsert existing seeded actor (admin): ERROR 23502 null value in column "password_hash" of relation "user_account" violates not-null constraint
SCRATCH upsert new actor: ERROR 23502 null value in column "password_hash" of relation "user_account" violates not-null constraint
SCRATCH upsert platform sub with existing username: ERROR 23502 null value in column "password_hash" of relation "user_account" violates not-null constraint
SCRATCH password_hash column: [{"is_nullable":"NO","column_default":null}]
```
Postgres checks NOT NULL before it resolves ON CONFLICT, so the upsert fails even for an actor that already exists.

**Consequences if P1-05 proceeds as written:**
1. Every authenticated request through `createPlatformTokenAuth` with the default upsert gets `503 AUTH_STATE_UNAVAILABLE`. The suites cannot go green, and the deployed apps would refuse every user.
2. `scripts/seed.ts` in each app cannot create the `admin` actor that `src/test-global-setup.ts` probes. The INSERT needs `password_hash`, but `_assert.mjs forbidden` (seeds scan) bans that identifier and the constraint bans the column. With `password_hash` the seed is RED; without it the seed fails. Either way `api_green` is RED.
3. Fixing the schema in P1-05 would need a new domain migration. G-P1-002 allows migrations only in P1-02/P1-03 (platform-api) and P1-09.

Workarounds I rejected because they game the oracle or break a rule:
- A positional `INSERT ... VALUES` or `json_populate_record` that fills the column without naming it.
- DDL in the seed script.
- A placeholder hash.

**Second risk (not verified, the NOT NULL error fires first).** `username` is `NOT NULL UNIQUE` (`001_init.sql:10` dopams). The upsert resolves conflicts on `user_id` only. If a platform `sub` differs from the domain's existing local `user_id` for the same username (true for every pre-existing domain user unless P1-02 aligned the ids), the INSERT raises a unique violation on `username`, which also becomes a 503.

**Operator decision needed (one of):**
- (a) Let P1-05 add one forward-only, non-destructive migration per domain (dopams, forensic, social-media): `ALTER TABLE user_account ALTER COLUMN password_hash DROP NOT NULL`. Amend G-P1-002 to list P1-05. The column is still dropped in P1-09 per D-P1-6.
- (b) Move that NOT NULL relaxation into a re-run of an earlier phase, or into a new phase before P1-05.
- Under either option, also decide how the existing domain `user_id`s map to the platform `sub` (the second risk above): align the ids, or let the actor upsert match on `username`.

**Update (same day): code cutover done up to the blocker.** I did everything B-P1-05-1 does not block. The three apps now use `createPlatformTokenAuth` only. Their local routes, `src/auth.ts`, the step-up session code and the local MFA hook are gone, and forensic step-up reads `stepupAt`. The DB-backed suites mint platform tokens. The apps use api-core `updateFirstUpsertActor`, which refreshes a known actor with a plain UPDATE and never names a credential column, so existing actors work today. A first-sight actor still goes through the default INSERT and gets 503 until the column is relaxed.

The only P1-05 oracle items still RED are the three "seeds/scripts set no passwords" checks. The seeds keep writing `password_hash` because the schema requires it. Once the operator decides, the remaining change is:
- the per-app migration;
- removing `hashPassword` and `password_hash` (and the social-media lockout reset) from the three `scripts/seed.ts`.

## Operator decisions (2026-12-09, recorded by the operator's session after the P1-05 hard stop)

**B-P1-03-1 -> (a) accepted.** The fixture adaptation in reverify.test.ts and fr008-helpers.ts keeps every assertion; an unknown sid stays refused. P1-03 stands as committed (5383d4d).

**B-P1-05-1 -> (a) accepted, plus identity mapping by username.** Recorded as D-P1-7 and D-P1-8 in phased-plan.yaml:
- D-P1-7: P1-05 adds exactly one forward-only, non-destructive migration per domain (dopams, forensic, social-media): `ALTER TABLE user_account ALTER COLUMN password_hash DROP NOT NULL`. The column is still dropped in P1-09. G-P1-002 now lists P1-05 for this file only.
- D-P1-8: a domain resolves a platform user to its local actor by exact username (as the retired launch exchange did). When a user_account row with that username exists, request.authUser.userId is that row's user_id, so existing foreign keys and history keep pointing at the same actor; otherwise a new actor is inserted with user_id = sub. The upsert never raises on the username unique key.

Oracle amendment (operator, same day): p1-09.sh checks the "irreversible + pg_dump" header only on new migrations that drop something (the D-P1-7 file drops nothing); p1-05.sh asserts the D-P1-7 migration; oracle_guard accepts oracle.sha256 changes only from commits whose subject starts "adr006-p1 oracle amendment (operator):" and that touch nothing outside docs/spec/.

**B-P1-05-1 resolved (2026-12-09).** D-P1-7 migrations added (dopams 070, forensic 051, social-media 073, each the single `ALTER TABLE user_account ALTER COLUMN password_hash DROP NOT NULL`). D-P1-8 implemented as api-core `usernameMappedUpsertActor` (replaces the interim `updateFirstUpsertActor`). Seeds write no credential or lockout column. `bash docs/spec/pipeline-adr006-p1/checks/p1-05.sh` → `== GREEN — P1-05 exit-criteria met ==`.
