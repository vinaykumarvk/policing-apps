---
name: policing-review-context
description: Repo-scoped override for policing-apps. Overrides the generic brd-coverage, test-case-generator, full-review, quality-review, sanity-check, security-review and infra-review skills with this repo's BRD and test-case locations and ID formats, per-app build/test/typecheck commands, review scoping and report paths, project-specific security checks (auth middleware, platform SSO launch tokens, PII crypto, audit hash chain), infra specifics (Dockerfiles, compose, CI) and known false positives. Must be loaded whenever any of those skills runs in this repo; where it conflicts with the generic skill, this skill wins.
user_invocable: false
---

# policing-review-context

This skill holds only what is specific to this repo. Use the generic skill for method, phases, severity model and report structure, and this skill for paths, commands, IDs and policy. Load `policing-project-context` too (app map, AP KAVACH rules). For UI conventions (bilingual, mobile-first), use `policing-ui-conventions` and the root `CLAUDE.md`.

Paths and scripts were checked against the repo on 2026-12-01. Before you cite any line number, check it again.

---

## 1. Targets and scoping

Pass a target to any review (`/security-review apps/dopams-api`, `/full-review dopams`). Without a target, review the whole monorepo. Report slug: an alias from the table below, or the path with `/` changed to `-` (`apps/dopams-ui` → `apps-dopams-ui`). With no target, the slug is `full-repo`.

| Alias | API | UI | BRD | Test-case file | TC prefix | Dockerfiles |
|---|---|---|---|---|---|---|
| `dopams` | `apps/dopams-api` | `apps/dopams-ui` | `docs/policing_apps_brd/DOPAMS_Refined_BRD_AI_Ready.md` | `docs/test-cases/DOPAMS_Functional_Test_Cases.md` | `TC-DOPAMS` | `Dockerfile.dopams-api`, `Dockerfile.dopams-ui` |
| `forensic` | `apps/forensic-api` | `apps/forensic-ui` | `docs/policing_apps_brd/Refined_BRD_Forensic_AI_Platform.md` | `docs/test-cases/Forensic_Functional_Test_Cases.md` | `TC-FOR` | `Dockerfile.forensic-api`, `Dockerfile.forensic-ui` |
| `socialmedia` | `apps/social-media-api` | `apps/social-media-ui` | `docs/policing_apps_brd/TEF_AI_Social_Media_Refined_BRD_v2.md` | `docs/test-cases/SocialMedia_Functional_Test_Cases.md` | `TC-SMM` | `Dockerfile.social-media-api`, `Dockerfile.social-media-ui` |
| `puda` (`citizen`, `officer`) | `apps/api` (+ `service-packs/`, `packages/workflow-engine`) | `apps/citizen`, `apps/officer` | 30 root files `BRD_*_PUDA_v1.0*.docx.md` | `docs/test-cases/PUDA_Functional_Test_Cases.md` | `TC-PUDA` | `Dockerfile.api`, `Dockerfile.citizen`, `Dockerfile.officer` |
| `platform` | `apps/platform-api` | `apps/platform-web` | none. Specs are in `docs/spec/` (auth-entitlements-contract, authorization-decision-evidence, access-control-threat-model, data-classification-policy) | none | — | `Dockerfile.platform-api`, `Dockerfile.platform-web` |
| `iqw` | `domains/iqw-api` (Python auth adapter only; the app itself is in another repo) | — | — | — | — | none in this repo |
| `knowledge` | `domains/knowledge/api` (stub; the app itself is in another repo) | — | — | — | — | none in this repo |

Shared packages: `packages/{shared,workflow-engine,api-core,api-integrations,authz,audit-ledger,case-core,evidence-core,nl-assistant}`. A change under `packages/` widens the review to every consumer. To list the consumers, run `rg '"@(puda|policing-platform)/' apps/*/package.json packages/*/package.json domains/*/*/package.json`. The policing APIs (dopams, forensic, social-media) and `domains/knowledge/api` depend on `@policing-platform/authz`.

Some root `BRD_*.md` files are not BRDs: `BRD_CODE_REVIEW_REPORT.md`, `BRD_FEATURE_VERIFICATION_UAT1.md`, `BRD_TEST_EXECUTION_REPORT.md` and `BRD_TEST_RESULTS_SUMMARY.md`. Leave them out when you count the PUDA BRDs.

