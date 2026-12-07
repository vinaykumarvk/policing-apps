# Test Specification: FR-015 — Security baseline
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-015.md` | Suites: TS-FR015-INT-01, TS-FR015-INT-02, TS-FR015-OPS-01, TS-FR015-OPS-02, TS-FR012-INT-02 (SIGNING clause), TS-AUTHZ-01, TS-AUDIT-01 | Black-box oracle: AT-FR015-01 … 21, AT-FR015-E01 … E04*

## Setup
- **Keys:** every test file that needs launch tokens generates a per-run Ed25519 pair with `jose` (`generateKeyPair('EdDSA', {crv:'Ed25519'})`, kid `test-<runId>`), exposes the public JWK with `vi.stubEnv("PLATFORM_TOKEN_PUBLIC_KEYS", JSON.stringify({keys:[jwk]}))`, and signs with a helper `signLaunch(claims, {key, kid, alg?, header?})` in `packages/authz/src/__tests__/helpers.ts` (test-only export). A second "foreign" Ed25519 key with the **same** kid is generated for forgery cases.
- **Domain API suites** (`npm run test:dopams -- direct-login`, forensic, social-media): TH-DB-READY; FR-001 `test.env` keeps `AUTH_DIRECT_LOGIN=true`; FR-015 files stub it to `"false"`.
- **platform-api** (`npm --workspace apps/platform-api run test -- mfa removed-demo-flags jwks reverify launch`): in-memory identity store (existing `makeGateway`), `PLATFORM_TOKEN_SIGNING_KEY` from a per-run key, fake clock injected into gateway and launch router.
- **IQW** (`cd ~/compliant-parser && python -m pytest tests/test_platform_sso.py`): temporary SQLite, per-run Ed25519 key, static JWKS.
- **Ops**: demo bundle on the release host (TS-FR015-OPS-01/02).

## Test cases

### Tokens and exchange (WP-1, WP-2)
| TC | Scenario | Type | Input | Expected outcome |
|---|---|---|---|---|
| TC-001 | Signing key loading | Unit (authz) | valid Ed25519 JWK; missing; RSA JWK; JWK without kid | key + kid; ConfigError ×3 (message names the variable only) |
| TC-002 | JWKS build | Unit | current + 1 previous; current + 2 previous; previous containing `d` | 2 keys, only `{kty,crv,x,kid,alg,use}`; ConfigError; ConfigError |
| TC-003 | JWKS endpoint (API-PLAT-010) | Integration | `GET /api/v1/platform/.well-known/jwks.json` unauthenticated | 200, `cache-control: public, max-age=300`, 1–2 keys, no `d` member |
| TC-004 | Launch token shape (D-2) | Integration | `GET /domains/dopams` as a TOTP session | 302 `…/#sso=<jws>`; header `alg EdDSA`, `kid` = current; payload `iss platform-api`, `aud dopams`, `exp-iat = 60`, `jti = n`, `j`, `postings`; no `?sso=` |
| TC-005 | No HMAC left | Static | `rg -n "createHmac" apps/platform-api/src/auth/launch-routes.ts`; `rg -n "PLATFORM_SSO_SECRET" apps/platform-api apps/dopams-api apps/forensic-api apps/social-media-api apps/kavach-api packages deploy project.config.yaml` | 0 lines each (CAV-C02) |
| TC-006 | Valid exchange (AT-FR015-07) | Integration, ×3 apps | fresh token aud = app | 200 + session cookie; `GET /api/v1/auth/me` = mapped user; session JWT `iss = aud = app`, `exp-iat ≤ 900`, carries `scopePaths`, `postings` |
| TC-007 | Replay (AT-FR015-08) | Integration | same token twice | second → 401 `PLATFORM_SSO_TOKEN_REPLAYED`, no cookie |
| TC-008 | Parallel replay | Integration | 5 concurrent exchanges of one fresh token | exactly one 200; four 401 `PLATFORM_SSO_TOKEN_REPLAYED`; one `sso_launch_nonce` row |
| TC-009 | Expired | Integration | `exp` = now − 6 s | 401 `PLATFORM_SSO_TOKEN_INVALID` |
| TC-010 | Clock tolerance | Integration | `exp` = now − 4 s | 200 (5 s tolerance) |
| TC-011 | Wrong audience (AT-FR015-09) | Integration | dopams token at forensic and at kavach-api | 401 `PLATFORM_SSO_TOKEN_INVALID` |
| TC-012 | Tampered payload | Integration | flip one payload byte | 401 `PLATFORM_SSO_TOKEN_INVALID` |
| TC-013 | HS256 forgery (incl. old shared-secret format) | Integration | JWS `alg HS256` with any secret; legacy `base64.sig` HMAC string | 401 `PLATFORM_SSO_TOKEN_INVALID` each |
| TC-014 | `alg: none`, missing kid, unknown kid | Integration | three tokens | 401 `PLATFORM_SSO_TOKEN_INVALID` each |
| TC-015 | Foreign key, same kid | Integration | signed by the foreign Ed25519 key | 401 `PLATFORM_SSO_TOKEN_INVALID` |
| TC-016 | Rotation | Integration | token signed by previous kid while published; after removal | 200; 401 `PLATFORM_SSO_TOKEN_INVALID` |
| TC-017 | Unmapped subject (AT-FR015-10) | Integration | `u` = `ghost` | 403 `PLATFORM_SSO_NO_LOCAL_USER`; `user_account` count unchanged; nonce row exists (consumed) |
| TC-018 | Not configured (AT-FR015-11, oracle wording per A-10) | Integration | neither `PLATFORM_TOKEN_JWKS_URL` nor `PLATFORM_TOKEN_PUBLIC_KEYS` | 503 `PLATFORM_SSO_NOT_CONFIGURED`, no session |
| TC-019 | JWKS unreachable, no cache | Integration | `PLATFORM_TOKEN_JWKS_URL` = closed port | 503 `PLATFORM_SSO_NOT_CONFIGURED` |
| TC-020 | Truncated token (AT-FR015-12) | Integration | first 40 chars | 401 `PLATFORM_SSO_TOKEN_INVALID`; never 500 |
| TC-021 | Body validation | Integration | `{}`, `{token:"x"}`, `{token, extra:1}` | 400 `VALIDATION_ERROR` |
| TC-022 | Exchange rate limit | Integration | 11 exchanges/min from one IP | 11th → 429 `RATE_LIMITED` |
| TC-023 | Session iss/aud isolation (Gate C att. 3 F-012) | Integration | dopams session JWT sent to forensic (same `JWT_SECRET` forced in test) | 401 `INVALID_TOKEN` |
| TC-024 | Session lifetime cap | Unit (`parseDurationSeconds`, startup guard) | `JWT_EXPIRES_IN=15m`, `900`, `16m` | 900, 900, guard exits 1 |
| TC-025 | Fragment-only token read | Unit (jsdom, each UI) | URL `?sso=abc`; `#sso=abc&dlg=d` | null (no exchange); `abc`, then hash cleared of `sso` and `dlg` before fetch is called |
| TC-026 | Token never logged | Integration | capture logs during TC-006 | no log line contains the token string; `jti` present |
| TC-027 | IQW EdDSA (WP-2) | pytest | valid token via `GET /sso` page + `POST /sso` | 204, session, then one-shot `/api/v1/auth/sso-token` works (existing test kept) |
| TC-028 | IQW negatives | pytest | HS256, `alg none`, no kid, unknown kid, foreign key, replay, aud `dopams` | 401 each; replay leaves no session |
| TC-029 | IQW no query token | pytest | `GET /sso?token=<valid>` | 200 HTML page; token not verified or consumed (nonce table empty) |
| TC-030a | kavach exchange, no scope (contract kavachPlatformSso) | Integration (kavach-api) | launch `j:[]`, `p` ≠ `platform_admin`; same with `p = platform_admin` | 403 `SCOPE_NOT_RESOLVED`; 200 session with `scopePaths: []` |
| TC-030b | kavach exchange, delegation token checks | Integration (kavach-api) | `delegationToken` with other `sub`; expired; `aud=dopams`; HS256 | 401 `DELEGATION_SUBJECT_MISMATCH`; 401 `DELEGATION_TOKEN_EXPIRED`; 403 `DELEGATION_TOKEN_AUDIENCE`; 401 `DELEGATION_TOKEN_INVALID` |
| TC-030c | Delegation token kept server-side | Integration (kavach-api) | successful exchange; inspect response, then logout | response body/cookies never contain the dlg token; store has one entry for the session jti; logout removes it |

