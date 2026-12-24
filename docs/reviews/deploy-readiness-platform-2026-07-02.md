# Deployment Report — Policing Platform Integration

| Field | Value |
|-------|-------|
| **Date** | 2026-07-02 |
| **Commits** | `7bcdb79` (integration), `1a7f7bf` (platform deploy artifacts), `fcb091b` (Dockerfile authz fix) |
| **Mode** | cloud-only (Docker daemon unavailable locally) |
| **Scope** | Full integration — 8 services across 2 GCP projects |

---

## 1. Preflight Summary

| Service | Type | Dockerfile | GCP Project | Deploy Kind |
|---------|------|------------|-------------|-------------|
| apps/platform-api | Control-plane API (fetch/node:http) | Dockerfile.platform-api (new) | policing-apps | **First deploy** |
| apps/platform-web | Platform shell SPA (React/Vite + nginx) | Dockerfile.platform-web (new) | policing-apps | **First deploy** |
| apps/dopams-api | API (Fastify) | Dockerfile.dopams-api | policing-apps | Redeploy |
| apps/forensic-api | API (Fastify) | Dockerfile.forensic-api | policing-apps | Redeploy |
| apps/social-media-api | API (Fastify) | Dockerfile.social-media-api | policing-apps | Redeploy |
| apps/dopams-ui | SPA (React/Vite) | Dockerfile.dopams-ui | policing-apps | Redeploy |
| apps/citizen | SPA (React/Vite + nginx proxy) | Dockerfile.citizen | puda-489215 | Redeploy |
| apps/officer | SPA (React/Vite + nginx proxy) | Dockerfile.officer | puda-489215 | Redeploy |

All services in region `asia-southeast1`.

## 2. New Deploy Artifacts (commit `1a7f7bf`)

- `apps/platform-api/src/server.ts` — production HTTP entry bridging node:http to the
  fetch-based platform app. Reads `PORT`, binds `0.0.0.0`. Verified locally before deploy
  (`/health` ok, unauthenticated `/api/v1/platform/apps` → 401).
- `Dockerfile.platform-api` — multi-stage; runtime image is node:22-alpine + compiled dist
  only (the platform packages have **zero npm runtime dependencies**). Non-root user 1001.
- `Dockerfile.platform-web` — Vite build + `nginxinc/nginx-unprivileged`.
- `nginx.platform.conf` — SPA routing + same-origin reverse proxy of `/api/v1/platform/`
  to platform-api via runtime env `PLATFORM_API_HOST`. **Deliberately does not replicate
  the local compose stack's synthetic pilot-claim injection** — cloud requests carry no
  claims and are denied by default (G-SEC-001 preserved on the public URL).

## 3. Issues Found and Fixed During Deploy

| # | Issue | Fix | Evidence |
|---|-------|-----|----------|
| 1 | dopams/forensic/social-media API images failed Cloud Build: `TS2307 Cannot find module '@policing-platform/authz'` — Dockerfiles predate the integration | Added packages/authz to deps install, build stage, and production dist copy in all three Dockerfiles (commit `fcb091b`) | Build IDs `beff0887`, `b3b524ac`, `b538ce83` (FAILURE) → `7f4d3a79`, `9a02b4e8`, `63ce7797` (SUCCESS) |
| 2 | puda-citizen/officer cloudbuild deploy step failed: Cloud Build SA lacks `run.services.get` (known T11, same as 2026-03-15) | Images built+pushed successfully (steps 0–1); deployed directly via `gcloud run deploy` | Build logs, revisions `puda-citizen-00016-dbm`, `puda-officer-00019-mqr` |

## 4. Deployments

| Service | Rollback Target | New Revision | URL |
|---------|-----------------|--------------|-----|
| platform-api | — (first deploy) | platform-api-00001-vzp | https://platform-api-809677427844.asia-southeast1.run.app |
| platform-web | — (first deploy) | platform-web-00001-czs | https://platform-web-809677427844.asia-southeast1.run.app |
| dopams-api | dopams-api-00037-jrn | dopams-api-00038-cvv | https://dopams-api-809677427844.asia-southeast1.run.app |
| forensic-api | forensic-api-00016-2zk | forensic-api-00017-wjw | https://forensic-api-809677427844.asia-southeast1.run.app |
| social-media-api | social-media-api-00021-hh6 | social-media-api-00022-49f | https://social-media-api-809677427844.asia-southeast1.run.app |
| dopams-ui | dopams-ui-00012-7vq | dopams-ui-00013-pgq | https://dopams-ui-809677427844.asia-southeast1.run.app |
| puda-citizen | puda-citizen-00015-qtk | puda-citizen-00016-dbm | https://puda-citizen-40220923312.asia-southeast1.run.app |
| puda-officer | puda-officer-00018-btg | puda-officer-00019-mqr | https://puda-officer-40220923312.asia-southeast1.run.app |

Existing env vars, secrets, and Cloud SQL wiring preserved on all redeploys (image-only updates).
platform-web deployed with `PLATFORM_API_HOST=platform-api-809677427844.asia-southeast1.run.app`.

## 5. Cloud Sanity Results

| Check | Result |
|-------|--------|
| platform-api `/health` | `{"status":"ok"}` — PLATFORM_API_READY + APP_REGISTRY_SAFE |
| platform-api `/api/v1/platform/apps` without claims | HTTP 401 (deny-by-default) |
| platform-web root + SPA fallback | HTTP 200 |
| platform-web → platform-api proxy (`/api/v1/platform/health`) | ok end-to-end; unauthed apps call → 401 through proxy |
| dopams-api, forensic-api, social-media-api `/health` | `{"status":"ok"}` × 3 |
| **Platform-auth enforcement (G-SEC-001)** — `x-platform-launch: true` without claims | HTTP 403 `PLATFORM_AUTH_DENIED / PLATFORM_CLAIMS_REQUIRED` with correlation ID on all three APIs |
| puda-citizen, puda-officer, dopams-ui root | HTTP 200 × 3 |
| citizen nginx `/health` proxy | `{"status":"ok"}` |
| Cloud error logs (all 8 services since deploy) | 0 errors |

## 6. Verdict

**DEPLOYED** — 8/8 services live, all sanity checks pass, error logs clean.

### Remaining risks / notes

1. **Pilot cutover approval remains `pending_human_approval`** (`docs/spec/pilot-cutover-approval.json`) —
   these deployments are pilot infrastructure, not the governed production cutover. The nine
   approver roles must still sign off per `docs/spec/cutover-governance-runbook.md`.
2. **No platform IdP in cloud yet** — platform-api and the domain adapters deny everything
   without `x-platform-claims`. Cloud pilot flows need a claims issuer (the local stack's
   nginx-injected synthetic claims are intentionally absent in cloud).
3. Cloud Build SA in `puda-489215` still lacks `run.services.get` (T11) — in-config deploy
   steps will keep failing until granted; direct `gcloud run deploy` works.
4. domains/knowledge/api and domains/iqw-api are not deployed as cloud services (pilot scope:
   the platform registry lists them; their cloud exposure is gated on the knowledge/IQW launch plans).

---

## Addendum: platform-pilot service (same day)

The public platform-web shell correctly showed "Registry unavailable / PLATFORM_API_401" —
no claims issuer exists in the cloud, so the deny-by-default posture blanks the launcher.
Per user decision, a **private pilot mode** was added:

