---
name: policing-deploy
description: "Repo-scoped override for the generic deploy-app skill in policing-apps. Use it whenever deploying, redeploying, rolling back or cloud-verifying any policing app in this repo (DOPAMS, Forensic, Social Media, Platform api/web), or when the user says deploy/ship/push to cloud/release for any of them. Load it together with deploy-app; its commands, projects, regions, deploy order and policies override the generic guidance."
---

# policing-deploy — project deltas for deploy-app

Run the generic `deploy-app` pipeline. Read service values from `project.config.yaml`.
This skill adds only what the generic skill and the config cannot express. Where the two disagree, this skill wins.

## 1. Targets and name expansion

- A bare app name means its API and its UI: `dopams`, `forensic`, `social-media`, `platform`. These are the `app_groups` in the config. `policing-all` means all eight policing-apps services.
- Deploy order inside a group: **API first → read its URL → build the UI → deploy the UI → check CORS.**
- Not deployed from this repo: **PUDA** (`apps/api`, `apps/citizen`, `apps/officer` — deployed from the PUDA repo; refuse a PUDA deploy request here and say so), IQW (`police-complaints`, own repo), Knowledge (`police-cases-kb`, reached at puda-kbase.adssoftek.com). `domains/iqw-api` and `domains/knowledge/api` are only local gate harnesses.

## 2. Projects and regions

| Apps | GCP project | Region | Registry |
|---|---|---|---|
| dopams, forensic, social-media, platform | `policing-apps` | `asia-southeast1` | `gcr.io/policing-apps/<service>` |


## 3. Canonical deploy path (known decoys)

The canonical path is the generic two-step: Cloud Build pushes the image, then you run `gcloud run deploy` yourself. You can use the repo's image-only configs:

```bash
# API
gcloud builds submit --config cloudbuild-api-generic.yaml --project policing-apps \
  --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
  --substitutions=_SERVICE_NAME=dopams-api,_DOCKERFILE=Dockerfile.dopams-api .
# UI (bakes the API URL at build time)
gcloud builds submit --config cloudbuild-frontend.yaml --project policing-apps \
  --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
  --substitutions=_SERVICE_NAME=dopams-ui,_APP_NAME=dopams-ui,_VITE_API_BASE_URL=$API_URL .
```

Decoys. **Never run these** to deploy:
- `deploy-cloudrun.sh`: defaults to europe-west1, uses `--tag` together with `--dockerfile` (unsupported), and targets a free-trial Cloud SQL instance.
- `scripts/setup-cloudrun.sh` and `scripts/setup-all-cloudrun.sh`: one-time bootstrap that creates or rotates secrets. `scripts/migrate-region.sh` was a one-time migration.
- `scripts/deploy-cloudrun-canary.sh`: the region defaults to asia-south1. Use it only with an explicit `asia-southeast1`. (`.github/workflows/deploy-cloudrun.yml` was deleted in ADR-006 P7-08. The per-service `svc-*.yml` workflows stage a no-traffic tagged revision, and promotion runs behind the GitHub `production` environment.)
- `cloudbuild-api.yaml`, `cloudbuild-citizen.yaml`, `cloudbuild-officer.yaml`: their in-config deploy step fails (T11) and they need COMMIT_SHA (T10).

## 4. Redeploy policy: image-only

Live services carry env vars that were set out of band. Example: `PLATFORM_DEMO_*` on platform-api.
- **Redeploy an existing service with only `--image`** (plus `--region` and `--project`). That keeps env vars, secrets and the Cloud SQL wiring. This is how the redeploys in `docs/reviews/deploy-readiness-platform-2026-07-02.md` were done.
- To change config, use `--update-env-vars`, `--update-secrets` or `--remove-env-vars`. **Never use `--set-env-vars` or `--set-secrets` on an existing service.** They replace the whole set and would silently drop the out-of-band variables.
- Use the full `secrets` / `env_vars` / `--add-cloudsql-instances` from the config only on a first deploy.
- `ALLOWED_ORIGINS` holds several comma-separated values, so use the `^##^` delimiter: `--update-env-vars "^##^ALLOWED_ORIGINS=https://a,https://b"`.

