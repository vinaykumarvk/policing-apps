# AP KAVACH P09 — kavach-api skeleton, kavach SSO, kavach-ui shell, kavach DB role split: evidence

Branch `ap-kavach-p09` (base `feat/ap-kavach-p01` @ `ccdb2d4`). Check: `bash docs/spec/ap-kavach/pipeline/checks/p09.sh`
→ **exit 0, GREEN** (2026-12-03 06:36, fresh `test-env.sh up`, log dir `docs/spec/ap-kavach/pipeline/logs/checks/p09-20261203-063659`).

## 1. Phase-executor block

```text
objective: Stand up apps/kavach-api (api/worker mode, migrate runner with allow-list, readiness, audit, kavach SSO
  exchange), the kavach DB with gate + kavach runtime grants (kavach_api cannot read analytics.risk_score), the
  kavach-ui shell (SCR-001), the kavach Playwright config and the test docker compose; AM-FLAKY-TC044.
changed_files: see §3 (6 commits, §2)
tests_run:
  - kavach-api: 7 files / 72 tests (platform-sso, platform-sso-chain, posting-change, authz-matrix, migrate,
    startup-guard, skeleton) on a fresh kavach-db:dev container built the CAV-B05 way (TH-DB-READY)
  - platform-api: all 21 files (incl. new delegation-tokens.test.ts 9/9); packages/authz delegation 37 + 3 new
  - packages/api-core: 10 files / 131 tests (incl. idempotency-race.test.ts, 50-run loops)
  - kavach-ui unit: 11/11; e2e kavach config: 42 passed (mobile-en, mobile-te, desktop-en; 0 skipped)
  - a11y config: 30/30 incl. kavach-a11y + kavach-a11y-mobile (en + te)
  - node --test scripts/__tests__/sso-scrub-csp.test.mjs 4/4 (kavach-ui case added)
  - baseline TS-FR001-INT-01 on a fresh env after the last api-core change: dopams 420/420, forensic 435/435,
    social-media 578/578, DB_READY in all three
  - forensic TC-044 x20 (in p09.sh): ok
results: p09.sh GREEN, every criterion ok (§5)
traceability_updates: §6 (docs/spec/traceability.json absent — table here)
remaining_risks: §8
verification_gaps: §9
```

## 2. Commits

| SHA | Subject |
|---|---|
| `f0a99e0` | idempotency replay race fix (AM-FLAKY-TC044) |
| `2a35185` | shared exchange hooks for kavach, verifyDelegationForExchange, createApp licence-safe options |
| `8ac96be` | kavach-api skeleton, kavach DB migrate + role split, kavach SSO exchange |
| `50a6e22` | kavach registry entry and aud=kavach delegation token at launch (FR-008 §6) |
| `70c082a` | kavach-ui shell (SCR-001), SsoGate, en/te full-language switch, kavach Playwright config |
| `31c8803` | security review fixes, migrate waits for a starting DB, DB-clock session inactivity |

## 3. Changed files → spec

