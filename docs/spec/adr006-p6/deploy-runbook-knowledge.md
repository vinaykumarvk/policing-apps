# ADR-006 Phase 6 — Knowledge (police-cases-kb) behind the one URL: production runbook

Status: **not executed.** Authored in P6-09 (D-P6-9). No gcloud command, database statement or deploy was run while
writing it (G-P6-003). It is the second Phase 6 rollout (OD-4): run it only after the IQW runbook
(`deploy-runbook-iqw.md`) is done and verified, with its own operator approval. Record revisions, digests and results in
`docs/reviews/deploy-readiness-platform-2026-07-02.md` as a new addendum.

What changes in production (`docs/spec/adr006-p6/phased-plan.yaml` D-P6-2, D-P6-6..D-P6-8; Knowledge branch
`adr006-p6-kb`, commits `8dd2d5c`+`f4f8184` P6-06, `dfe5376`+`78a8f50`+`a40ce54` P6-07, `4a7b063`+`35d5f5a` P6-08):

| Change | Where in code | Production effect |
|---|---|---|
| Platform token only (OD-1) | `packages/api-core/src/middleware/auth-middleware.ts`, `apps/api/src/index.ts` | the API accepts only the platform `at+jwt` (cookie `pp_at_knowledge` or Bearer) verified with jose against `PLATFORM_TOKEN_JWKS_URL`; HS256 / `JWT_SECRET`, `/api/v1/auth/login`, `/refresh`, `/logout`, `/ldap/login`, OIDC routes, `POST /api/v1/users` with a password and the startup admin bootstrap are gone |
| Users become profiles | migration `036_platform_profiles.sql` | drops `auth_token_denylist`, `auth_session_activity` and `user_account.password_hash`; adds `user_account.platform_username` (unique); the row is created or updated from the token |
| Web under `/knowledge/` | `apps/web` (vite base, API base `/api/knowledge/`), `nginx.web.conf` | no login page; a 401 refreshes once through `POST /api/v1/platform/auth/token`, else the platform login |
| Split corpus (OD-2, D-P6-7) | migration `037_*` (`document.corpus_class`, `document.node_path`), `apps/api/src/scope/document-scope.ts` | reference documents (judgments, acts, court data) are visible to every officer; **case** documents only when `node_path` lies within the token's `scope.nodes`; every retrieval, graph, export and analytics path, including the vector-search pre-filter, uses `documentScopeClause`. Existing rows default to `corpus_class = 'reference'` |
| Clearance from roles | auth middleware | the `sensitivityClearance` claim bug is gone: clearance follows the token's roles (`admin`, `editor`, `viewer`) |
| Trace | API OpenTelemetry SDK, worker `telemetry.py` | W3C trace context; the API writes `traceparent` into `ingestion_job.metadata` and the worker continues it |
| Events and audit (D-P6-8) | migration `038_event_outbox.sql`, `apps/api/src/events/outbox.ts`, `apps/worker/src/audit_events.py` | `audit.event.v1` (producer `knowledge`) from API and worker through one outbox; the **API** relays it to Pub/Sub (`EVENT_TRANSPORT=pubsub`); local `audit_log` / `audit_event` stay |
| Edge mount (D-P6-2) | policing-apps `deploy/edge/render-edge.sh`, platform-api `launch-routes.ts` | `/knowledge/` and `/api/knowledge/` on `https://police-case-history.adssoftek.com` when `KNOWLEDGE_UI_HOST` / `KNOWLEDGE_API_HOST` are set; the launcher opens `/knowledge/` when `PLATFORM_EDGE_MOUNTS` lists `knowledge` |

Services: `police-cases-kb` (web, nginx), `police-cases-kb-api` (Fastify API), `police-cases-kb-worker` (Python
ingestion worker); old host `puda-kbase.adssoftek.com`. Conventions (`.claude/skills/policing-deploy/SKILL.md` §2–§4,
§7): project `policing-apps`, region `asia-southeast1`; `--project policing-apps` and `--region asia-southeast1` on
**every** gcloud command. The three services are updated **image-only** plus `--update-env-vars` / `--update-secrets` /
`--remove-env-vars` / `--remove-secrets` for named values only — never a flag that replaces the whole env or secret set
(policing-deploy §4). **Do not run `scripts/deploy-police-cases-kb-cloudrun.sh`** for this rollout: it replaces the whole
env and secret set of each service on every run. Every revision is created `--no-traffic --tag p6kb`, probed on its tag,
then gets traffic with `gcloud run services update-traffic <svc> --to-revisions <rev>=100`.

