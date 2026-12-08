# AP KAVACH on Cloud Run — deploy runbook (policing-apps, asia-southeast1)

Decided 2026-12-08 by the operator:
- Cloud Run in Singapore (asia-southeast1); synthetic data only (UD-001, kit-6 item 5).
- TimescaleDB removed (AM-CLOUDSQL-NOTSDB), so KAVACH runs on Cloud SQL.
- No live Kafka feed. The synthetic FIRs are loaded once (§5).
- The live platform and the three domain apps are redeployed in the same window, because KAVACH's SSO (EdDSA launch tokens, FR-015) and AI sign-off gate (FR-012) change them too.
- The code is merged to `main` first; images are built from `main`.

Rules for this runbook:
- Follow `.claude/skills/policing-deploy` (image-only redeploys; `--update-*` flags, never `--set-*`, on existing services; `--project` on every command).
- No secret value is ever typed into a shell history, a file or a report. Use `openssl rand … | gcloud secrets versions add NAME --data-file=-`.
- Steps marked **[LIVE]** change something users see. They run only in the maintenance window, after the operator says go.

## 0. What gets deployed

| Service (Cloud Run) | Image | Notes |
|---|---|---|
| `kavach-api` | Dockerfile.kavach-api (`KAVACH_MODE=api`) | **max-instances 1** (kit-6 item 1a: in-memory delegation store and rows-first outcome store). min-instances 1. Cloud SQL socket. `KAVACH_ROWS_FIRST=true`. |
| `kavach-ui` | Dockerfile.kavach-ui | `TILE_SERVER_URL=https://<martin host>`, `NGINX_RESOLVER=169.254.169.254`; basemap `ap.pmtiles` baked in (`deploy/kavach-demo/scripts/fetch-basemap.sh` before the build). |
| `kavach-analytics` | Dockerfile.analytics | Cloud Storage volume mount for `ANALYTICS_ARTIFACT_DIR`. Internal ingress + ID-token-free service token (`ANALYTICS_SERVICE_TOKEN`). |
| `kavach-martin` | `ghcr.io/maplibre/martin:v0.15.0` mirrored to Artifact Registry | `MARTIN_DATABASE_URL` over the Cloud SQL socket (`host=/cloudsql/…`), `sslmode=disable`. |
| `cctns-simulator` | Dockerfile.cctns-simulator | Stands in for CCTNS (`CONNECTOR_MODE_CCTNS=simulator`). Internal ingress. |
| `kavach-worker` | — | **Not deployed** (no Kafka). The one-off load in §5 runs it from the operator machine. |
| platform-api, platform-web, dopams/forensic/social-media api + ui | existing Dockerfiles | **[LIVE]** redeploy from `main` (§6). platform-web gets `KAVACH_UI_HOST` / `KAVACH_API_HOST` (AM-CLOUDRUN-ROUTES), so KAVACH is served at `https://<platform host>/kavach/`. |

Storage: buckets `policing-apps-kavach-images` and `policing-apps-kavach-documents` (uniform access, public access prevention, no versioning). The S3 interop endpoint `https://storage.googleapis.com` is used with an HMAC key of a dedicated service account `kavach-objects@`, which has `roles/storage.objectAdmin` on those two buckets only. Set `OBJECT_STORE_SSE=provider` (AM-CLOUDRUN-GCS). Artifact bucket `policing-apps-kavach-analytics`.

Database: instance `policing-db-v2` (PostgreSQL 15). New databases `kavach` and `cctns_sim` (plus `kavach_eval` only if the eval sets are loaded). Extensions are created by `postgres` (cloudsqlsuperuser): `ltree`, `postgis`, `vector`. The live `policing_platform` and domain databases are **not** created or re-owned by bundle-init.

## 1. Preconditions (no live change)

1. `main` contains the KAVACH branch merge. The full regression is green on `main`; NFR-1 latency is a known open item (done report §8a).
2. The kit-6 decisions are recorded, or recorded as "accepted for demo".
3. Docker builds pass locally for every image (`docker build -f Dockerfile.<x> .`).
4. Notice to users of the live apps: maintenance window, date and time, expected 60–90 min.

## 2. Rehearsal on a clone (no live change)

