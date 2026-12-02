---
name: policing-local-dev
description: "Repo-scoped override for the generic local-deployment skill in policing-apps. Use it whenever starting, testing or verifying any app of this repo locally (platform shell, DOPAMS, Forensic, Social Media, PUDA citizen/officer/api), bringing up the local platform compose stack, running migrations/seeds, testing platform SSO launches locally, or when the user says 'test this locally', 'spin up the stack', 'start dev'. Load it together with local-deployment; its ports, commands, databases and policies override the generic guidance."
---

# policing-local-dev: project deltas for local-deployment

Run the generic `local-deployment` phases. Read the `local:` and `commands:` sections of `project.config.yaml`.
This skill adds only what the generic skill and the config cannot express. Where the two disagree, this skill wins.

**Credentials policy:** never paste passwords, JWT secrets or SSO secrets into reports or chat. The dev-only values live in `deploy/docker-compose/policing-platform.yml`, `scripts/dev-up.ps1` and `apps/*/scripts/seed.ts`. Refer to them by env var name or file. The readiness report gives the username and the file or variable that holds the password.

## 1. Port map and frontend → API pairing

| UI (port) | API (port) | API DB env var | Local DB |
|---|---|---|---|
| apps/platform-web (5176) | apps/platform-api (8080) | `DATABASE_URL` | `platform` |
| apps/dopams-ui (5175) | apps/dopams-api (3011) | `DOPAMS_DATABASE_URL` | `dopams` |
| apps/forensic-ui (**5178**) | apps/forensic-api (3012) | `FORENSIC_DATABASE_URL` | `forensic` |
| apps/social-media-ui (5177) | apps/social-media-api (3004) | `SM_DATABASE_URL` | `social_media` |
| apps/citizen (5173), apps/officer (5174) | apps/api (3001) | `DATABASE_URL` | `puda` |

- **forensic-ui:** its `vite.config.ts` says 5176, which collides with platform-web. Always start it with `npm --workspace apps/forensic-ui run dev -- --port 5178 --strictPort`. `npm run dev:forensic-ui -- --port …` does **not** forward the flag to vite.
- Source defaults do not match this table. dopams-api defaults to 8080, forensic-api to 3003. The UI fallbacks are `localhost:3011/3012/3004`. Always set `PORT` explicitly.
- Each API's `ALLOWED_ORIGINS` must contain its UI origin from the table.
- platform-web proxies `/api/v1/platform` and `/domains` to `VITE_PLATFORM_API_PROXY_TARGET`, which defaults to `http://localhost:8080` (`apps/platform-web/vite.config.ts`).

## 2. Choose a topology (state it in the report)

**A. Compose pilot stack.** Self-contained: pgvector Postgres, Redis, MinIO, and an nginx gateway that injects synthetic claims.
```bash
docker compose -f deploy/docker-compose/policing-platform.yml up -d
bash scripts/smoke-platform-local.sh          # gateway at http://127.0.0.1:${POLICING_PLATFORM_PORT:-8088}
```
- The entry point is the platform-proxy on 8088. platform-api and platform-web are not published directly.
- Published ports: dopams 3011/5175, forensic 3012/5178, social-media 3004/5177, officer 3013/5174.
- `node-deps` runs `npm ci` and builds the packages into a named volume. After package changes, re-run it with `docker compose … up node-deps`.
- `deploy/nginx/policing-platform.local.conf` picks synthetic claims from the `X-Platform-Smoke-Persona` request header and sets `X-Platform-Claims-Verified: true`. This exists **only locally**. Cloud requests carry no claims, so never treat local claim-gated success as cloud evidence.
- knowledge-api and iqw-api in this stack are gate harnesses. `/health` without claims returning **403** is their healthy state.