```bash
P=policing-apps; R=asia-southeast1
EDGE=https://police-case-history.adssoftek.com
AR=asia-southeast1-docker.pkg.dev/policing-apps/policing-apps
url(){ gcloud run services describe "$1" --project policing-apps --region asia-southeast1 --format='value(status.url)'; }
host(){ url "$1" | sed 's#^https://##'; }
```

## 0. Before you start

### 0.1 Build commits and prerequisites

- The IQW rollout is complete and verified (OD-4). platform-api / platform-web already run the P6-02 images from it.
- Generic-RAG-app: the operator pushes `adr006-p6-kb`, opens a pull request, and GitHub Actions (`.github/workflows/ci.yml`:
  Vitest, worker pytest, the vendored conformance kit against the API image, all 8 CF) is green — the ADR exit evidence
  for Knowledge. Merge it; build all three images from the merge commit (`git -C ~/Generic-RAG-app rev-parse origin/main`).
- Cloud SQL proxy: `cloud-sql-proxy "policing-apps:asia-southeast1:policing-db-v2" --port 15436 --gcloud-auth` (never 15435).
  URLs are read from the secrets at run time, host rewritten in memory, never written down.
- Check which database the Knowledge secret and the IQW KIS secret point at (names only):
  repository notes say both `police-cases-kb-database-url` and `police-kb-database-url` name database `police_kb`.
  If they do, Knowledge and KIS share a database in production, which CF-NO-CROSS-DB forbids; record it and raise it
  with the operator before the window (exit report R-P6 notes). It does not block the steps below.

### 0.2 Record the rollback targets and back up the Knowledge database

```bash
for s in police-cases-kb police-cases-kb-api police-cases-kb-worker platform-api platform-web; do
  gcloud run services describe "$s" --project policing-apps --region asia-southeast1 \
    --format='value(metadata.name,status.traffic[0].revisionName,status.traffic[0].percent,spec.template.spec.serviceAccountName)'
done | tee pre-adr006-p6-kb-revisions.txt
gcloud run services describe police-cases-kb-api --project policing-apps --region asia-southeast1 \
  --format='yaml(spec.template.spec.containers[0].env)' | grep -E 'name:|secretKeyRef|key:' | tee -a pre-adr006-p6-kb-revisions.txt
gcloud sql export sql policing-db-v2 gs://<backup-bucket>/adr006-p6/knowledge-pre-cutover.sql.gz \
  --database=<knowledge database> --project policing-apps
```

Migration 036 drops `user_account.password_hash` and the session tables; the previous revision cannot sign anyone in
without them, so a full rollback needs this export.

### 0.3 Announcement — at least one working day before the window

As for IQW (R-P6-6), announce the change to every Knowledge user:

> From <date, time> the Case Knowledge Base opens only from the police platform at https://police-case-history.adssoftek.com
> (tile "Knowledge"). The Knowledge login page and its passwords stop working. Sign in once on the platform with your
> platform account and authenticator. Legal reference material stays visible to everyone; case documents are shown to
> officers whose posting covers the case's police station. Bookmarks to puda-kbase.adssoftek.com take you to the
> platform sign-in. If you have no platform account, contact <helpdesk> before <date>.

Record when and to whom it went. Do not start section 5 before it has gone out.

### 0.4 Deploy order and why

1. Users (section 1): dry run, unmatched report, `--apply`.
2. Corpus classification (section 2): case documents get `corpus_class = 'case'` and a `node_path` right after the
   migration, before any officer can reach the new API.
3. Pub/Sub (section 3): the API's runtime service account may publish `audit.event.v1`.
4. Edge (section 4): platform-web gets `KNOWLEDGE_UI_HOST` / `KNOWLEDGE_API_HOST`.
5. API, then worker, then web (section 5), each on a tagged revision, probed, then traffic.
6. Launcher switch (section 6), old host (section 7), verification (section 8). Rollback: section 9.