### MFA-only platform login (WP-3)
| TC | Scenario | Type | Input | Expected outcome |
|---|---|---|---|---|
| TC-030 | Password without TOTP (AT-FR015-02) | Integration | each persona, `totp:""` | 400 (LOGIN_FIELDS_REQUIRED); no `platform_session` cookie; `/domains/dopams` afterwards → 302 `/` |
| TC-031 | Current / wrong / stale code (AT-FR015-03) | Integration | code at T, wrong code, code at T−90 s | session; 401 (LOGIN_FAILED); 401 |
| TC-032 | Removed demo flags (AT-FR015-04, TS-FR015-INT-02) | Integration | gateway built from env with `PLATFORM_DEMO_ALLOW_PASSWORD_ONLY=true` and `PLATFORM_DEMO_TOTP_CODE=123456`; login password-only; login with `123456` for two users | both refused; `/auth/config` → `{password_only_login:false}`; responses identical to a run with both unset |
| TC-033 | Flags not read | Static | `rg -n "PLATFORM_DEMO_ALLOW_PASSWORD_ONLY\|PLATFORM_DEMO_TOTP_CODE" apps/platform-api/src apps/platform-web/src deploy project.config.yaml` | 0 lines |
| TC-034 | Lockout unchanged | Integration | 5 wrong codes | 6th → 429 (LOGIN_LOCKED) |
| TC-035 | Claims MFA method | Integration | successful login | claims `mfa.methods = ["totp"]` |
| TC-036 | Enrol via reveal (AT-FR015-05) | Integration | admin `reset-totp` for user; code from returned secret | login succeeds; without code fails; non-admin cannot call reset-totp (403 `USER_MANAGE_PERMISSION_REQUIRED`) |

