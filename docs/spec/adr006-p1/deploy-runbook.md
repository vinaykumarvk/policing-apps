# ADR-006 Phase 1 — deploy runbook (platform access tokens, then the P1-09 drops)

Status: authored in P1-09; nothing here has been run. A human operator executes it; a human approves the last step
(the irreversible drops, R-P1-4) at the moment it is run.

Scope: platform-api, the role import, dopams / forensic / social-media / kavach APIs, their UIs, then the drop
migrations `apps/dopams-api/migrations/071_drop_local_session_state.sql`,
`apps/forensic-api/migrations/052_drop_local_session_state.sql`,
`apps/social-media-api/migrations/074_drop_local_session_state.sql` and
`apps/kavach-api/migrations/016_drop_session_revocation.sql` (+ the `kavach.session_revocation` grant removed from
`apps/kavach-api/migrations-grants/grants.sql`).

Conventions (see `.claude/skills/policing-deploy/SKILL.md`): project `policing-apps`, region `asia-southeast1`, pass
`--project` and `--region` on every gcloud command, redeploy with `--image` only, change config only with
`--update-env-vars` (never `--set-env-vars`). Connection strings are read from Secret Manager at run time into env
vars and are never typed on a command line or written down.

## 0. Why the order matters

- Every API image runs its migration runner before the server starts (`Dockerfile.dopams-api:120`,
  `Dockerfile.kavach-api:98`; forensic, social-media and platform-api likewise). **An image built from the P1-09
  commit or later drops the tables the moment it starts.** Steps 1–4 therefore deploy images built from the
  **cutover revision** = the last commit *before* P1-09 (`git rev-parse <P1-09 commit>^`; at authoring time `ab9bf42`).
  Only step 6 deploys an image that contains the drop migrations.
- Domain APIs read roles from the access token (D-P1-4). An officer without a `platform.platform_app_role` row loses
  access at step 3 (R-P1-2), hence the reconciliation gate in step 2.
- Dropping `password_hash` removes the break-glass local login (R-P1-4). From step 3 on, the break-glass path is
  platform-api's own admin sign-in.

Record, before you start, the currently serving revision of every service (the rollback target of each step):

```bash
for s in platform-api platform-web dopams-api dopams-ui forensic-api forensic-ui social-media-api social-media-ui kavach-api kavach-ui; do
  gcloud run services describe "$s" --project policing-apps --region asia-southeast1 \
    --format='value(metadata.name,status.traffic[0].revisionName)'
done | tee pre-adr006-p1-revisions.txt
```

## 1. platform-api (migrations, PLATFORM_APP_ORIGINS, PLATFORM_COOKIE_DOMAIN)

1. Build platform-api at the cutover revision (Cloud Build, `cloudbuild-api-generic.yaml`, `_SERVICE_NAME=platform-api`).
   Its startup runs the additive P1-02/P1-03 platform migrations (`platform.platform_app_role`, token state).
2. Set the two new settings (multi-value, so use the `^##^` delimiter):

   ```bash
   gcloud run services update platform-api --project policing-apps --region asia-southeast1 \
     --update-env-vars "^##^PLATFORM_APP_ORIGINS=https://police-dopams.adssoftek.com,https://police-forensic.adssoftek.com,https://police-smmt.adssoftek.com,https://police-case-history.adssoftek.com,<kavach-ui origin>##PLATFORM_COOKIE_DOMAIN=.adssoftek.com"
   ```

   `PLATFORM_APP_ORIGINS` is exact origins only (scheme://host[:port], no path, no trailing slash, no wildcard — a
   malformed entry stops startup with `ConfigError("PLATFORM_APP_ORIGINS")`). `PLATFORM_COOKIE_DOMAIN` is the parent
   domain the `pp_at_<aud>` cookies are scoped to (D-P1-2).
3. Deploy the image (`gcloud run deploy platform-api --image gcr.io/policing-apps/platform-api:<tag> ...`).

Smoke check:
- `curl -fsS https://police-case-history.adssoftek.com/api/v1/platform/health` → 200; startup log shows the platform
  migrations applied without error.
- Signed in on platform-web, `POST /api/v1/platform/auth/token {"audience":"dopams"}` from the dopams origin returns 200
  and sets `pp_at_dopams` (Max-Age=300, Domain=.adssoftek.com); the same call with `Origin: https://evil.example` gets
  no CORS credentials.
- Domain apps are untouched at this point and still work.