### full-review skip logic in this repo
- Skip UI review when the target is an `*-api`, `packages/*` without `.tsx`, or `domains/*`.
- Skip infra review only when the target touches no `Dockerfile.*`, `docker-compose.yml`, `deploy/**`, `ops/**`, `.github/workflows/**` or `*/migrations/**`.
- Run BRD coverage only for the `dopams`, `forensic`, `socialmedia` and `puda` aliases. For `platform`, review against the `docs/spec/` contracts instead.

## 2. Report output

- All reports go in `docs/reviews/`. History there uses dated names, so keep the date even where the generic skill leaves it out:
  - `docs/reviews/{skill}-{slug}-{YYYY-MM-DD}.md` (for example `full-review-dopams-2026-03-15.md`, `brd-coverage-forensic-2026-03-08.md`)
  - `docs/reviews/sanity-check-{YYYY-MM-DD}.md`
- When the same day already has a report, add `-v2`, as in `sanity-check-2026-03-04-v2.md`.
- Sanity-check and full-review read the latest reports in `docs/reviews/` as their baseline.
- Test cases go to `docs/test-cases/`, not `docs/reviews/`.

## 3. Requirements: brd-coverage and test-case-generator

### Consolidated BRDs
`docs/requirements/consolidated/` does not exist, and neither does `scripts/brd/consolidation-status.mjs`. Audit and generate from the raw BRDs listed in §1, and say in the report header that the requirements are unconsolidated. Do not call `/brd-generator consolidate` unless the user asks.

### BRD ID conventions (detect them per BRD; these are what the BRDs contain today)
| BRD | FRs | AC style | Other IDs present |
|---|---|---|---|
| DOPAMS | 26, `### FR-nn - Title` | `AC-nn` (sequential under each FR) | `BR-nn`, `SCP-IS-*`, `SCP-OOS-*`, `CON-*`, `ASM-*`, `ROL-*`, `INT-*`, `NFR-SEC-*`, `NFR-AIQ-*` |
| Forensic | 17, `### FR-nn - Title` | `AC-FR-nn-nn` | `BR-FR-nn-nn`, `EC-FR-*`, `FH-FR-*`, `US-FR-*`, `RPT-TR-*`, `NFR-SEC-*` |
| Social Media | 18, `### FR-nn - Title` | `AC-FR-nn-nn` | `BR-FR-*`, `CNS-*`, `CON-*`, `RPT-*`, `INT-*`, `NFR-*` |
| PUDA (each service BRD) | FR-01..FR-20 in a table (`\| FR-nn \| text \| Must \| acceptance \|`). The template is shared across services, so the same FR-nn means the same thing in every service | no AC IDs. The acceptance column becomes synthetic `AC-nn` | `BR-nn`, `DR-nn`, `IR-nn`, `NFR-nn` |

- Scope exclusions: `SCP-OOS-*` and `SCP-OS-*` both mean out of scope. Never count them as gaps.
- For PUDA, audit the shared FR-01..20 template once. Add per-service deltas (BR/DR differences) from `service-packs/<service>/{form,rules,workflow,documents,fees}.json` and `service.yaml`. `service-packs/_shared/` holds the common applicant section.
- Old audit reports for comparing progress: `docs/reviews/brd-coverage-{dopams,forensic,socialmedia,puda}-*.md`.

### Where brd-coverage should look before calling something NOT_FOUND (this repo)
- Auth, audit and idempotency that the apps inherit: `packages/api-core/src/middleware/{auth-middleware,role-guard,audit-logger,idempotency}.ts`
- Shared migrations: `packages/api-core/src/migrations/shared/` (config governance, connector dead-letter, idempotency, NL assistant). Per-app migrations: `apps/<app>/migrations/*.sql`. For platform-api: `apps/platform-api/src/migrations/`.
- Connectors and simulators: `packages/api-integrations/src/connectors/`. LLM gateway: `packages/api-core/src/llm/`.
- PUDA workflow rules: `service-packs/*/workflow.json` and `rules.json`, and `packages/workflow-engine`.
- Tests: `apps/<api>/src/__tests__/` (policing APIs), `apps/api/src/*.test.ts` (PUDA, co-located, including `brd-test-cases.test.ts`), `packages/*/src/__tests__/`, and `e2e/tests/` (Playwright a11y and resilience).
- Code that is rule-based or a stub counts as `STUB` or `PARTIAL`, not `DONE`. See the honesty rules in `policing-project-context`.

