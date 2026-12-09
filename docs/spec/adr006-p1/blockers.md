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

## B-P1-08-1 (2026-12-09): the frozen conformance rules cannot pass the P1-04..P1-07 cutover, and the session tables are dropped only in P1-09

**Phase:** P1-08. **Oracle status:** RED on four items. All four come from the facts below, and every other item is ok. Output of `bash docs/spec/pipeline-adr006-p1/checks/p1-08.sh`:
```
  ok   platform-api vitest: sso-cross-domain
  RED  node --test scripts/__tests__
  RED  enforce CF-TOKEN on the four domains
  RED  enforce CF-NO-LOCAL-LOGIN on dopams, forensic, social-media
  ok   report mode still exits 0
  ok   baseline regenerated (--baseline --check)
  RED  control: unmodified copy fails enforce
  ok   negative: local login re-added -> enforce exit 1
  ok   CI runs the enforce step
  ok   apps/platform-api typecheck
  ok   apps/platform-api vitest (full suite)
== RED — P1-08 not complete ==
```

**Fact 1: under the frozen conformance.json, CF-TOKEN cannot pass for any of the four domains.** The plan assumes it can: phased-plan.yaml:365 says "unmodified repo -> exit 0 for CF-TOKEN", and phased-plan.yaml:29 says conformance.json is not edited in Phase 1. The rule CF-TOKEN passes only on `authz-verifier-import` AND `authz-verifier-pinned` (conformance.json `named_conditions`):
- `authz-verifier-import` accepts only an import of `verifyPlatformToken | verifyDelegationForExchange | createDelegationAuth` from `@policing-platform/authz`. Since P1-04/P1-05/P1-06, every domain verifies through api-core `createPlatformTokenAuth`, which calls authz `verifyAccessToken` (`packages/api-core/src/auth/platform-token-auth.ts:21,244`). The domain imports are `apps/dopams-api/src/middleware/auth.ts:2`, `apps/forensic-api/src/middleware/auth.ts:3`, `apps/social-media-api/src/middleware/auth.ts:2` and `apps/kavach-api/src/auth/session.ts:20`. Kavach imports none of the three listed names (`apps/kavach-api/src/app.ts:7` imports only `createJwksResolver`).
- `authz-verifier-pinned` needs the literal `typ: expectedTyp` in `packages/authz/src/delegation.ts`. P1-07 removed it with the launch kind (`git show 5cf7dc4 -- packages/authz/src/delegation.ts`, diff line 279: `-      typ: expectedTyp,`). The verifier still pins typ, but now as `typ: DELEGATION_TOKEN_TYP` (`packages/authz/src/delegation.ts:419`). So this condition is false for every service, and identity-postings CF-TOKEN also turned `fail`.
- Result: `node scripts/check-platform-conformance.mjs --enforce CF-TOKEN --services dopams,forensic,social-media,kavach` prints `FAIL <svc> CF-TOKEN: No import of the @policing-platform/authz platform-token verifier.` for all four and exits 1.

**Fact 2: CF-NO-LOCAL-LOGIN cannot pass for dopams, forensic or social-media before P1-09.** phased-plan.yaml:365 expects only "kavach 015" to fail until P1-09. But the session and revocation tables of all three domains are created by migrations and dropped only by P1-09 (phased-plan.yaml:382). Current evidence:
- `apps/dopams-api/migrations/025_token_revocation.sql:1` and `027_session_activity.sql:1`
- `apps/forensic-api/migrations/024_token_revocation.sql:1`, `026_session_activity.sql:1` and `036_sub_ac_gaps.sql:19` (stepup_session)
- `apps/social-media-api/migrations/024_token_revocation.sql:1` and `026_session_activity.sql:1`

The new dropped-table rule (below) clears these as soon as P1-09's drop migrations exist. It cannot clear them in P1-08, because P1-08 may not add migrations (G-P1-002).

**Fact 3: `node --test scripts/__tests__/*.test.mjs` already had 12 failures at 5cf7dc4, before any P1-08 edit.** Regenerating the baseline fixed one. Eleven remain:
- `scripts/__tests__/adr006-inventory.test.mjs`, 4 tests: the committed `docs/spec/adr006-p0/inventory.json` is stale, and the Phase 0 facts it checks (identical `src/auth.ts`, kavach `issues-local-token`) were removed by P1-05/P1-06. This file is outside P1-08's files.
- `scripts/__tests__/sso-scrub-csp.test.mjs`, 4 tests: they cover the inline `#sso` fragment scrub that P1-07 deleted. This file is outside P1-08's files.
- `scripts/__tests__/check-platform-conformance.test.mjs`, 3 Phase 0 tests: "known facts … identity-postings passes CF-TOKEN" and the two fixtures that copy the real `delegation.ts`. Same cause as Fact 1. I left them unchanged.
- Also failing: the plan-mandated new test "enforce on the unmodified repo: CF-TOKEN passes …", which is Fact 1 itself.