Rollback: `gcloud run services update-traffic platform-api --to-revisions <previous revision>=100 --project policing-apps --region asia-southeast1`.
The platform migrations are additive and stay; the previous revision ignores them. Remove the two env vars only if
the previous revision refuses them (it does not read them).

## 2. Role import: dry run → review → --apply

Run once per audience that has a domain `user_role` table: dopams, forensic, social-media (kavach roles are already
platform-held, `platform_app_role(audience='kavach')`, granted through platform-web admin; the CLI refuses
`--audience kavach`). Through the Cloud SQL proxy, with the URLs loaded into env vars from Secret Manager:

```bash
# dry run (read-only on both databases)
node scripts/adr006-p1/import-domain-roles.mjs --audience dopams --source-url DOPAMS_DATABASE_URL --platform-url DATABASE_URL > roles-dopams.dry.json
node scripts/adr006-p1/import-domain-roles.mjs --audience forensic --source-url FORENSIC_DATABASE_URL --platform-url DATABASE_URL > roles-forensic.dry.json
node scripts/adr006-p1/import-domain-roles.mjs --audience social-media --source-url SM_DATABASE_URL --platform-url DATABASE_URL > roles-social-media.dry.json
```

Review gate (R-P1-2) — required before continuing:
- `jq '.unmatched_users | length' roles-*.dry.json` must print **0** for every file. Each unmatched active user needs a
  platform user of the exact same username (create it in platform-web) or a decision to deactivate the domain user;
  then re-run the dry run.
- `jq '.unknown_roles' roles-*.dry.json`: every listed role key is either retired on purpose or added to the
  catalogue first; it is never imported.
- A second person reads `matched` (who gets which role) and signs off.

Apply (idempotent, ON CONFLICT DO NOTHING):

```bash
node scripts/adr006-p1/import-domain-roles.mjs --audience dopams --source-url DOPAMS_DATABASE_URL --platform-url DATABASE_URL --apply > roles-dopams.applied.json
# same for forensic and social-media
```

Smoke check: `jq '.applied' roles-*.applied.json` shows `inserted + already_present` equal to the matched role count;
a second dry run reports the same `matched` and zero `unmatched_users`.

Rollback: the import only inserts `platform.platform_app_role` rows; nothing reads them until step 3. To undo, revoke
the rows through the platform-api admin routes (or delete the `audience = '<id>'` rows granted by the import run).

## 3. Domain APIs (dopams, forensic, social-media, kavach) — cutover revision

Deploy each API from an image built at the **cutover revision** (not the P1-09 commit — see section 0). These are the
P1-05/P1-06 servers: platform access tokens only (`at+jwt`, cookie `pp_at_<aud>` or Bearer), no local login, no
deny-list. Deploy one service at a time, smoke it, then the next.

Smoke check, per API:
- `GET /health` → 200; startup log shows no new migration other than the P1-05 `*_user_account_password_hash_nullable.sql`.
- `GET /api/v1/auth/me` with no token → 401 `TOKEN_MISSING`; `POST /api/v1/auth/login` → 404 (route gone).
- Launch the app from platform-web as a matched officer: `GET /api/v1/auth/me` → 200 with the imported roles.
- As an officer with no role for the audience: 403, not 500.

Rollback: `gcloud run services update-traffic <api> --to-revisions <previous revision>=100 ...`. Safe: no schema was
dropped; the previous revision still finds its session tables and credential columns (password_hash is only nullable).

## 4. UIs (dopams-ui, forensic-ui, social-media-ui, kavach-ui, platform-web) — cutover revision

Build each UI at the cutover revision (sign-in only through platform-web, P1-07) and deploy it after its API.

Smoke check: open each custom domain signed out → redirected to platform-web sign-in; after sign-in the app loads
without a local login form; the session refreshes past 5 minutes (token TTL 300 s) without a redirect loop.

Rollback: previous UI revision via `update-traffic`. If an API from step 3 stays, roll back the UI only together with
its API (the old UI talks to the removed launch exchange).

**Soak:** leave steps 1–4 live long enough to be sure no rollback past them is needed (suggested one working day).
After step 6 a code rollback to any revision older than the cutover revision is no longer possible without restoring
the backup.

## 5. pg_dump backup of everything step 6 drops

Run immediately before step 6, as the migrator login, through the Cloud SQL proxy. The exact commands are also in each
migration header.

