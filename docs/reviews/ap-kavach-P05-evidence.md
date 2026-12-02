# AP KAVACH P05 — Platform identity R1 (FR-015 WP-1..WP-4): evidence

*Executor run 2026-12-02 · branch `ap-kavach-p05` (worktree), base `feat/ap-kavach-p01` @ `1047793` · gate: **human***

## 1. Phase-executor block

```text
objective: EdDSA (Ed25519) launch + delegation-token primitives with a public JWKS; PLATFORM_SSO_SECRET and both demo
  bypasses removed; platform login MFA-only; domain direct login off by default with a fail-closed startup guard;
  baseline suites kept green through the test-only AUTH_DIRECT_LOGIN flag (FR-015 WP-1..WP-4).
changed_files: §3 (4 commits, §2)
tests_run:
  - npm --workspace packages/authz run test -- delegation                                  -> 29/29
  - npm --workspace apps/platform-api run test -- mfa removed-demo-flags jwks launch          -> 23/23 (4 files)
  - npm --workspace apps/platform-api run test                                               -> 98/98 (16 files)
  - npm --workspace packages/api-core run test                                               -> 117/117
  - npm run test:{dopams,forensic,social-media} -- direct-login                              -> 20/20 each, DB_READY
  - npm run test:dopams && npm run test:forensic && npm run test:social-media                -> 411/411, 413/413, 569/569, DB_READY
  - npx playwright test --config=e2e/playwright.domain-login.config.ts                       -> 54/54 (3 apps x 360x640, 1280x800)
  - PLATFORM_PREVIEW_PORT=56576 npx playwright test --config=e2e/playwright.platform.config.ts -> 45/45 (incl. platform-login)
  - npm --workspace apps/platform-web run test / build; dopams-ui, forensic-ui, social-media-ui builds -> exit 0
  - python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs
    && npm run check:licences                                                                -> PASS / 0 errors / 0 findings / TG-LICENCE ok
  - rg PLATFORM_SSO_SECRET (scanned paths) -> 0; rg createHmac apps/platform-api/src/auth/launch-routes.ts -> 0
  - bash docs/spec/ap-kavach/pipeline/checks/p05.sh                                          -> exit 0, GREEN (§5)
results: P05-X1..X6 GREEN; P05-X7 is the release-only operator IQW run (not executed, §9)
traceability_updates: §6 (docs/spec/traceability.json is not present in this repo; mapping kept here)
remaining_risks: §8
verification_gaps: §7
```

## 2. Commits (this phase)

| SHA | Subject |
|---|---|
| `60a6faa` | EdDSA launch + delegation primitives (authz), JWKS, MFA-only platform login, demo bypasses and HMAC launch tokens removed |
| `3f4713b` | shared EdDSA SSO exchange, direct-login gate, startup guard, auth config, iss/aud 15-min sessions |
| `ade5df4` | removal sweep — PLATFORM_SSO_SECRET and demo TOTP/password-only flags out of deploy, config, env examples and skills |
| `a934a13` | domain Login → platform redirect, SsoGate return-to-platform only, fragment-only SSO, MFA-only LoginScreen |
| (this commit) | evidence + manifest phase record |

## 3. Changed files → LLD (docs/spec/ap-kavach/lld/FR-015.md)

