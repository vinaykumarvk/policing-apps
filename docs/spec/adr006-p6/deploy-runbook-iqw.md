# ADR-006 Phase 6 — IQW (police-complaints) behind the one URL: production runbook

Status: **not executed.** Authored in P6-09 (D-P6-9). No gcloud command, database statement or deploy was run while
writing it (G-P6-003). It is the first of the two Phase 6 rollouts (OD-4: IQW first, then Knowledge, each with its own
operator approval). A human operator runs it in one window and records revisions, digests and results in
`docs/reviews/deploy-readiness-platform-2026-07-02.md` as a new addendum.

What changes in production (`docs/spec/adr006-p6/phased-plan.yaml` D-P6-2..D-P6-5; IQW branch `adr006-p6-iqw`,
commits `5eca4c3` P6-03, `ba1cdba` P6-04, `d856cf2` P6-05):

| Change | Where in code | Production effect |
|---|---|---|
| Platform token only (OD-1) | compliant-parser `platform_token.py`, `app.py`, `api_v1.py` | every `/api` route accepts only the platform `at+jwt` (cookie `pp_at_iqw` or Bearer) verified against `PLATFORM_TOKEN_JWKS_URL`; `/api/auth/login`, `/api/v1/auth/login` (the **HRMS** login), `/refresh`, `/logout`, `/sso`, `/sso-token`, password and support-reset routes are gone (404) |
| Users become profiles | migration `20261213_*` in `migrations.py` | drops `users.password_hash`, tables `sso_launch_nonce` and `auth_support_requests`; adds `users.platform_username`; roles come from the token |
| UI under `/iqw/` | `index.html`, `app.py` | the UI is served at `/iqw/`, calls `/api/iqw/v1/...`, and a 401 sends the browser to the platform login |
| Scope (D-P6-4) | `scope.py`, `data/iqw-station-nodes.json`, `police_stations.node_path` | every case, document, analysis, dashboard and knowledge query is filtered by the token's `scope.nodes`; an **unmapped** station maps to the tenant root `ap` (state-level tokens only, R-P6-2) |
| Health and trace | `app.py`, `telemetry.py` | `/health` liveness only; `/ready` checks the database and DocAI configuration; W3C trace context and `X-Correlation-Id` |
| Events and audit (D-P6-5) | `event_outbox.py`, `audit.py`, outbox migration | `audit.event.v1` (producer `iqw`) on Pub/Sub through a transactional outbox (`EVENT_TRANSPORT=pubsub`); the local `audit_logs` chain stays |
| KIS own database | `services/knowledge-intelligence-service/src/config.py` | KIS reads only `KIS_DATABASE_URL`; without it KIS refuses to start (no fallback to `DATABASE_URL`) |
| Edge mount (D-P6-2) | policing-apps `deploy/edge/render-edge.sh`, platform-api `launch-routes.ts` | `/iqw/` and `/api/iqw/` on `https://police-case-history.adssoftek.com` when `IQW_UI_HOST` / `IQW_API_HOST` are set; the launcher opens `/iqw/` when `PLATFORM_EDGE_MOUNTS` lists `iqw` |

Conventions (`.claude/skills/policing-deploy/SKILL.md` §2–§4, §7): project `policing-apps`, region `asia-southeast1`.
Pass `--project policing-apps` (and `--region asia-southeast1` where the command takes one) on **every** gcloud command;
never rely on `gcloud config`. Every existing service (police-complaints, police-kb, platform-api, platform-web) is
updated **image-only** plus `--update-env-vars` / `--update-secrets` / `--remove-env-vars` / `--remove-secrets` for the
named values only — never a flag that replaces the whole env or secret set (policing-deploy §4: the live services carry
out-of-band variables). Every revision is created `--no-traffic --tag p6iqw`, probed on its tag, then gets traffic with
`gcloud run services update-traffic <svc> --to-revisions <rev>=100`. Do not use any deploy script of compliant-parser:
they predate Phase 6 and set whole env sets.