```bash
TS=$(date -u +%Y%m%dT%H%M%SZ)
pg_dump "$DOPAMS_MIGRATOR_DATABASE_URL"   --data-only -t public.auth_token_denylist -t public.auth_session_activity -t public.sso_launch_nonce -t public.user_account -f dopams-predrop.sql
pg_dump "$FORENSIC_MIGRATOR_DATABASE_URL" --data-only -t public.auth_token_denylist -t public.auth_session_activity -t public.sso_launch_nonce -t public.stepup_session -t public.user_account -f forensic-predrop.sql
pg_dump "$SM_MIGRATOR_DATABASE_URL"       --data-only -t public.auth_token_denylist -t public.auth_session_activity -t public.sso_launch_nonce -t public.user_account -f social-media-predrop.sql
pg_dump "$KAVACH_MIGRATOR_DATABASE_URL"   --data-only -t kavach.session_revocation -f kavach-predrop.sql
# definitions of what is dropped, so a restore can re-create it before loading the data above
pg_dump "$DOPAMS_MIGRATOR_DATABASE_URL"   --schema-only -t public.auth_token_denylist -t public.auth_session_activity -t public.sso_launch_nonce -t public.user_account -f dopams.schema.sql
pg_dump "$FORENSIC_MIGRATOR_DATABASE_URL" --schema-only -t public.auth_token_denylist -t public.auth_session_activity -t public.sso_launch_nonce -t public.stepup_session -t public.user_account -f forensic.schema.sql
pg_dump "$SM_MIGRATOR_DATABASE_URL"       --schema-only -t public.auth_token_denylist -t public.auth_session_activity -t public.sso_launch_nonce -t public.user_account -f social-media.schema.sql
pg_dump "$KAVACH_MIGRATOR_DATABASE_URL"   --schema-only -t kavach.session_revocation -f kavach.schema.sql
gcloud storage cp ./*-predrop.sql ./*.schema.sql "gs://$BACKUP_BUCKET/adr006-p1-09/$TS/" --project policing-apps
```

Smoke check: `gcloud storage ls -l "gs://$BACKUP_BUCKET/adr006-p1-09/$TS/"` lists every file with a non-zero size;
`grep -c '^COPY' *-predrop.sql` matches the number of tables dumped per file.

Rollback: nothing changed yet; delete the files only if the drop is called off for good.

## 6. Drop migrations (irreversible — human approval at this step)

Approval: the operator who signs off writes the date, the backup path from step 5 and their name in the deploy record.

Build dopams-api, forensic-api, social-media-api and kavach-api at the P1-09 commit and deploy them with `--image`
only. On start each runs its new migration (071 / 052 / 074 / 016): DROP TABLE IF EXISTS on the session tables,
ALTER TABLE user_account DROP COLUMN IF EXISTS on the nine credential columns, plus the dead cleanup functions and the
`auth_token_denylist` retention-policy row; kavach then re-applies `grants.sql`, which no longer grants on
`kavach.session_revocation`.

Smoke check, per database (proxy, read-only):

```sql
SELECT to_regclass('public.auth_token_denylist'), to_regclass('public.auth_session_activity'), to_regclass('public.sso_launch_nonce');  -- all NULL
SELECT column_name FROM information_schema.columns WHERE table_name = 'user_account'
  AND column_name IN ('password_hash','tokens_revoked_before','mfa_enabled','mfa_secret_enc','mfa_backup_codes_enc','mfa_enrolled_at','failed_login_attempts','locked_until','last_failed_login');  -- 0 rows
SELECT to_regclass('public.user_account'), to_regclass('public.role'), to_regclass('public.user_role');  -- all present
-- forensic: SELECT to_regclass('public.stepup_session');  -- NULL
-- kavach:   SELECT to_regclass('kavach.session_revocation'), to_regclass('kavach.rate_limit_counter');  -- NULL, present
```

Then repeat the step 3 API smoke (`/health`, 401 without token, 200 for a matched officer) on all four APIs, and
`node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN --services dopams,forensic,social-media,kavach`
from the deployed commit (exit 0).

Rollback:
- Code: the cutover revision (step 3) runs without the dropped objects, so `update-traffic` back to it is safe. Do not
  roll back further.
- Data: the drops are not reversible by migration. If the data is needed (audit, forensics), restore from the step 5
  backup into a scratch database, or into the live one after re-creating the dropped tables / columns from the
  original migrations (`025/024_token_revocation`, `027/026_session_activity`, `064/048/067_sso_launch_nonce`,
  forensic `036_sub_ac_gaps` stepup_session, `021/020_account_lockout`, `024/023_mfa`, `password_hash` from
  `001_init` + `*_user_account_password_hash_nullable`) and the `*.schema.sql` dump. The running code never needs them.
