# AP KAVACH P11 — AI sign-off gate core (FR-012 core): evidence

Branch `ap-kavach-p11` (base `feat/ap-kavach-p01` @ `8fc239b`). Check: `bash docs/spec/ap-kavach/pipeline/checks/p11.sh`
→ **exit 0, GREEN** (2026-12-03 09:17, log dir `docs/spec/ap-kavach/pipeline/logs/checks/p11-20261203-091740`).

## 1. Phase-executor block

```text
objective: FR-012 core sign-off gate — @puda/ai-signoff client (raise, signOffAndApply single write path, eligibility,
  usable, list/get, type admin, expiry sweep, registry, route factory), kavach federated queue + generic routes,
  migration 012 runtime roles, platform delegation-token exchange (API-PLAT-009), kavach-ui SCR-009/010.
changed_files: §3 (commits §2)
tests_run:
  - packages/ai-signoff: unit 23, db 72 (30 P11 gate cases on a fresh kavach-shaped DB + 42 P02 domain cases, skipped
    without domain DBs; all 72 run green with test-env domain DBs), routes 9, single-write-path 3
  - apps/kavach-api: P11-X2 filters 194/194; full suite 15 files / 292 tests (incl. FR-009 events + Kafka)
  - apps/platform-api: delegation-tokens* 22/22; full suite 22 files / 178 tests (before the S2 test was added);
    packages/authz 76/76
  - e2e kavach config: signoff-queue 45/45 (mobile-en, mobile-te, desktop-en); whole kavach config 105/105 (fork run)
  - apps/kavach-ui unit 16/16; build clean
  - baseline TS-FR001-INT-01 on a fresh test-env: dopams 420/420, forensic 435/435, social-media 578/578, DB_READY x3
results: p11.sh GREEN, every criterion ok (§5)
traceability_updates: §6 (docs/spec/traceability.json absent — table here)
remaining_risks: §8
verification_gaps: §9
```

## 2. Commits

| SHA | Subject |
|---|---|
| `54b8b7b` | @puda/ai-signoff client, single write path, route factory (FR-012 §4) |
| `953590c` | platform delegation-token exchange POST /api/v1/platform/delegation-tokens (API-PLAT-009) |
| `bcc4b78` | kavach-ui SCR-009/010 + signoff-queue Playwright spec |
| `9e38b83` | kavach-api federated queue, delegation client, generic routes, ai-output-expire job, migration 012 |
| `20d35e1` | security review fixes |
| (this) | evidence + manifest |

## 3. Changed files → spec

| Area | Files | Spec |
|---|---|---|
| package | `packages/ai-signoff/src/{types,eligibility,raise,signoff,usable,query,types-admin,expiry,registry,errors,routes,schemas,signoff-http,index}.ts`, `package.json` (exports `./eligibility`) ; generator `scripts/gen-signoff-http.mjs` | LLD FR-012 §4.1–4.11, D-1…D-17; SU-AI-SIGNOFF v6; SU-DB-ERROR-MAPPER |
| package tests | `src/__tests__/{unit,routes,single-write-path}.test.ts`, `db.test.ts` (+ `db-gate-cases.ts`), `fixtures.ts`, `gate-db.ts`, `test-global-setup.ts` (fresh `p11-ai-signoff-test` container, 127.0.0.1:57110) | FR-012-tests, TH-DB-READY |
| kavach-api | `src/signoff/{delegation-client,federation,queue-cursor,registry,modify-validators,expiry-job}.ts`, `src/routes/signoff-queue.routes.ts`, `src/app.ts`, `src/config.ts`, `src/index.ts` (startup registry check), `src/routes/auth.routes.ts` (logout → `forget`), `src/worker/jobs.ts`, `migrations/012_runtime_roles_fr012.sql`, `vitest.config.ts` (src alias) | §3.3, §5, §6, D-11, D-16; FR-014 §6 (validator) |
| kavach-api tests | `signoff-queue`, `signoff-expiry`, `signoff-audit` (new), `authz-matrix` (8 sign-off rows), `migrate` (012 in the order list) | TS-FR012-INT-01, TS-AUDIT-01, TS-AUTHZ-01 |
| platform-api | `src/auth/{delegation-routes,gateway,gateway-env}.ts`, `package.json` (argon2 = DEP-NPM-ARGON2); `packages/authz/src/delegation.ts` (`mintExchangedDelegationToken`) | API-PLAT-009 v4, AUTH-PLAT-009, INT-PLATFORM-DELEGATION, SU-DELEGATION-TOKEN |
| kavach-ui | `views/SignOffQueue.tsx`, `components/signoff/**` (+ renderers, `basis.ts`), `api/signoff.ts`, `styles/signoff.css`, `routes.tsx`, `App.tsx`, `locales/{en,te}.ts`, `auth/session.ts`, vite/vitest/tsconfig alias | SCR-009/010, LLD §9 |
| e2e | `e2e/tests/kavach/signoff-queue.spec.ts`, `kavach-fixtures.ts` (additive) | TS-FR012-E2E-01 |