Shell variables (set once per shell; none holds a secret value):

```bash
P=policing-apps; R=asia-southeast1
EDGE=https://police-case-history.adssoftek.com
AR=asia-southeast1-docker.pkg.dev/policing-apps/policing-apps
url(){ gcloud run services describe "$1" --project policing-apps --region asia-southeast1 --format='value(status.url)'; }
host(){ url "$1" | sed 's#^https://##'; }
```

## 0. Before you start

### 0.1 Build commits and prerequisites

- compliant-parser: the operator pushes `adr006-p6-iqw`, opens a pull request, and GitHub Actions (`.github/workflows/ci.yml`:
  pytest, image build, the vendored conformance kit, all 8 CF) is green. That run is the ADR exit evidence for IQW. Merge
  it and record the merge commit (`git -C ~/compliant-parser rev-parse origin/main`). Build the IQW image from it.
- policing-apps: `main` after `adr006-p6-run` (P6-01 … P6-09) is merged. platform-api and platform-web are rebuilt from
  it (they carry the P6-02 edge mount, launcher switch and the `iqw` audience roles). Record `git rev-parse HEAD`.
- Phase 4 is live: topic `audit.event.v1` (31 d retention) and its DLQ exist (`gcloud pubsub topics describe audit.event.v1 --project policing-apps`).
- Cloud SQL proxy for every database step: `cloud-sql-proxy "policing-apps:asia-southeast1:policing-db-v2" --port 15436 --gcloud-auth`
  (never 15435). Database URLs are read from their secrets at run time, host rewritten to `127.0.0.1:15436` in memory,
  never written down or echoed (policing-deploy §7).

### 0.2 Record the rollback targets and back up the IQW database

```bash
for s in police-complaints police-kb platform-api platform-web; do
  gcloud run services describe "$s" --project policing-apps --region asia-southeast1 \
    --format='value(metadata.name,status.traffic[0].revisionName,status.traffic[0].percent,spec.template.spec.serviceAccountName)'
done | tee pre-adr006-p6-iqw-revisions.txt
# the IQW database instance and the env/secret names the live revision carries (names only, never values)
gcloud run services describe police-complaints --project policing-apps --region asia-southeast1 \
  --format='yaml(spec.template.metadata.annotations,spec.template.spec.containers[0].env)' \
  | grep -E 'cloudsql-instances|name:|secretKeyRef|key:' | tee -a pre-adr006-p6-iqw-revisions.txt
```

The IQW migration drops `users.password_hash` and two tables. The previous revision cannot sign anyone in without them, so
a full rollback needs the database as it was. Export it before the deploy (bucket and database name from the record above):

```bash
gcloud sql export sql policing-db-v2 gs://<backup-bucket>/adr006-p6/iqw-pre-cutover.sql.gz \
  --database=<iqw database> --project policing-apps
```

### 0.3 Announcement (R-P6-6) — at least one working day before the window

Removing the HRMS login removes a path IQW officers use today (OD-1 is explicit). Announce the change to every IQW user
through the usual channel, with this content:

> From <date, time> the Complaints (IQW) application opens only from the police platform at
> https://police-case-history.adssoftek.com (tile "Complaints"). The separate IQW / HRMS login and passwords stop working.
> Sign in once on the platform with your platform account and authenticator; you will not be asked to sign in again
> inside IQW. If you have no platform account, contact <helpdesk> before <date>. Bookmarks to
> police-complaints.adssoftek.com take you to the platform sign-in.

Record when and to whom the announcement went in the deploy record. Do not start section 4 until it has gone out.

### 0.4 Deploy order and why

1. Users (section 1): every IQW user has a platform account and an `iqw` role — dry run, unmatched report, `--apply`.
2. Station mapping (section 2): the unmapped-station count is known and accepted.
3. Pub/Sub (section 3): IQW's runtime service account may publish `audit.event.v1`.
4. platform-api and platform-web images (section 4) with the P6-02 code; the edge gets `IQW_UI_HOST` / `IQW_API_HOST`.
5. KIS (section 5): `KIS_DATABASE_URL` mounted before its new image starts.
6. police-complaints (section 6): the new image on a tagged revision, probed, then traffic.
7. Launcher switch (section 7): `PLATFORM_EDGE_MOUNTS=iqw`.
8. Old host (section 8).
9. Verification (section 9), deploy record. Rollback: section 10.