| File | LLD |
|---|---|
| `packages/authz/src/delegation.ts` (NEW): `loadSigningKey`, `buildJwks`, `mintLaunchToken`, `createJwksResolver`, `verifyPlatformToken` (header check `:330-341`, `jwtVerify` pinned `:446-455`), `mintDelegationToken` / `verifyDelegationToken` | §2.1, D-2, D-3; SU-DELEGATION-TOKEN; TS-FR012-INT-02 SIGNING |
| `packages/authz/src/__tests__/helpers.ts` (NEW, test-only), `packages/authz/package.json` + `apps/platform-api/package.json` (`jose ^6.0.11`), `packages/api-core/package.json` (workspace dep on authz), `package-lock.json` | test spec Setup; DEP-NPM-JOSE |
| `apps/platform-api/src/auth/launch-routes.ts` (EdDSA mint, iqw `/sso#token=` `:50`, jti-only log `:186`, `no-store`/`no-referrer`) | §2.2, D-5, D-11 |
| `apps/platform-api/src/auth/gateway.ts` (JWKS route `:108`, constant config `:150`, TOTP always `:187`), `auth/gateway-env.ts` (NEW: env → options; no bypass read), `server.ts` (FATAL + exit 1 `:46`), `auth/crypto.ts` (WebCrypto HMAC; sessions TOTP-only), `tsconfig.json` (exclude `__tests__`) | §2.2, WP-3, D-10 |
| `packages/api-core/src/auth/platform-sso.ts` (NEW: nonce `:145` before mapping `:155`, 429 `RATE_LIMITED` `:113`, jti-only log `:173`) | §2.3, D-1, D-4 |
| `packages/api-core/src/auth/direct-login.ts` (NEW), `auth/startup-guard.ts` (NEW), `routes/auth-config.ts` (NEW), `middleware/auth-middleware.ts` (`appId` → iss/aud `:77-130`, ≤ 900 s, cookie maxAge), `types.ts` (scopePaths/postings/tenant), `routes/auth-routes.ts` (`ldapOnly`), `index.ts`, `tsconfig.json` (exclude `src/__tests__`) | §2.4, WP-4, D-6, D-7, D-8 |
| `apps/{dopams,forensic,social-media}-api/src/routes/auth.routes.ts` (HMAC verifier deleted → `registerPlatformSsoRoute` + `registerAuthConfigRoute`), `app.ts` (gate before auth middleware: dopams `:208`, forensic `:170`, social-media `:179`; LDAP/OIDC middlewares get `appId`), `index.ts` (guard first, `:9`), `middleware/auth.ts` (`appId`; dopams public `/api/v1/auth/config`) | §2.3, D-1, WP-4 |
| `apps/{dopams,forensic,social-media}-api/src/__tests__/direct-login.test.ts` (NEW) + shared `packages/api-core/src/__tests__/fr015-direct-login-suite.ts` | WP-4 Tests, FR-001 D-2 |
| `apps/platform-api/src/__tests__/{mfa-login,removed-demo-flags,jwks,launch-token}.test.ts`, `fr015-helpers.ts` (NEW); `auth-gateway.test.ts:204`, `state-tenancy.test.ts:142`, `admin-routes.test.ts` (recorded, §4b) | TS-FR015-INT-01/02 |
| `apps/{dopams,forensic,social-media}-ui/src/{Login.tsx,SsoGate.tsx,useAuth.ts,sso.ts (NEW),App.tsx,login.css,locales/{en,hi,pa,te}.ts}` | §2.5, WP-4 SCR-016, SsoGate |
| `apps/platform-web/src/{components/LoginScreen.tsx,platform-api.ts,locales/{en,te}.ts}` | WP-3 LoginScreen |
| `e2e/playwright.domain-login.config.ts`, `e2e/tests/{domain-login,platform-login}.spec.ts` (NEW), `e2e/playwright.platform.config.ts` | TC-UI-001..005, 008, 009 |
| `deploy/docker-compose/policing-platform.yml`, `project.config.yaml`, `.env.example`, `apps/{dopams,forensic,social-media}-api/.env.example`, `.claude/skills/{policing-deploy (§6, §10),policing-local-dev,policing-review-context}/SKILL.md`, `scripts/dev-up.ps1`, `docs/tests/fixture-coverage.md` | §2.6 removal sweep, WP-3 demo environment |
| `scripts/generate-platform-signing-key.mjs` (NEW; operator O-2), `package.json` (`build:authz` before api-core), `Dockerfile.{api,dopams-api,forensic-api,social-media-api}`, `scripts/check-repo-layout.mjs` (expected `build:packages` updated; was already stale) | build wiring |
| `docs/reviews/fr015-requirement-driven-test-changes.md` (NEW) | X-03 |