## 5. One URL: platform-web is the edge (ADR-006 Phase 2, live since 2026-12-11)

Everything is served from `https://police-case-history.adssoftek.com`. Routes are in `docs/spec/adr006-p2/edge-routes.json`; runbook `docs/spec/adr006-p2/deploy-runbook.md`.
- **platform-web (edge):** `deploy/edge/render-edge.sh` renders `nginx.platform.conf` plus one block per domain whose `<D>_UI_HOST` **and** `<D>_API_HOST` are set (`DOPAMS_*`, `FORENSIC_*`, `SOCIAL_MEDIA_*`, `KAVACH_*`; host or host:port, **no scheme**, else the container exits). Mounts: UIs at `/dopams/ /forensic/ /social/ /kavach/`, APIs at `/api/<aud>/` (aud `dopams|forensic|social-media|kavach`) → `<api>/api/`; `/api/v1/platform/` and `/domains/` → `PLATFORM_API_HOST`; `/tiles/` → kavach-ui. Unknown `/api/*` and the retired `/kavach/api/` alias answer 404 JSON `NOT_FOUND`. The edge returns 401 `TOKEN_MISSING` when no `pp_at_<aud>` cookie or Bearer is present, overwrites `X-Request-Id`, strips client `x-platform-*` headers, rate-limits per client with `EDGE_CLIENT_IP_FROM=xff-last` (required on Cloud Run). Startup log: `render-edge: upstream scheme https; domains routed: …`.
- **Domain UIs (dopams-ui, forensic-ui, social-media-ui, kavach-ui):** static only (`nginx.domain-ui.conf`); built with an empty `_VITE_API_BASE_URL` (code default `/api/<aud>`) and vite base `/<mount>/`. **No `API_UPSTREAM`, no `/api` proxy.** `PLATFORM_EDGE_ORIGIN=https://police-case-history.adssoftek.com` makes any request without the edge's `X-Platform-Edge: 1` answer 301 to the mount — that is how the old hosts police-dopams / -forensic / -smmt redirect (their domain mappings are kept until their 301 traffic stops). kavach-ui has no own host and no `PLATFORM_EDGE_ORIGIN`; its build needs `apps/kavach-ui/public/tiles/ap.pmtiles` matching the committed `.sha256` (gitignored; copy from a previous image or `~/policing-apps/kavach-deploy-wt`).
- Tag-URL checks for a UI need `-H 'X-Platform-Edge: 1'` (without it: 301). Deploy every revision `--no-traffic --tag <t>`, probe the tag, then move traffic.
- CORS: browsers call the APIs same-origin through the edge. `ALLOWED_ORIGINS` on dopams/forensic/social-media/kavach-api and `PLATFORM_APP_ORIGINS` on platform-api are just `https://police-case-history.adssoftek.com` (trimmed 2026-12-11; do not add IQW/Knowledge — they do not call the token endpoint).

## 6. Platform SSO launch chain (cloud)

> **Phase 2 (2026-12-11):** `pp_at_<aud>` is host-only with `Path=/api/<aud>/` (HttpOnly, Secure, SameSite=Strict, 300 s); `PLATFORM_COOKIE_DOMAIN` is gone (a startup warning if set). `/domains/<slug>` sends the four mounted domains to `/<mount>/` (fixed in code); `PLATFORM_LAUNCH_TARGETS` holds only the external apps (iqw, knowledge). Domain UIs need no `_VITE_PLATFORM_*` build args.
>
> **Superseded 2026-12-10 by ADR-006 Phase 1 (live).** Domains accept only platform access tokens (`at+jwt`, cookie `pp_at_<aud>` on `.adssoftek.com`, or Bearer); there is no launch token, `#sso` fragment, `/api/v1/auth/platform-sso` exchange or `sso_launch_nonce` any more. Roles come from `platform.platform_app_role` (per audience, including `kavach`). platform-api needs `PLATFORM_APP_ORIGINS` and `PLATFORM_COOKIE_DOMAIN`; domain UIs are built with `_VITE_PLATFORM_WEB_URL`/`_VITE_PLATFORM_API_URL`. KAVACH DB migrations run from the operator machine as `kavach_migrator` (`npm --workspace apps/kavach-api run migrate`, `DATABASE_SSL=false`), not at container start. Record: `docs/reviews/deploy-readiness-platform-2026-07-02.md` addendum 2026-12-09/10. The text below describes the pre-Phase-1 chain.