## 1. Users: platform accounts and `knowledge` roles (R-P6-1)

`scripts/adr006-p6/import-kb-users.mjs` (policing-apps) reads `user_account.username`, its status and its `user_role`
names (`admin`, `editor`, `viewer`; never `password_hash`) and grants `platform.platform_app_role` rows with audience
`knowledge` to platform users of the same username. It never creates users. Run it before section 5:

```bash
# KB_DATABASE_URL <- the police-cases-kb-api DATABASE_URL secret (0.2), host -> 127.0.0.1:15436
# DATABASE_URL    <- the platform-api DATABASE_URL secret, host -> 127.0.0.1:15436
export DATABASE_SSL=false
# dry run (default; read-only on both databases)
node scripts/adr006-p6/import-kb-users.mjs --source-url KB_DATABASE_URL --platform-url DATABASE_URL > kb-users.dry.json
jq '{matched: (.matched|length), unmatched: (.unmatched_users|length), unknown_roles, inactive: (.inactive_users|length)}' kb-users.dry.json
jq -r '.unmatched_users[] | [.username, (.roles|join(","))] | @tsv' kb-users.dry.json > kb-unmatched.tsv
```

Review gate — required before continuing: `jq '.unmatched_users | length' kb-users.dry.json` prints **0** (create each
missing platform account with exactly that username, with an authenticator, then re-run), **or** the operator signs off
`kb-unmatched.tsv` as accepted gaps. `unknown_roles` are never imported. A second person signs off `matched`. Every
officer who must see case documents needs an active posting.

```bash
node scripts/adr006-p6/import-kb-users.mjs --source-url KB_DATABASE_URL --platform-url DATABASE_URL --apply > kb-users.applied.json
jq '.applied' kb-users.applied.json
node scripts/adr006-p6/import-kb-users.mjs --source-url KB_DATABASE_URL --platform-url DATABASE_URL > kb-users.dry2.json   # 0 unmatched_users
```

## 2. Corpus classification (OD-2)

Migration 037 gives every existing document `corpus_class = 'reference'` (visible to every officer). Before the cutover,
list the documents that are case material (FIR / case references, station codes) and decide their node. Read-only:

```bash
psql "$KB_DATABASE_URL" -XAc "SELECT workspace_id, count(*) AS docs,
  count(*) FILTER (WHERE fir_number IS NOT NULL OR case_reference IS NOT NULL OR station_code IS NOT NULL) AS case_like
  FROM document WHERE status <> 'DELETED' GROUP BY 1 ORDER BY 2 DESC"
psql "$KB_DATABASE_URL" -XAtc "SELECT DISTINCT station_code FROM document WHERE station_code IS NOT NULL ORDER BY 1" > kb-station-codes.txt
```

Map each station code to its AP hierarchy path (platform `hierarchy_node.cctns_ps_cd` → `path`) into
`kb-station-nodes.csv` (`station_code,node_path`), reviewed by a second person. Right after section 5's API revision has
migrated the database (startup log shows 037 applied) and **before** it gets traffic, file them as case documents:

```bash
psql "$KB_DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
CREATE TEMP TABLE kb_station_nodes (station_code text PRIMARY KEY, node_path text NOT NULL);
\copy kb_station_nodes FROM 'kb-station-nodes.csv' WITH (FORMAT csv, HEADER true)
UPDATE document d SET corpus_class = 'case', node_path = m.node_path
  FROM kb_station_nodes m WHERE d.station_code = m.station_code AND d.corpus_class = 'reference';
SELECT corpus_class, count(*) FROM document GROUP BY 1;
COMMIT;
SQL
```

A case document whose station has no node stays out of this update; decide it explicitly (file it at the district or state
node, or leave it reference). Record the counts per `corpus_class`.

## 3. Pub/Sub: `audit.event.v1` publisher

The API relays both its own and the worker's outbox rows, so only the API's service account publishes:

```bash
KB_API_SA=<police-cases-kb-api service account from 0.2>
gcloud pubsub topics add-iam-policy-binding audit.event.v1 --project policing-apps \
  --member "serviceAccount:$KB_API_SA" --role roles/pubsub.publisher
gcloud pubsub subscriptions create audit-kb-verify --topic audit.event.v1 --project policing-apps \
  --expiration-period 2d --message-retention-duration 1d
```