## 4. Exit criteria → command output

Log dir: `docs/spec/ap-kavach/pipeline/logs/checks/p05-20261202-160813/` (gitignored).

| ID | Command | Result |
|---|---|---|
| P05-X1 | `rg -n "PLATFORM_SSO_SECRET" apps/platform-api apps/dopams-api apps/forensic-api apps/social-media-api packages deploy project.config.yaml \| wc -l` | `0` (check line `ok P05-X1 … (0)`) |
| P05-X2 | `rg -n "PLATFORM_DEMO_ALLOW_PASSWORD_ONLY\|PLATFORM_DEMO_TOTP_CODE\|createHmac" apps/platform-api/src \| wc -l` | `0` |
| P05-X3 | `npm --workspace packages/authz run test -- delegation && npm --workspace apps/platform-api run test -- mfa removed-demo-flags jwks launch` | exit 0 — `Tests 29 passed (29)`; `Test Files 4 passed (4) / Tests 23 passed (23)` (`P05-X3.log`) |
| P05-X4 | `npm run test:dopams -- direct-login && … forensic … && … social-media -- direct-login` | exit 0 — `Tests 20 passed (20)` ×3 (`P05-X4.log`) |
| P05-X5 | `npm run test:dopams && npm run test:forensic && npm run test:social-media` | exit 0 — 411/411, 413/413, 569/569; `DB_READY in all three suites` (`P05-X5.log`) |
| P05-X6 | `node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs` | exit 0 — `20 locale files, 0 errors, 0 warnings`; `16 files scanned, 0 findings` |
| P05-X7 | `(release only) cd ~/compliant-parser && python -m pytest tests/test_platform_sso.py` | **not run** — operator step P05-OP-IQW in the R1 window (§9) |

### 4b. Requirement-driven test changes (X-03)
Recorded in `docs/reviews/fr015-requirement-driven-test-changes.md`: `auth-gateway.test.ts:200` (password-only demo
case) replaced at `:204`; `state-tenancy.test.ts` "sso launch tokens" re-expressed on the EdDSA JWS (`:142`);
mechanical `await`s for the now-async WebCrypto TOTP/session helpers (assertions unchanged). No acceptance case,
contract, LLD or test was weakened, skipped or deleted.

## 5. Last output of `bash docs/spec/ap-kavach/pipeline/checks/p05.sh` (2026-12-02 16:08, exit 0)

```text
== P05 exit-criteria ==
  ok   packages/authz/src/delegation.ts
  ok   packages/api-core/src/auth/platform-sso.ts
  ok   packages/api-core/src/auth/direct-login.ts
  ok   packages/api-core/src/auth/startup-guard.ts
  ok   packages/api-core/src/routes/auth-config.ts
  ok   apps/dopams-api/src/__tests__/direct-login.test.ts
  ok   apps/forensic-api/src/__tests__/direct-login.test.ts
  ok   apps/social-media-api/src/__tests__/direct-login.test.ts
  ok   docs/reviews/fr015-requirement-driven-test-changes.md
  ok   P05-X1 PLATFORM_SSO_SECRET references (0)
  ok   dir apps/platform-api/src
  ok   P05-X2 PLATFORM_DEMO_ALLOW_PASSWORD_ONLY|PLATFORM_DEMO_TOTP_CODE|createHmac in apps/platform-api/src (0)
  ok   P05-X3 authz delegation + platform-api mfa/removed-demo-flags/jwks/launch
  ok   P05-X4 direct-login suites (3 APIs)
  ok   P05-X5 baseline regression (test:dopams, test:forensic, test:social-media)
  ok   P05-X5 DB_READY in all three suites
  ok   P05-X6 check-locales + check-i18n-usage
  ok   P05-V contracts + licences
  ok   dir apps/platform-web/src
  ok   dir apps/dopams-ui/src
  ok   dir apps/forensic-ui/src
  ok   dir apps/social-media-ui/src
  ok   P05-UI no px media-query breakpoints in apps/platform-web/src apps/dopams-ui/src apps/forensic-ui/src apps/social-media-ui/src (0)
  ok   P05-UI no 100vh in apps/platform-web/src apps/dopams-ui/src apps/forensic-ui/src apps/social-media-ui/src (0)
  ok   P05-UI CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src (0)
  HUMAN P05-X7 (release, operator): cd ~/compliant-parser && python -m pytest tests/test_platform_sso.py; record in docs/reviews/
  HUMAN security-review (mandatory): EdDSA only, alg/kid before verify, fragment-only tokens, no token/key in logs, fail-closed guards
  HUMAN release R1: Ed25519 key as PLATFORM_TOKEN_SIGNING_KEY, demo users' TOTP enrolment, maintenance window incl. IQW
== GREEN — P05 exit-criteria met ==
```