Interpretations / deviations (no oracle edited):
- `@puda/ai-signoff` declares structural copies of `VerifiedPrincipal`/`PostingClaim` instead of importing authz/api-core (LLD §2 lists them as deps) so the package builds without other dists; the authz types are assignable.
- kavach registers the generic routes with `checkRegistryAtStartup: false`; the DB part of `assertRegistryComplete` runs in `src/index.ts` before listen (exit 1 on failure) so the app factory needs no DB (existing skeleton test builds an app against an unreachable DB).
- Platform evidence rows have no free-text column: subject, mode, audience and jti are recorded in `resource_id` of `platform.delegation:issue` evidence.
- Inherited gate defects fixed in implementation (P10 code, needed for P11-V): `scripts/check-error-codes.mjs` now reads the declared `reason_codes.reasons` lists (its header already said reason codes count); P10's undeclared reason `DATE_TIME_INVALID` became a DLQ message text; the P10 hook worker no longer reads the undeclared `TEST_HOOK_SLEEP_MS` (validate.py env closure). No test weakened.
- `migrate.test.ts` order list / count gains `012_runtime_roles_fr012.sql` (as P10 did for 009).

## 4. Exit criteria → evidence (log dir `…/p11-20261203-091740`)

| ID | Expect | Evidence |
|---|---|---|
| P11-X1 | exit 0 | `P11-X1.log`: `Test Files 4 passed (4)`, `Tests 65 passed \| 42 skipped` (skipped = P02 domain-DB cases; with domain DBs 72/72) |
| P11-X2 | exit 0 | `P11-X2.log`: `Test Files 4 passed (4)`, `Tests 194 passed (194)` |
| P11-X3 | 0 | check line `ok P11-X3 … (0)`; also `single-write-path.test.ts:43` |
| P11-X4 | exit 0, 3 projects | `P11-X4.log`: `45 passed` (15 tests × mobile-en, mobile-te, desktop-en) |
| P11-X5 | 0 failed | `P11-X5.log`: `RESULT: 233 passed, 0 failed` |
| P11-V | exit 0 | validate.py `PASS — all closure checks hold`; `TG-ERROR-CLOSURE ok`; check-locales 0 errors; check-i18n-usage 0 findings; platform delegation-tokens ok |

## 5. Last output of `bash docs/spec/ap-kavach/pipeline/checks/p11.sh` (exit 0)

```text
== P11 exit-criteria ==
  ok   packages/ai-signoff/src/signoff.ts
  ok   packages/ai-signoff/src/routes.ts
  ok   packages/ai-signoff/src/__tests__/single-write-path.test.ts
  ok   apps/kavach-api/src/routes/signoff-queue.routes.ts
  ok   apps/kavach-api/migrations/012_runtime_roles_fr012.sql
  ok   apps/kavach-ui/src/views/SignOffQueue.tsx
  ok   e2e/tests/kavach/signoff-queue.spec.ts
  ok   P11-X3 INSERT INTO ai_signoff outside packages/ai-signoff (0)
  ok   P11-ENV test stack: kavach-db up
  ok   P11-X1 ai-signoff build + unit/db/routes/single-write-path
  ok   P11-X2 kavach-api signoff-queue/signoff-expiry/audit/authz-matrix
  ok   P11-X4 playwright signoff-queue (3 projects)
  ok   P11-X5 data-model/verify.sh
  ok   P11-V platform-api delegation-tokens
  ok   P11-V contracts + error codes + locales
  ok   dir apps/kavach-ui/src
  ok   P11-UI no px media-query breakpoints in apps/kavach-ui/src (0)
  ok   P11-UI no 100vh in apps/kavach-ui/src (0)
  ok   P11-UI CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src (0)
  HUMAN security-review: human principal only; rank/node/time never from body; delegation exchange never widens claims
== GREEN — P11 exit-criteria met ==
```

## 6. Traceability (TC / acceptance → test file:line)