**What P1-08 did (all committed together with this entry):**
- `apps/platform-api/src/__tests__/sso-cross-domain.test.ts`, green under `npm --workspace apps/platform-api run test -- sso-cross-domain`. Flow: one platform login, then one token per audience on the same session (same `sub`, same `sid`, typ at+jwt), then each domain built in-process with its own `buildApp` / `buildKavachApp` and the run's JWKS. `GET /api/v1/auth/me` answers 200 for that subject in all four domains. Cross-audience tokens are refused. `POST /api/v1/auth/login` is 404 in all four. After the platform logout, the token endpoint answers 401 AUTH_REQUIRED for every audience. No DB: stub query functions and pools.
- `scripts/check-platform-conformance.mjs`:
  - `--enforce <rules> --services <ids>` (also with `--root`). Exit 1 on any listed fail. A listed service that is not assessed also exits 1. Unknown ids or a half pair exit 2.
  - Dropped-table rule: a CREATE TABLE whose table a later migration in the same service's migrations dir drops is not evidence. Comment-aware, quoted and multi-table drops count, and a re-create counts again.
  - Report and `--baseline` output are byte-identical to the 5cf7dc4 script; I compared them with `cmp` on both outputs.
- 11 new fixture tests, all green, except the plan's unmodified-repo test (Fact 1).
- CI step: `node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN --services dopams,forensic,social-media,kavach`, in `.github/workflows/ci.yml` after the conformance tests. **It fails today because of Facts 1-2.** That is the honest state: CI turns red on this branch until the operator decides.
- `docs/spec/adr006-p0/conformance-baseline.json`, regenerated with `--baseline`. `--baseline --check` exits 0.

**Rejected workarounds (each games a frozen rule or leaves scope):**
- Re-adding a dead `const expectedTyp` to authz.
- Importing an unused `createDelegationAuth` in kavach.
- Teaching the checker extra verifier names outside conformance.json.
- Editing the P1-07-era tests in other files.
- Pulling the P1-09 drops forward.

**Operator decision needed:**
- (a) **CF-TOKEN:** a version-bumped catalogue amendment of conformance.json, lifting G-P1-001 for this change only. `authz-verifier-import` would also accept `createPlatformTokenAuth` from `@puda/api-core` and `verifyAccessToken` from authz. `authz-verifier-pinned` would read `packages/authz/src/access-token.ts` (`algorithms: ["EdDSA"]` at :264, `ACCESS_TOKEN_TYP` typ check, JWKS by kid) instead of the removed launch marker. Alternatively, accept that CF-TOKEN stays red until a later phase and amend p1-08.sh.
- (b) **CF-NO-LOCAL-LOGIN for dopams, forensic and social-media:** an oracle amendment that moves this enforce item (and the "control: unmodified copy" probe, which enforces both rules on dopams) to after P1-09, or runs P1-09 before P1-08's enforce gate. The CI step would then land, or start passing, with P1-09.
- (c) **The 8 out-of-scope script test failures:** let P1-08, or a P1-07 follow-up, regenerate `inventory.json` with its generator and retarget the Phase 0 inventory fact tests. Delete `sso-scrub-csp.test.mjs` under G-P1-004, since it covers the removed `#sso` scrub. The 3 Phase 0 conformance tests follow decision (a).

### Operator decision on B-P1-08-1 (2026-12-09): options (a), (b) and (c) accepted

- **(a) CF-TOKEN, catalogue amendment 1.1.0.** Committed by the operator as "adr006-p1 catalogue amendment (operator): …"; `catalogue.lock.json` re-locked at 1.1.0.
  - `authz-verifier-import` also accepts authz `verifyAccessToken`, or api-core `createPlatformTokenAuth` when `packages/api-core/src/auth/platform-token-auth.ts` imports and awaits authz `verifyAccessToken`.
  - `authz-verifier-pinned` requires the access-token verifier's pins: `algorithms: ["EdDSA"]`, a `header.alg`/`header.kid` check and `header.typ !== ACCESS_TOKEN_TYP`. For the delegation verifier it requires `typ: DELEGATION_TOKEN_TYP` in place of the removed `expectedTyp` marker.
  - Negative controls confirmed by fixture tests: removing the typ check, unpinning EdDSA, or api-core not calling `verifyAccessToken` each turn CF-TOKEN to fail. CF-TOKEN now passes for dopams, forensic, social-media, kavach and identity-postings.
  - `frozen_guard` (oracle amendment) allows changes to `conformance.json` and `catalogue.lock.json` only in commits with that subject and only with a `catalogue_version` bump.
- **(b) CF-NO-LOCAL-LOGIN moves to P1-09.** `p1-08.sh` now only requires that the rule's remaining evidence is session-table migrations. Its control run adds a scratch-only drop migration to the copied tree. `p1-09.sh` enforces CF-TOKEN and CF-NO-LOCAL-LOGIN on all four domains, checks that the conformance baseline and inventory are current, and runs `node --test scripts/__tests__`.
- **(c) Stale script tests.**
  - `docs/spec/adr006-p0/inventory.json` was regenerated with `scripts/adr006-inventory.mjs`. Its tests now assert the post-Phase-1 facts: no per-app `src/auth.ts`, no local token minting or domain login routes, and ADR Context items 1 and 5 reported as no longer holding.
  - `scripts/__tests__/sso-scrub-csp.test.mjs` was deleted, since the `#sso` scrub it covered was removed in P1-07.
  - The three Phase 0 conformance tests were updated for catalogue 1.1.0.
  - Not changed: the `nginx.conf` and `apps/kavach-ui/nginx.conf` CSPs still list the `sha256-` hash of the removed inline scrub script. This is harmless, but it is a follow-up.