Users first, because from step 6 nobody can reach IQW without a platform account and an `iqw` role (R-P6-1).

## 1. Users: platform accounts and `iqw` roles (R-P6-1)

`scripts/adr006-p6/import-iqw-users.mjs` (policing-apps) reads IQW `users` (`employee_id` = platform username, `role`,
`is_active`; never `password_hash`) and grants `platform.platform_app_role` rows with audience `iqw` to platform users
that already exist. It never creates users. Run it **before** section 6, while the IQW database still has the
pre-migration schema. Both URLs are given as the NAME of an environment variable, filled from the secrets with the host
rewritten to the proxy:

```bash
# IQW_DATABASE_URL  <- the police-complaints DATABASE_URL secret (0.2), host -> 127.0.0.1:15436
# DATABASE_URL      <- the platform-api DATABASE_URL secret, host -> 127.0.0.1:15436
export DATABASE_SSL=false
# dry run (default; read-only on both databases)
node scripts/adr006-p6/import-iqw-users.mjs --source-url IQW_DATABASE_URL --platform-url DATABASE_URL > iqw-users.dry.json
jq '{matched: (.matched|length), unmatched: (.unmatched_users|length), unknown_roles, inactive: (.inactive_users|length)}' iqw-users.dry.json
jq -r '.unmatched_users[] | [.username, (.roles|join(","))] | @tsv' iqw-users.dry.json > iqw-unmatched.tsv
```

Review gate — required before continuing:
- `jq '.unmatched_users | length' iqw-users.dry.json` must print **0**. Each unmatched active IQW user needs a platform
  account with exactly that username (the IQW `employee_id`), created in platform-web Users, with an authenticator.
  Re-run the dry run until the report is empty, **or** the operator signs off the listed users in `iqw-unmatched.tsv` as
  accepted gaps (they lose access at cutover). Cutover is blocked until one of the two holds.
- `jq '.unknown_roles' iqw-users.dry.json`: role keys outside `Senior_Command, Zone_Officer, SHO, IO, Clerk, AI_Admin,
  System_Admin` are never imported; decide each one (map by hand in platform-web or retire).
- Every imported officer also needs an active posting (scope comes from postings; without one IQW shows nothing).
- A second person reads `matched` (who gets which role) and signs off.

Apply (idempotent, ON CONFLICT DO NOTHING):

```bash
node scripts/adr006-p6/import-iqw-users.mjs --source-url IQW_DATABASE_URL --platform-url DATABASE_URL --apply > iqw-users.applied.json
jq '.applied' iqw-users.applied.json          # inserted + already_present = matched role count
node scripts/adr006-p6/import-iqw-users.mjs --source-url IQW_DATABASE_URL --platform-url DATABASE_URL > iqw-users.dry2.json   # same matched, 0 unmatched_users
```

Rollback of this step: the rows only take effect from section 6; revoke them in platform-web (or the admin API) if needed.

## 2. Station mapping (R-P6-2)

IQW station ids may not map to AP hierarchy nodes. `data/iqw-station-nodes.json` (compliant-parser) maps IQW
`police_stations.id` to a platform node path; an **unmapped** station is placed at the tenant root `ap`, so only
state-level tokens see its cases. Count before the deploy (read-only):

```bash
psql "$IQW_DATABASE_URL" -XAtc "SELECT id FROM police_stations WHERE is_active ORDER BY id" > iqw-stations.txt
jq -r '.stations | keys[]' ~/compliant-parser/data/iqw-station-nodes.json | sort > iqw-mapped.txt
comm -23 <(sort iqw-stations.txt) iqw-mapped.txt > iqw-unmapped.txt; wc -l < iqw-unmapped.txt   # unmapped stations
jq -r '.stations | to_entries[] | select(.value == "ap") | .key' ~/compliant-parser/data/iqw-station-nodes.json | wc -l   # mapped to the root on purpose
psql "$IQW_DATABASE_URL" -XAtc "SELECT police_station_id, count(*) FROM cases GROUP BY 1 ORDER BY 2 DESC" > iqw-cases-per-station.txt
```