### test-case-generator output format (overrides the generic .docx format and TC-FRnnn-nn IDs)
The repo keeps test cases as **Markdown**, one file per system, in the existing format. Do not create .docx files. Do not switch ID schemes.

- File: the test-case file for the alias in §1. Merge into the existing file. Never regenerate the whole file.
- TC ID: `{PREFIX}-FR{nn}-{nnn}`, for example `TC-DOPAMS-FR01-001`. Forensic uses **`TC-FOR`**, not `TC-FORENSIC`. The FR number is two digits and the sequence is three.
- Table, 7 columns, the same in all four files:
  `| TC ID | FR Ref | Test Description | Pre-conditions | Test Steps | Expected Result | Priority |`
- FR Ref follows the style the file already uses: DOPAMS and PUDA write `FR-01 AC-01, AC-02`, Forensic writes `FR-01 (AC-FR-01-01, AC-FR-01-02)`, and Social Media writes `FR-01 / AC-FR-01-01`.
- Priority runs from P1 to P4. Do not use Critical/High/Medium/Low.
- Document header: keep the existing metadata table (Project, Version, Date, BRD Reference, Technology Stack, Total FRs Covered, Total Test Cases) and update the counts and version. Sections, in order: 1 Test Case Summary, 2 Test Cases by FR, 3 Traceability Matrix.
- Delta mode: keep every existing TC ID exactly as it is, including gaps in the numbers. Number new cases from the highest existing ID in that FR. Report which FRs are new, updated, unchanged or removed.
- Current counts, as a baseline: DOPAMS 124 rows, Forensic 85, Social Media 108, PUDA 98.
- When the generic skill asks for UI/E2E or data-integrity cases, add them as rows in the same table. Tag them in Test Description (`[UI]` or `[DI]`) and keep the system TC prefix. Put the invariant SQL in Expected Result.
- Test data rule from `policing-project-context`: synthetic data only, with Telugu and English names and places for the policing systems.

## 4. Build, test and typecheck commands

These come from the root and workspace `package.json` files. Run `npm ci` at the root first. On 2026-12-01 there was no `node_modules`, so none of these commands has been run in this workspace yet.

### Build (order matters: packages first, then apps)
```bash
npm run build:all          # build:packages + api, citizen, officer, dopams, forensic, social-media, the three policing UIs
npm run build:platform     # platform-api + platform-web (NOT included in build:all)
npm run build:domains      # domains/*/* (knowledge-api builds authz itself)
```
- `build:packages` builds `shared`, `workflow-engine`, `api-core` and `api-integrations` only. It does **not** build `packages/authz`, `audit-ledger`, `case-core` or `evidence-core`. The pilot compose builds authz explicitly. If a policing API fails to resolve `@policing-platform/authz`, run `npm --workspace packages/authz run build` first.
- Per app: `npm run build:{api,citizen,officer,dopams,forensic,social-media,dopams-ui,forensic-ui,social-media-ui}`. Each of these builds its upstream packages itself.
- `build:citizen:no-assistant` and `build:officer:no-assistant` build without the NL assistant (`VITE_ENABLE_ASSISTANT=false`).

### Tests
```bash
npm run test:workflow-engine
npm run test:api
npm run test:dopams
npm run test:forensic
npm run test:social-media
npm run test:citizen:unit
npm --workspace apps/platform-api run test
npm --workspace apps/platform-web run test
npm --workspace packages/<api-core|api-integrations|authz|audit-ledger|case-core|evidence-core> run test
npm run test:e2e           # Playwright a11y + resilience (e2e/playwright.*.config.ts); resilience builds citizen first
```
Officer, the three policing UIs and `packages/shared` have no test script. Report them as `NOT_AVAILABLE`, not as `SKIPPED`.

### Typecheck. This differs from the generic rule, so read carefully.
- `npm run typecheck` runs `tsc --noEmit` for `workflow-engine`, `shared`, `api-core`, `api-integrations` and the four APIs (api, dopams, forensic, social-media). For citizen and officer it only runs `vite build`. It does **not** cover the policing UIs, `authz`/`audit-ledger`/`case-core`/`evidence-core`, platform or domains. Also run `npm run typecheck:platform` and `npm run typecheck:domains`, and `npm --workspace packages/<pkg> run typecheck` for the packages it leaves out.
- In every Vite UI (`citizen`, `officer`, `dopams-ui`, `forensic-ui`, `social-media-ui`, `platform-web`), the workspace `typecheck` script is **`vite build`**, which does not type-check. For a real type check of a UI, run `npx tsc --noEmit -p apps/<ui>/tsconfig.json`.
- Citizen exception (CLAUDE.md): `import.meta.env` errors from raw `tsc` on `apps/citizen` are expected, and `vite build` is the authority for citizen. Treat any **other** tsc error in citizen as real. For every other UI, a tsc error is a finding.