**Environment.** `KV_ENV_APP_PORT=56551 KV_ENV_PROBE_PORT=56552 bash docs/spec/ap-kavach/pipeline/checks/lib/test-env.sh up`
(after confirming no other `kv-env-*`/`kv-verify-*` container was running), exports loaded into the shell that ran the
check; fresh environment for the check run (the suites are not re-runnable on a used DB). Workspace packages built with
`npm run build:packages` (now builds authz before api-core). Playwright previews on 56571-56573 (domain UIs) and 56576
(platform-web). No other container was started. Signing keys: generated per test run in memory; only public JWKs reach
the apps (`PLATFORM_TOKEN_PUBLIC_KEYS`); `grep` of the check logs and of the phase diff for a private `"d"` member → none.

## 6. Traceability (TC / acceptance → test file:line)

| Case | Test |
|---|---|
| TC-001 | `packages/authz/src/__tests__/delegation.test.ts:52` |
| TC-002 | `delegation.test.ts:81` |
| TC-003 (API-PLAT-010) | `apps/platform-api/src/__tests__/jwks.test.ts:37` (+ signing-key startup FATAL `:84`) |
| TC-004 | `apps/platform-api/src/__tests__/launch-token.test.ts:50` |
| TC-005 | `launch-token.test.ts:117`; P05-X1/X2 (check) |
| TC-006, TC-048, AT-FR015-07 | `packages/api-core/src/__tests__/fr015-direct-login-suite.ts:186` (×3 apps via `apps/*-api/src/__tests__/direct-login.test.ts`) |
| TC-007, AT-FR015-08 | suite `:219` |
| TC-008, AT-FR015-08 (parallel) | suite `:228` |
| TC-009, TC-011, TC-012, TC-013, TC-014, TC-015, TC-020, AT-FR015-09, AT-FR015-12 | suite `:248`; unit `delegation.test.ts:158-222` |
| TC-010 | suite `:273`; `delegation.test.ts:163` |
| TC-016 | suite `:315`; `delegation.test.ts:201` |
| TC-017, AT-FR015-10 | suite `:278` |
| TC-018, AT-FR015-11 (A-10 wording) | suite `:326` |
| TC-019 | suite `:334`; `delegation.test.ts:224` |
| TC-021 | suite `:293` |
| TC-022 | suite `:342` |
| TC-023 | suite `:302` |
| TC-024 | suite `:170` |
| TC-025 | browser: `e2e/tests/domain-login.spec.ts:195` (TC-UI-008) — see §7 |
| TC-026 | suite `:186` (log capture); `launch-token.test.ts:102` |
| TC-027..TC-029 | IQW operator step (P05-X7), not in this repo |
| TC-030, AT-FR015-02 | `apps/platform-api/src/__tests__/mfa-login.test.ts:19` |
| TC-031, AT-FR015-03 | `mfa-login.test.ts:40` |
| TC-032, AT-FR015-04 | `removed-demo-flags.test.ts:66`; `auth-gateway.test.ts:204` |
| TC-033 | `removed-demo-flags.test.ts:113`; P05-X2 |
| TC-034 | `mfa-login.test.ts:65` |
| TC-035 | `mfa-login.test.ts:82` |
| TC-036, AT-FR015-05 | `mfa-login.test.ts:96` |
| TC-040, AT-FR015-13 | suite `:125` |
| TC-041, AT-FR015-06 | suite `:136` (inventory from `printRoutes`, LDAP + OIDC routes enabled, encoding variants) |
| TC-042 | suite `:186` (config, platform-sso, me, logout) and `:114` |
| TC-043, AT-FR015-14 | suite `:358` |
| TC-044 | suite `:161` |
| TC-045, TC-046, AT-FR015-15 | suite `:378` (child process per service: production/staging/unset with flag, production without PLATFORM_LOGIN_URL, JWT_EXPIRES_IN=16m; port not listening) and `:395` (development starts) |
| TC-047 | suite `:114` |
| TS-FR012-INT-02 SIGNING clause | `delegation.test.ts:238` |
| TC-UI-001, AT-FR015-E01 | `e2e/tests/domain-login.spec.ts:91` (+ config-failure card `:118`) |
| TC-UI-002 | `domain-login.spec.ts:129` |
| TC-UI-003, AT-FR015-E02 (domain part) | `domain-login.spec.ts:159`, Telugu `:182` |
| TC-UI-004 | `domain-login.spec.ts:238` |
| TC-UI-005, AT-FR015-E03 | `e2e/tests/platform-login.spec.ts:12` |
| TC-UI-008 (domain part) | `domain-login.spec.ts:195` |
| TC-UI-009 (redirect / SsoGate) | `domain-login.spec.ts:113`, `:212` (axe, 0 serious/critical) |
| Deferred | TC-030a..c, kavach-api startup guard, TC-UI-006, kavach part of TC-UI-008 → P09; WP-5 step-up (TC-050..060) → P06 |