- `apps/platform-api/src/pilot-server.ts` — single process serving the SPA and the platform
  API in-process, always overwriting `X-Platform-Claims` / `X-Platform-Claims-Verified`
  with the synthetic pilot personas from `fixtures/platform/pilot-claims.json` (extracted
  from the local stack's nginx conf; persona selected via `X-Platform-Smoke-Persona`).
- `Dockerfile.platform-pilot` — builds API + SPA into one stdlib-only image.
- Deployed as `platform-pilot` with `--no-allow-unauthenticated` and
  `PLATFORM_FIXED_NOW=2026-07-01T18:45:00Z` (keeps the synthetic claims inside their
  validity window; decision-evidence timestamps are frozen accordingly).

Verification: anonymous request → HTTP 403 at Google's front door; identity-token request →
registry JSON, SPA 200, persona switching works (`/me` reflects forensic persona).

Access: `gcloud run services proxy platform-pilot --region asia-southeast1 --project policing-apps --port 8080`
then open http://localhost:8080. The public platform-web/platform-api services remain
deployed, locked, as the target-state topology awaiting a real claims issuer.

---

## Addendum 2: claims issuer + user management; platform-pilot retired

- **Real login shipped** (commit `6bdac84`): Postgres user store on `policing-db-v2`
  (database `policing_platform`), scrypt passwords, mandatory TOTP MFA, HMAC session
  cookie, claims minted per request. Public shell now shows a sign-in screen.
- **User management shipped**: admin routes guarded by `platform/user:manage`
  (create from role template, list, enable/disable, reset password/TOTP; TOTP secrets
  returned exactly once; structured audit log lines per action). Five role templates:
  platform_administrator (platform-ops), pilot_operator, forensic_analyst,
  intelligence_analyst, investigating_officer. Users panel in the shell for admins.
- **platform-pilot deleted** (service + repo artifacts) — superseded by real login.
- Cloud verification: bootstrap admin idempotently granted user:manage; created
  forensic_analyst user; that user sees exactly one ALLOW (forensic) and MODULE_DENIED
  elsewhere; admin routes 403 for non-admins; disabled users cannot log in. Test user
  `asha.verma` left disabled in the user table. 0 errors in logs.
- Follow-ups: route admin-action audit lines into the authorization-decision-evidence
  ledger (G-SEC-002 parity); amend docs/spec/auth-entitlements-contract.md to describe
  the platform-idp claims source formally.

---

## Addendum 3: spec follow-ups closed

- **G-SEC-002 ledger wired**: `createPgEvidenceStore` persists every platform
  allow/deny decision (app routes via `evidenceSink`, admin actions and admin-route
  authorization denials via the gateway) to `platform.authorization_decision_evidence`
  with SHA-256 integrity hashes. Ledger write failure never blocks requests but emits a
  `decision-evidence-write-failed` alert line. Admins read recent entries at
  `GET /api/v1/platform/admin/decision-evidence`. Verified live: DENY (AUTH_REQUIRED),
  ALLOW (user:list), ALLOW (entitlements.check) rows read back from Cloud SQL.
- **Contract amended to v1.1**: docs/spec/auth-entitlements-contract.md now documents
  the platform-idp claims source (session login, per-request minting, TOTP MFA,
  source_version compatibility rule, ingress header stripping, user:manage admin
  surface) and the implemented decision-evidence boundary, with an amendment history.
- Deployed as platform-api-00004-b9j. 59 platform-api tests green.

---

## Addendum 4: demo mode (password-only login)

Per user request for easy testing/demo:

- `PLATFORM_DEMO_ALLOW_PASSWORD_ONLY=true` on platform-api permits login without a
  TOTP code; such sessions are honestly recorded with `mfa.methods: ["password"]` in
  every minted claim and ledger record. Startup logs a DEMO MODE warning. Contract
  amended to v1.2.
- `PLATFORM_DEMO_ADMIN_PASSWORD` bootstraps a well-known `admin` account
  (pilot-operator profile + user:manage). Login screen hides the authenticator field
  when `GET /auth/config` reports password-only mode.
- Deployed: platform-api-00005-cx8, platform-web-00004-ggt. Verified: admin/password123
  logs in without authenticator; dopams/iqw/knowledge ALLOW; Users panel available.
- **RISK (accepted for demo)**: trivially guessable credentials on a public URL.
  Rollback before real data:
  `gcloud run services update platform-api --remove-env-vars PLATFORM_DEMO_ALLOW_PASSWORD_ONLY,PLATFORM_DEMO_ADMIN_PASSWORD --region asia-southeast1 --project policing-apps`
  and disable the `admin` user from the Users panel.

---

## Addendum 5: state-wise tenancy (multi-state demo)

- **State profiles** (kerala-police, telangana-police) added to role templates —
  8 new state templates alongside unchanged Punjab ones. Registry apps gained
  per-tenant entitlement contexts (`entitlement_requests_by_tenant`) selected by the
  caller's tenant, falling back to the Punjab default.
- **Fixtures additive**: CASE-DOPAMS-KL/TG-001, CASE-IQW-KL/TG-001 + matching evidence;
  nothing removed.
- **Demo admins**: admin (Punjab), admin-kerala, admin-telangana — all password123 in
  demo mode, each with their state pilot profile + user:manage.
- **STALE_PROJECTION fix**: fixture projections carry fixed projected_at; added
  PLATFORM_PROJECTION_TTL_SECONDS override (set to 1y for demo) so synthetic
  projections stay readable against the real clock.
- Verified live (platform-api-00007-qph): each admin reads ONLY their state's Case-360
  (200 own / 403 cross-state in all six combinations); registry ALLOW per state. 67 tests.
- **Malayalam OCR samples**: fixtures/complaints/malayalam/ — three fictitious typed
  complaints (PDF + PNG + ground truth), generated via scripts/generate_malayalam_complaints.py,
  for the IQW/Document AI OCR pipeline.

---

## Addendum 6: Malayalam OCR verification against IQW (police-complaints)

- Uploaded all three fixtures/complaints/malayalam PDFs (plus one PNG) to the live
  IQW service `POST /api/parse` (police-complaints, Cloud Run).
- **Two defects found and fixed:**
  1. Cross-project IAM: police-complaints' compute SA lacked
     `documentai.processors.processOnline` on the Document AI processor in project
     `wealth-report` — granted `roles/documentai.apiUser` (owner account
     vinaykumarvk@gmail.com).
  2. compliant-parser's script-heuristic language detector had no Malayalam range —
     complaints were labelled "English". Fixed (commit 076f785 in compliant-parser:
     ml added to detection, language names, OCR cleaning, script ranges + test;
     46 tests pass). Deployed as police-complaints-00052-9gx.
- **Verified results (all HTTP 200):** language ml/Malayalam + translated; OCR text
  similarity vs ground truth 95.1% / 90.2% / 94.0% (PNG path 98.3%); all key facts
  (names, phone numbers, vehicle KL-07-AX-1234, locations) extracted; document_format
  POLICE_COMPLAINT; English complaint briefs and who/what/how field extraction correct.

---

## Addendum 7: custom domain

- Remapped `police-case-history.adssoftek.com` (previously → police-cases-kb, which
  remains reachable at puda-kbase.adssoftek.com) to **platform-web**. DNS CNAME to
  ghs.googlehosted.com was already in place; Google-managed certificate re-provisioned.

---

## Addendum 8: app-launch handoff (/domains/* routes)

- Symptom: launcher tiles (DOPAMS/IQW) navigated to /domains/<app>, hit the SPA
  fallback, and returned to the dashboard — the cloud web tier had no /domains routes
  (the local stack's nginx provided them).
- Fix: launch gateway in platform-api (`auth/launch-routes.ts`) — validates the
  session, evaluates the tenant-aware entitlement, records `platform.launch.<app>`
  decision evidence (policy platform.app_launch.v1), and 302-redirects entitled users
  to the destination app; unauthenticated → back to login; denied → 403 page with
  reason. platform-web nginx proxies /domains/ to the gateway. Targets configurable
  via PLATFORM_LAUNCH_TARGETS (defaults: police-dopams / police-complaints /
  police-forensic / police-smmt / puda-kbase .adssoftek.com).
- Verified live on police-case-history.adssoftek.com as admin-kerala: dopams→
  police-dopams, iqw→police-complaints, knowledge→puda-kbase (302s); forensic→403
  MODULE_DENIED page; all five decisions in the ledger. 71 tests green.
- Note: destination apps use their own domain-local logins (transition contract —
  platform auth is additive). Platform-session SSO into domain apps is the natural
  next phase.

---

## Addendum 9: single sign-on into DOPAMS and IQW

- Launch redirects now carry a 60-second HMAC launch token (audience-bound,
  `platform-sso-secret` shared via Secret Manager). DOPAMS exchanges `?sso=` at
  POST /api/v1/auth/platform-sso (maps platform subject → local user_account,
  fallback PLATFORM_SSO_FALLBACK_USER=admin) and the UI stores the returned JWT;
  IQW establishes its server session at GET /sso and redirects home.
- Deployed: platform-api, dopams-api, dopams-ui, police-complaints (parser commit
  3493b55). Verified live: platform login → launch → IQW session authenticated and
  DOPAMS exchange returns admin/ADMINISTRATOR JWT — no second login. Tampered
  tokens rejected 401 on both apps. 74 + 4 tests green.
- Not yet SSO-enabled: forensic, social-media, knowledge (same pattern applies;
  their UIs keep local logins for now). Subject-level user mapping in DOPAMS is
  demo-grade (fallback to admin) — per-user provisioning is the production path.

---

## Addendum 10: seamless SSO for all SPA launches + platform shell redesign (2026-07-10)

Commits `26c8db9`..`bbdec73`. Seven services rebuilt (Cloud Build, all SUCCESS:
3352eda5 / a70b727c / d71502ab / bcf466d0 / f52bb7ad / cf8ad16b / cbcfd4c9) and
deployed, each serving 100% of traffic:

| Service | Rollback target | New revision |
|---|---|---|
| platform-api | platform-api-00009-26m | platform-api-00010-79j |
| platform-web | platform-web-00006-cpd | platform-web-00007-57x |
| forensic-api | forensic-api-00017-wjw | forensic-api-00018-smq |
| social-media-api | social-media-api-00022-49f | social-media-api-00023-zrl |
| forensic-ui | forensic-ui-00003-ckq | forensic-ui-00004-nlh |
| social-media-ui | social-media-ui-00006-bm2 | social-media-ui-00007-jzz |
| dopams-ui | dopams-ui-00014-g5l | dopams-ui-00015-m86 |

Changes shipped:

- **SSO identity fix**: launch tokens now carry the platform username in `u`
  (previously the opaque `user-<uuid>`, so every exchange fell to the
  destination's admin fallback). Benefits DOPAMS/IQW too.
- **Forensic + Social Media SSO exchange endpoints** (`POST
  /api/v1/auth/platform-sso`, mirrored from DOPAMS; pre-auth via api-core
  public routes). Both services now mount `PLATFORM_SSO_SECRET`
  (platform-sso-secret) and `PLATFORM_SSO_FALLBACK_USER=admin`.
- **SSO interstitial** in dopams-ui / forensic-ui / social-media-ui: a
  "Signing you in…" gate during the `?sso=` exchange and an explicit failure
  state with a path to local login (no more login-screen flash / silent failure).
- **Platform shell redesign** (login + dashboard) onto the family design
  system with Kerala Police identity; launch tiles open in a new tab.
- **Scoped landing identities** inserted into the prod domain DBs
  (argon2id, demo password): forensic.analyst → forensic (the forensic DB
  previously had NO matching or fallback user, so its exchange 403'd),
  intel.analyst → social_media, dopams.operator → dopams. Platform-side
  scoped demo users are ensured by migrate-runner at startup.

Verified live (evidence, 2026-07-10):

- Health `{"status":"ok"}` on platform-api / forensic-api / social-media-api;
  HTTP 200 on all four custom domains; redesigned shell CSS confirmed serving
  on police-case-history.adssoftek.com; new UI bundles on the domain apps.
- Full SSO protocol per app: platform login → `/domains/<slug>` 302 with
  audience-bound token (`u` = username) → exchange 200 as the correct local
  user with the correct role (forensic.analyst/FORENSIC_ANALYST,
  intel.analyst/INTELLIGENCE_ANALYST, dopams.operator/DISTRICT_OPERATOR);
  tampered tokens 401 on all three.
- Migrations: platform migrate-runner ran at startup (scoped users present);
  the two amended social-media migration files are inert (already recorded in
  `_migrations` by filename).
- Error logs: 0 errors across all seven services since deploy.

Not in scope: IQW `/sso?token=` consumes the same token format from its own
repo (police-complaints) — its subject mapping still falls back to its local
admin until that repo adopts the username field; the Knowledge app still has
no SSO endpoint (plain redirect by design).

---

## Addendum 2026-12-08: AP KAVACH live window (FR-015 EdDSA SSO, FR-012 AI sign-off, KAVACH on Cloud Run)

Runbook: `deploy/kavach-cloudrun/RUNBOOK.md` §6–§7. Code: `main` at `f4e1ba0`. Rollback point: on-demand backup `1796711109950` (06:25 UTC). The previous revisions are platform-api-00011-2wq, platform-web-00007-57x, dopams-api-00040-4b2, dopams-ui-00015-m86, forensic-api-00019-hrd, forensic-ui-00004-nlh, social-media-api-00024-tnr, social-media-ui-00007-jzz.

**Deployed (images pinned by digest, Cloud Build from `main`):**

| Service | Revision | Change |
|---|---|---|
| platform-api | 00013-rr6 | `PLATFORM_TOKEN_SIGNING_KEY` (kid `plat-20261208`); `PLATFORM_LAUNCH_TARGETS` = the 5 defaults plus `kavach` → `https://police-case-history.adssoftek.com/kavach/`; `KAVACH_SERVICE_CLIENT_ID`/`_SECRET_HASH`; removed `PLATFORM_DEMO_ALLOW_PASSWORD_ONLY`, `PLATFORM_DEMO_ADMIN_PASSWORD` and `PLATFORM_SSO_SECRET`. Migrations 005_hierarchy_postings, 005_platform_totp_last_step, 006_hierarchy_parent_level applied; 1374 hierarchy nodes, 7 app_registry entries. |
| platform-web | 00008-lij | `KAVACH_UI_HOST`, `KAVACH_API_HOST` (AM-CLOUDRUN-ROUTES). `/kavach/`, `/kavach/api/` and `/tiles/` were tested on a no-traffic tag before the switch. |
| dopams-api | 00042-9vw | JWKS/login URL, `PII_ENCRYPTION_KEY`; 15 migrations (incl. ai-signoff 001–004); `PLATFORM_SSO_SECRET` removed. PII backfill: 7 identity_document, 34 bank_account and 20 subject_profile encrypted, 47 network_node relabelled, 0 pending afterwards, no conflicts. |
| forensic-api | 00021-9zq | JWKS/login URL; 12 migrations; `PLATFORM_SSO_SECRET` removed. |
| social-media-api | 00026-bfz | JWKS/login URL; 15 migrations; `PLATFORM_SSO_SECRET` removed. |
| dopams-ui / forensic-ui / social-media-ui | 00017-hoy / 00006-sir / 00009-bet | Same-origin `/api` proxy (AM-P05-M2): built with `VITE_API_BASE_URL=""`, runtime `API_UPSTREAM=https://<app>-api-ik2uvb7epq-as.a.run.app`. |

**Incident in the window (no outage):** the first UI revisions (dopams-ui-00016, forensic-ui-00005, social-media-ui-00008) failed to start: `host not found in upstream "dopams-api"`. Since AM-P05-M2 the UIs proxy `/api` to `API_UPSTREAM`, which defaults to the compose hostname, and the proxy forwarded the browser's Host, which Cloud Run cannot route. Traffic stayed on the old revisions. Fix `f4e1ba0` (Host = `$proxy_host`, SNI on), followed by a rebuild, no-traffic tagged tests (`/api` → API JSON 401) and the switch.

**Verification (§7):**
- Health is 200 on platform (through platform-web), dopams, forensic and social-media APIs, and kavach-api `/ready`.
- Custom domains return 200: police-case-history, police-dopams, police-forensic, police-smmt, police-complaints. `/api/v1/auth/me` through each UI domain returns 401 (proxy reaches the API).
- Platform login as `platform-admin` with password + TOTP: 200.
- DOPAMS launch: 302 to police-dopams with an EdDSA token; the exchange verified the token against the JWKS and answered 403 `PLATFORM_SSO_NO_LOCAL_USER` (no `platform-admin` in the DOPAMS DB, T-P5); a replay got 401. Forensic, Social Media and KAVACH launches got 403 (entitlement: `platform-admin` is not entitled); their exchanges answer 401 `PLATFORM_SSO_TOKEN_INVALID` to a bad token. The JWKS serves only the public key.
- No service mounts `PLATFORM_SSO_SECRET` any more.

**Not done / open:**
1. **CAV-B05 runtime logins (runbook §6.2) were not run.** `deploy/db-roles/bootstrap.sql` transfers ownership of every object in the live domain DBs; the file marks it as an operator/DBA step, never an agent's, and it was not rehearsed. The domain APIs still connect as the owner login. The FR-012 gate triggers fire, but an owner could disable them.
2. **IQW (`police-complaints`)**: launches from the platform fail (401) until the compliant-parser repo switches to EdDSA launch tokens (operator step).
3. **Demo users**: platform sign-in now always needs the user's own TOTP. Give each demo user an authenticator (platform-web Users → Reset authenticator).
4. **Entitled launch round trips** for Forensic, Social Media and KAVACH (and the §7.3 KAVACH functional checks and §7.4 `TRUST_PROXY` measurement) need an entitled user's own sign-in; not run from the agent session.
5. **Unmapped units** (rehearsal finding): DOPAMS DIST-1, DIST-2, HQ and all 12 social-media units have no `hierarchy_path`; AI sign-off there needs a state-level signer until they are mapped.
6. **PUBLIC CONNECT** stays on the live domain DBs, so any login on the instance (now including the KAVACH runtime logins, which are members of `ai_signoff_runtime`) can connect. Revoke it once the set of legitimate logins per DB is confirmed.

**Later 2026-12-08: AM-MFA-SWITCH** (`4c7d432`, operator decision). platform-api-00014-fim runs `PLATFORM_MFA_MODE=otp` with `PLATFORM_OTP_USERS=dopams.operator,forensic.analyst,intel.analyst,io.officer` and the default fixed code (000000). Listed users may sign in with password + 000000; everyone else, and every platform admin even if listed, needs their authenticator. Verified on a no-traffic tag: platform-admin + 000000 → 401, + authenticator code → 200; wrong password + 000000 → 401. platform-web-00011-rer shows the "Authenticator / OTP code" label. To switch back: `--update-env-vars PLATFORM_MFA_MODE=authenticator`.

## Addendum 2026-12-09/10 — ADR-006 Phase 1 (single sign-on) cutover and P1-09 drops

Runbook: `docs/spec/adr006-p1/deploy-runbook.md`. Project `policing-apps`, region `asia-southeast1`.

**Cutover revision.** The runbook's `ab9bf42` predates main's live changes (AM-MFA-SWITCH, KAVACH Cloud Run adaptation,
UI proxy Host fix), so steps 1–4 were built from branch `adr006-p1-cutover` = main `73c775b` + Phase 1 through
`ab9bf42` + two deploy fixes found here (no drop migrations):
- `e8ff773` domain UIs: `VITE_PLATFORM_WEB_URL` / `VITE_PLATFORM_API_URL` build args (bundles otherwise send users to
  `http://localhost:8088`); `cloudbuild-frontend.yaml` passes `https://police-case-history.adssoftek.com`.
- `98a2085` kavach-ui image: copies `packages/shared/src/platform-session.ts` (build failed without it).
The KAVACH basemap `ap.pmtiles` was taken from the live kavach-ui image (sha256 matches the pinned `.sha256`).

| Step | Result |
|---|---|
| 1 platform-api | `platform-api-00017-waz`; `PLATFORM_APP_ORIGINS` (police-dopams/-forensic/-smmt/-case-history) and `PLATFORM_COOKIE_DOMAIN=.adssoftek.com` via `--update-env-vars`; migrations `007_platform_app_role`, `008_platform_session` applied. platform-web `platform-web-00014-diy`. |
| 2 role import | dopams 2, forensic 1, social-media 2 matched roles applied. 32 active domain users unmatched (DOPAMS 3, Forensic 1, SM 28; seed/demo personas, no platform user, no access before either) — operator decision: leave as is. **Runbook gap:** no `platform_app_role` rows existed for `kavach`; the 8 active platform users were granted their pre-cutover KAVACH delegation roles (persona template + active postings), `granted_by='adr006-p1 cutover: …'`. |
| 3 APIs | dopams-api-00043-kap, forensic-api-00022-kij, social-media-api-00027-tid (P1-05 `*_password_hash_nullable` applied), kavach-api-00002-fub. Health 200; no token → 401 TOKEN_MISSING; forged → TOKEN_INVALID. |
| 4 UIs | dopams-ui-00020-jof, forensic-ui-00009-zay, social-media-ui-00012-vid, kavach-ui-00002-gih; bundles reference the platform-web origin; custom domains 200. |
| 5 backup | `gs://policing-apps-adr006-backups/adr006-p1-09/20261209T204129Z/` (private bucket, public access prevention): data + schema dumps of every dropped table and `user_account`, checksums verified. |
| 6 drops | Built from main `98a2085`: dopams-api-00045-hir (`071`), forensic-api-00024-quq (`052`), social-media-api-00029-tux (`074`) migrated at start; KAVACH runs migrations from the operator machine as `kavach_migrator` (Cloud Run start command skips them) → `016_drop_session_revocation` applied. Verified: session tables absent, 0 of 9 credential columns left, `user_account`/`role`/`user_role` and `kavach.rate_limit_counter` kept; conformance `--enforce CF-TOKEN,CF-NO-LOCAL-LOGIN` OK. |

Approval for the irreversible step: the operator (repository owner) approved the full run including the drops on
2026-12-10 and chose to proceed without a recorded browser sign-in; no end-user sign-in had been observed in the
request logs at drop time. Automated checks could not sign in (the bootstrap admin password secret no longer matches
the live admin). **First real sign-in still to be confirmed.**

Rollback now: code may go back only to the step-3 cutover revisions above (they run without the dropped objects);
anything older needs the step-5 backup restored first. Pre-cutover revisions: platform-api-00014-fim,
platform-web-00011-rer, dopams-api-00042-9vw, forensic-api-00021-9zq, social-media-api-00026-bfz,
kavach-api-00001-c4s, dopams-ui-00017-hoy, forensic-ui-00006-sir, social-media-ui-00009-bet, kavach-ui-00001-mn8.

## Addendum 2026-12-10/11 — ADR-006 Phase 2 (one URL) cutover and Phase 3 (chassis) redeploy, one window

Operator approval: the repository owner asked on 2026-12-10 to "switch Phase 2 over in production, then redeploy for
Phase 3". Runbooks: `docs/spec/adr006-p2/deploy-runbook.md` (steps 1–3) and `docs/spec/adr006-p3/deploy-runbook.md`
("same window" path, 0.1): every image built once from main `03f1cd5` (contains the Phase 2 merge and hotfix
`3617062`), so platform-api and the four domain APIs went straight to the Phase 3 images (Phase 2 step 4 folded in).
Every revision was deployed `--no-traffic --tag`, checked on its tag URL, then given traffic. Config changed only with
`--update-env-vars` / `--remove-env-vars`. KAVACH basemap `ap.pmtiles` copied from the local kavach deploy worktree
(sha256 matches the pinned `.sha256`; served 206 on the tag).

| Step | New revision | Change | Checks |
|---|---|---|---|
| 1 edge | platform-web-00016-tuq | `<D>_UI_HOST`/`<D>_API_HOST` for dopams, forensic, social-media (kavach unchanged), `EDGE_CLIENT_IP_FROM=xff-last` | `render-edge: … domains routed: dopams forensic social-media kavach`; `/api/<aud>/v1/auth/me` 401 TOKEN_MISSING (edge) and TOKEN_INVALID with a bearer (API) for all four; `/api/nope` 404 NOT_FOUND; `/kavach/api/` alias 401; HSTS, nosniff, client X-Request-Id overwritten |
| 2 UIs | dopams-ui-00022-vew, forensic-ui-00011-gel, social-media-ui-00014-hih, kavach-ui-00004-vuh | `PLATFORM_EDGE_ORIGIN` added, `API_UPSTREAM` removed (kavach-ui image only) | tag without edge header 301 → mount; with header 200; `/api` 404; bundles reference `/api/<aud>`, no old hosts; `/dopams/ /forensic/ /social/ /kavach/` 200 on the edge; police-dopams / -forensic / -smmt 301 to the mounts |
| 3 platform-api | platform-api-00019-jax | `PLATFORM_COOKIE_DOMAIN` removed; `PLATFORM_LAUNCH_TARGETS` = iqw + knowledge only | no `Applied:` line; `[SEED] hierarchy: 1374 nodes`, `app_registry: 7`; no "ignored" warnings; health 200, `/apps` 401, JWKS public only (kid plat-20261208) |
| 4 dopams-api | dopams-api-00049-wap | image only | `[MIGRATE] Done. Processed 0 migration(s).` (+ `Re-applied: grants.sql`, same as the previous revision's log); health/ready 200; 401 TOKEN_MISSING / TOKEN_INVALID; X-Request-Id echoed, invalid id replaced |
| 5 forensic-api | forensic-api-00028-vey | image only | as dopams |
| 6 social-media-api | social-media-api-00033-vip | image only | as dopams |
| 7 kavach-api | kavach-api-00006-rir | migrations from the operator machine as `kavach_migrator` (api-core driver): 2 allow-list skips, `Re-applied: grants.sql`, `Done. Applied 0 new migration(s).`; then image only (command override `node apps/kavach-api/dist/src/index.js` kept) | health 200, ready 200 (db, cctns_query_db up); 401s; request id echoed |

After the switch: no ERROR entries from the five APIs in the 30 minutes after; the edge's `x-request-id` for a
dopams call appears as `jsonPayload.reqId` in the dopams-api-00049-wap log (D-P2-7 end to end).

Rollback targets (pre-window, serving 100 %): platform-web-00014-diy, dopams-ui-00020-jof, forensic-ui-00009-zay,
social-media-ui-00012-vid, kavach-ui-00002-gih, platform-api-00017-waz, dopams-api-00045-9sk, forensic-api-00024-bnq,
social-media-api-00029-zwm, kavach-api-00004-hin. Order for a full rollback: APIs and platform-api any order, then the
UIs, then platform-web last (the old edge has no `/api/<aud>/` routes).

Open:
- **Browser acceptance (Phase 2 runbook step 5) not yet done**: sign in once at the edge, open the four tiles, check
  cookies are `Path=/api/<aud>/` host-only, sign out. This is also the first real sign-in since the Phase 1 cutover.
- `PLATFORM_APP_ORIGINS` does not list the IQW / Knowledge origins (already so before this window), so an absolute
  `return_to` from those apps is refused; follow-ups in the Phase 2 runbook section 6 (alias removal, origin trims,
  old host mappings, policing-deploy skill update) remain.

### Follow-up 2026-12-11 — Phase 2 clean-up (runbook section 6)

| Item | Result |
|---|---|
| `/kavach/api/` alias retired | 7-day platform-web log: only curl probes. Edge now answers it 404 `NOT_FOUND` (commits `a061e8d` oracle amendment, `78cc074` config). platform-web-00018-geb (image `sha256:5e4e4ac5…`), tag-probed then `--to-latest`; mounts 200, tiles 206, alias 404. |
| Origin lists trimmed | `PLATFORM_APP_ORIGINS` = `https://police-case-history.adssoftek.com` only (platform-api-00021-lug); `ALLOWED_ORIGINS` = the same on dopams-api-00051-bir, forensic-api-00030-sin, social-media-api-00035-tan (old hosts, run.app UI origins and the second project-number URLs removed). Deviation from the runbook: IQW / Knowledge origins **not** added — they never call the token endpoint, and listing them would grant them credentialed CORS there. Token-endpoint preflight: edge origin allowed, police-dopams refused. |
| Old host mappings | **Kept.** police-dopams / -forensic / -smmt still 301 to the mounts; retire after their 301 traffic stops (check `gcloud logging read 'resource.labels.service_name=~"(dopams|forensic|social-media)-ui" AND httpRequest.status=301' --freshness=7d`). |
| policing-deploy skill | §5 rewritten for the edge, §6 Phase 2 note, §7 api-core migration driver + named-revision traffic + proxy port 15436, §8 edge probes. |

## Addendum 2026-12-11 — ADR-006 Phase 4 (event backbone) production rollout

Runbook: `docs/spec/adr006-p4/deploy-runbook.md`. Final build commit `737069a` (merge `ca5f3a2` plus the three
fixes below). Project `policing-apps`, region `asia-southeast1`.

**Revisions (rollback target → live, 100 %):**

| Service | Before | Live | Image |
|---|---|---|---|
| kavach-api | kavach-api-00002-fub | kavach-api-00010-daj | `sha256:3fab0bc744ee…` |
| dopams-api | dopams-api-00043-kap | dopams-api-00055-pex | `sha256:9b6dc24b325c…` |
| forensic-api | forensic-api-00022-kij | forensic-api-00034-rex | `sha256:12e2db495805…` |
| social-media-api | social-media-api-00027-tid | social-media-api-00039-jur | `sha256:75e5df812f5d…` |
| platform-api | platform-api-00017-waz | platform-api-00025-qah | `sha256:ae1859c14e17…` |
| case-fir-api | (new) | case-fir-api-00003-kob | `sha256:98fb240a7711…` |
| cctns-simulator | cctns-simulator-00004-qjx | cctns-simulator-00005-pb6 | unchanged image; `cctns-sim-clients` v2 adds client `case-fir` |

**Created:** topics `cctns.fir.v1`, `forensic.finding.v1`, `audit.event.v1` (31 d) and their `.dlq` topics (7 d);
push subscriptions `kavach-fir`, `dopams-forensic-finding` (ordering, 5 attempts → DLQ); three `<topic>.dlq-inspect`
pull subscriptions; service accounts `pubsub-push-invoker`, `outbox-scheduler`, `case-fir-run` (cloudsql.client,
secretAccessor on its two secrets, Pub/Sub publisher/viewer on the six topics); database `case_fir` (owner
`case_fir_migrator`, runtime `case_fir_api` ∈ `case_fir_runtime`); secrets `case-fir-migrator-database-url`,
`case-fir-database-url`, `case-fir-cctns-client-secret`; seven Cloud Scheduler jobs (`case-fir-cctns-poll`, six
`<svc>-outbox-sweep`, every minute, OIDC as `outbox-scheduler`).

**Migrations:** case_fir 001/002 from the operator machine (second run 0); kavach 017/018 (100 000 of 100 000
`consumed_event` keys copied); at start dopams 072/073, forensic 053, social-media 075, platform 009. case-fir cursor
seeded at 100000 = `kavach.connector_cursor` (one `connector.cursor.reset` audit row + event).

**Deviations from the runbook, found during the window:**

1. **case-fir-api start command.** The image CMD runs migrations first; the runtime login has no CREATE on the database
   (`[MIGRATE] FAILED permission denied for database case_fir`, reproduced from the operator machine). As for kavach-api,
   the service runs `node apps/case-fir-api/dist/index.js` and migrations run as `case_fir_migrator` from the operator
   machine. Own runtime SA `case-fir-run` instead of the default compute account.
2. **Security fix `e77bf6e` (OIDC caller allowlist).** `googleOidcVerifier` checked only signature and audience; any
   Google service account of any project can mint an ID token for any audience, so the push routes (forged FIRs /
   findings) and the sweep/poll triggers were open. The verifier now requires the token's verified `email` to be in
   `INTERNAL_OIDC_ALLOWED_EMAILS` (fails closed when unset). Set on all six services to
   `pubsub-push-invoker@…,outbox-scheduler@…`. The vulnerable revisions served about 50 minutes; push logs show only
   Pub/Sub (`APIs-Google`) and Scheduler callers on the push and internal routes in that period.
3. **Rate-limit fix `e2d544b` + `737069a`.** The api-core global limiter (100/min per IP) counts every caller under the
   Cloud Run proxy IP, so kavach-api answered Pub/Sub pushes and sweeps with 429 and 37 `cctns.fir.v1` messages
   dead-lettered. Push, sweep and poll routes now opt out (`config.rateLimit = false`). Both subscriptions were
   switched to pull while fixed, then back to push; the 37 DLQ messages (re-scans of FIRs 99001–99500, already applied)
   were replayed and answered as duplicates.

**Verification (runbook §10):**
- Scheduler: every poll and sweep job 200 on all six services after the fix.
- Outbox: backlog 0 and no failing rows in platform, dopams, forensic, social_media, kavach and case_fir.
- `cctns.fir.v1` end to end: `inject.ts --count 2` → `COMMITTED 100001 5`, `COMMITTED 100002 5`; next poll moved
  `case_fir.connector_cursor` to 100010, all ten versions published, consumed by kavach in order within ~20 s
  (`kavach.event_consumed`), both FIRs in `analytics.fir_event`; `kavach.connector_cursor` unchanged since 2026-12-08.
- DLQs: all three `.dlq-inspect` subscriptions empty after the replay.
- No ERROR log lines on the six APIs since the rollout; custom domains answer (case-history 200, old hosts 301 to the one URL).
- **Open (needs a user):** §10.3 a platform sign-in producing a published `audit.event.v1` (platform outbox has had no
  sign-in since the rollout), §10.4 an officer confirming a forensic finding into `forensic_finding_link`, and the
  Phase 3 browser acceptance (sign in once, open the four domains, sign out).

**Pre-existing, reported:** the same per-IP limiter means every user of a service behind Cloud Run shares one
100 requests/min budget, and the intended 30/min mutation limit never applies (`@fastify/rate-limit` reads route
config before api-core's `onRoute` hook sets it). Not changed in this window.

## Addendum 2026-12-11 — ADR-006 Phase 5 (Entity Registry, Case360, Search) production rollout

Approved by the user on 2026-12-11. Executed per `docs/spec/adr006-p5/deploy-runbook.md` from `main` `099d823`
(merge of `adr006-p5-run`; P5-06 oracle GREEN, 190 checks). Images built by Cloud Build from that commit.

| Service | Serving before | Serving after | Image |
|---|---|---|---|
| entity-registry-api | (new) | entity-registry-api-00002-tbm | `sha256:77be5713ecfb…` |
| read-side-api | (new) | read-side-api-00002-d2b | `sha256:09b57112042e…` |
| cctns-simulator | cctns-simulator-00005-pb6 | cctns-simulator-00006-gux | `sha256:4908eb417137…` |
| platform-api | platform-api-00025-qah | platform-api-00027-saz | `sha256:68fa070dbbd4…` |
| case-fir-api | case-fir-api-00003-kob | case-fir-api-00005-dip | `sha256:087ee21e4b8f…` |
| dopams-api | dopams-api-00055-pex | dopams-api-00057-xoy | `sha256:a8fa2a19e1ee…` |
| social-media-api | social-media-api-00039-jur | social-media-api-00041-qow | `sha256:068747bdbf67…` |
| platform-web | platform-web-00018-geb | platform-web-00020-xom | `sha256:8165d5ada4ad…` |

Every existing service got a `--no-traffic --tag p5entity` revision, was probed on the tag, then received 100 %.

**Created:** topics `entity.observed.v1`, `entity.resolved.v1`, `entity.linked.v1` (31 d) and their `.dlq` (7 d);
push subscriptions `entity-registry-observed`, `read-side-{observed,resolved,linked,fir,finding}` (ordering, 5
attempts → DLQ, no expiry) and three `.dlq-inspect` pull subscriptions; service accounts `entity-registry-run`,
`read-side-run`, **`dopams-run`, `social-media-run`** (see deviation 2); databases `entity_registry`, `read_side` (owner
`<db>_migrator`, runtime `<db>_api` ∈ `<db>_runtime`) and their two URL secrets each; secret `entity-fingerprint-key`
(key id `fpk-2026-12`, readable only by `case-fir-run`, `dopams-run`, `social-media-run`); `cctns-sim-clients` v3
(client `case-fir` + `cctns.person.identifiers.read`; `kavach-connector` unchanged and refused it with
`invalid_scope` on the tag); scheduler jobs `entity-registry-api-outbox-sweep`, `read-side-api-outbox-sweep`.

**Migrations:** entity_registry 001/002 and read_side 001/002 from the operator machine (second runs 0); cctns-sim 006
from the operator machine (the service runs without its migrate step); at start platform 010 (bootstrap admin got
the 3 new role keys), dopams 074, social-media 076.

**Backfill and replay:** dopams `emit-entity-observations` emitted 24 of 24 subjects; social-media had 0 actors.
`read-side-fir` / `read-side-finding` were sought back 31 d: 512 FIRs reached `read_side.case_view` (0 findings were
in retention).

**Deviations from the runbook:**

1. **`INTERNAL_OIDC_AUDIENCE` on the first deploy.** Runbook §4 sets it in a second update, but both new services
   refuse to start without it when `EVENT_TRANSPORT=pubsub` (`FATAL: INTERNAL_OIDC_AUDIENCE is required`). The
   first revisions (`-00001`) never served; the second update set the audience (the deterministic
   `https://<svc>-ik2uvb7epq-as.a.run.app`) together with `INTERNAL_OIDC_ALLOWED_EMAILS`.
2. **Own runtime SAs for dopams-api and social-media-api.** Both ran as the default compute account, which 12 other
   services share; granting it the fingerprint key would have exposed the key to all of them (runbook §2.3). They now
   run as `dopams-run` / `social-media-run` with exactly their former secrets, `cloudsql.client`, `logging.logWriter`
   and Pub/Sub publisher/viewer on the Phase 4 topics plus `entity.observed.v1`.
3. **`.gcloudignore`** now excludes `.claude/worktrees` and `.git_policing_backup` (the upload had grown to 1.3 GiB /
   102 k files; now ~3.6 k files). No effect on image contents.
4. Rollback targets: the runbook's §0.2 command reads `status.traffic[0]`, which is a 0 % tagged revision on services
   with tags; the "serving before" column above lists the revisions that actually held 100 %.

**Verification (runbook §11):**
- Probes on every tag before the switch: `/health` 200, `/ready` 200 (`ok`), `/internal/outbox/sweep` and
  `/internal/pubsub/*` 401 without an OIDC token, new user APIs 401 `TOKEN_MISSING`; social-media `POST /api/v1/actors`
  401; platform-api JWKS unchanged (`plat-20261208`), fixture `/api/v1/platform/case360/*` 404. Startup logs of the
  three producers: no `entity observations disabled`, no FATAL.
- Edge: `https://police-case-history.adssoftek.com/` 200; `/api/entity-registry/v1/candidates` and
  `/api/read-models/v1/search` 401 without a cookie; the four domain mounts unchanged (401 `TOKEN_MISSING`).
- Flow: 24 `entity.observed.v1` pushes to the registry and to the read side, 24 `entity.resolved.v1` to the read side,
  557 `cctns.fir.v1` (replay) — all 204; registry 24 observations / 24 entities / 0 candidates / 0 merges
  (OD-1: nothing merged by itself); read side 512 cases, 24 person records, 536 search documents.
- Outbox backlog 0 in dopams, case_fir, entity_registry and read_side; scheduler sweep jobs of all five services OK.
- No raw values (OD-2): every table of `entity_registry` and `read_side` scanned for 10-digit phone-like and 12-digit
  Aadhaar-like runs outside 64-hex fingerprints. The only hits were the all-digit last group of seeded DOPAMS subject
  UUIDs (`subject:########-aaaa-####-aaaa-############`, a record id), inspected with digits masked.
- DLQs: `entity.{observed,resolved,linked}.v1.dlq-inspect`, `cctns.fir.v1.dlq-inspect` and `forensic.finding.v1.dlq-inspect` empty. No 5xx on any API; the only ERROR lines are the failed first
  revisions of deviation 1.
- **Open (needs a user):** grant officers `entity-registry` reviewer/viewer and `read-models` viewer in the platform
  admin UI (§10.3; officers need an active posting for scope), then the §11.4/11.5 browser journey — `#entities/review`,
  accept and revert a candidate with a reason, `#cases/fir:<id>`, `#search`. Production has no candidates yet: the 24
  DOPAMS subjects share no fingerprint, and the 512 replayed FIRs produce no observations until they change again
  (case-fir observes accused on the next change; a cursor reset is an operator decision, runbook §9). Still open from
  Phase 4: browser sign-in, the audit / finding checks and the rate-limit scoping issue.

## Addendum 2026-12-12: test officers, review candidates and the open Phase 4 checks

Requested by the user on 2026-12-12 (items 1, 3 and 4 of the post-Phase 5 list). No service was redeployed.

**Test officers.** Five AP officers were created through the platform admin API. The admin signed in through the normal
sign-in, and every action is in the evidence ledger. Each officer uses template `ap_officer` and has an active posting
on one Vijayawada chain, where the read side holds data:

| User | Posting | Read-side scope (search hits for "fir") | entity-registry |
|---|---|---|---|
| `ap.dgp.test` | dgp @ AP (state) | state (50, the page limit) | viewer, reviewer |
| `ap.cp.vjwd` | cp @ 2813 (NTR district) | district (28) | viewer, reviewer |
| `ap.acp.vjwd` | acp @ 281304 | sub-division (11) | viewer, reviewer |
| `ap.ci.vjwd` | ci @ 28130401 | circle (9) | viewer, reviewer |
| `ap.sho.vjwd` | sho @ 28130004 (NTR PS 04) | station (9) | viewer only (decision → 403 `ENTITY_REVIEW_FORBIDDEN`) |

All five also hold `read-models` viewer. Each officer has their own authenticator and is not on `PLATFORM_OTP_USERS`.
Credentials are held by the operator, outside the repository. For each officer, sign-in, `/me/scope`, the
`read-models` and `entity-registry` tokens, search and the candidate list all answered 200. The DGP's first sign-in
attempt answered 401 and an immediate retry passed; the likely cause is the 30-second authenticator code rolling over
in transit (not confirmed).

**Review candidates (runbook §9).** A cursor reset was not used. Every one of the 520 `cctns.fir.v1` versions is already
in `case_fir.event_outbox`, and the sink fetches FIR detail, and so emits observations, only for versions that are not
there yet (`apps/case-fir-api/src/fir-events.ts:93-99`). A replay would therefore emit no observations. Instead, two
synthetic FIRs were added to the production CCTNS simulator at NTR PS 04: 100003 (`28130004/2026/50003`) and 100004
(`…/50004`). Each accused copies the name, age and mobile number of a seeded DOPAMS demo subject that the registry had
already observed. These values were read in memory and never printed. The next poll published 10 `cctns.fir.v1` and
10 `entity.observed.v1` events, the registry recorded two `case-fir` observations, and it opened **2 candidates with
basis `phone`**. Case360 serves both FIRs. Only the DGP sees the candidates. The queue lists a candidate only when the
officer can see both sides, and the DOPAMS subjects are scoped `ap`; the station-to-district officers correctly see 0.
Both candidates are left open for the browser journey (accept and revert with a reason).

**§10.3 audit.event.v1: passed.** The admin actions above (5 user creations, 5 postings and 14 role grants) produced 24
`audit.event.v1` events in `platform.event_outbox`, and all are published. Sign-in itself writes no evidence row, so it
emits no event. The topic has no subscriber yet (the Audit Ledger is not built), so only the `.dlq-inspect` subscription
on the DLQ exists.

**§10.4 forensic.finding.v1: still open; it needs a user.** Production forensic has no AI findings at all (`ai_finding`
is empty; 3 cases carry a `dopams_case_ref`), and `forensic_finding_link` in dopams is empty. The check needs an analyst
to run an analysis on a linked case and an officer to confirm the finding in the Forensic UI. Findings were not
inserted by hand.

**Rate-limit scoping: fixed in code, not deployed.** The fix is in `packages/api-core/src/app-builder.ts`:
- **The 30/min mutation limit now applies.** The `onRoute` hook that sets it is registered before `@fastify/rate-limit`.
  Previously the plugin read the route config first, so mutations fell back to the global 100/min.
- **Limits are kept per verified user.** `rateLimitKey` returns `user:<authUser.userId>` when the auth middleware's
  `onRequest` hook has verified a token, and `ip:<ip>` otherwise. Behind Cloud Run and the edge, every officer had
  shared one per-IP budget.
- **Tests.** `src/__tests__/rate-limit-scoping.test.ts` has 5 tests; 4 of them fail on the old code. api-core passes
  473 tests and `tsc` is clean.
- **Deploy.** It reaches production when the api-core consumers are next rebuilt, which needs a deploy approval.

## Addendum 2026-12-13 — ADR-006 Phase 6: rate-limit fix, platform edge, IQW cutover (Knowledge held)

Operator instruction (2026-12-13): "commit, merge, push and deploy whatever services are needed to be deployed afresh".

**Code merged.**
- policing-apps `main` = `f800cb9`: the Phase 6 pipeline (P6-01 … P6-09, all oracles GREEN) and `fix/rate-limit-scoping`.
- compliant-parser `main`:
  - PR #1 `6e869f5`, Phase 6.
  - PR #2 `4a1a533`, the `users.role` CHECK fix.
  - PR #3 `81d6d2f`, enum column widths.

  GitHub Actions passed on each PR, including the vendored conformance kit (all 8 CF).
- Generic-RAG-app `main` = `d0d2c1c` (PR #1): Phase 6 plus the pool-hardening fix. GitHub Actions passed: typecheck,
  Vitest, web build, worker pytest, conformance kit. GitGuardian flagged 4 test values in PR #1 of both repos: two
  `test-` kit Postgres passwords, a test UUID, and `Basic kit:kit` in a negative test. All are false positives; mark
  them in the GitGuardian dashboard.

**Deployed.** All image-only (plus the named `--update-*`/`--remove-*` below), on `--no-traffic --tag p6rl`, health
probed on the tag, then `update-traffic` to 100%. Images were built from the merge commits listed above (external
repos from a clean `git archive`).

| Service | Before → after | Change |
|---|---|---|
| forensic-api | 00034-rex → 00036-bey | rate-limit fix |
| kavach-api | 00010-daj → 00012-poz | rate-limit fix |
| case-fir-api | 00005-dip → 00007-geh | rate-limit fix |
| entity-registry-api | 00002-tbm → 00003-qay | rate-limit fix |
| read-side-api | 00002-d2b → 00003-xas | rate-limit fix |
| dopams-api | 00057-xoy → 00059-rof | rate-limit fix |
| social-media-api | 00041-qow → 00043-pep | rate-limit fix |
| platform-api | 00027-saz → 00029-zap → 00031-tim | P6-02 code; then `PLATFORM_EDGE_MOUNTS=iqw` (launcher opens `/iqw/`) |
| platform-web | 00020-xom → 00022-boj | P6-02 edge; `IQW_UI_HOST`/`IQW_API_HOST` = police-complaints run.app host; startup log: `domains routed: … iqw …` |
| knowledge-intelligence-service (IQW's KIS) | 00009-9mj → 00010-nab | new image; `--update-secrets KIS_DATABASE_URL=police-kb-database-url:latest --remove-secrets DATABASE_URL`; `/api/v1/ready` reports database ok |
| police-complaints (IQW) | 00053-q9n → 00056-gas → 00058-gak → 00060-tah | Phase 6 cutover; env added: `PLATFORM_TOKEN_JWKS_URL`, `_ISSUER`, `_AUDIENCE=iqw`, `EVENT_TRANSPORT=pubsub`, `PUBSUB_PROJECT_ID`; removed: `APP_ADMIN_USERNAME`, `APP_ADMIN_PASSWORD`, `APP_SESSION_HTTPS_ONLY`, `APP_SESSION_SECRET`, secret `PLATFORM_SSO_SECRET` |

**IQW cutover steps and evidence.**
- **Backup before the cutover:** `gs://policing-apps-adr006-backups/adr006-p6/20261213T105657Z/police_complaints-pre-cutover.sql.gz`
  (12.8 MiB). To allow the export, the Cloud SQL instance service account was granted `roles/storage.objectCreator`
  on that bucket.
- **Users:**
  - IQW production had 1 user (`admin`, System_Admin), matched to the platform `admin`. Dry run: 0 unmatched, 0
    unknown roles. Apply inserted 1 row.
  - The platform `admin` has no posting, so its IQW token carries no scope nodes and IQW shows it no cases until it
    gets one. This is an operator decision.
  - Stations: 5, all mapped to `ap` (state level only). 26 cases.
- **Pub/Sub:** the default compute SA (IQW's runtime SA) already had `roles/pubsub.publisher` on `audit.event.v1`
  (Phase 4). No IAM change.
- **Migrations applied in production:** `20261213_001` … `_006`. `users.password_hash`, `sso_launch_nonce` and
  `auth_support_requests` are dropped; `platform_username`, `police_stations.node_path` and `event_outbox` added;
  `users.role` CHECK and width fixed; `cases.status` widened.
- **Two pre-existing schema drifts fixed during the cutover (PR #2, PR #3):**
  - The production `userrole` CHECK constraint only allowed IO, Clerk, AI_Admin and System_Admin, and `users.role`
    was `VARCHAR(12)`. Platform profiles of SHO and Senior_Command officers failed with HTTP 500.
  - A model-vs-production schema comparison of 102 columns found one more: `cases.status` was `VARCHAR(19)`, but the
    longest status has 20 characters.
- **Verification on the one URL**, with test officers `ap.dgp.test` (state posting, `iqw` Senior_Command) and
  `ap.sho.vjwd` (station posting, `iqw` SHO). These test-only grants are marked `granted_by='adr006-p6-verify'`.
  - Platform sign-in works, the `pp_at_iqw` token is minted, and `/iqw/` loads with no second sign-in.
  - The state officer gets 20 cases (first page) and the case detail returns 200.
  - The station officer gets 0 cases. That is correct: every IQW case is at `ap`.
  - The tag probes for the old login (`POST /api/v1/auth/login`) return 404. The API without a token returns 401
    `TOKEN_MISSING`.
  - `audit.event.v1` from producer `iqw` (`cases.read`, success, actor kind `user`, scope `ap`) arrived with the
    journey's edge request id as `correlation_id`. Outbox: 2 published, 0 pending.
  - The verification subscription `audit-iqw-verify` was deleted afterwards.

**Not deployed: Knowledge (police-cases-kb, -api, -worker).** Blocked on facts found during preparation:
1. **Production runs code that is not in git.** The images are tagged `pending-party-202606251438`, built 2026-06-25,
   and the database has migration `036_district_pending_party_jobs`, which no commit in Generic-RAG-app contains.
   Deploying `main` would remove that feature. The migration runner skips by version, so Phase 6's
   `036_platform_profiles` would never run against production.
2. **No production user has a Knowledge role.** There are 0 rows in `user_role`; 4 users, 1 with a platform account.
   The import would grant nothing, so after a cutover nobody could use Knowledge.
3. **Knowledge and IQW's KIS share database `police_kb`.** Both secrets name it, which violates CF-NO-CROSS-DB in
   production.

Next steps (operator):
- Recover the pending-party source.
- Renumber Phase 6's Knowledge migrations after `036`.
- Decide how Knowledge roles map to platform roles.
- Decide whether to give KIS its own database.

**Open follow-ups.**
- **IQW image:** lacks `httpx`. Telemetry logs `No module named 'httpx'` at start; this is non-fatal (outbound httpx
  tracing only). Add `httpx` to `requirements.txt`.
- **IQW migrations race:** two instances starting together race on `schema_migrations` (duplicate key). The race
  predates Phase 6; the migrations apply once and the loser logs a warning.
- **IQW database URL:** IQW's `DATABASE_URL`, with its password, is a plain environment variable, not a Secret
  Manager secret.
- **IQW service account:** IQW still runs as the shared default compute SA.
- **Old hosts:** `police-complaints.adssoftek.com` still serves IQW directly; there is no 301 to `/iqw/` yet (exit
  report).
- **Admin posting:** the platform `admin` needs a posting to see IQW data.

### 2026-12-13 (later): operator decisions applied

- **Admin access.** The platform `admin` now has a state posting (`AP`, template `dgp`, from 2026-12-13,
  `created_by='operator:adr006-p6'`). It was inserted directly: the admin API needs admin's own TOTP, and the
  bootstrap secret no longer matches. Effect: admin's tokens carry scope `ap` in every app.
- **Old IQW host.** compliant-parser PR #4 (`2c56e05`) → police-complaints-00062-qeb with
  `PLATFORM_EDGE_ORIGIN=https://police-case-history.adssoftek.com`. Checks after the deploy:
  - `police-complaints.adssoftek.com/` and `/iqw/` answer 301 to `…/iqw/`.
  - `/api/*` and `/health` are not redirected.
  - The edge `/iqw/` returns 200, and the journey ran green again.
- **Follow-ups.**
  - **Done:** `httpx` added; startup migrations serialized with an advisory lock.
  - **Done:** `DATABASE_URL` and `OPENAI_API_KEY` moved to Secret Manager (`police-complaints-database-url`,
    `police-complaints-openai-api-key`); the plain `DB_PASSWORD` was removed.
  - **Prepared, not switched:** a dedicated service account `iqw-run@policing-apps` exists, with Cloud SQL client, log
    writer, its 4 secrets, the uploads bucket and the `audit.event.v1` publisher. IQW calls Document AI and
    Translation in project `wealth-report`, where this account has no access to grant roles. Switching first needs a
    `wealth-report` admin to grant `iqw-run` `roles/documentai.apiUser` and `roles/cloudtranslate.user`.
- **Knowledge source recovery.** The live images do carry the missing code. Migration
  `036_district_pending_party_jobs.sql` is verbatim in the API image. The worker image holds the Python source:
  `src/district/pending_cases.py`, `batch_worker.py`, `sources/ecourts_parser.py` and `ecourts_browser.py`. The API
  route `district-batch-routes.js` exists only as compiled JS, with no source map. Extracted to
  `~/.cache/adr006-p6/kb-prod-image` and `kb-prod-worker`.

## Addendum 2026-12-13 — ADR-006 Phase 6: Knowledge cutover, own database

Operator decisions (2026-12-13):
- Knowledge moves to its own database.
- Every active platform user gets Knowledge `editor` and `viewer`; only the platform `admin` also gets `admin`.
- Legacy Knowledge users without a platform account are left as they are.

**Code (Generic-RAG-app).**
- **PR #2 `76e3cc9`:** restores the pending-party search that production had run since 2026-06-25 and that was never
  committed.
  - Migration 036 and the worker Python were taken verbatim from the live images.
  - The API route was rewritten in TypeScript from the compiled JS. A harness ran 9 requests through both; they were
    byte-identical apart from `scope="col"` in the Excel header.
  - The web panel was rebuilt from the minified bundle.
  - Phase 6 migrations were renumbered to 037–039.
- **PR #3 `bcefb19`:** D-P2-5 old-host redirect in `nginx.web.conf` (`PLATFORM_EDGE_ORIGIN`).
- CI was green on both, conformance kit included.

**Database split.**
- **Backup and copy source:** `gs://policing-apps-adr006-backups/adr006-p6/20261213T123624Z/police_kb-pre-split.sql.gz`.
- **Import** into the new database `police_knowledge`:
  - 133 tables and 1,099,714 rows identical in both; indexes, triggers, functions, constraints and sequences match.
  - pgvector there is 0.8.7, against 0.8.1 in `police_kb`.
  - The 34 `kis_*` tables were then dropped from `police_knowledge`.
- **Secret** `police-knowledge-database-url` (same user, database `police_knowledge`). The Cloud SQL instance SA was
  granted `storage.objectViewer` on the backup bucket for the import.
- **No lost writes:** write counters on `police_kb` were unchanged between the export and the cutover, both for the
  Knowledge tables and for `kis_*`.
- **Still in `police_kb`, not dropped:** the Knowledge tables (99), pending operator approval after a soak period. KIS and
  the older `police-kb` service (EKG engine, image `police-kb:latest`, March 2026) still share `police_kb`.

**Deployed.** Each step: `--no-traffic --tag p6rl`, tag probe, then traffic.

| Service | Before → after | Change |
|---|---|---|
| police-cases-kb-api | 00043-jhd → 00044-fiq | P6 image; `DATABASE_URL` → `police-knowledge-database-url`; `JWT_SECRET` removed; `PLATFORM_TOKEN_*`, `EVENT_TRANSPORT=pubsub`, `PUBSUB_PROJECT_ID`. Migrations 037–039 applied; outbox relay started |
| police-cases-kb-worker | 00045-f7h → 00046-hey | P6 image; `DATABASE_URL` → new secret. The service is IAM-protected; the probe used an identity token |
| police-cases-kb (web) | 00041-bfr → 00047-cec | P6 image with the redirect; `PLATFORM_EDGE_ORIGIN` |
| platform-web | 00022-boj → 00024-xuf | `KNOWLEDGE_UI_HOST` and `KNOWLEDGE_API_HOST` |
| platform-api | 00031-tim → 00033-gej | `PLATFORM_EDGE_MOUNTS=iqw,knowledge` |

**Access.**
- **Platform roles:** 27 grants for audience `knowledge`, `granted_by='operator:adr006-p6-knowledge'`.
- **Knowledge side:**
  - 12 profiles were pre-created, keyed by platform username, so first sign-in matches them.
  - Each of the 13 users was added as EDITOR to "Case histoty" and "Judgement Workspace". Non-admins also need workspace
    membership.
  - The "PUDA" workspace (216 documents, owner `puda123`) was left out on purpose.

**Verification on the one URL**, with `ap.dgp.test` and `ap.sho.vjwd`:
- The Knowledge token is minted with roles `editor`/`viewer`, and `/knowledge/` returns 200 with no second sign-in.
- `users/me` reports `MEMBER`.
- Both workspaces are listed: "Judgement Workspace" with 29 documents and "Case histoty" with 271. All documents are
  reference corpus, so they are visible to every officer.
- A RAG query on "Case histoty" returned 200 with 5 citations, in 49 s.
- The event outbox has 23 published and 0 pending.
- `puda-kbase.adssoftek.com/` and `/knowledge/` return 301 to the one URL; `/health` is not redirected.
- 0 ERROR log entries on the five services in the first 30 minutes.

**Follow-ups.**
- **Access for new officers is not automatic.** Each new officer needs the platform `knowledge` grants and Knowledge
  workspace memberships. Options: a default-workspace setting on profile creation, or a grant step in user
  onboarding.
- **Old Knowledge tables:** drop the copy in `police_kb` after a soak period. The backup above is the restore point.
- **RAG latency:** the 49 s end-to-end query time has not been benchmarked against the pre-cutover service.
- **Case documents:** none are filed with a hierarchy node yet, so the split-corpus scoping has nothing to filter.

## Addendum 2026-12-23 — ADR-006 Phase 7, stage 1 (code and tracing)

Images built from `72ce131` (application code of `d936620`). Stage 2 (caller auth, VPC egress, internal ingress, GitHub CD) is
not deployed. The operator waived the officers' notice and accepted a public trace collector. Database backup before the
run: `1798045027641` (policing-db-v2).

| Service | Now serving | Rollback to | Image digest |
|---|---|---|---|
| entity-registry-api | entity-registry-api-p7s1-2 | entity-registry-api-00003-qay | `sha256:9ebfb024510f` |
| dopams-api | dopams-api-p7s1-2 | dopams-api-00059-rof | `sha256:ff0bde372482` |
| read-side-api | read-side-api-p7s1-2 | read-side-api-00003-xas | `sha256:17b2adab9f49` |
| case-fir-api | case-fir-api-p7s1-2 | case-fir-api-00007-geh | `sha256:62b3a5065ab7` |
| kavach-api | kavach-api-p7s1-2 | kavach-api-00012-poz | `sha256:5b9296b9df1e` |
| platform-api | platform-api-p7s1-2 | platform-api-00033-gej | `sha256:811085a52e0d` |
| forensic-api | forensic-api-p7s1-2 | forensic-api-00036-bey | `sha256:6af12c2dcec5` |
| social-media-api | social-media-api-p7s1-2 | social-media-api-00043-pep | `sha256:aff8cb6bf12e` |
| kavach-analytics | kavach-analytics-p7s1-2 | kavach-analytics-00002-snh | `sha256:d045c6c477fd` |
| dopams-ui | dopams-ui-p7s1-2 | dopams-ui-00022-vew | `sha256:68cdbad4de47` |
| forensic-ui | forensic-ui-p7s1-2 | forensic-ui-00011-gel | `sha256:7df07621433c` |
| social-media-ui | social-media-ui-p7s1-2 | social-media-ui-00014-hih | `sha256:594a03ac3134` |
| kavach-ui | kavach-ui-p7s1-2 | kavach-ui-00004-vuh | `sha256:04599d6b2864` |
| platform-web | platform-web-p7s1-2 | platform-web-00024-xuf | `sha256:52e271838e75` |

- **otel-collector** `otel-collector-00001-7zq`: new, ingress `all`, own account with `roles/cloudtrace.agent`.
- **Migrations:** one additive `trace_context` column in each of the eight producer databases. From the operator machine for
  entity-registry, read-side, case-fir and kavach (second run applied 0); at container start for the others.
- **Checks:** `/health` 200 on every API; 24 edge probes identical before and after each promotion; JS and CSS of the five
  UIs 200; old hosts 301; outbox sweeps and the CCTNS poll 200; Pub/Sub backlog 0, no dead letters.
- **Trace:** a request through the edge gave a dopams-api SERVER span with `correlation_id` = the edge X-Request-Id, its
  database spans and `publish audit.event.v1`. **Open:** the consumer half (`entity.observed.v1` →
  entity-registry-api, runbook section 7), which needs an officer to create a DOPAMS test subject.
- **Found on the way:** the serve commands of four services skipped the telemetry preload (overlays fixed); an invalid label
  and a 2-character tag were refused by Cloud Run before anything changed.
- **Older defects, also logged by the previous revisions:** dopams `MR_SCANNER_ERROR` (column `uploaded_at`), social-media
  `SLA check failed` (relation `task`), `Retention check failed` (column `drp.is_active`) and screenshot service (`/data` not
  writable), occasional scheduler connection timeouts at start.

### Follow-up 2026-12-23 — background-job fixes (PR #4)

Image-only redeploy of two services; no migration and no configuration change.

| Service | Now serving | Rollback to | Image digest |
|---|---|---|---|
| dopams-api | dopams-api-fix1-1 | dopams-api-p7s1-2 | `sha256:006d41dd1020` |
| social-media-api | social-media-api-fix1-1 | social-media-api-p7s1-2 | `sha256:013a71d50474` |

- **Fixed:** the `MR_SCANNER_ERROR`, `SLA check failed` (relation `task`) and `Retention check failed` (column) defects
  listed above.
- **Checks:** `/health` 200, edge probes unchanged, no 5xx in the following hour.
- **Retention check:** the 18:25 UTC run completed without an error. No content rules exist, so nothing is marked for purge.
- **MR scanner:** no error over two 30-minute intervals on a continuously running instance. It logs nothing on success, so
  this is inferred from the absence of the error. No code path writes `mr_upload` yet, so it has no files to process.
- **Still open:** the screenshot service (`/data` not writable), and occasional database connection timeouts, mostly in the
  first minutes after start (one at 17:49 UTC, 24 minutes in). The jobs recover on their next run.

## Addendum 2026-12-24: trace clean-up and platform updates

Image-only release from `209710d` (merged as PR #7; PR #6 holds the trace change). No schema or environment change.

- **otel-collector:** config secret version 2, revision `otel-collector-redact1`, 100% from 2026-12-23T19:29:21Z. It removes URL query strings from spans. Rollback: `otel-collector-00001-7zq`, which reads the latest secret version, so also restore the version 1 content.
- **Services:** npm compatible updates, Node 22, nginx 1.30, FastAPI 0.166 with Starlette 1.x.

| Service | New revision | Digest | Previous |
|---|---|---|---|
| social-media-api | `social-media-api-p00-1` | `sha256:cd8b5c7908e7` | `social-media-api-fix1-1` |
| dopams-api | `dopams-api-p00-1` | `sha256:445bc562f447` | `dopams-api-fix1-1` |
| forensic-api | `forensic-api-p00-1` | `sha256:284dc235a663` | `forensic-api-p7s1-2` |
| platform-api | `platform-api-p00-1` | `sha256:8503a343ac91` | `platform-api-p7s1-2` |
| cctns-simulator | `cctns-simulator-p00-1` | `sha256:43a93b58208e` | `cctns-simulator-00006-gux` |
| case-fir-api | `case-fir-api-p00-1` | `sha256:b82617f84044` | `case-fir-api-p7s1-2` |
| entity-registry-api | `entity-registry-api-p00-1` | `sha256:5c0a5a3f10d7` | `entity-registry-api-p7s1-2` |
| read-side-api | `read-side-api-p00-1` | `sha256:91a5a14d2ff4` | `read-side-api-p7s1-2` |
| kavach-api | `kavach-api-p00-1` | `sha256:695f413488f2` | `kavach-api-p7s1-2` |
| dopams-ui | `dopams-ui-p00-1` | `sha256:0f240e60bd29` | `dopams-ui-p7s1-2` |
| forensic-ui | `forensic-ui-p00-1` | `sha256:c2d8291f61f9` | `forensic-ui-p7s1-2` |
| social-media-ui | `social-media-ui-p00-1` | `sha256:f4fddddda4a5` | `social-media-ui-p7s1-2` |
| kavach-ui | `kavach-ui-p00-1` | `sha256:7d200e3f5af5` | `kavach-ui-p7s1-2` |
| platform-web | `platform-web-p00-1` | `sha256:7629f6d7df1d` | `platform-web-p7s1-2` |
| kavach-analytics | `kavach-analytics-p00-1` | `sha256:8519f757e683` | `kavach-analytics-p7s1-2` |

Checks: every tagged revision answered `/health` and `/ready` (analytics `/ready` needs a service token, as before); domain migrations processed 0; front-door answers were unchanged after each promotion; app spans read after the release carry no query string. Database connection timeouts appeared only while revisions were starting, as on earlier releases.

Known limit: Cloud Run's own front-end spans still record the inbound address, so searches with personal details belong in a request body.

`kavach-analytics` was released last, with the operator's approval, while its model gate was red. The gate rejects
`hotspot_dbscan`, `hotspot_kmeans` and `anomaly_iforest`, as in the P17 review; every capability still has a passing
model. The full evaluation gave identical scores with the old and the new packages.