Gate: the operator either supplies the AP node for every station in `iqw-unmapped.txt` (a commit to
`data/iqw-station-nodes.json` in compliant-parser, CI green, image rebuilt — section 0.1) or accepts that their cases are
visible to state-level officers only until mapped. Record the counts. After section 6 the same count from the database:

```bash
psql "$IQW_DATABASE_URL" -XAtc "SELECT (node_path = 'ap') AS unmapped, count(*) FROM police_stations GROUP BY 1"
```

## 3. Pub/Sub: `audit.event.v1` publisher

IQW publishes only `audit.event.v1` (producer `iqw`, ordering key `data.audit_id`). The topic and its DLQ exist since
Phase 4; IQW's runtime service account (`IQW_SA`, from 0.2) gets publish rights on it only:

```bash
IQW_SA=<police-complaints service account from 0.2>
gcloud pubsub topics add-iam-policy-binding audit.event.v1 --project policing-apps \
  --member "serviceAccount:$IQW_SA" --role roles/pubsub.publisher
# a short-lived verification subscription for section 9 (deleted there)
gcloud pubsub subscriptions create audit-iqw-verify --topic audit.event.v1 --project policing-apps \
  --expiration-period 2d --message-retention-duration 1d
```

## 4. platform-api and platform-web (P6-02 images, edge env)

Build both from the policing-apps commit of 0.1 (policing-deploy §3) and deploy image-only plus the new values:

```bash
gcloud run deploy platform-api --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/platform-api@sha256:<digest> --no-traffic --tag p6iqw
gcloud run deploy platform-web --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/platform-web@sha256:<digest> --no-traffic --tag p6iqw \
  --update-env-vars "IQW_UI_HOST=$(host police-complaints),IQW_API_HOST=$(host police-complaints)"
```

IQW serves its UI and its API from one service, so both edge variables name the same host (D-P6-2). The startup log of the
platform-web revision lists `iqw` in `render-edge: upstream scheme https; domains routed: … iqw`. Probes on the tags:
`/api/iqw/v1/cases/` without a cookie → 401 `{"error":{"code":"TOKEN_MISSING"}}` (edge); the four domain mounts and
`/api/v1/platform/health` unchanged; platform-api `POST /api/v1/platform/auth/token {"audience":"iqw"}` for an imported
officer → 200 with `pp_at_iqw`. Then:

```bash
gcloud run services update-traffic platform-api --to-revisions <NEW platform-api rev>=100 --project policing-apps --region asia-southeast1
gcloud run services update-traffic platform-web --to-revisions <NEW platform-web rev>=100 --project policing-apps --region asia-southeast1
```

Nothing links `/iqw/` yet (the launcher still opens police-complaints.adssoftek.com until section 7).

## 5. KIS: its own database (`KIS_DATABASE_URL`)

The bundled knowledge-intelligence-service (Cloud Run `police-kb`) reads only `KIS_DATABASE_URL` from this release and
refuses to start without it (the `DATABASE_URL` fallback is removed). Mount its existing secret under the new name first,
then its new image:

```bash
gcloud run services update police-kb --project policing-apps --region asia-southeast1 \
  --update-secrets KIS_DATABASE_URL=police-kb-database-url:latest
gcloud run deploy police-kb --project policing-apps --region asia-southeast1 \
  --image $AR/police-kb@sha256:<digest> --no-traffic --tag p6iqw
# probe the tag: /health 200; startup log has no "KIS_DATABASE_URL" refusal; then
gcloud run services update-traffic police-kb --to-revisions <NEW police-kb rev>=100 --project policing-apps --region asia-southeast1
gcloud run services update police-kb --project policing-apps --region asia-southeast1 --remove-secrets DATABASE_URL
```