### Direct login off (WP-4)
| TC | Scenario | Type | Input | Expected outcome |
|---|---|---|---|---|
| TC-040 | Default off (AT-FR015-13) | Integration ×3 (`direct-login.test.ts`) | `AUTH_DIRECT_LOGIN` unset and `"false"`; valid credentials | 403 `DIRECT_LOGIN_DISABLED`, no cookie |
| TC-041 | Every credential route gated (AT-FR015-06) | Integration ×3 | `POST /api/v1/auth/ldap/login`, OIDC start/callback routes, forensic SAML routes, any other `/api/v1/auth/*` except the four allowed | 403 `DIRECT_LOGIN_DISABLED` each; route inventory taken from `app.printRoutes()` so new routes are covered |
| TC-042 | Allowed routes still work | Integration | `config`, `platform-sso` (valid token), `me`, `logout` | 200 / 200 / 200 / 200 |
| TC-043 | Dev enables (AT-FR015-14) | Integration | `AUTH_DIRECT_LOGIN=true`, `NODE_ENV=test` | login 200 + session |
| TC-044 | Flag ignored outside dev/test | Unit | `AUTH_DIRECT_LOGIN=true`, `NODE_ENV=production` → `isDirectLoginEnabled()` | false |
| TC-045 | Startup guard (AMB-21, AT-FR015-15) | Integration (child process per service: dopams, forensic, social-media, kavach-api api + worker) | `AUTH_DIRECT_LOGIN=true` with `NODE_ENV=production` / `staging` / unset-other | exit code 1, stderr contains the FATAL line; with `NODE_ENV=development` starts |
| TC-046 | Missing platform URL | Integration (child process) | `NODE_ENV=production`, no `PLATFORM_LOGIN_URL` | exit 1 |
| TC-047 | Auth config (API-DOM-AUTH-002) | Integration | `GET /api/v1/auth/config` | `{directLogin:false, platformLoginUrl}`; schema `additionalProperties:false` respected |
| TC-048 | SSO is the only way in when off | Integration ×3 | as FR-001 D-2: mint, exchange, call an authenticated route | 200 throughout |