platform-web `/domains/<slug>` → platform-api launch gateway (`apps/platform-api/src/auth/launch-routes.ts`). The gateway checks the session and entitlement, records the decision evidence, and returns a 302 to the target with a 60-second **EdDSA (Ed25519) JWS** launch token in the URL fragment (FR-015 WP-1). The target API verifies it against the platform JWKS and exchanges it at `POST /api/v1/auth/platform-sso` (shared handler `packages/api-core/src/auth/platform-sso.ts`).
- There is **no shared SSO secret** any more (FR-015 CAV-C02). platform-api alone mounts the private key: secret `platform-token-signing-key` → `PLATFORM_TOKEN_SIGNING_KEY` (Ed25519 private JWK with `kid`; generate with `node scripts/generate-platform-signing-key.mjs`). Without it platform-api exits at startup with `FATAL: PLATFORM_TOKEN_SIGNING_KEY missing or invalid`.
- The public keys are served at `GET /api/v1/platform/.well-known/jwks.json`. dopams, forensic and social-media set `PLATFORM_TOKEN_JWKS_URL` to it (through platform-web's `/api/v1/platform/` proxy) and `PLATFORM_LOGIN_URL` to the platform-web origin; a domain API without `PLATFORM_LOGIN_URL` refuses to start in production. After you redeploy any of them, run one launch → exchange round-trip for each app.
- Key rotation: publish the new key's public JWK as `PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS` of the next deploy order (at most one previous key), wait ≥ `PLATFORM_TOKEN_JWKS_CACHE_SECONDS` (300 s), switch the signing key, drop the old key after 900 s.
- Targets come from `PLATFORM_LAUNCH_TARGETS`. The code defaults to police-dopams / police-complaints / police-forensic / police-smmt / puda-kbase .adssoftek.com.
- Token subject `u` is the platform username. The exchange maps it to a local `user_account` by exact username (the `PLATFORM_SSO_FALLBACK_USER` fallback was removed on 2026-12-01). If the domain DB has no such user, the exchange returns 403 (T-P5): seed or insert a matching local user with the right role.
- Launch tokens carry a single-use nonce `n`; each consuming API records it in `sso_launch_nonce` (migration `*_sso_launch_nonce.sql`) and rejects a replay with 401 `PLATFORM_SSO_TOKEN_REPLAYED`. SPA apps receive the token as `#sso=` (fragment only; the UIs no longer read `?sso=`), IQW as `/sso#token=` (a static page POSTs it to `/sso`). **Deploy order (FR-015 D-3, no dual mode):** one maintenance window — platform-api → dopams/forensic/social-media APIs (+ UIs) → IQW (`~/compliant-parser`, operator step). Launches to an app that is not yet switched fail with 401 until it is; existing app sessions re-launch once.
- Domain apps have **direct login off** (`AUTH_DIRECT_LOGIN` unset). Setting `AUTH_DIRECT_LOGIN=true` with `NODE_ENV` other than development/test stops the service at startup. App sessions last at most 15 minutes (`JWT_EXPIRES_IN` ≤ `15m`, else startup refusal).

## 6b. DOPAMS field-level PII encryption (added 2026-12-01)

- Aadhaar, PAN and bank account numbers are encrypted in the app (`apps/dopams-api/src/services/pii-field.ts`) with `PII_ENCRYPTION_KEY` (secret `dopams-pii-encryption-key`). Lookups and de-duplication use a keyed blind index, so the key must never change: rotating it needs a dedicated re-encryption run.
- First deploy that mounts the key, in this order:
  1. Deploy dopams-api with `--update-secrets PII_ENCRYPTION_KEY=dopams-pii-encryption-key:latest` (migration `065_pii_field_encryption.sql` runs at start).
  2. Immediately run the backfill against the prod DB through the Cloud SQL proxy: `npx tsx scripts/encrypt-pii-backfill.ts --dry-run`, then without `--dry-run` (idempotent).
  3. Check its output: `bank_account.CONFLICT_left_plaintext` must be 0; otherwise merge those accounts by hand.
- Without the key the API keeps storing plaintext (and logs an error in production), so deploying code before the secret is safe but leaves data unencrypted.

## 7. Build and startup facts

- Build order for packages: `shared → workflow-engine → api-core → api-integrations → authz → <app>`. `npm run build:packages` and `npm run build:<app>` **do not build `packages/authz`**, so run `npm --workspace packages/authz run build` too.
- The policing API images and platform-api run the **api-core migration driver** in the container CMD before the server starts (`node packages/api-core/dist/migrations/cli.js <app>/dist/migration-manifest.js`, ADR-006 Phase 3; no per-app `migrate-runner` any more). The deploy evidence must report the startup log: domain APIs `[MIGRATE] Done. Processed 0 migration(s).` (`Re-applied: grants.sql` every start is normal); platform-api keeps the `migrate-runner: ` log prefix and must show no `Applied:` line plus `[SEED] hierarchy … / app_registry …`. kavach-api's Cloud Run command skips migrations: run `npm --workspace apps/kavach-api run migrate` from the operator machine as `kavach_migrator` first (expect `Done. Applied 0 new migration(s).` on a no-schema-change release). Domain APIs serve from **named revisions**: a deploy does not move traffic; use `update-traffic --to-revisions <rev>=100`.
- `packages/api-core/src/db.ts` reads `${PREFIX}_DATABASE_URL`, falling back to `DATABASE_URL`. That is why dopams mounts `DATABASE_URL` while forensic and social-media mount `FORENSIC_DATABASE_URL` and `SM_DATABASE_URL`.
- Every API on Cloud SQL needs `DATABASE_SSL=false`. api-core defaults to verified SSL, and Unix sockets reject SSL.
- `--add-cloudsql-instances` on a first deploy: policing APIs `policing-apps:asia-southeast1:policing-db-v2`; platform-api only v2. The live services also list `…:policing-db`, which does not exist in policing-apps (TODO in config).
- Docker Desktop is often down on this machine. If `docker ps` fails, go `cloud-only` and verify locally with `npm run build:<app>`.
- Cloud SQL proxy for DB checks: `cloud-sql-proxy "policing-apps:asia-southeast1:policing-db-v2" --port 15436 --gcloud-auth` (15435 is the PUDA UAT proxy on this machine — never touch it). The `*-database-url` secrets use a `?host=/cloudsql/…` socket: for operator runs, rewrite host/port to `127.0.0.1:15436` in memory and drop the `host` parameter. Always pass `--gcloud-auth`; a stale `GOOGLE_APPLICATION_CREDENTIALS` breaks ADC. The DB password lives only in the `*-database-url` secrets. Read it at run time; never write it down.

## 8. Cloud sanity (project-specific probes)

- Health: `/health` on every API; `/api/v1/platform/health` through platform-web as well.
- Deny-by-default (G-SEC-001): a request with `x-platform-launch: true` and no claims must get 403 `PLATFORM_AUTH_DENIED` on the policing APIs. Calling `/api/v1/platform/apps` without a session must return 401.
- Login: only platform-api signs users in (`/api/v1/platform/auth/login`, password + authenticator/OTP); the domain APIs have no local login since ADR-006 Phase 1. Through the edge: `/api/<aud>/v1/auth/me` → 401 `TOKEN_MISSING` (edge) without a token, 401 `TOKEN_INVALID` (API) with `Authorization: Bearer x`.
- Edge checks: `/`, `/dopams/`, `/forensic/`, `/social/`, `/kavach/` 200 on police-case-history.adssoftek.com; police-dopams / -forensic / -smmt answer 301 to the matching mount; `/api/nope/x` and `/kavach/api/…` 404 `NOT_FOUND`.
- Append the result to `docs/reviews/deploy-readiness-platform-2026-07-02.md` as a new addendum when the deploy belongs to the platform/SSO line of work. Otherwise follow the generic report path.

## 9. Incidents learned in this repo

Generic T1–T12 are in deploy-app `references/troubleshooting.md`. The project-specific entries below record what happened here.

- **T-P1: Dockerfile missing a new workspace package.** Adding `@policing-platform/authz` gave `TS2307` in Cloud Build. Fix commit `fcb091b`: add the package to all three stages (deps `npm ci --workspace=…`, build, production `dist` copy) in each `Dockerfile.*-api`.
- **T-P3: SSL check vs secret name.** Production logs said `DATABASE_SSL=false is not allowed in production`. The Unix-socket check looked only at `${PREFIX}_DATABASE_URL`, but Cloud Run mapped the secret to `DATABASE_URL`. db.ts now checks both. If this recurs, check which variable name the secret is mounted under.
- **T-P4: Launch tiles bounced back to the dashboard.** The cloud web tier had no `/domains` route, so the SPA fallback caught it. Fix: platform-api launch gateway plus the `/domains/` proxy in `nginx.platform.conf`.
- **T-P5: SSO exchange 403 or wrong user.** First cause: tokens carried an opaque `user-<uuid>` instead of the username (fixed in `26c8db9`). Second cause: the target DB had no matching user. Scoped users (`dopams.operator`, `forensic.analyst`, `intel.analyst`) were inserted into the prod domain DBs.
- **T-P6: Wrong project.** The policing apps live in `policing-apps`; other ADS projects (e.g. `puda-489215`) are not deployed from here. Pass `--project` on every gcloud command; never rely on `gcloud config`.
- **T-P7: Empty data after login.** Seed files use `ON CONFLICT DO NOTHING` and some resolve subjects by `ILIKE` name, so mismatches skip silently with a NOTICE. Re-run `psql -f apps/dopams-api/scripts/seed-*.sql` through the proxy. Check `subject_profile` counts and `offender_status` distribution.

## 10. Open security notes (report, don't fix silently)

- **AM-MFA-SWITCH (operator decision 2026-12-08):** platform-api reads `PLATFORM_MFA_MODE` = `authenticator` (default: everyone uses their own authenticator) | `otp`. In `otp` mode the usernames in `PLATFORM_OTP_USERS` (comma-separated, set with `--update-env-vars "^##^PLATFORM_OTP_USERS=a,b"`) may sign in and re-verify with the fixed `PLATFORM_OTP_CODE` (6 digits, default `000000`). Platform admins never get the fixed code, even when listed. Each use logs `fixed OTP sign-in user=<name>`, and the start-up log states the mode. To switch back: `--update-env-vars PLATFORM_MFA_MODE=authenticator`.

- **FR-015 R1 (code removed in AP KAVACH P05):** platform sign-in always needs the user's own TOTP; the password-only and shared-code demo switches no longer exist in code, compose or `project.config.yaml`. Operator steps for the live service, in this order: (1) give every demo user an authenticator through platform-web Users → Reset authenticator (O-1); (2) in the R1 window remove the stale out-of-band variables and the demo admin password: `gcloud run services update platform-api --remove-env-vars PLATFORM_DEMO_ALLOW_PASSWORD_ONLY,PLATFORM_DEMO_ADMIN_PASSWORD --region asia-southeast1 --project policing-apps` (done 2026-12-08); (3) remove the `platform-sso-secret` mounts from platform-api, dopams-api, forensic-api and social-media-api after the EdDSA images are live.
- The live `ALLOWED_ORIGINS` on social-media-api includes `http://localhost:*`.