`P = packages/ai-signoff/src/__tests__`, `K = apps/kavach-api/src/__tests__`, `E = e2e/tests/kavach/signoff-queue.spec.ts`, `X = apps/platform-api/src/__tests__/delegation-tokens-exchange.test.ts`

| Case | Test |
|---|---|
| TC-001 / AT-FR012-01 | P/db-gate-cases.ts:98 |
| TC-002 / AT-FR012-13 | P/db-gate-cases.ts:112 |
| TC-003, TC-004 | P/db-gate-cases.ts:125, :132 |
| TC-005 / AT-FR012-04 | P/db-gate-cases.ts:137; K/signoff-queue.test.ts:299 (TC-044, queue path) |
| TC-006 / AT-FR012-34 (gate part) | P/db-gate-cases.ts:155 |
| TC-007 / AT-FR012-24 (gate part) | P/db-gate-cases.ts:176 |
| TC-008 / AT-FR012-14, -15 | P/db-gate-cases.ts:190; K/signoff-queue.test.ts:290 (queue path) |
| TC-009 / AT-FR012-16 | P/db-gate-cases.ts:206 |
| TC-010 / AT-FR012-17 | P/db-gate-cases.ts:213 |
| TC-011 / AT-FR012-18 | P/db-gate-cases.ts:222 |
| AT-FR012-36 | P/db-gate-cases.ts:227 |
| TC-012 / AT-FR012-19 | P/db-gate-cases.ts:236 |
| TC-013 / AT-FR012-10 | P/unit.test.ts:131, P/db-gate-cases.ts:245, P/routes.test.ts:105, K/signoff-queue.test.ts:361 |
| TC-014 / AT-FR012-21 | P/db-gate-cases.ts:255 |
| TC-015 / AT-FR012-23 (10 reps) | P/db-gate-cases.ts:264 |
| TC-016 / AT-FR012-20 (generic) | P/db-gate-cases.ts:276; K/signoff-expiry.test.ts:83 |
| TC-017 / AT-FR012-05, -06 | P/routes.test.ts:71; P/db-gate-cases.ts:387 |
| TC-018 / AT-FR012-07 | P/routes.test.ts:90; K/signoff-queue.test.ts:281 |
| TC-019 / AT-FR012-08 | P/db-gate-cases.ts:299 |
| TC-020 / AT-FR012-09 | P/db-gate-cases.ts:311 (+ P02 domain cases in P/db.test.ts) |
| TC-021, TC-022 | P/db-gate-cases.ts:335, :363 |
| TC-023 | P/unit.test.ts:147 |
| TC-024 (registry logic only) | P/db-gate-cases.ts:401 — full domain case with migration 002 is P12 |
| TC-025, TC-026 | P/unit.test.ts:29, :62 |
| TC-027 / AT-FR012-25 | P/db-gate-cases.ts:419; P/routes.test.ts:250 (503 + Retry-After) |
| TC-029 / P11-X3 | P/single-write-path.test.ts:43 |
| TC-030 | P/unit.test.ts:179 |
| TC-031 | P/db-gate-cases.ts:449; P/routes.test.ts:126 |
| TC-032 | P/db-gate-cases.ts:467 |
| TC-033 | P/routes.test.ts:114 |
| TC-034 / AT-FR012-11, -12 | P/routes.test.ts:154; K/signoff-audit.test.ts (kavach rows) |
| TC-035, TC-053 | P/db-gate-cases.ts:518, :557 |
| TC-036 | P/db-gate-cases.ts:527; K/signoff-expiry.test.ts (worker job + registry lock + audit) |
| TC-037 / AT-FR012-31 | K/signoff-queue.test.ts:116 |
| TC-038 / AT-FR012-32 | K/signoff-queue.test.ts:159 |
| TC-039 | K/signoff-queue.test.ts:191 |
| TC-040, TC-041 | K/signoff-queue.test.ts:218, :230 |
| TC-042, TC-043 / AT-FR012-33 (relay) | K/signoff-queue.test.ts:244, :265 |
| TC-044 | K/signoff-queue.test.ts:299 |
| TC-045, TC-046 | K/signoff-queue.test.ts:319, :339 |
| TC-047 | K/signoff-queue.test.ts:361 |
| TC-049 | K/signoff-queue.test.ts:390 |
| TC-050 | P/routes.test.ts:237 |
| TC-051 / AT-FR012-35 | P/routes.test.ts:212; K/signoff-queue.test.ts:410 |
| TC-052 | K/signoff-expiry.test.ts:102 |
| TC-054 | P/migrations.test.ts (kavach `[001, 003]`; dopams `[001,002,003]` arrives with 002 in P12) |
| TS-FR012-INT-02 (platform exchange) | X:67, :100, :125, :139, :150, :158; K/signoff-queue.test.ts:361 |
| TS-AUDIT-01 | K/signoff-audit.test.ts |
| TS-AUTHZ-01 | K/authz-matrix.test.ts (8 FR-012 rows × 17 roles) |
| TC-UI-001…013 / AT-FR012-E01, E02, E03, E04, E05, E09 | E:267, :297/:313, :320/:336, :348, :388, :402, :422, :459, :470, :511, :526, :546, :568 |
| AT-FR012-02, -03, -22 | issue/legacy paths: P12 (legacy wrappers) and P18 (recommendation issue) — gate primitives `assertUsable`/`usablePayload` covered above |