### Step-up (WP-5)
| TC | Scenario | Type | Input | Expected outcome |
|---|---|---|---|---|
| TC-050 | Reverify success | Integration (platform) | session, correct code | 200; new cookie same `s`/`e`, `ma` = now; evidence `platform.auth:reverify` |
| TC-051 | Reverify failures | Integration | no session; `{totp:"12"}`; wrong code ×5 then right | 401 `AUTH_REQUIRED`; 400 (LOGIN_FIELDS_REQUIRED); 401 ×5 then 429 |
| TC-052 | Stale MFA → reverify redirect | Integration | `ma` = now − 301 s; `GET /domains/forensic?stepup=report_publish` | 302 `/?reverify=1&next=%2Fdomains%2Fforensic%3Fstepup%3Dreport_publish`; no token minted |
| TC-053 | Fresh MFA → step-up claims | Integration | `ma` = now − 10 s | 302 `#sso=`; token has `sa: report_publish`, `at` = ma seconds |
| TC-054 | Step-up ignored elsewhere | Integration | `GET /domains/dopams?stepup=report_publish` | token without `sa`/`at` |
| TC-055 | Forensic creates step-up row | Integration (forensic) | exchange token with `sa`, `at` = now − 30 s; then `at` = now − 400 s | one `stepup_session` row (`report_publish`, expires +15 min); none |
| TC-056 | Publish needs step-up | Integration | SUPERVISOR, report ready to publish, no row | 403 `MFA_REQUIRED`, `details.action = report_publish`; report state unchanged |
| TC-057 | Publish with step-up, single use | Integration | row present; publish; publish another report | 200 PUBLISHED and row deleted; second → 403 `MFA_REQUIRED` |
| TC-058 | Other transitions unaffected (FR-001 FX-16) | Integration | SUBMIT / APPROVE transitions without step-up | succeed as per FR-001 tests |
| TC-059 | Expired step-up | Integration | row with `expires_at` past | 403 `MFA_REQUIRED` |
| TC-060 | Reverify `next` allow-list | Unit (platform-web) | `next=/domains/forensic?stepup=report_publish`, `next=https://evil`, `next=/domains/x/../y` | first followed; others → `/` |

### Database roles (WP-6)
| TC | Scenario | Type | Input | Expected outcome |
|---|---|---|---|---|
| TC-070 | Bootstrap idempotent | DB (per DB, as superuser) | run `bootstrap.sql` twice | no error; every table/sequence/view/function in the listed schemas owned by `<app>_migrator` |
| TC-071 | Runtime cannot disable triggers (CAV-B05) | DB as `<app>_app` | `ALTER TABLE ai_output DISABLE TRIGGER ALL`; `ALTER TABLE audit_event DISABLE TRIGGER ALL` | 42501 each |
| TC-072 | Runtime cannot truncate / DDL | DB as `<app>_app` | `TRUNCATE audit_event`; `CREATE TABLE x(i int)`; `DROP TABLE audit_event` | 42501 each |
| TC-073 | Audit append-only (AT-FR015-21) | DB as the runtime login in dopams, forensic, social_media, kavach (`kavach_api`, `kavach_worker`) | `UPDATE`/`DELETE` one audit row | the row is unchanged **and** the login holds no UPDATE/DELETE privilege (`has_table_privilege` false). Domain DBs: the legacy `DO INSTEAD NOTHING` rules make the statement return 0 rows instead of 42501 — accepted (P02 finding D; replacing the rules with a raising trigger is caveat CAV-P02-D, P12). kavach: 42501 for the runtime, `AUDIT_APPEND_ONLY` for the owner |
| TC-074 | Gate ledger hidden (**runs in P12**, when migration 002 creates `ai_output_use`; P02 finding B) | DB as `<app>_api` | `INSERT INTO ai_output_use …`; `SELECT … FROM ai_output_use` | 42501 |
| TC-075 | DML still works | DB as `<app>_app` | the app's full vitest suite pointed at the runtime login after migrate as migrator | 0 failed |
| TC-076 | New table gets grants | DB | migrator creates a table in a later migration | runtime can SELECT/INSERT it (default privileges); cannot TRUNCATE |
| TC-078 | Gate tables only via group (FR-012 §3.2) | DB as `dopams_api` after grants.sql | `DELETE FROM ai_output`; `UPDATE ai_signoff SET basis='x'`; `INSERT INTO ai_output …` (valid) | 42501; 42501; succeeds (through `ai_signoff_runtime`) |
| TC-079 | kavach logins split (FR-012 D-15) | DB | `SELECT … FROM analytics.risk_score` as `kavach_api`; as `kavach_worker` | 42501; succeeds |
| TC-077 | Startup DB guard | Integration (child process, `NODE_ENV=production`) | runtime URL = migrator login; = superuser | exit 1 each |