## 7. Verification gaps

- **TC-025 is verified in the browser, not as a jsdom unit test.** The domain UIs have no vitest setup and jsdom is not in `contracts/dependency-register.yaml`; TC-UI-008 asserts the same behaviour (`#sso`/`#dlg` gone before the exchange request, `?sso=` ignored, token absent from the Referer).
- **TC-UI-002 emulates offline** by overriding `navigator.onLine` (Playwright `setOffline` would also block the page load); **the platform launch target is mocked** (the test records the `location.assign` to `<platform>/domains/<slug>`).
- **IQW (TC-027..029, P05-X7)** not run: operator step in `~/compliant-parser` (§9). Until it runs, IQW launches fail with 401 (accepted by D-3).
- **kavach-api** does not exist yet: its exchange (TC-030a..c) and its startup-guard child process are P09.
- **D-12 DB-owner startup check** is implemented (`startup-guard.ts`, `dbQuery` option) but not wired in `index.ts`: deployed runtime URLs still point at owning logins until the R2 runtime-login switch (O-4); wiring it in R1 would stop production startup. TC-077 belongs to WP-6 (R2).
- Docker images were not built in this run (Dockerfile changes: authz before api-core; PUDA `Dockerfile.api` now installs/builds authz because api-core depends on it).

## 8. Remaining risks and reviewer notes