| Area | Files | Spec |
|---|---|---|
| kavach-api skeleton | `apps/kavach-api/{package.json,tsconfig.json,vitest.config.ts}`, `src/{index.ts,worker.ts,app.ts,config.ts,db.ts,audit.ts,migrate-runner.ts,test-global-setup.ts}`, `src/health/api-readiness.ts`, `src/auth/{principal.ts,delegation-store.ts,session.ts,sso-nonce.ts}`, `src/routes/auth.routes.ts`, `scripts/migrate.ts` | FR-004 D-4.17, §4.1–4.8; FR-015 §2.3a, D-6, D-8; FR-008 §9.1 |
| migrations | `apps/kavach-api/migrations/001_kavach_schema.sql` (byte copy), `002_post_signoff.sql` (byte copy), `migrations-grants/grants.sql` (= schema-roles "gate runtime" + "kavach runtime", asserted in migrate.test.ts:74) | FR-004 §4.8; FR-015 WP-6; CAV-B05 |
| image / test infra | `Dockerfile.kavach-api`; `deploy/kavach-demo/docker-compose.test.yml`, `deploy/kavach-demo/test-init/10-kavach-test-db.sh` | FR-004 §4.9; FR-007 §3.4 |
| authz | `packages/authz/src/delegation.ts` (`verifyDelegationForExchange`) | FR-015 §2.3a step 2 |
| api-core | `auth/platform-sso.ts` (additive options consumeNonce/onIssued/responseUser, verified context, async generateToken), `app-builder.ts` (VALIDATION_ERROR mapping; compression/Swagger UI opt-out + devDependencies), `middleware/idempotency.ts`, `middleware/auth-middleware.ts` (DB-clock inactivity), `package.json` | FR-015 §2.3; TG-LICENCE; AM-FLAKY-TC044 |
| platform-api | `app-registry.ts` (kavach entry, AP tenant), `auth/launch-routes.ts` (kavach builder + dlg mint), `auth/gateway.ts` (delegation roles), `auth/gateway-env.ts` (DELEGATION_LAUNCH_TTL_SECONDS) | FR-008 §6.1–6.2, §16 step 6 |
| kavach-ui | `apps/kavach-ui/{package.json,vite.config.ts,vitest.config.ts,tsconfig.json,index.html,nginx.conf}`, `src/{main.tsx,App.tsx,SsoGate.tsx,routes.tsx,i18n.ts,app.css,design-system.css}`, `src/auth/{session.ts,sso.ts,relaunch.ts}`, `src/components/{AppShell.tsx,Notices.tsx,LanguageSwitcher.tsx}`, `src/locales/{en,te}.ts` | UX SCR-001, §3, §10; FR-016 §3–4; FR-015 §2.5, WP-4; FR-008 §9.4 |
| e2e | `e2e/playwright.kavach.config.ts`, `e2e/tests/kavach/{shell.spec.ts,kavach-a11y-smoke.spec.ts,kavach-fixtures.ts}`, `e2e/playwright.a11y.config.ts` (kavach projects) | TE-PLAYWRIGHT-KAVACH; TS-UI-A11Y-01 |
| root | `package.json` (build:kavach-ui, test:kavach-api, test:e2e:kavach), `package-lock.json`, `scripts/__tests__/sso-scrub-csp.test.mjs` | — |

Interpretations (no oracle edited):
- **kavach has no local user table or `sso_launch_nonce`** (schema-kavach.sql). The exchange maps the user from the launch claims (`u`, `d`) and takes roles from the verified delegation token; the single-use nonce is recorded as an append-only `kavach.audit_event` row (`auth.platform_sso`, request_id = jti) under a transaction advisory lock (`src/auth/sso-nonce.ts`) — DB-backed, replica-safe, and it is the exchange's NFR-5 audit record. `PLATFORM_SSO_NO_LOCAL_USER` therefore never occurs for kavach.
- **Delegation token presented to kavach-api** → 403 `DELEGATION_TOKEN_AUDIENCE` on every protected route (FR-012 §4 names `/api/v1/ai-outputs*`; auth-matrix `delegated_officer` = deny on all kavach rows).
- **Return to the platform** = `/` and silent re-launch = `/domains/kavach` (same origin, FR-007 §3.3); `/api/v1/kavach/config.platformLaunchUrl` (FR-008 A-5) is not built yet (FR-006).
- **Delegation roles** = template id resolved from the persona (`platform_admin` → `platform_administrator`) + active posting role templates.
- **Licence**: `@fastify/compress` / `@fastify/swagger-ui` pull BlueOak-1.0.0 packages (not in DEP-POLICY allow-list). kavach-api runs `createApp` with `compression:false, swaggerUi:false`; the plugins are loaded on demand and moved to api-core devDependencies (domain apps declare them themselves, unaffected).
- FR-004 §3 lists FR-005/006/009 dependencies (libpg-query, kafkajs, S3) in the "exact" package.json; they are left to those phases (not used, not installed).

## 4. Exit criteria → command output (log dir `…/p09-20261203-063659`)

| ID | Expectation | Evidence |
|---|---|---|
| P09-X1 | 2nd run 0 applied; allow-list skip lines | `P09-X1.log`: `Skipped (allow-list): shared/001_config_governance.sql`, `…/005_idempotency_cache.sql`, `Done. Applied 0 new migration(s).`; order asserted in `apps/kavach-api/src/__tests__/migrate.test.ts:51` |
| P09-X2 | exit 0 | `P09-X2.log`: `Test Files 7 passed (7)`, `Tests 72 passed (72)` |
| P09-X3 | permission denied | check line `ok P09-X3 denied: kavach_api: SELECT FROM analytics.risk_score`; TC-079 `migrate.test.ts:88` |
| P09-X4 | exit 0 on 3 projects | `P09-X4.log`: `42 passed` |
| P09-X5 | 0 failed | `P09-X5.log`: `RESULT: 233 passed, 0 failed`, `PASS — all closure checks hold`, check-locales 0 errors |
| P09-AM-TC044 | 20 consecutive passes | check line `ok P09-AM-TC044 … x20, no flake`; race suite `packages/api-core/src/__tests__/idempotency-race.test.ts:67` (50 runs each) |