## 6. police-complaints (the IQW cutover)

Build the image from the merge commit (0.1): `gcloud builds submit ~/compliant-parser --project policing-apps --tag $AR/police-complaints:adr006-p6-<sha>`.
Deploy on a tagged revision with the platform verifier, the Pub/Sub relay and production mode, and remove the retired
sign-in configuration (names from 0.2; remove only those present):

```bash
gcloud run deploy police-complaints --project policing-apps --region asia-southeast1 \
  --image $AR/police-complaints@sha256:<digest> --no-traffic --tag p6iqw \
  --update-env-vars "^##^APP_ENV=production##PLATFORM_TOKEN_JWKS_URL=$EDGE/api/v1/platform/.well-known/jwks.json##PLATFORM_TOKEN_ISSUER=platform-api##PLATFORM_TOKEN_AUDIENCE=iqw##EVENT_TRANSPORT=pubsub##PUBSUB_PROJECT_ID=policing-apps" \
  --remove-env-vars APP_ADMIN_USERNAME,APP_SESSION_SECRET,APP_SESSION_HTTPS_ONLY,<HRMS_* names from 0.2> \
  --remove-secrets APP_ADMIN_PASSWORD,PLATFORM_SSO_SECRET
```

Each retired name goes in `--remove-env-vars` or `--remove-secrets` according to how 0.2 shows it is mounted (a plain
value or a `secretKeyRef`); a name the revision does not carry is left out (gcloud refuses unknown removals).

The image migrates the database at start (`migrations.py`, add-only list). Startup log: the new migrations
(`platform_username`, `node_path`, `event_outbox`, `audit_action_read`) applied once, then `event outbox relay started
(pubsub)`. Probes on the tag URL (`TAG=$(gcloud run services describe police-complaints --project policing-apps --region asia-southeast1 --format='value(status.traffic[].url)' | tr ';' '\n' | grep p6iqw)`):

```bash
curl -s -o /dev/null -w '%{http_code}\n' "$TAG/health"                       # 200, body {"status":"ok"} only
curl -s -o /dev/null -w '%{http_code}\n' "$TAG/ready"                        # 200
curl -s -o /dev/null -w '%{http_code}\n' "$TAG/api/v1/cases/"                # 401 TOKEN_MISSING
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$TAG/api/v1/auth/login"    # 404 (HRMS login removed)
curl -s -o /dev/null -w '%{http_code}\n' "$TAG/iqw/"                         # 200 (the UI)
```

Then move traffic:

```bash
gcloud run services update-traffic police-complaints --to-revisions <NEW police-complaints rev>=100 --project policing-apps --region asia-southeast1
```

## 7. Launcher switch

```bash
gcloud run services update platform-api --project policing-apps --region asia-southeast1 \
  --update-env-vars PLATFORM_EDGE_MOUNTS=iqw
```

The Complaints tile now opens `/iqw/` on the one URL (D-P6-2); `PLATFORM_LAUNCH_TARGETS` keeps the external Knowledge
target until its own runbook. A signed-in officer reaches `/iqw/` with no second sign-in.

## 8. Old host: police-complaints.adssoftek.com

Neither app implements the D-P2-5 `X-Platform-Edge` redirect yet (no `PLATFORM_EDGE_ORIGIN` handling in compliant-parser),
so a 301 at the old host needs a follow-up code change (exit report, "what remains"). Until then the old host keeps its
domain mapping to police-complaints and behaves as a redirect in effect: it has no `pp_at_iqw` cookie (host-only on the
one URL), so every API call answers 401 and the UI sends the browser to the platform login
(`$EDGE/login?return_to=…&audience=iqw`). Check it:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://police-complaints.adssoftek.com/api/v1/cases/   # 401
gcloud beta run domain-mappings describe --domain police-complaints.adssoftek.com --project policing-apps --region asia-southeast1 --format='value(spec.routeName)'
```

When the redirect lands in compliant-parser, deploy it image-only with `--update-env-vars PLATFORM_EDGE_ORIGIN=$EDGE`
and check `curl -sI https://police-complaints.adssoftek.com/` answers 301 `Location: $EDGE/iqw/`. Keep the domain mapping
until its traffic stops.