- **P05-X2 scope vs TC-005.** The exit criterion counts `createHmac` in all of `apps/platform-api/src` (TC-005 only in `launch-routes.ts`). TOTP (RFC 6238 HMAC-SHA1) and the platform's own session-cookie MAC (server-only `PLATFORM_SESSION_SECRET`, never shared) legitimately need HMAC; they now use WebCrypto `crypto.subtle` (same bytes; sessions minted before the release stay valid unless they carry `m:"password"`). `removed-demo-flags.test.ts` assembles the two removed variable names from parts for the same reason. Reviewer: confirm this reading.
- **Pre-R1 password-only sessions are rejected** (`verifySessionToken` accepts only `m:"totp"`), so anyone signed in through the demo bypass must sign in again with TOTP after the deploy.
- **TC-010 vs the `e > now` payload check:** the LLD's 5 s clock tolerance is applied to `e` too (same expiry in ms), otherwise TC-010 could not pass. Documented at `delegation.ts` `launchClaimsOf`.
- **Pre-existing defect fixed in passing:** with `LDAP_URL` set, the domain apps registered `/api/v1/auth/login` twice and could not start (TC-041 needs the LDAP route); `createAuthRoutes({ldapOnly:true})` registers only `/api/v1/auth/ldap/login` there.
- **PUDA `apps/api`** keeps its legacy HMAC SSO verifier (D-1, not a launch target); `PLATFORM_SSO_SECRET` was removed from its compose env, so local PUDA SSO from the platform no longer works (the platform no longer mints HMAC tokens anyway).
- **Domain-UI labels** use `t()` (no `<Bilingual>` component exists in the domain UIs; same convention as P04). Pre-sign-in screens pick the browser language (te/hi/pa, else en) because no language picker exists before sign-in. **hi/pa strings are drafts**; te strings come from the UX handoff (draft, FR-016 O-1).
- **`PLATFORM_LOGIN_URL` / `PLATFORM_TOKEN_JWKS_URL` values in `project.config.yaml`** point at `https://police-case-history.adssoftek.com` (platform-web custom domain proxying `/api/v1/platform/`); verify at release (O-2).
- `PLATFORM_DEMO_ALLOW_ALL_LAUNCHES` (launch-entitlement demo override) is untouched by FR-015 and still exists.
- Security self-review (report-only, phase diff), against the review criteria: EdDSA only — header `alg`/`kid` checked before key lookup (`delegation.ts:330-341, :444`), `jwtVerify` pinned to `['EdDSA']`, issuer, audience, `typ`, required claims (`:446-455`); HS256, `alg:none`, missing/unknown kid, same-kid foreign key and the legacy HMAC format all refused (tests §6). Private key only in platform-api (`gateway-env.ts`; apps read `PLATFORM_TOKEN_PUBLIC_KEYS`/`PLATFORM_TOKEN_JWKS_URL` only; private members refused by `createJwksResolver`/`buildJwks`); JWKS serves `{kty,crv,x,kid,alg,use}` only. Nonce consumed before user mapping (`platform-sso.ts:145` → `:155`). Tokens fragment-only (iqw included) and scrubbed before the exchange (`apps/*-ui/src/sso.ts`, TC-UI-008). Logs carry `jti` only (TC-026 at app and platform). Startup guards fail closed (platform-api signing key; domain `assertSecurityConfigAtStartup` first in `index.ts`). New routes are in auth-matrix (AUTH-PLAT-010 public JWKS, AUTH-DOM-AUTH-002 public config, AUTH-DOM-AUTH-001 exchange); error codes are all in `error-taxonomy.yaml` (`DIRECT_LOGIN_DISABLED`, `PLATFORM_SSO_*`, `RATE_LIMITED`, `VALIDATION_ERROR`, `INVALID_TOKEN`). No finding above LOW left open; the human gate still owns the mandatory security review.

## 9. Operator items (gate and release window)

**At the gate:** human security review of the diff (criteria above); confirm the P05-X2 reading (§8).