1. `gcloud sql instances clone policing-db-v2 policing-db-v2-rehearsal --project policing-apps`
2. Run each new image's migration step against the clone through `cloud-sql-proxy --gcloud-auth`:
   - platform-api (new 005, 005, 006);
   - dopams (064–069 plus ai-signoff 001–004);
   - forensic (048–050 plus ai-signoff);
   - social-media (067–072 plus ai-signoff).
   Capture the output. Data-changing statements to check afterwards:
   - dopams 065 (PII columns): then run `scripts/encrypt-pii-backfill.ts --dry-run` and confirm `CONFLICT_left_plaintext = 0`;
   - dopams 066 (jurisdiction cache rebuild);
   - social-media 072 (links existing classification alerts to AI drafts).
3. Run the FR-012 `verify.sh` against the clone. Check row counts before and after for `sm_alert`, `identity_document`, `bank_account` and `organization_unit`.
4. Delete the clone: `gcloud sql instances delete policing-db-v2-rehearsal`.

Stop here if anything fails. Fix it on a branch, merge, and repeat.

## 3. KAVACH infrastructure (new resources only; no live change)

1. Secrets (all new; generated, never typed):
   - `kavach-jwt-secret`, `kavach-pii-encryption-key`, `kavach-analytics-service-token`;
   - `cctns-sim-token-secret`, `cctns-sim-client-secret`;
   - `kavach-service-client-secret` (its hash goes to platform-api as `KAVACH_SERVICE_CLIENT_SECRET_HASH`);
   - one secret per database URL: `kavach-migrator-database-url`, `kavach-database-url`, `kavach-worker-database-url`, `kavach-query-database-url`, `kavach-analytics-database-url`, `kavach-martin-database-url`, `cctns-sim-migrator-database-url`, `cctns-sim-database-url`;
   - `kavach-objects-hmac-access` / `-secret`;
   - `platform-token-signing-key` (`node scripts/generate-platform-signing-key.mjs`).
   
   LLM: reuse the existing `gemini-api-key` secret.
2. Buckets, the service account, the HMAC key and the IAM binding (§0).
3. The databases and logins. Do **not** run `bundle-init` against Cloud SQL: it uses `ALTER ROLE … NOSUPERUSER` and revokes on `pg_catalog`, which only a real superuser can do. Instead, as `postgres` through the proxy:
   - create the `kavach` and `cctns_sim` databases;
   - in `kavach`, create the extensions `ltree`, `postgis` and `vector`; in `cctns_sim`, create `ltree`. The migrator logins can't create extensions on Cloud SQL;
   - run `deploy/db-roles/bootstrap.sql`. It joins `postgres` to the migrator role before changing owners, which Cloud SQL requires; this was tested with a non-superuser admin;
   - create the runtime logins with the grants `bundle-init --phase logins` would give. Skip the simulator's `pg_catalog` revokes: the simulator holds synthetic data only. Record that as an accepted demo deviation.
4. Migrations, in this order:
   - simulator migrate;
   - kavach migrate;
   - `sync-prompts`;
   - `load-hierarchy-ref`, `load-station-scope`, `load-area-boundaries`.
   
   These are install.sh steps 4 and 7a–7f, run against the proxy.