Not in this phase (plan): TC-024 full, TC-028, TC-048 (need migration 002 → P12); TC-055 (forensic startup with the `report` handler — domain wiring is P12; registry logic covered by TC-024 logic case).

## 7. Security review (fresh-context subagent, report-only, diff `feat/ap-kavach-p01..HEAD`) — findings → fix

No CRITICAL / HIGH. Verified sound: human-principal check before BEGIN; signer only from verified claims (longest ranked covering posting); registry before insert; exchange credential-first, aud=kavach subject, claims copied, exp cap, jti-only logs; out-of-scope 404; DB text never returned; CAV-B09 grants; all routes in auth-matrix and audited; parameterised SQL; redirects refused; no `dangerouslySetInnerHTML`.

| ID | Sev | Finding | Disposition |
|---|---|---|---|
| S1 | MED | `kavach_worker_runtime` is in `ai_signoff_runtime` (INSERT on ai_signoff, UPDATE on ai_output_type); the DB trigger has no human-principal check | **Not changed — LLD/data model**: FR-012 §3.3 and `schema-roles.sql` grant exactly this, and a trigger change is a DDL change. Amendment requested (operator): worker needs only `UPDATE (status) ON ai_output` + SELECT; optional trigger guard on `svc_`/`system:` signer ids |
| S2 | MED | Unauthenticated Basic header triggers argon2 at will (DoS on platform-api) | **Fixed** `20d35e1`: wrong client id refused without hashing; ≤ 8 concurrent / 600 per min verifications, else 429 RATE_LIMITED (`delegation-routes.ts` `credentialOk`); test X "security review S2" |
| S3 | LOW (latent, P12) | subject-path sign-off leaks existence via 403 OUT_OF_SCOPE vs 404 | **Fixed**: OUT_OF_SCOPE on the subject path → 404 NOT_FOUND (`routes.ts` runSignoff) |
| S4 | LOW | per-route rate-limit stores: generic POST and queue POST each allow 60/min; per replica | **Open** — @fastify/rate-limit keeps a store per route (groupId only changes the key); a shared store (Redis) is a deploy item (with P09 L-4 / O-8) |
| S5 | LOW | http service URLs accepted in production (Basic secret / bearer tokens in clear) | **Fixed**: https required outside development/test except loopback (`config.ts` `optUrl`) — note for the P19 compose bundle |
| S6 | LOW | offline cache not cleared on logout | **Fixed**: `kavach_cache:*` removed in `signOut` (`apps/kavach-ui/src/auth/session.ts`) |
| S7 | INFO | session mode returns aud=kavach token to browser JS | **Not changed — contract** API-PLAT-009 v4 response; useless without the service credential (kavach-api refuses delegation tokens) |
| S8 | INFO | 5xx bodies carried developer messages | **Fixed**: generic message for 5xx (except AI_SIGNOFF_WRITE_FAILED's user text), no details |
| S9 | INFO | a domain app's malformed nextCursor/createdAt could poison later pages | **Fixed**: source cursor must decode as D-9, createdAt must be ISO µs — else that source is unavailable (`federation.ts`) |

After the fixes: kavach-api full suite and platform/package suites re-run green, then p11.sh GREEN (§5).

## 8. Remaining risks
- S1 (above): DB-level enforcement of AMB-17 relies on app code for the worker login until the grant amendment.
- In-memory state per api replica: delegation token cache, count cache, rate-limit stores (sticky sessions / single replica, O-8).
- `validatePatrolModify` is exercised only through the generic MODIFY path stubs here; real plans arrive with FR-014 (P18).
- kavach-ui PatrolPlan renderer is a stub (allocation table; MODIFY editor completes in P18); area filter is a plain scope select.

## 9. Verification gaps
- Federation tested against stub domain apps (the real domain wiring + createDelegationAuth is P12); platform exchange tested in platform-api and via a stub in kavach-api.
- e2e runs kavach-ui against a browser-mocked kavach-api (TE-PLAYWRIGHT-KAVACH pattern).
- a11y config (`playwright.a11y.config.ts`) not run in this phase (its webServers timed out locally); axe runs inside the kavach spec (TC-UI-013).
- P11-V log `P11-V.log` holds only the last P11-V command (the check reuses the id); platform delegation-tokens 22/22 recorded from a direct run.

## 10. Operator items
- Release: confirm PATROL_RECOMMENDATION signer rule (FR-012 O-1; FR-014 D-17).
- Amendment request S1 (worker grant / trigger guard); shared rate-limit store (S4); https internal URLs or loopback sidecars in the P19 bundle (S5).
- Deploy: `KAVACH_SERVICE_CLIENT_ID/SECRET` (kavach-api), `KAVACH_SERVICE_CLIENT_SECRET_HASH` (argon2id, platform-api), `PLATFORM_API_URL`, `DOPAMS/FORENSIC/SOCIAL_MEDIA_API_URL`; grant `ai_signoff_runtime` to runtime logins (O-2).

## 11. Round 2 — AM-012-1 signer role (coordinator decision on S1, 2026-12-03)

Merged `feat/ap-kavach-p01` @ `0c8e921` (spec: LLD FR-012 AM-012-1, `schema-roles.sql`, `verify.sh` probes). Code side:
- `packages/ai-signoff/migrations/003_runtime_grants.sql`: `ai_signoff_runtime` keeps SELECT only on `ai_signoff`; new NOLOGIN `ai_signoff_signer` with SELECT, INSERT (REVOKE INSERT from `ai_signoff_runtime` upgrades DBs that applied the earlier 003).
- `apps/{dopams,forensic,social-media}-api/migrations-grants/grants.sql` regenerated byte-identical to `schema-roles.sql` (P02-X4 ok); `apps/kavach-api/migrations-grants/grants.sql` = gate + kavach sections (migrate.test byte check); `012_runtime_roles_fr012.sql` adds `GRANT ai_signoff_signer TO kavach_api_runtime`.
- `deploy/db-roles/bootstrap.sql`: pre-creates `ai_signoff_signer` and grants it to the migrator WITH ADMIN OPTION (domain + kavach group sets).
- Tests: gate DB now has `dopams_api` (runtime + signer) and `dopams_worker` (runtime only); new case "AM-012-1" (worker: direct INSERT 42501, `signOffAndApply` refused with 5xx and nothing written, raise + expiry sweep still work; api signs) — `db-gate-cases.ts`; domain case "AM-012-1" (worker 42501, api signs) — `db.test.ts`; kavach `signoff-expiry.test.ts` TC-052 asserts `kavach_api` ∈ signer, `kavach_worker` ∉ signer and a worker INSERT → 42501. Every API signing path (generic route, queue kavach path, forwarded domain path via stubs) re-ran green; the only worker writer (`ai-output-expire`) only expires.

Results (fresh environments, run only while no kv-*/kavach-test container was up):
- `data-model/verify.sh`: `RESULT: 235 passed, 0 failed` (2 new AMB-17 probes).
- `p11.sh`: **exit 0, GREEN** (log `p11-20261203-093013`): X1 66 passed / 45 skipped, X2 194/194, X3 0, X4 45 passed, X5 235/0.
- `p02.sh`: exit 1 — every P02 criterion ok (X1 verify ×2, X2, X3, X4 byte copies, X5 baseline + DB_READY, validate.py, error closure) **except TG-LICENCE**: 7 production packages (jackspeak, minipass, package-json-from-dist, path-scurry, sax — BlueOak-1.0.0; pako `(MIT AND Zlib)`; png-js `MIT*`), all pulled in by `@puda/api-integrations` (archiver, docx) which P10 added to kavach-api (`apps/kavach-api → @puda/api-integrations → archiver/docx → …`). Pre-existing since P10, not caused by P11; needs an operator decision (DEP-POLICY amendment or slimming api-integrations' kavach closure).
- S4 (shared rate-limit store) moved to pre-production blocker PPB-002 (coordinator).