## 5. Last output of `bash docs/spec/ap-kavach/pipeline/checks/p09.sh` (2026-12-03 06:36, exit 0)

```text
== P09 exit-criteria ==
  ok   apps/kavach-api/package.json … ok deploy/kavach-demo/docker-compose.test.yml   (11 artefacts)
  ok   001_kavach_schema.sql byte copy
  ok   002_post_signoff.sql byte copy
  ok   P09-ENV test stack: kavach-db up
  ok   P09-X1 kavach migrate #1
  ok   P09-X1 kavach migrate #2
  ok   P09-X1 second run applied nothing
  ok   P09-X1 allow-list skip lines (001_config_governance, 005_idempotency_cache)
  ok   P09-X2 kavach-api test
  ok   P09-X3 denied: kavach_api: SELECT FROM analytics.risk_score
  ok   P09-X4 playwright kavach shell (mobile-en, mobile-te, desktop-en)
  ok   P09-X5 verify.sh + validate.py + check-locales
  ok   P09-V authz delegation + platform-api delegation-tokens/launch/registry
  ok   P09-V a11y + i18n usage
  ok   P09-V error-code closure + licences
  ok   dir apps/kavach-ui/src
  ok   P09-UI no px media-query breakpoints in apps/kavach-ui/src (0)
  ok   P09-UI no 100vh in apps/kavach-ui/src (0)
  ok   P09-UI CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src (0)
  ok   P09-AM-TC044 forensic idempotency replay (TC-044) x20, no flake
  HUMAN security-review: kavach exchange needs launch + aud=kavach delegation token, server-side only; kavach-ui renders no credential form
== GREEN — P09 exit-criteria met ==
```

An earlier run (06:16 log dir `p09-20261203-031659`) was RED on X1 (migrate raced the fresh container's init phase —
fixed: `scripts/migrate.ts` waits ≤ 90 s for a starting DB) and on P09-V / TC-044 run 18. The TC-044 failure was
diagnosed as `SESSION_INACTIVE` 401s: api-core compared the DB-written `last_activity_at` with the host `Date.now()`,
so Docker-VM clock drift > 15 min invalidated fresh sessions — fixed by computing inactivity on the DB clock
(`packages/api-core/src/middleware/auth-middleware.ts`). The P09-V a11y failure coincided with a concurrent heavy run
on the same host (tests took 17 min); standalone and in the final check it passes 30/30.

## 6. Traceability (TC / acceptance → test file:line)