## 9. Verification

1. **One sign-in (OD-1):** sign in at `$EDGE` as an imported SHO; open the Complaints tile → `/iqw/` loads with no second
   sign-in; every top-level screen opens (R-P6-3: no request outside `/api/iqw/` in the browser's network panel).
2. **Scope (D-P6-4):** the SHO sees only cases of their station; a district officer sees the district; a state officer
   everything including unmapped stations; an officer of another district gets 404 on a case id of this station.
3. **Audit (D-P6-5):** a case write and a denied request each produce `audit.event.v1` with producer `iqw`, the officer as
   actor and the request's correlation id:
   `gcloud pubsub subscriptions pull audit-iqw-verify --project policing-apps --limit 20 --auto-ack --format=json | jq -r '.[].message.data' | base64 -d | jq -c 'select(.producer=="iqw") | {action: .data.action, outcome: .data.outcome, correlation_id}'`
4. **Outbox backlog 0:** `SELECT count(*) FROM event_outbox WHERE published_at IS NULL;` on the IQW database; the
   `audit.event.v1` DLQ stays empty.
5. **Retired paths:** `POST $EDGE/api/iqw/v1/auth/login` → 401 `TOKEN_MISSING` (edge) and 404 with a token.
6. **KIS:** `police-kb` `/health` 200 and a knowledge query from the IQW UI answers.
7. **Unchanged:** the four domain mounts, Case360 and Search; no new ERROR class on police-complaints in 30 minutes.
8. Delete the verification subscription: `gcloud pubsub subscriptions delete audit-iqw-verify --project policing-apps`.

Record revisions, digests, the startup lines of sections 4–6, the import reports (counts only) and the unmapped counts.

## 10. Rollback

| Step | Rollback | Effect |
|---|---|---|
| 7 launcher | `gcloud run services update platform-api --project policing-apps --region asia-southeast1 --remove-env-vars PLATFORM_EDGE_MOUNTS` | the tile opens police-complaints.adssoftek.com again |
| 6 police-complaints, image only | `gcloud run services update-traffic police-complaints --to-revisions <rev from 0.2>=100 --project policing-apps --region asia-southeast1` | the old revision serves again, but its local/HRMS login needs `users.password_hash`, which the migration dropped: also restore the database (next row) |
| 6 database | `gcloud sql import sql policing-db-v2 gs://<backup-bucket>/adr006-p6/iqw-pre-cutover.sql.gz --database=<iqw database> --project policing-apps` into an emptied IQW database, then the row above | IQW returns to its pre-cutover state; cases written after the cutover are lost unless exported first (`gcloud sql export sql … --database=<iqw database>`) |
| 5 KIS | `update-traffic police-kb --to-revisions <rev from 0.2>=100`; `--update-secrets DATABASE_URL=police-kb-database-url:latest` if it was removed | KIS on its old fallback |
| 4 edge | `update-traffic platform-web --to-revisions <rev from 0.2>=100` (or `--remove-env-vars IQW_UI_HOST,IQW_API_HOST`) | `/iqw/` and `/api/iqw/` disappear from the one URL |
| 4 platform-api | `update-traffic platform-api --to-revisions <rev from 0.2>=100` | the P6-02 launcher and mounts disappear |
| 3 Pub/Sub | `gcloud pubsub topics remove-iam-policy-binding audit.event.v1 --project policing-apps --member "serviceAccount:$IQW_SA" --role roles/pubsub.publisher` | IQW's outbox rows stay unpublished (no loss; they publish when re-granted) |
| 1 users | revoke the imported `iqw` roles in platform-web | nothing else changes |

Announce a rollback to the same audience as 0.3 (the old login works again only after the database row above).