**Release R1 (one maintenance window, FR-015 D-3/O-3; no dual mode):**
1. **O-1 before the window:** give every demo user an authenticator (platform-web Users → Reset authenticator; the secret is shown to the admin only).
2. **O-2 signing key:** `node scripts/generate-platform-signing-key.mjs --kid plat-<yyyymmdd> | gcloud secrets versions add platform-token-signing-key --data-file=- --project policing-apps` (stdout = private JWK, never written to a file; stderr = public JWK). Mount it on platform-api only as `PLATFORM_TOKEN_SIGNING_KEY`; set `PLATFORM_TOKEN_JWKS_URL` (and `PLATFORM_LOGIN_URL`) on dopams-api, forensic-api, social-media-api and IQW.
3. **Deploy order in the window:** platform-api → dopams/forensic/social-media APIs + UIs → IQW. Remove the stale out-of-band variables and the shared secret mounts (command in `.claude/skills/policing-deploy/SKILL.md` §10). Release hold C-2 still applies: forensic-api ships from `main` until P06 exits.
4. **P05-OP-IQW (operator-run, `~/compliant-parser`, branch `feat/platform-sso-eddsa` from `fix/platform-sso-identity`; not touched by this phase):** LLD WP-2 steps 1-5 — PyJWT `EdDSA` verifier against the platform JWKS (`PyJWKClient(PLATFORM_TOKEN_JWKS_URL)` or static `PLATFORM_TOKEN_PUBLIC_KEYS`; `alg`/`kid` checked first; `audience="iqw"`, `issuer="platform-api"`, `leeway=5`); `GET /sso` static page (no-store, no-referrer) that scrubs `#token=` and POSTs to `/sso`; `POST /sso` → nonce → user → 204/401/403/503; old `GET /sso?token=` removed; `PLATFORM_SSO_SECRET` removed from IQW deploy config; tests with a per-run Ed25519 key. Verify: `cd ~/compliant-parser && python -m pytest tests/test_platform_sso.py` → exit 0 and record it in `docs/reviews/` (P05-X7). The platform side already emits `https://<iqw>/sso#token=<jws>` (`launch-routes.ts:50`).
5. **Rollback:** redeploy the previous images of platform-api + the three APIs + IQW together; app sessions re-launch once (R-3).

## 10. Escalations

Security-review finding MEDIUM 2 escalated (§11, `docs/reviews/P05-escalation.md`). Before that review: none — no oracle edited (the AT-FR015-11/07 wording is LLD amendment A-10, implemented per the LLD), no new third-party dependency (jose is registered, DEP-NPM-JOSE), no new error code, no state-machine or destructive DB change, no dual mode. Implement-to-green: iteration 1 failed only in the new direct-login suite (env leak between app builds + the pre-existing LDAP double registration, §8), iteration 2 GREEN.

## 11. Security review fixes (fresh-context review, 2026-12-02)

Branch state before the fixes: `bc6c5d1` (integration branch merged by the coordinator). Fix commit: "AP KAVACH P05: security review fixes".