| Case | Test |
|---|---|
| FR-015 TC-030a, FR-008 TC-060 (kavach), AT-FR008-05 (exchange part) | `apps/kavach-api/src/__tests__/platform-sso.test.ts:34` |
| FR-015 TC-030b (+ review M-1 pairing) | `platform-sso.test.ts:58` |
| FR-015 TC-030c (dlg server-side, logout) | `platform-sso.test.ts:115` |
| FR-015 TC-006/007/008 (kavach) | `platform-sso.test.ts:142`, `:199` |
| FR-015 TC-011 (kavach audience), TC-014/015 | `platform-sso.test.ts:226` |
| TS-FR012-INT-02 (kavach refuses dlg on /ai-outputs*; launch delivers aud=kavach token; sub mismatch) | `platform-sso.test.ts:253`, `platform-sso-chain.test.ts:43`, `platform-api/src/__tests__/delegation-tokens.test.ts:86` |
| FR-015 TC-045 (kavach api + worker), AM-015-3 | `apps/kavach-api/src/__tests__/startup-guard.test.ts:46` |
| FR-015 TC-079, TC-073 (kavach), CAV-B05 | `migrate.test.ts:88`, `:98`, `:119` |
| FR-004 skeleton (allow-list, readiness, audit hook, config) | `migrate.test.ts:50`, `skeleton.test.ts:14`, `:41`, `:72` |
| FR-008 TC-051 / AT-FR008-16, TC-018 kavach row | `delegation-tokens.test.ts:54` |
| FR-008 TC-052, TC-053, TC-054 | `delegation-tokens.test.ts:85`, `:134`, `:147` |
| FR-008 TC-062 / AT-FR008-10, TS-FR008-INT-02 (kavach) | `apps/kavach-api/src/__tests__/posting-change.test.ts:56` |
| TS-AUTHZ-01 (shell routes) | `apps/kavach-api/src/__tests__/authz-matrix.test.ts:77`, `:99` |
| FR-008 TC-UI-011 / AT-FR008-E03 | `e2e/tests/kavach/shell.spec.ts:26` |
| AT-FR008-E04 | `shell.spec.ts:151`; unit `apps/kavach-ui/src/__tests__/i18n.test.tsx:143` |
| FR-015 TC-UI-006 / AT-FR015-E04 | `shell.spec.ts:110` |
| FR-015 TC-UI-008 (kavach) | `shell.spec.ts:43`; `scripts/__tests__/sso-scrub-csp.test.mjs` (kavach case) |
| FR-016 TC-019, TC-023 (+ TC-015..018, TC-024 kavach) | `apps/kavach-ui/src/__tests__/i18n.test.tsx:44`, `:113` |
| FR-016 TC-UI-003 / AT-FR016-02 | `shell.spec.ts:211` |
| FR-016 TC-UI-004 | `shell.spec.ts:277` |
| FR-016 TC-UI-006 / TS-UI-A11Y-01 (kavach shell) | `e2e/tests/kavach/kavach-a11y-smoke.spec.ts` |
| AT-FR008-06/07/08 | scope helpers `requireScope` / `assertWithinScope` (`apps/kavach-api/src/auth/principal.ts`) exercised in `posting-change.test.ts:56,85`; data routes arrive with P11–P17 (gap §9) |
| AM-FLAKY-TC044 | `packages/api-core/src/__tests__/idempotency-race.test.ts:67`; forensic `crud.test.ts:282` x20 |

## 7. Security review (fresh-context subagent, report-only, diff ccdb2d4..HEAD) — findings → fix

No CRITICAL/HIGH. Verified sound: delegation verification (EdDSA, typ dlg+jwt, aud, maxTokenAge), sub match, no token in logs/URLs, cookie flags, nonce race (advisory lock), CSP hash, return-route regex, no credential form, grants byte copy, guard in both modes.

| ID | Sev | Finding | Disposition |
|---|---|---|---|
| M-1 | MED | Delegation token not bound to its launch (old dlg + new launch could mix roles/scope) | **Fixed** `31c8803`: dlg postings must equal launch postings (`auth.routes.ts` `sameScope`); test `platform-sso.test.ts` "earlier launch … 401" |
| M-2 | MED | Exchange returns the session token in the JSON body (readable by same-origin script) | **Not changed — contract**: `SessionResponse.token` is required by api.openapi.yaml (API-KAV-AUTH-001). kavach-ui reads only `exp` in memory and never stores it. Amendment requested: optional token / `expiresAt` for browser clients (operator item) |
| M-3 | MED | Default Dockerfile CMD runs migrate in the runtime container | **Not changed — LLD**: FR-004 §4.9 specifies this CMD; the demo bundle overrides it and runs migrations as owner from install.sh (FR-007). Noted for P19 |
| L-1 | LOW | Cookie Path=/ on the shared origin | **Fixed**: `Path=/kavach/` (`session.ts` `SESSION_COOKIE_PATH`), asserted `platform-sso.test.ts:161` |
| L-2 | LOW | Secure cookie / required secret keyed on NODE_ENV=production (fail open if unset) | **Fixed**: relaxed only for development/test (`isDevOrTest`) |
| L-3 | LOW | No JWT_SECRET minimum length | **Fixed**: ≥ 32 bytes outside dev/test |
| L-4 | LOW | SSO rate limit per IP without trustProxy | **Open** (proxy config is P19/FR-007): operator item |
| I-1 | INFO | Idempotency key not scoped per caller (pre-existing) | Open, pre-existing; recorded |
| I-2 | INFO | Unknown persona passed through as a role | **Fixed**: dropped (`gateway.ts` `delegationRolesFor`), test `delegation-tokens.test.ts` |
| I-3 | INFO | Test-only "test" passwords in docker-compose.test.yml | Accepted: LLD test literal, 127.0.0.1 only, throwaway |
| I-4 | INFO | In-process deny-list / delegation store | Accepted, operator O-8 (sticky sessions) |