### CI gates worth reproducing locally (`.github/workflows/ci.yml`)
```bash
npm --workspace apps/api run preflight:service-packs
npm --workspace apps/api run preflight:runtime-adapters
npm --workspace apps/api run check:endpoint-matrix
npm --workspace apps/api run check:openapi
npm --workspace apps/api run check:openapi:contracts
npm run check:observability
npm run check:slo-alerts
npm run check:frontend-budgets      # after building the five UIs
npm run check:iac                    # terraform in ops/iac/terraform
npm run check:repo-layout
npm run test:api:load                # api-load-smoke
npm run test:api:dast:local          # ZAP smoke; check with npm run check:dast:report
```
Other workflows: `security.yml`, `dast.yml`, `deploy-cloudrun.yml`.

## 5. Repo convention checks (sanity-check cross-cutting phase, quality-review i18n)

```bash
# Citizen bilingual anti-pattern (CLAUDE.md): zero matches required
rg -U -n '<Field\b[^>]*?\slabel=\{t\(' apps/citizen/src -g '*.tsx'
# Mobile-first rules (CLAUDE.md): no 100vh, no px breakpoints, every :hover has an :active
rg -n '\b100vh\b' apps/*/src --glob '*.css'
rg -n '@media[^{]*[0-9]+px' apps/*/src --glob '*.css'
# Design tokens: each UI has its own copy, so check for drift
md5 apps/*/src/design-system.css
# Shared UI consumers: a change to packages/shared/src/ui.tsx or form-renderer.tsx means rebuilding every @puda/shared consumer
```
Locale parity: when you add a key, add it to every locale file in that app. Citizen and officer have `en/hi/pa`. `dopams-ui`, `forensic-ui` and `social-media-ui` have `en/hi/pa/te`. `platform-web` has no locales directory. Policing UIs must ship at least `en` and `te`.

## 6. Security specifics (security-review, and the security re-check in sanity-check)

Reference docs: `docs/spec/access-control-threat-model.md`, `docs/spec/data-classification-policy.md`, `docs/adr/003-jwt-revocation-strategy.md` and `docs/adr/005-tamper-evident-audit-chain.md`.

### AuthN/AuthZ wiring to verify
| Layer | File(s) | Check |
|---|---|---|
| Shared JWT middleware | `packages/api-core/src/middleware/auth-middleware.ts` (`createAuthMiddleware`, `DEFAULT_PUBLIC_ROUTES`, `OIDC_PUBLIC_ROUTES`), `role-guard.ts` (`createRoleGuard`) | Public-route lists are minimal. The role guard is applied on mutating routes. |
| Policing API auth | `apps/{dopams,forensic,social-media}-api/src/middleware/auth.ts` (`registerAuthMiddleware`; forensic also has `registerMfaEnforcement`; social-media has `requirePermissionLevel`) | A dev secret such as `DEV_JWT_SECRET` is only allowed when `NODE_ENV !== production`. Production must fail fast without `JWT_SECRET`. |
| Platform entitlement adapters | `apps/<app>-api/src/middleware/platform-auth.ts` (`register{Dopams,Forensic,SocialMedia}PlatformAuthMiddleware`), `domains/iqw-api/src/middleware/platform_auth.py`, `packages/authz/src/{claims,abac,entitlements}.ts` | Claims are validated with `validatePlatformClaims`, honouring max age. A deny decision records evidence. |
| PUDA API | `apps/api/src/middleware/auth.ts` (`PUBLIC_ROUTES`, `registerAuthMiddleware`), `route-access.ts` (`require*Access`), `token-security.ts` (revocation), `mfa-stepup.ts` | Every application or authority route calls a `require*Access` helper. Officer task decisions require MFA step-up. |
| Platform IdP | `apps/platform-api/src/auth/{gateway,identity,crypto,admin-routes,role-templates}.ts` | Sessions come from `createSessionToken` (TOTP method only; FR-015). TOTP is always enforced — there is no password-only or shared-code mode. Admin routes check `callerCanManageUsers`. |