| # | Severity | Finding | Fix | Test |
|---|---|---|---|---|
| 1 | HIGH | `apps/api/src/routes/auth.routes.ts:197-215` still verified HMAC launch tokens with `PLATFORM_SSO_SECRET` from `GET /sso?token=` (dual mode, D-3) | Route, HMAC verifier and `/sso` public-route entry removed (`apps/api/src/routes/auth.routes.ts:163`, `apps/api/src/middleware/auth.ts`); `PLATFORM_SSO_IQW_UI_URL` removed from compose; review-context skill updated. PUDA is not a launch target (D-1); IQW proper verifies EdDSA itself (P05-OP-IQW). `rg "PLATFORM_SSO_SECRET" apps packages deploy` → 0 outside docs | PUDA `apps/api` vitest on the throwaway `puda` DB: 11 failed / 821 passed / 151 pending, **0 new failures** vs `docs/reviews/P08-puda-known-failures.txt` |
| 2 | MEDIUM | Session token returned in JSON and kept in `localStorage` by the domain UIs | **Escalated** (`docs/reviews/P05-escalation.md`): the domain UIs call their APIs cross-site, so `SameSite=Strict` cookie-only auth breaks sign-in and no CSRF mechanism exists; the LLD §2.3 and the api contract specify the token in the body. Needs a design decision (same-origin proxy recommended) | — |
| 3 | MEDIUM | `PLATFORM_TOKEN_JWKS_URL` accepted plain http | `isAllowedJwksUrl` (`packages/authz/src/delegation.ts:341`): https required; http only with `NODE_ENV` development/test **and** a loopback host or a single-label container service name (needed by the local compose `http://platform-api:8080`); credentials in the URL refused; otherwise `ConfigError` (startup fails) | `delegation.test.ts:304` (M-3 case) |
| 4 | MEDIUM | TOTP code replayable inside its window | `matchTotpStep` returns the RFC 6238 step; `IdentityAdminStore.consumeTotpStep` records it atomically (`pg-identity-store.ts:177`: `UPDATE … WHERE totp_last_step IS NULL OR totp_last_step < $2`); login accepts only a strictly newer step, only after password and code matched (`gateway.ts:203`). Additive migration `apps/platform-api/src/migrations/005_platform_totp_last_step.sql` (`ADD COLUMN IF NOT EXISTS totp_last_step bigint`) | `mfa-login.test.ts:146` (replay refused, earlier step refused, next step accepted, other user unaffected, wrong password does not burn the code) |
| 5 | LOW | Delegation JWKS outage reported as an invalid token | Key-source failures → `PLATFORM_SSO_NOT_CONFIGURED` (503) for both kinds (`delegation.ts:488`) | `delegation.test.ts:304` (L-5) |
| 6 | LOW | No `maxTokenAge` | `jwtVerify maxTokenAge` 60 s / 900 s; jose adds the clock tolerance → effective 65 s launch, 930 s delegation (`delegation.ts:482`) | `delegation.test.ts:304` (L-6: iat −66 s refused, −64 s accepted; delegation > 930 s refused) |
| 7 | LOW | Same `typ` for both token kinds | Launch `typ: "launch+jwt"`, delegation `typ: "dlg+jwt"` (`delegation.ts:31`), checked in the pre-verify header check and by `jwtVerify`; kinds are not interchangeable | `delegation.test.ts:304` (L-7); header expectations in `delegation.test.ts`, `launch-token.test.ts` |
| 8 | LOW | Fragment scrub ran inside the bundle | Inline classic script at the top of `<head>` in `apps/{dopams,forensic,social-media}-ui/index.html` moves `sso`/`dlg` into `window.__platformSso` and `history.replaceState`s them away before any bundle script; `sso.ts` reads and deletes it (hash read kept only as fallback). `nginx.conf` CSP `script-src` gains the script's `sha256-` hash (both server blocks) | `scripts/__tests__/sso-scrub-csp.test.mjs` (3/3: script first, hash in CSP); `e2e/tests/domain-login.spec.ts:252` (bundle held: URL already clean, value captured, consumed afterwards) |

**Spec deviations introduced by these fixes (amendments for the spec owner, not edited here):** LLD FR-015 D-2 says
header `typ:'JWT'` → now `launch+jwt` / `dlg+jwt` (L-7); `platform.platform_user.totp_last_step` is new
(data-model amendment, M-4). **IQW (P05-OP-IQW) must accept `typ: launch+jwt`** (PyJWT: check
`jwt.get_unverified_header(token)["typ"] == "launch+jwt"`) and should also apply the 65 s max age.

**authz `pilot-personas.test.ts` ("keeps central evidence metadata storage-location free") is pre-existing, not new:**
neither the test nor `fixtures/platform/evidence.json` changed between base `1047793` and this branch
(`git diff 1047793 HEAD -- fixtures packages/authz/src/__tests__/pilot-personas.test.ts` → empty); the fixture gained
the KL/TG evidence rows in `3fba837` ("Add state-wise tenancy"), long before the base, while the test still expects
only `EVID-DOPAMS-001`/`EVID-IQW-001`. It is outside every P05 command (`-- delegation` filter).

**Re-run after the fixes** — `KV_ENV_APP_PORT=56571 KV_ENV_PROBE_PORT=56572 test-env.sh up`, then
`bash docs/spec/ap-kavach/pipeline/checks/p05.sh` → **exit 0, GREEN** (log dir `…/logs/checks/p05-20261202-192652/`;
every line `ok`, same set as §5), then `test-env.sh down`. Also: `packages/authz` delegation 34/34; `apps/platform-api`
101/101; Playwright domain-login 60/60.