## 8. Remaining risks
- In-memory delegation store and logout deny-list (single api replica or sticky sessions, FR-015 O-8).
- Session token in the exchange body (M-2) until the contract allows omitting it.
- kavach-api ships without HTTP compression (proxy must compress) and without Swagger UI.
- `routeChanges` focus counter is module-level (dev StrictMode may focus h1 on first load).
- Telugu strings are UX drafts (FR-016 O-1 native review).

## 9. Verification gaps
- e2e runs kavach-ui against a browser-mocked kavach-api; the real token chain platform launch → kavach exchange is covered at API level (`platform-sso-chain.test.ts`), not in a browser with a live platform-api.
- AT-FR008-06/07/08 and AT-FR008-05 data endpoints need the data routes of later phases; P09 provides `requireScope`/`assertWithinScope` only.
- TS-AUTHZ-01 service-role cells (svc_*) assert "refused (401/403)" because kavach-api has no service credential type yet (FR-012/FR-013).
- `Dockerfile.kavach-api` was not built in this session (compiled `dist/scripts/migrate.js` was run against the compose DB).
- No `docs/spec/traceability.json` exists; traceability is §6.

## 10. Operator items
- Release: sticky sessions at the proxy if kavach-api api mode has > 1 replica (FR-015 O-8).
- Contract amendments requested (not applied): `SessionResponse.token` optional for cookie clients (M-2); BlueOak-1.0.0 in DEP-POLICY or confirm the compression/Swagger-UI opt-out for new services; `KavachClientConfig.platformLaunchUrl` (FR-008 A-5) still pending.
- `trustProxy` / per-client SSO rate limit behind kavach-proxy (L-4) — P19.
- Native Telugu review of kavach-ui strings (FR-016 O-1).

## 11. Round 2 (coordinator, 2026-12-03)

- **M-2 closed:** merged `feat/ap-kavach-p01` @ `85f04de` (contract: API-KAV-AUTH-001 v6, `SessionResponse` = `{user}` only, cookie Path=/kavach/). `registerPlatformSsoRoute(..., omitTokenInBody: true)` for kavach (`packages/api-core/src/auth/platform-sso.ts`; domain apps unchanged until P12); kavach-ui reads no token and schedules the re-launch at exchange time + 15 min. TC-006 now asserts the body is `{user}` and contains no token — recorded in `docs/reviews/p09-requirement-driven-test-changes.md`. Commits `1b859c7`, merge `0784f89`.
- **Nonce single-use under concurrency:** `apps/kavach-api/src/auth/sso-nonce.ts` runs, in ONE transaction, `pg_advisory_xact_lock(hashtextextended('kavach-sso:'||jti, 9615))` → existence check on `kavach.audit_event (actor, action, request_id)` → INSERT → COMMIT. Concurrent exchanges of the same jti serialise on the lock; each statement under READ COMMITTED sees the committed row of the winner, so exactly one inserts (a hash collision only serialises unrelated nonces, never merges them). Tests: 5 concurrent HTTP exchanges over two app instances → one 200, four 401 REPLAYED, one row (`platform-sso.test.ts:199`); 20 concurrent `consumeLaunchNonce` calls on separate connections → exactly one `true`, one row.
- **Process-local state (why sticky sessions / single replica):** (a) delegation store — the raw aud=kavach token per session (needed by FR-012 later; a replica without it reports "delegation unavailable", fail-closed); (b) logout jti deny-list — **security-relevant**: a logged-out cookie stays valid on other replicas until its exp (≤ 15 min); (c) `@fastify/rate-limit` in-memory store — **security-relevant**: the 10/min/IP SSO limit and global limits are per replica (N replicas → N× budget), and without `trustProxy` all users behind kavach-proxy share one bucket (review L-4). Not in memory: the launch nonce (DB, replica-safe), sessions (stateless JWT). Before > 1 replica: DB deny-list + shared rate-limit store (or sticky sessions as the stop-gap, operator O-8).
- `platformLaunchUrl` (API-KAV-CFG-001 v4) belongs to `GET /api/v1/kavach/config`, which is implemented with FR-006 (P14); kavach-ui keeps the same-origin `/domains/kavach` until then.
- Re-run on a fresh env after the merge: `p09.sh` **exit 0, GREEN** (log `p09-20261203-064641`: X2 73/73, X4 42 passed, TC-044 x20 ok).