### Platform SSO launch tokens (project-specific; check on every security review)
- Minting (FR-015 WP-1): `apps/platform-api/src/auth/launch-routes.ts` → `mintLaunchToken` in `packages/authz/src/delegation.ts`: EdDSA (Ed25519) JWS, header `{alg:'EdDSA', kid, typ:'JWT'}`, `iss platform-api`, `aud` = app slug, `exp = iat + 60`, `jti = n` (single-use nonce). The private key (`PLATFORM_TOKEN_SIGNING_KEY`) exists only in platform-api; public keys at `/api/v1/platform/.well-known/jwks.json`.
- Consumers: the shared `registerPlatformSsoRoute` (`packages/api-core/src/auth/platform-sso.ts`) mounted by `apps/{dopams,forensic,social-media}-api/src/routes/auth.routes.ts`; the SPAs post the `#sso=` fragment through `apps/*-ui/src/SsoGate.tsx`. IQW (`~/compliant-parser`) verifies with PyJWT against the JWKS (`/sso#token=` + POST). PUDA `apps/api` has no platform SSO handler any more (FR-015 D-3; not a launch target) — a reintroduced `/sso` or shared-secret verifier there is HIGH.
- Check: `verifyPlatformToken` decodes the protected header first (alg must be EdDSA, kid present) and `jwtVerify` is pinned to `['EdDSA']` with issuer/audience; any HS256/none acceptance, a reintroduced shared secret or a query-string token is HIGH. The nonce insert (`sso_launch_nonce`) must happen before user mapping; logs carry `jti` only; the route keeps its 10/min rate limit.
- Direct login: `registerDirectLoginGate` (`packages/api-core/src/auth/direct-login.ts`) must stay registered before the auth middleware in each domain `app.ts`; `assertSecurityConfigAtStartup` must stay first in each `index.ts`.
  - Platform SSO must map a launch-token subject to a local user by exact username only; unknown subjects get 403 (`PLATFORM_SSO_NO_LOCAL_USER`). The old `PLATFORM_SSO_FALLBACK_USER` (defaulting to `admin`/`officer1`) was removed on 2026-12-01 — any reintroduced fallback or `username = ANY(...)` lookup in an `auth.routes.ts` SSO handler is HIGH.
- Remaining demo switch in `apps/platform-api/src/auth/gateway-env.ts`: `PLATFORM_DEMO_ALLOW_ALL_LAUNCHES` (launch entitlement bypass). It may not be `true` in a non-demo deploy. Any reintroduced password-only or shared-TOTP switch is HIGH (FR-015 AC-015-2). Check `deploy/` and the Cloud Run env.

### PII crypto
- App layer: `apps/{dopams,forensic,social-media}-api/src/services/pii-crypto.ts` (`encryptPii`, `decryptPii`, `encryptPiiJson`, `decryptPiiJson`; requires `PII_ENCRYPTION_KEY`, optional `PII_SALT`).
- DB layer: `pii_encrypt` and `pii_decrypt` (pgcrypto) in `apps/dopams-api/migrations/022_pii_encryption.sql`, `apps/forensic-api/migrations/021_pii_encryption.sql` and `apps/social-media-api/migrations/021_pii_encryption.sql`.
- On 2026-12-01 nothing in `src/` called either layer. Check whether that is still true with `rg -n 'pii-crypto|encryptPii|pii_encrypt' apps/*/src`. If PII columns are stored in plaintext while these helpers exist, report it. Do not credit the helpers' existence as protection.
- PUDA: `apps/api/src/pii-retention.ts` (`anonymizeExpiredApplications`, `purgeOrphanDocuments`). Check that it is scheduled.
- Cloud LLM calls must only receive masked, synthetic data (see `policing-project-context` rule 2). Check the `packages/api-core/src/llm/` call sites.

### Audit hash chain
- PUDA: `apps/api/migrations/017_audit_hash_chain.sql`, then `018` and `020`. The verifier is `apps/api/src/audit-chain.ts` (`verifyAuditChainIntegrity`), tested in `audit.chain.integration.test.ts`.
- Policing: `apps/dopams-api/migrations/020_audit_hash_chain.sql`, `apps/forensic-api/migrations/019_audit_hash_chain.sql` and `apps/social-media-api/migrations/019_audit_hash_chain.sql`. These define a `prev_event_hash`/`event_hash`/`chain_position` trigger plus `audit_event_no_update`/no-delete rules. Only social-media has a test (`src/__tests__/audit-chain.test.ts`).
- Audit writers: `apps/<app>-api/src/middleware/audit-logger.ts` and `packages/api-core/src/middleware/audit-logger.ts`.
- Platform authorization evidence: `packages/audit-ledger/src/decision-evidence.ts` (`createAuthorizationDecisionEvidence`, `recomputeAuthorizationDecisionHash`), stored by `apps/platform-api/src/auth/pg-evidence-store.ts`.
- Check that new audit writes go through these paths, and that no migration or route issues `UPDATE` or `DELETE` on `audit_event`.