**B. Native dev servers.** These match `scripts/dev-up.ps1`.
- That script is PowerShell; this Mac has no `pwsh`, so run the equivalent by hand.
- Prerequisite: a local Postgres on `localhost:5432` with user `puda` and databases `platform`, `dopams`, `forensic` and `social_media` (`createdb -U puda <db>`).
- Start each API from the repo root:
  ```bash
  # one terminal per service; take the env values from scripts/dev-up.ps1
  NODE_ENV=development DATABASE_SSL=false PORT=3011 ALLOWED_ORIGINS=http://localhost:5175 \
  DOPAMS_DATABASE_URL=… JWT_SECRET=… PLATFORM_TOKEN_JWKS_URL=http://localhost:8080/api/v1/platform/.well-known/jwks.json \
    node_modules/.bin/tsx apps/dopams-api/src/index.ts
  # forensic-api: PORT=3012, FORENSIC_DATABASE_URL, origin :5178
  # social-media-api: PORT=3004, SM_DATABASE_URL, origin :5177
  # platform-api: PORT=8080 DATABASE_URL PLATFORM_SESSION_SECRET PLATFORM_TOKEN_SIGNING_KEY PLATFORM_PROJECTION_TTL_SECONDS
  #   PLATFORM_TOKEN_SIGNING_KEY="$(node scripts/generate-platform-signing-key.mjs)"  (per developer, never committed)
  #               + launch keys (section 4)  →  node_modules/.bin/tsx apps/platform-api/src/server.ts
  ```
- UIs: `npm run dev --workspace=apps/<ui>`. Use the forensic exception in section 1.
- Free the ports first: `npx --yes kill-port 8080 3011 3012 3004 5176 5175 5177 5178`.

**C. PUDA stack.**
- `docker compose up -d postgres` (root `docker-compose.yml`) puts Postgres on host port **5433** with user `puda` and DB `puda`. Alternatively use native Postgres.
- Then run `npm run dev:api` (3001), `npm run dev:citizen` (5173) and `npm run dev:officer` (5174).
- `apps/api` reads `PORT || API_PORT || 3001`. Its env reference is the root `.env.example`.

**D. Against Cloud SQL.**
- `cloud-sql-proxy "policing-apps:asia-southeast1:policing-db-v2" --port 15435 --gcloud-auth`. Then point the `*_DATABASE_URL` at `127.0.0.1:15435/<db>`.
- Take the credentials from the matching Secret Manager secret at run time (`gcloud secrets versions access latest --secret dopams-database-url --project policing-apps`). Never write them to a file.
- **This is shared production data. It is read-only unless the user says otherwise.**

## 3. Build, migrate, seed

- `tsx watch` does not see rebuilt workspace `dist/`. If you changed anything under `packages/*/src`, rebuild before starting the APIs: `npm run build:packages` (it builds authz before api-core, which imports it since FR-015).
- The usual symptom of a stale dist is `createXxx is not a function` at startup.
- If you added a workspace package, run `npm install --package-lock-only`. Otherwise `npm ci` and the Docker builds fail.
- Migrations: `npm --workspace apps/<dopams-api|forensic-api|social-media-api|api> run migrate`. For the platform: `npx tsx apps/platform-api/src/migrate-runner.ts`. Policing APIs track applied files in a `_migrations` table. Editing an already-applied migration file is inert; add a new one instead.
- Seeds: `npm --workspace apps/<app> run seed`. DOPAMS has extra SQL seeds (`apps/dopams-api/scripts/seed-*.sql`). They use `ON CONFLICT DO NOTHING` and are safe to re-run.
- The platform migrate-runner creates the per-state admins (`admin`, `admin-kerala`, `admin-telangana`). It creates the scoped personas (`dopams.operator`, `forensic.analyst`, `intel.analyst`, `io.officer`) **only if `PLATFORM_DEMO_ADMIN_PASSWORD` is set** when it runs. `dev-up.ps1` does not set it, so export it for the migrate step.

## 4. Login and SSO launch locally