### TLS, Timescale, encryption (WP-7..WP-9)
| TC | Scenario | Type | Input | Expected outcome |
|---|---|---|---|---|
| TC-080 | Published ports (AT-FR015-01, AMB-19, TS-FR015-OPS-02) | Ops/static | `docker compose -f deploy/kavach-demo/docker-compose.yml config --format json \| node scripts/check-published-ports.mjs --proxy-conf deploy/kavach-demo/nginx/kavach.conf`; `ss -ltnp` after up | exit 0; only 443 and 80 listening from the bundle |
| TC-081 | Port checker negatives | Unit (script) | fixture compose publishing `5432:5432`; proxy port-80 block with `proxy_pass` | exit 1 naming `postgres:5432`; exit 1 naming the block |
| TC-082 | TLS 1.3 only (TS-FR015-OPS-01) | Ops | `testssl.sh --protocols host:443` and `host:8443` (local) | TLS 1.3 offered; 1.2, 1.1, 1.0, SSLv3 not offered |
| TC-083 | Plain HTTP serves no content | Ops | `curl -si http://host/api/v1/auth/config` | 308 with `Location: https://…`; no application content (nginx's standard redirect page is allowed; amended 2026-12-05, P19 E-3) |
| TC-084 | Local compose has no direct app ports | Static | `docker compose -f deploy/docker-compose/policing-platform.yml config --format json \| node scripts/check-published-ports.mjs --local --proxy-conf deploy/nginx/policing-platform.local.conf` | exit 0 |
| TC-085 | No TimescaleDB (AT-FR015-16 as amended by AM-CLOUDSQL-NOTSDB) | Static + DB | `node scripts/check-no-timescale.mjs`; `SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension` on `kavach` | exit 0; `ltree,plpgsql,postgis,vector` |
| TC-086 | Checker negative | Unit (script) | fixture SQL with `add_compression_policy`; since AM-CLOUDSQL-NOTSDB also `CREATE EXTENSION timescaledb`, `create_hypertable`, `time_bucket` | exit 1 with file:line |
| TC-087 | Image key encrypted (AMB-20) | Integration (kavach-api, FR-006 route) | upload an image; `SELECT storage_key FROM kavach.image_upload` | value ≠ object key, decrypts to it; GCM tamper (flip a byte) → decrypt throws |
| TC-088 | DOPAMS PII unchanged (AT-FR015-18) | Integration | existing `pii-field.test.ts` + canary subject | ciphertext stored; API returns plaintext to authorised user |
| TC-089 | Disk encryption (AT-FR015-19, CAV-009) | Manual/ops | `sudo deploy/kavach-demo/scripts/check-disk-encryption.sh` on the release host | exit 0; each path shows LUKS2, aes-xts-plain64, 512-bit key; review file written |
| TC-090 | Disk script negative | Ops (VM without LUKS) | same script | exit 1 naming the path |

## SQL invariant queries (must return 0)
```sql
-- no runtime login owns anything (run per DB; :app = dopams_api | forensic_api | sm_api | kavach_api | kavach_worker)
SELECT count(*) FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE r.rolname = :'app' AND n.nspname NOT IN ('pg_catalog','information_schema');
-- runtime has no TRUNCATE/TRIGGER/REFERENCES anywhere
SELECT count(*) FROM information_schema.role_table_grants
WHERE grantee = :'app' AND privilege_type IN ('TRUNCATE','TRIGGER','REFERENCES');
-- runtime cannot modify audit rows
SELECT count(*) FROM information_schema.role_table_grants
WHERE grantee = :'app' AND table_name IN ('audit_event','audit_log') AND privilege_type IN ('UPDATE','DELETE');
-- no nonce reused (PK guarantees; checks clock data sanity)
SELECT count(*) FROM sso_launch_nonce WHERE used_at > expires_at + interval '5 seconds';
-- no step-up row outlives 15 minutes
SELECT count(*) FROM stepup_session WHERE expires_at > verified_at + interval '15 minutes';
-- no TimescaleDB at all (kavach DB; AM-CLOUDSQL-NOTSDB): expect 0
SELECT count(*) FROM pg_extension WHERE extname = 'timescaledb';
```

## UI test scenarios (Playwright; 360×640 and 1280×800; en and te)
| TC | Page/Component | Action | Expected |
|---|---|---|---|
| TC-UI-001 | dopams-ui / forensic-ui / social-media-ui root (AT-FR015-E01) | open without session, default config | redirect card with visible `login.platform_continue` button, then navigation to `<platform>/domains/<slug>`; no `input[type=password]` in the DOM at any point |
| TC-UI-002 | same, offline | `setOffline(true)` | `login.offline` + Retry; no navigation |
| TC-UI-003 | SsoGate failure (AT-FR015-E02) | open with a replayed then an expired token; repeat in Telugu | code-specific message; only `common.return_to_platform`; Telugu strings, no English literals |
| TC-UI-004 | Dev mode | `AUTH_DIRECT_LOGIN=true` build/test env | existing form + `login.dev_mode` banner |
| TC-UI-005 | Platform login (AT-FR015-E03) | password only, then valid TOTP | blocked with `errors.login_fields_required`; then signed in; TOTP input `inputmode=numeric`, computed font-size ≥ 16 px |
| TC-UI-006 | kavach-ui session end (AT-FR015-E04) | revoke session server-side; navigate | full-page `common.session_expired_title` + Return link; no credential input |
| TC-UI-007 | Forensic publish step-up | publish without step-up → dialog → platform reverify → back | dialog `stepup.title`; platform `reverify.title`; return to the report route; second Publish succeeds |
| TC-UI-008 | Fragment hygiene | launch kavach-ui and dopams-ui | `location.hash` has no `sso`/`dlg` before the first bundle script runs; token absent from `history` and from the Referer of the first API call |
| TC-UI-009 | axe | redirect card, SsoGate states, reverify dialog | 0 serious/critical |

## Coverage checklist
- [x] Happy path (TC-006, 027, 043, 050, 057)
- [x] Every named error code: `VALIDATION_ERROR` 021, `PLATFORM_SSO_NOT_CONFIGURED` 018/019, `PLATFORM_SSO_TOKEN_INVALID` 009–016/020, `PLATFORM_SSO_TOKEN_REPLAYED` 007/008, `PLATFORM_SSO_NO_LOCAL_USER` 017, `RATE_LIMITED` 022, `DIRECT_LOGIN_DISABLED` 040/041, `MFA_REQUIRED` 056/059, `INVALID_TOKEN` 023, `AUTH_REQUIRED` 051, `USER_MANAGE_PERMISSION_REQUIRED` 036, platform login codes 030/031/034/051 (taxonomy amendment A-1)
- [x] Auth valid/invalid (TS-AUTHZ-01 rows for AUTH-DOM-AUTH-001/002, AUTH-KAV-AUTH-001, AUTH-PLAT-010)
- [x] Boundaries: 60 s TTL ± 5 s (009/010), 300 s step-up freshness (052/053/055), 900 s session (024), rate limit (022)
- [x] Concurrency: parallel replay (008)
- [x] External dependency failure: JWKS unreachable (019)
- [x] SQL invariants defined