5. Build and push the images: Cloud Build with the generic configs, `_SERVICE_NAME` = kavach-api, kavach-ui, kavach-analytics, cctns-simulator. Mirror the Martin image.
6. Deploy the new services:
   - order: cctns-simulator → kavach-martin → kavach-analytics → kavach-api → kavach-ui;
   - `--no-allow-unauthenticated` for the internal ones; only kavach-api and kavach-ui are public (they're reached through platform-web);
   - `kavach-api`: `--max-instances 1 --min-instances 1 --cpu 2 --memory 2Gi --timeout 60`, `TRUST_PROXY` as measured in §7.4.

### As built 2026-12-08 (§3–§4 done; deviations from the plan above)

- **Admin login.** The `postgres` password is not held anywhere. The DB step used the existing cloudsqlsuperuser login of the domain DB secrets. It created only new roles and the new databases `kavach` and `cctns_sim`; no live database or role was altered. `CONNECT`/`TEMPORARY` were revoked from `PUBLIC` on both new databases.
- **Runtime logins.** `bundle-init`'s `phaseLogins` ran up to the first login shared by two URLs (`kavach_api`). There it issues `ALTER ROLE … NOSUPERUSER`, which Cloud SQL refuses. The remaining logins got the same group grants and `CONNECT` in SQL, then `scripts/bootstrap-roles.sql` ran as `kavach_migrator`. Result: `kavach_api` → `kavach_api_runtime` + `kavach_query` + `kavach_scope_binder`; `kavach_worker` → `kavach_worker_runtime`; `kavach_analytics` → `kavach_analytics_runtime` + `kavach_eval`; `cctns_sim_api` → `cctns_writer`; `martin_ro` → `martin_rt` (reads `analytics.area_boundary` only). The simulator's `pg_catalog` revokes were skipped (accepted demo deviation, synthetic data only).
- **Operator-machine jobs** (migrate, loaders, generator, worker) run through the proxy with `DATABASE_SSL=false` and **without** `NODE_ENV=production`. The production TLS guard refuses a non-socket URL; the proxy carries the TLS.
- **No VPC.** The Compute API is disabled in policing-apps, so there is no internal ingress. `kavach-analytics` (bearer `ANALYTICS_SERVICE_TOKEN`), `cctns-simulator` (OAuth client credentials) and `kavach-martin` (boundary tiles only) are public endpoints protected by their app-level auth. Unauthenticated calls return 401.
- **Runtime service account** `kavach-run@`: `cloudsql.client`, `secretAccessor` on the KAVACH secrets plus `gemini-api-key`, and `objectAdmin` on the analytics bucket. Object storage uses the `kavach-objects@` HMAC key.
- **Start commands.** The images run their migrations at start by default; the Cloud Run services override the command (`node dist/src/server.js`, `node apps/kavach-api/dist/src/index.js`) because the runtime logins are DML-only. Migrations run as the owner from the operator machine.
- **kavach-api:** `IMAGE_POLICY=restricted` (no image upload to the cloud model, UD-001), `PLATFORM_TOKEN_PUBLIC_KEYS` = the public JWK of `platform-token-signing-key` (kid `plat-20261208`), `PLATFORM_API_URL`/`PLATFORM_LOGIN_URL`/`ALLOWED_ORIGINS` = the platform-web host, `GEMINI_MODEL=gemini-3.1-pro-preview`, `GEMINI_THINKING_LEVEL=low`, `LLM_EMBEDDING_MODEL=gemini-embedding-001`, min = max instances 1, CPU always allocated. `TRUST_PROXY` is unset until §7.4.
- **Image fix.** The first analytics start crashed at import (`parents[4]` at `/app`); fixed in `2e38739` and rebuilt.
- **Extra secrets:** `cctns-sim-clients` (scrypt registry), `kavach-service-client-secret-hash` (argon2id, for platform-api in §6.3), `kavach-truth-database-url`.

### As built 2026-12-08 (§5 done)

- D-SIM-100K (seed 42) was generated into `cctns_sim` in 83 s: 100,000 FIRs and 258,222 persons.
- The worker **cannot** do the load from the operator machine: about 8 sequential DB round trips per FIR across regions gave about 3.8 FIRs/s, so about 7 h. The load ran instead as a temporary Cloud Run service `kavach-worker-load`: the kavach-api image in `KAVACH_MODE=worker` plus an `apache/kafka:3.8.1` sidecar on 127.0.0.1, `--min-instances 1 --max-instances 1 --no-cpu-throttling`. It was deleted afterwards.
- The simulator's rate limit is 600 requests/min per client **per instance** (in memory, not configurable). For the load, `cctns-simulator` ran at min = max 16 instances (about 34 FIRs/s, about 50 min), then went back to 0..2.
- The 22 events dead-lettered by 429s were recovered by a second pass, not a DLQ replay (the DLQ lived in the sidecar): delete the service, `reset-connector-cursor.ts --to 0`, redeploy. The consumer skips stored keys before enrichment.
- Result: cursor 100000; `fir_current` = `fir_event` = `consumed_event` = 100,000; `fir_accused_current` 64,437; geo OCCURRENCE 85,156 / STATION 13,807 / NONE 1,037. `analytics.refresh_kpi_views()` ran (mv_fir_kpi 100,000 rows).
- Training ran as the Cloud Run job `kavach-analytics-train` (same image and artifact volume): 8 models registered (hotspot kde/kmeans/dbscan, forecast_sarima, anomaly poisson/iforest, risk lr/rf). They are born CANDIDATE (AM-013-1); promotion is an operator step.
- No worker runs on Cloud Run, so nothing refreshes the KPI views every 15 min. Dashboards show the 05:49 UTC refresh as stale. The data is static (no feed), so re-run `select analytics.refresh_kpi_views()` as the migrator before a demo, or accept the stale badge.

## 4. KAVACH smoke test (no live change)

- `GET <kavach-api>/ready` must return 200. Kafka and the CCTNS connector are non-critical checks, so their absence gives `degraded`, not `down`.
- kavach-ui `/kavach/` must return 200, and a tile `/tiles/martin/area_boundary/6/46/29` must return 200 (6/45/28 lies outside AP and returns 204).

## 5. One-off synthetic data load (no live change)

On the operator machine, against the proxy:
1. Generate D-SIM-100K (seed 42) into `cctns_sim` (install.sh step 6).
2. Start a throwaway local Kafka (`docker run --name kv-load-kafka …`). Run `kavach-api` in `KAVACH_MODE=worker` with `KAVACH_WORKER_DATABASE_URL` → proxy and `CCTNS_SIM_BASE_URL` → the simulator's Cloud Run URL (with an ID token).
3. Wait until consumer lag is 0 and the `analytics.fir_event` count matches. Then refresh the dashboard materialized view.
4. Train the analytics models: `python -m kavach_analytics.train --all` writes into the artifact bucket.
5. Remove the throwaway containers (`docker rm -f -v`).

## 6. [LIVE] Maintenance window: platform + domain apps

Order (FR-015 D-3, FR-012 §6). All steps run in one window with approvals paused.

1. Take an on-demand backup: `gcloud sql backups create --instance policing-db-v2`. Note its ID; it's the rollback point.
2. Run the FR-012 §6 step 4 roles: create the runtime logins `<app>_api` (DML only) and grant `ai_signoff_runtime`. Then switch each domain API's DB secret to its runtime login. The old owner URL stays as `<app>-migrator-database-url` for the migration step.
3. **platform-api**:
   - `--update-secrets PLATFORM_TOKEN_SIGNING_KEY=platform-token-signing-key:latest`;
   - `--update-env-vars PLATFORM_LAUNCH_TARGETS=…` (adds kavach), plus `KAVACH_SERVICE_CLIENT_ID` and `…_HASH`;
   - remove the two stale demo sign-in variables (the password-only switch and the demo admin password; R1, done 2026-12-08 — names in the deploy report addendum).
   
   Then deploy the image; its migrations run at start.
4. **dopams-api, forensic-api, social-media-api**:
   - image from `main`;
   - `--update-env-vars PLATFORM_TOKEN_JWKS_URL=https://<platform host>/api/v1/platform/.well-known/jwks.json,PLATFORM_LOGIN_URL=https://<platform host>`;
   - dopams also `--update-secrets PII_ENCRYPTION_KEY=dopams-pii-encryption-key:latest`, followed straight away by the backfill (skill §6b).
   
   Then their UIs, from `main`.
5. **platform-web**: the image from `main` with `--update-env-vars KAVACH_UI_HOST=<kavach-ui host>,KAVACH_API_HOST=<kavach-api host>`.
6. **IQW** (`police-complaints`, compliant-parser repo): switch to EdDSA launch tokens. This is an operator step in that repo; until it's done, launching IQW from the platform returns 401.
7. Every demo user enrols an authenticator: platform-web Users → Reset authenticator. Password-only sign-in no longer exists.
8. After the EdDSA images are live, remove the `PLATFORM_SSO_SECRET` mounts (`--remove-secrets`).

## 7. [LIVE] Verification

1. Health checks:
   - `/health` on every API;
   - `/api/v1/platform/health` through platform-web;
   - the four custom domains must return 200.
2. Sign in to the platform with TOTP, then launch each app: DOPAMS, Forensic, Social Media, **KAVACH**, IQW (after step 6.6). Each must reach its app signed in.
3. KAVACH:
   - ask one question that returns database rows and one that answers from documents;
   - open the map and a dashboard;
   - upload one image (IMAGE_POLICY as agreed);
   - see one sign-off queue item.
4. `TRUST_PROXY`: read `request.ip` for a KAVACH login in the logs. Set `TRUST_PROXY` to the Cloud Run proxy range that is actually seen, so the per-IP limits use the client IP. Redeploy with `--update-env-vars`.
5. Write the deploy report as an addendum to `docs/reviews/deploy-readiness-platform-2026-07-02.md`.

## 8. Rollback

- **KAVACH only:** remove `KAVACH_*_HOST` from platform-web (`--remove-env-vars`). The new services can be deleted; they hold synthetic data only.
- **Live apps:** route traffic back to the previous revision of each service: `gcloud run services update-traffic <svc> --to-revisions <prev>=100`. The schema changes are additive except the data-changing statements listed in §2.2. For those, restore from the §6.1 backup to a new instance (operator decision), or for the AI gate, `DROP TRIGGER trg_gate ON <table>` (FR-012 §6 step 7, operator approval).