## 4. Edge (platform-web)

The platform-web image is already the P6-02 image (IQW rollout); only the env changes:

```bash
gcloud run services update platform-web --project policing-apps --region asia-southeast1 --no-traffic --tag p6kb \
  --update-env-vars "KNOWLEDGE_UI_HOST=$(host police-cases-kb),KNOWLEDGE_API_HOST=$(host police-cases-kb-api)"
```

Startup log: `domains routed: … iqw knowledge`. Tag probes: `/api/knowledge/v1/users/me` without a cookie → 401
`TOKEN_MISSING`; `/iqw/` and the four domain mounts unchanged. Then
`gcloud run services update-traffic platform-web --to-revisions <NEW platform-web rev>=100 --project policing-apps --region asia-southeast1`.

## 5. API, worker and web

Build the three images from the merge commit (0.1) with the repo's image-only configs:

```bash
cd ~/Generic-RAG-app
gcloud builds submit . --project policing-apps --config cloudbuild-api-generic.yaml \
  --substitutions "_DOCKERFILE=Dockerfile.api,_IMAGE=$AR/police-cases-kb-api:adr006-p6-<sha>"
gcloud builds submit . --project policing-apps --config cloudbuild-api-generic.yaml \
  --substitutions "_DOCKERFILE=apps/worker/Dockerfile,_IMAGE=$AR/police-cases-kb-worker:adr006-p6-<sha>"
gcloud builds submit . --project policing-apps --config cloudbuild-frontend.yaml \
  --substitutions "_IMAGE=$AR/police-cases-kb:adr006-p6-<sha>,_VITE_API_BASE_URL="
```

**API** (migrates 036–038 at start):

```bash
gcloud run deploy police-cases-kb-api --project policing-apps --region asia-southeast1 \
  --image $AR/police-cases-kb-api@sha256:<digest> --no-traffic --tag p6kb \
  --update-env-vars "^##^PLATFORM_TOKEN_JWKS_URL=$EDGE/api/v1/platform/.well-known/jwks.json##PLATFORM_TOKEN_ISSUER=platform-api##PLATFORM_TOKEN_AUDIENCE=knowledge##EVENT_TRANSPORT=pubsub##PUBSUB_PROJECT_ID=policing-apps" \
  --remove-env-vars <retired LDAP_* / admin bootstrap names from 0.2> --remove-secrets JWT_SECRET,ADMIN_PASSWORD
```

Remove only the retired names the live revision actually has (0.2: `JWT_SECRET`, the admin bootstrap password and any
`LDAP_*`). Startup log: migrations `036_platform_profiles.sql`, `037_split_corpus_scope.sql` and `038_event_outbox.sql`
applied once, then the outbox relay start line. Now run section 2's UPDATE. Tag probes:
`/health` and `/ready` 200; `/api/v1/users/me` without a token 401; `POST /api/v1/auth/login` 404. Then
`gcloud run services update-traffic police-cases-kb-api --to-revisions <NEW api rev>=100 --project policing-apps --region asia-southeast1`.

**Worker** (no new variables; it writes its audit rows to the outbox the API relays):

```bash
gcloud run deploy police-cases-kb-worker --project policing-apps --region asia-southeast1 \
  --image $AR/police-cases-kb-worker@sha256:<digest> --no-traffic --tag p6kb
# tag probe /ready 200, then
gcloud run services update-traffic police-cases-kb-worker --to-revisions <NEW worker rev>=100 --project policing-apps --region asia-southeast1
```

**Web** (static under `/knowledge/`; keeps its `API_UPSTREAM` for direct access):

```bash
gcloud run deploy police-cases-kb --project policing-apps --region asia-southeast1 \
  --image $AR/police-cases-kb@sha256:<digest> --no-traffic --tag p6kb
# tag probe: /knowledge/ 200 and the bundle has no login form; then
gcloud run services update-traffic police-cases-kb --to-revisions <NEW web rev>=100 --project policing-apps --region asia-southeast1
```

## 6. Launcher switch

```bash
gcloud run services update platform-api --project policing-apps --region asia-southeast1 \
  --update-env-vars "^##^PLATFORM_EDGE_MOUNTS=iqw,knowledge"
```