## 7. Infra specifics (infra-review)

- Dockerfiles live at the repo root, one per deployable: `Dockerfile.{api,citizen,officer,dopams-api,dopams-ui,forensic-api,forensic-ui,social-media-api,social-media-ui,platform-api,platform-web}`. Build them from the root context, using `.dockerignore`. Every image exposes `8080` and has a `HEALTHCHECK`.
- API images are multi-stage (`deps`, `build`, `production`) and set `USER`. UI images serve from `nginxinc/nginx-unprivileged:1.27-alpine`.
- Node versions are mixed: `node:20-alpine` for the PUDA and policing images, `node:22-alpine` for the platform images and the pilot compose. Report drift; do not change it silently.
- Compose:
  - `docker-compose.yml` (root) is the legacy per-app stack, with separate Postgres for puda, sm, dopams and forensic. Secrets come from `${*_JWT_SECRET:-…-local-dev-secret}`.
  - `deploy/docker-compose/policing-platform.yml` is the pilot stack: postgres, redis-queue, object-storage, platform-api/web, the three policing api/ui pairs, knowledge-api, iqw-api and officer-api/ui. It sits behind `deploy/nginx/policing-platform.local.conf`.
  - The smoke test is `scripts/smoke-platform-local.sh` (base URL `PLATFORM_PILOT_BASE_URL`, default port `POLICING_PLATFORM_PORT=8088`).
- Cloud: `.github/workflows/deploy-cloudrun.yml`, plus `scripts/setup-cloudrun.sh`, `setup-all-cloudrun.sh`, `setup-puda-cloudrun.sh`, `deploy-cloudrun-canary.sh` and `migrate-region.sh`. Deploy detail belongs to `policing-deploy`.
- IaC is `ops/iac/terraform` (`npm run check:iac`). Observability and runbooks are in `ops/observability` and `ops/runbooks` (`npm run check:observability`, `check:slo-alerts`).
- Migrations: `apps/<api>/migrations/NNN_*.sql`, plus the shared `packages/api-core/src/migrations/shared/`. For the PUDA API, CI runs `npm --workspace apps/api run migrate` twice to prove idempotency, so apply the same standard to the policing APIs.
- To check for circular dependencies: `npx madge --circular --extensions ts apps/<app>/src/`.

## 8. Known false positives and accepted items

| Pattern | Why it is acceptable | What would make it a real finding |
|---|---|---|
| Hardcoded secrets in `deploy/docker-compose/policing-platform.yml` (`platform-sso-pilot-dev-secret-0001`, `*-local-dev-secret`, `policing-local-only` DB password) and the defaults in the root `docker-compose.yml` | They are labelled local-only pilot values | The same value appears in Cloud Run env, in `ops/iac`, or in a non-local compose file |
| `DEV_JWT_SECRET = "dopams-dev-secret-DO-NOT-USE-IN-PRODUCTION"` and similar | The code guards them with a `NODE_ENV === "production"` fail-fast | The guard is missing or bypassable |
| UI Dockerfiles have no `USER` line | The `nginx-unprivileged` base already runs as non-root | The base image changes |
| tsc errors on `import.meta.env` in `apps/citizen` | CLAUDE.md says these are expected, and `vite build` is authoritative | Any other tsc error code |
| Docs that describe real connectors, OCR or AI classification | — | This is not a false positive. The code is the judge: score stubs and keyword rules as such (see `policing-project-context`). |

## 9. full-review and sanity-check policy in this repo

- Follow the generic default: no-fix and report only. The user's `--fix` choice decides which severities get repaired.
- After any fix, re-run the build and tests for the affected workspace from §4 before moving to the next finding. Commit only when the user asks.
- If a fix touches `packages/*`, rebuild the packages in this order: `shared`, `workflow-engine`, `api-core`, `api-integrations`, `authz`. Then rebuild every consumer of what changed.