- Domain APIs: `POST /api/v1/auth/login {username,password}`, user `admin`, password from that app's `scripts/seed.ts`. `/api/v1/auth/ldap` is a 501 stub; ignore it.
- PUDA: `{login,password}`, users `citizen1…`/`officer1`, password from `apps/api/scripts/seed.ts`. Auth is cookie-based, so every fetch needs `credentials: "include"`.
- Platform shell (http://localhost:5176): user `admin-kerala`. The password is in `PLATFORM_DEMO_ADMIN_PASSWORD`. Sign-in always needs the user's own TOTP code (FR-015): enrol the demo users once through the bootstrap admin (Users → Reset authenticator) and add the secret to an authenticator app. There is no shared demo code.
- Domain apps have direct login **off**: their Login screen redirects to the platform. For API-only local work set `AUTH_DIRECT_LOGIN=true` with `NODE_ENV=development` (any other NODE_ENV refuses to start).
- **Launch modes** (`dev-up.ps1 -LaunchMode`). The platform-api env decides them:
  - `production` (default): `PLATFORM_LAUNCH_TARGETS` points at the `*.adssoftek.com` cloud apps, and `PLATFORM_DEMO_ALLOW_ALL_LAUNCHES=true` makes every tile clickable. There is no SSO: the cloud apps ask for their own login.
  - `local`: targets are `http://localhost:5175/5178/5177`; platform-api signs launch tokens with `PLATFORM_TOKEN_SIGNING_KEY` and the APIs verify them through `PLATFORM_TOKEN_JWKS_URL`. Log in as the **scoped persona** for the app you are testing: `dopams.operator` → DOPAMS, `forensic.analyst` → Forensic, `intel.analyst` → Social Media. ABAC is an exact org match, so no single user can launch every app.
- SSO round-trip to verify:
  1. Log in to the shell, then open `/domains/<slug>` and expect a 302 to `<ui>/#sso=<token>` (fragment only).
  2. The UI shows "Signing you in…" while it posts the token to `POST /api/v1/auth/platform-sso` on its API.
  3. Expect a JWT for the local user whose username equals the platform username.
- A 503 `PLATFORM_SSO_NOT_CONFIGURED` means the API has neither `PLATFORM_TOKEN_JWKS_URL` nor `PLATFORM_TOKEN_PUBLIC_KEYS` (or cannot reach the JWKS); a 401 means the token is invalid/expired/replayed (or was signed by another key). A 403 means the domain DB has no local user with that username, so seed one (there is no fallback account).

## 5. Project-specific failure table (additions to the generic table)

| Symptom | Cause | Fix |
|---|---|---|
| forensic-ui opens the platform shell, or EADDRINUSE on 5176 | vite default port collision | `--port 5178 --strictPort` |
| UI calls go to `localhost:3011/3012/3004` but the API is on 8080/3003 | API started without `PORT` | set `PORT` per section 1 |
| `TS2307 @policing-platform/authz` or a stale authz | authz never built | `npm --workspace packages/authz run build` |
| 401 on `/api/v1/config/*`-style routes that need a user | `apps/api` auth middleware skips the public prefix `/api/v1/config/`, so `request.authUser` is never set | move the route out of the public prefix |
| `request.user` undefined in an api-core route | api-core factories read `request.user`; the apps set `request.authUser` | pass `getUser` to the route factory (e.g. `page-agent-routes.ts`) |
| 403 on admin routes for PUDA officers | generic admin role list vs PUDA roles (`postings[].system_role_ids`) | pass app-specific `adminRoles` (feature-toggle/llm-config routes) |
| `invalid input syntax for type uuid` | UUID column, text user IDs (e.g. `test-officer-1`) | use TEXT for `user_id` |
| Assistant/feature missing in the UI | build flag `VITE_ENABLE_ASSISTANT`, or the flag is off in the `feature_flag` table (migration 019) | set the env or enable the flag |
| Local launch tile does nothing or returns to the dashboard | target missing from `PLATFORM_LAUNCH_TARGETS`, or the persona is not entitled | check the mode and persona (section 4) |
| knowledge/iqw harness `/health` returns 403 | expected: claims-gated harness | none |

## 6. Readiness report additions

- State the topology (A–D) and which DB each API actually hit (print the effective `*_DATABASE_URL` host:port/db with the password masked).
- For the platform, give the shell URL, the persona used and the launch mode. For each launched app, record the SSO round-trip result.
- Stop commands: `npx kill-port <ports>`, or `docker compose -f deploy/docker-compose/policing-platform.yml down`. Add `-v` only if the user wants the volumes wiped.