The Knowledge tile opens `/knowledge/` on the one URL with no second sign-in.

## 7. Old host: puda-kbase.adssoftek.com

The web image has no D-P2-5 `X-Platform-Edge` redirect yet (follow-up, exit report). Until it lands, the old host keeps
its domain mapping; `/` answers 302 to `/knowledge/` on that host, every API call there answers 401 (no `pp_at_knowledge`
cookie off the one URL) and the UI sends the browser to `$EDGE/login?return_to=…&audience=knowledge`. Check:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://puda-kbase.adssoftek.com/api/knowledge/v1/users/me   # 401
gcloud beta run domain-mappings describe --domain puda-kbase.adssoftek.com --project policing-apps --region asia-southeast1 --format='value(spec.routeName)'
```

## 8. Verification

1. **One sign-in:** an officer signed in at `$EDGE` opens the Knowledge tile → `/knowledge/` loads, no second sign-in.
2. **Split corpus (OD-2):** a station officer sees every reference document and only their station's case documents in
   a workspace list, a RAG answer's citations, the graph and an export; a state officer sees all; an officer of another
   district sees reference documents only.
3. **Retrieval latency (R-P6-4):** time five typical questions before (from 0.2's revision, if still tagged) and after;
   p95 within 20 % of the pre-cutover value, else record it.
4. **Audit:** a workspace create and a denied request each produce `audit.event.v1` with producer `knowledge`, the actor
   and the correlation id; an ingestion by the worker produces one too:
   `gcloud pubsub subscriptions pull audit-kb-verify --project policing-apps --limit 20 --auto-ack --format=json | jq -r '.[].message.data' | base64 -d | jq -c 'select(.producer=="knowledge") | {action: .data.action, outcome: .data.outcome, correlation_id}'`
5. **Outbox backlog 0:** `SELECT count(*) FROM event_outbox WHERE published_at IS NULL;` on the Knowledge database.
6. **Worker:** upload one test document → ingestion job COMPLETED; its trace continues the API's (Cloud Trace, if exported).
7. **Unchanged:** `/iqw/`, the four domain mounts, Case360, Search; no new ERROR class in 30 minutes.
8. `gcloud pubsub subscriptions delete audit-kb-verify --project policing-apps`.

## 9. Rollback

| Step | Rollback | Effect |
|---|---|---|
| 6 launcher | `gcloud run services update platform-api --project policing-apps --region asia-southeast1 --update-env-vars PLATFORM_EDGE_MOUNTS=iqw` | the tile opens puda-kbase.adssoftek.com again |
| 5 web / worker | `gcloud run services update-traffic police-cases-kb --to-revisions <rev from 0.2>=100 --project policing-apps --region asia-southeast1` (same for police-cases-kb-worker) | old bundle / worker |
| 5 API, image only | `gcloud run services update-traffic police-cases-kb-api --to-revisions <rev from 0.2>=100 --project policing-apps --region asia-southeast1` | the old revision's login needs `password_hash` and the session tables, which 036 dropped: also restore the database (next row) |
| 5 database | `gcloud sql import sql policing-db-v2 gs://<backup-bucket>/adr006-p6/knowledge-pre-cutover.sql.gz --database=<knowledge database> --project policing-apps` into an emptied database, then the row above | pre-cutover state; documents ingested after the cutover are lost unless exported first |
| 2 classification only | `UPDATE document SET corpus_class = 'reference', node_path = NULL WHERE corpus_class = 'case';` (as the migrator) | every document visible to every officer again (the pre-cutover behaviour) |
| 4 edge | `gcloud run services update platform-web --project policing-apps --region asia-southeast1 --remove-env-vars KNOWLEDGE_UI_HOST,KNOWLEDGE_API_HOST` | `/knowledge/` and `/api/knowledge/` disappear from the one URL |
| 3 Pub/Sub | `gcloud pubsub topics remove-iam-policy-binding audit.event.v1 --project policing-apps --member "serviceAccount:$KB_API_SA" --role roles/pubsub.publisher` | outbox rows wait unpublished |
| 1 users | revoke the imported `knowledge` roles in platform-web | nothing else changes |

Announce a rollback to the same audience as 0.3.
