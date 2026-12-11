# ADR-006 Phase 4 — event backbone production runbook (Pub/Sub, case-fir-api, five API redeploys)

Status: **executed 2026-12-11** (deviations and results: `docs/reviews/deploy-readiness-platform-2026-07-02.md`, addendum 2026-12-11 — case-fir-api runs `node apps/case-fir-api/dist/index.js`, migrations from the operator machine; `INTERNAL_OIDC_ALLOWED_EMAILS` on every service). Authored in P4-06; No gcloud command, database statement or deploy was executed
while writing it (G-P4-003). A human operator executes it in one window and records revisions, digests and results in
`docs/reviews/deploy-readiness-platform-2026-07-02.md` as a new addendum.

What changes in production (D-P4-1..D-P4-4, `docs/spec/adr006-p4/phased-plan.yaml`):

| Change | Where in code | Production effect |
|---|---|---|
| Event chassis (outbox, relay, Kafka/Pub/Sub transports, consumer base, Pub/Sub push route) | `packages/api-core/src/events/**` | every producer writes `<schema>.event_outbox` in the business transaction; the in-process relay publishes to Pub/Sub |
| Case / FIR service owns CCTNS ingestion | `apps/case-fir-api` (new service `case-fir-api`, database `case_fir`) | the cursor poller publishes `cctns.fir.v1`; kavach no longer polls CCTNS (`apps/kavach-api/src/worker.ts:1-7`) |
| kavach consumes `cctns.fir.v1` | `apps/kavach-api/src/worker.ts:143-170` (`buildFirPushConsumer`) | with `EVENT_TRANSPORT=pubsub` kavach-api (api mode) mounts `POST /internal/pubsub/cctns.fir.v1` |
| `forensic.finding.v1` replaces `dopams-sync.ts` HTTP push | `apps/forensic-api/src/services/finding-events.ts`, `apps/dopams-api/src/events/forensic-finding-consumer.ts:27` | dopams-api mounts `POST /internal/pubsub/forensic.finding.v1`; forensic never calls dopams over HTTP |
| `audit.event.v1` from every producer | api-core `events/audit.ts`, one module per service | one envelope per existing local audit row; local audit tables and hash chains unchanged |
| On-demand triggers | `POST /internal/outbox/sweep` on all six producers, `POST /internal/cctns/poll` on case-fir-api | called by Cloud Scheduler with a Google OIDC token for `INTERNAL_OIDC_AUDIENCE` (401 otherwise) |

The only service-to-service HTTP write left is the kavach FR-012 delegated sign-off (`delegated-command` entries in
`packages/api-integrations/src/platform-catalogue/http-allowlist.json`); it is untouched by this runbook.

Conventions (`.claude/skills/policing-deploy/SKILL.md` §2–§4, §7): project `policing-apps`, region `asia-southeast1`,
database instance `policing-db-v2`. Pass `--project policing-apps` (and `--region asia-southeast1` where the command
takes one) on **every** gcloud command; never rely on `gcloud config`. Existing services are redeployed **image-only**
plus `--update-env-vars` / `--update-secrets` for the new variables — **never a flag that replaces the whole env or
secret set** (the live services carry out-of-band variables, policing-deploy §4). Full env and secret lists appear only
in the first deploy of the new service `case-fir-api`. Every revision is created `--no-traffic --tag p4events`, probed
on its tag, then receives traffic with `gcloud run services update-traffic <svc> --to-revisions <rev>=100`.

Shell variables used below (set once per shell; none holds a secret):

```bash
P=policing-apps; R=asia-southeast1
PN=$(gcloud projects describe $P --format='value(projectNumber)')
PUSH_SA=pubsub-push-invoker@$P.iam.gserviceaccount.com      # identity of every push subscription
SCHED_SA=outbox-scheduler@$P.iam.gserviceaccount.com         # identity of every Cloud Scheduler job
url(){ gcloud run services describe "$1" --project $P --region $R --format='value(status.url)'; }
```

## 0. Before you start

### 0.1 Build commit and prerequisites

- Build every image from one commit: `main` after `adr006-p4-run` (P4-01 … P4-06) is merged. Record `git rev-parse HEAD`.
- Phase 3 is live (2026-12-11): every domain API image starts on the api-core migration driver. Check one:
  `gcloud run services describe dopams-api --project $P --region $R --format='value(spec.template.spec.containers[0].image)'`.
- kavach-api's Cloud Run command still skips migrations (`deploy/kavach-cloudrun/RUNBOOK.md:92`): kavach migrations run
  from the operator machine (section 3.2).
- Cloud SQL proxy for every database step: `cloud-sql-proxy "policing-apps:asia-southeast1:policing-db-v2" --port 15436 --gcloud-auth`
  (never 15435). Database URLs are read from their secrets at run time, host rewritten to `127.0.0.1:15436` in memory,
  never written down (policing-deploy §7). Operator-machine jobs run with `DATABASE_SSL=false` and without
  `NODE_ENV=production`.

### 0.2 Record the rollback targets

```bash
for s in platform-api dopams-api forensic-api social-media-api kavach-api cctns-simulator; do
  gcloud run services describe "$s" --project $P --region $R \
    --format='value(metadata.name,status.traffic[0].revisionName,status.traffic[0].percent,spec.template.spec.serviceAccountName)'
done | tee pre-adr006-p4-revisions.txt
```

The fourth column is each service's runtime service account (empty = the default compute account
`$PN-compute@developer.gserviceaccount.com`); section 1.3 grants Pub/Sub roles to exactly these accounts.

### 0.3 Order and why

1. Pub/Sub topics, DLQ topics, service accounts, IAM (no service changes yet).
2. `case_fir` database, roles and secrets on `policing-db-v2`.
3. Database migrations from the operator machine (case_fir, kavach) and the **case-fir cursor seeded from
   `kavach.connector_cursor`**, before anything can poll.
4. cctns-simulator: register the case-fir OAuth client.
5. **Consumers first:** kavach-api, then dopams-api (`EVENT_TRANSPORT=pubsub`), so their push routes exist.
6. Push subscriptions (`cctns.fir.v1` → kavach-api, `forensic.finding.v1` → dopams-api), before any producer publishes.
7. **Producers:** forensic-api, social-media-api, platform-api (image + `EVENT_TRANSPORT=pubsub`).
8. case-fir-api first deploy.
9. Cloud Scheduler jobs (`/internal/cctns/poll`, one `/internal/outbox/sweep` per producer).
10. Verification (section 10), then the deploy record.

A producer switched before its topic's subscription exists would publish into a topic with no subscriber: a new
subscription does not receive those messages, and they can be recovered only by a `gcloud pubsub subscriptions seek`
within the topic retention (31 d, 1.1). That is why 5–6 precede 7–8.

## 1. Pub/Sub

### 1.1 Topics and dead-letter topics

Topic names are the catalogue names (`packages/api-integrations/src/platform-catalogue/events.json`); every topic's
DLQ is `<topic>.dlq` (D-P4-1). Message ordering is per ordering key = the catalogue key (`data.fir_id`,
`data.finding_id`, `data.audit_id`); publishers set it (`packages/api-core/src/events/transports.ts:162-185`).

```bash
for t in cctns.fir.v1 forensic.finding.v1 audit.event.v1; do
  gcloud pubsub topics create "$t"     --project policing-apps
  gcloud pubsub topics create "$t.dlq" --project policing-apps --message-retention-duration=7d
done
# audit.event.v1 has no subscriber until the Audit Ledger exists (out of scope, D-P4-7): keep its messages on the
# topic for the Pub/Sub maximum so the ledger can seek back to them. The local audit tables stay the system of record.
gcloud pubsub topics update audit.event.v1 --project policing-apps --message-retention-duration=31d
# replayable topics (catalogue retention "replay", 365 d on Kafka): also the Pub/Sub maximum. The catalogue classes
# (audit 90 d, replay 365 d) exceed what a Pub/Sub topic can hold; the gap is a residual risk in the exit report.
gcloud pubsub topics update cctns.fir.v1        --project policing-apps --message-retention-duration=31d
gcloud pubsub topics update forensic.finding.v1 --project policing-apps --message-retention-duration=31d
```

The relays call `ensureTopics` at start (`transports.ts:187-197`); with the topics already present they only read
topic metadata (`roles/pubsub.viewer`, 1.3).

### 1.2 Service accounts

```bash
gcloud iam service-accounts create pubsub-push-invoker --project policing-apps \
  --display-name "ADR-006 P4 Pub/Sub push identity (OIDC)"
gcloud iam service-accounts create outbox-scheduler --project policing-apps \
  --display-name "ADR-006 P4 Cloud Scheduler OIDC identity"
# Pub/Sub's service agent mints the push OIDC tokens for the push identity
gcloud iam service-accounts add-iam-policy-binding $PUSH_SA --project policing-apps \
  --member "serviceAccount:service-$PN@gcp-sa-pubsub.iam.gserviceaccount.com" --role roles/iam.serviceAccountTokenCreator
```

### 1.3 IAM

```bash
# each runtime service account from 0.2 (and case-fir-api's, section 8) publishes and reads topic metadata
for SA in <runtime SAs from pre-adr006-p4-revisions.txt>; do
  for t in cctns.fir.v1 forensic.finding.v1 audit.event.v1 cctns.fir.v1.dlq forensic.finding.v1.dlq audit.event.v1.dlq; do
    gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps --member "serviceAccount:$SA" --role roles/pubsub.publisher
    gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps --member "serviceAccount:$SA" --role roles/pubsub.viewer
  done
done
# dead-lettering: Pub/Sub's service agent publishes to the DLQ topics (subscription-side grant in 6.2)
for t in cctns.fir.v1.dlq forensic.finding.v1.dlq; do
  gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps \
    --member "serviceAccount:service-$PN@gcp-sa-pubsub.iam.gserviceaccount.com" --role roles/pubsub.publisher
done
```

The push and scheduler identities need **no** `roles/run.invoker`: the services stay `--allow-unauthenticated`
(the edge calls them) and the internal routes check the Google OIDC token themselves (R-P4-5,
`packages/api-core/src/events/pubsub-push.ts:24-27`, `internal-routes.ts:12-26`).

## 2. `case_fir` database and roles on `policing-db-v2`

As the cloudsqlsuperuser login of the domain DB secrets (as for `kavach`/`cctns_sim`, `deploy/kavach-cloudrun/RUNBOOK.md:87`),
through the proxy, with passwords generated in the shell and stored only in Secret Manager:

```sql
-- psql "<admin url via 127.0.0.1:15436>/postgres" -v ON_ERROR_STOP=1 -v mig_pw=... -v api_pw=...
CREATE DATABASE case_fir;
REVOKE CONNECT, TEMPORARY ON DATABASE case_fir FROM PUBLIC;
SELECT format('CREATE ROLE case_fir_migrator LOGIN PASSWORD %L NOCREATEDB NOCREATEROLE', :'mig_pw') \gexec
SELECT format('CREATE ROLE case_fir_api LOGIN PASSWORD %L NOCREATEDB NOCREATEROLE', :'api_pw') \gexec
CREATE ROLE case_fir_runtime NOLOGIN;                    -- the group apps/case-fir-api/migrations-grants/grants.sql grants to
GRANT case_fir_runtime TO case_fir_api;
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE case_fir TO case_fir_migrator;
GRANT CONNECT ON DATABASE case_fir TO case_fir_api;
ALTER DATABASE case_fir OWNER TO case_fir_migrator;
\connect case_fir
CREATE EXTENSION IF NOT EXISTS pgcrypto;                  -- gen_random_uuid() in 001 (built in on PG 13+; harmless)
```

Secrets (Unix-socket URLs, `?host=/cloudsql/policing-apps:asia-southeast1:policing-db-v2`, like the other
`*-database-url` secrets):

```bash
printf '%s' "postgres://case_fir_migrator:<mig_pw>@/case_fir?host=/cloudsql/policing-apps:asia-southeast1:policing-db-v2" \
  | gcloud secrets create case-fir-migrator-database-url --project policing-apps --data-file=-
printf '%s' "postgres://case_fir_api:<api_pw>@/case_fir?host=/cloudsql/policing-apps:asia-southeast1:policing-db-v2" \
  | gcloud secrets create case-fir-database-url --project policing-apps --data-file=-
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create case-fir-cctns-client-secret --project policing-apps --data-file=-
# case-fir-api's runtime SA (section 8) gets secretAccessor on case-fir-database-url and case-fir-cctns-client-secret
```

## 3. Migrations from the operator machine and the case-fir cursor

### 3.1 case_fir schema

From the build commit, with `CCTNS_MIGRATOR_DATABASE_URL` read from `case-fir-migrator-database-url` (host rewritten
to the proxy):

```bash
DATABASE_SSL=false npm --workspace apps/case-fir-api run migrate
#   [MIGRATE] Applied: 001_case_fir_schema.sql
#   [MIGRATE] Applied: 002_event_outbox.sql      (case_fir.event_outbox / event_consumed, api-core outboxDdl)
#   ... Re-applied: grants.sql                    (case_fir_runtime now holds the runtime grants)
DATABASE_SSL=false npm --workspace apps/case-fir-api run migrate   # second run: Applied 0 (idempotent)
```

### 3.2 kavach migrations 017 and 018

`017_event_consumed_p4.sql` creates `kavach.event_consumed` and copies every `kavach.consumed_event` key into it
(R-P4-1: no FIR is applied twice after the move); `018_event_outbox_p4.sql` creates `kavach.event_outbox`. As
`kavach_migrator` (`KAVACH_MIGRATOR_DATABASE_URL` from its secret):

```bash
DATABASE_SSL=false npm --workspace apps/kavach-api run migrate
#   expect exactly: Applied: 017_event_consumed_p4.sql, Applied: 018_event_outbox_p4.sql, Done. Applied 2 new migration(s).
```

Check the copy: `SELECT (SELECT count(*) FROM kavach.consumed_event) AS legacy, (SELECT count(*) FROM kavach.event_consumed WHERE consumer = 'kavach-fir') AS copied;`
— `copied` ≥ `legacy`.

### 3.3 Seed the case-fir cursor from `kavach.connector_cursor` (R-P4-1)

Production has no live kavach poller (no kavach worker on Cloud Run, `deploy/kavach-cloudrun/RUNBOOK.md:24`; the
100 K load ran as a temporary service that was deleted). Confirm nothing polls before reading the cursor: no
`kavach-worker*` service exists (`gcloud run services list --project policing-apps --region asia-southeast1 | grep kavach-worker`
prints nothing). If one exists, stop it first (`--max-instances 0`), then read:

```sql
-- as kavach_migrator on database kavach
SELECT connector, mode, cursor_value, updated_at FROM kavach.connector_cursor WHERE connector = 'cctns';
```

Write the same value into case_fir **before case-fir-api is deployed** (no poller can hold the lock yet). The script
writes one `connector.cursor.reset` audit row and its `audit.event.v1` in the same transaction
(`apps/case-fir-api/scripts/reset-connector-cursor.ts:1-8`), as the case-fir runtime login (`CCTNS_DATABASE_URL`
from `case-fir-database-url`, proxy host):

```bash
DATABASE_SSL=false npx tsx apps/case-fir-api/scripts/reset-connector-cursor.ts \
  --connector cctns --to <cursor_value> --mode simulator --actor <operator username>
```

Check: `SELECT cursor_value, mode FROM case_fir.connector_cursor WHERE connector='cctns';` equals the kavach row.
From now on kavach never advances `kavach.connector_cursor` again (the P4-06 journey checks it on the local stack).

## 4. cctns-simulator: register the case-fir client

The simulator's client registry is the secret `cctns-sim-clients` (scrypt hashes, `deploy/kavach-cloudrun/RUNBOOK.md:95`).
Add a `case-fir` client with scope `cctns.changes.read cctns.fir.read` (hash with
`npx tsx apps/cctns-simulator/scripts/hash-secret.ts` reading the secret from stdin; it prints only the hash), keep
every existing entry, and add the result as a new secret version (`gcloud secrets versions add cctns-sim-clients --project policing-apps --data-file=-`).
New revision reading it (same image, the mapping only re-stated, nothing else changes):

```bash
gcloud run services update cctns-simulator --project policing-apps --region asia-southeast1 \
  --update-secrets CCTNS_SIM_CLIENTS=cctns-sim-clients:latest
```

Check: a client-credentials token request for `case-fir` at `$(url cctns-simulator)/cctns/v1/oauth/token` answers 200.
Rollback: `update-traffic cctns-simulator --to-revisions <rev from 0.2>=100` (the old registry version).

## 5. Consumers: kavach-api, dopams-api (`EVENT_TRANSPORT=pubsub`)

Build all images first (section 0.1 commit):

```bash
for a in platform-api dopams-api forensic-api social-media-api kavach-api case-fir-api; do
  gcloud builds submit --config cloudbuild-api-generic.yaml --project policing-apps \
    --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
    --substitutions=_SERVICE_NAME=$a,_DOCKERFILE=Dockerfile.$a .
done   # record each digest gcr.io/policing-apps/<svc>@sha256:...
```

`INTERNAL_OIDC_AUDIENCE` per service = the service's own run.app URL (`url <svc>`); the push subscriptions and the
scheduler jobs use the same value as their token audience.

**`INTERNAL_OIDC_ALLOWED_EMAILS` (added at deploy, 2026-12-11)** on every service with a push or internal route:
`$PUSH_SA,$SCHED_SA`. The verifier checks the token's `email` against it and refuses every token when it is unset:
any Google service account can mint an ID token for any audience, so signature + audience alone is not
authentication (R-P4-5). Set it with `--update-env-vars "^##^INTERNAL_OIDC_ALLOWED_EMAILS=$PUSH_SA,$SCHED_SA"`.

### 5.1 kavach-api

The push consumer runs in api mode with the **worker** login and reads FIR detail from the simulator
(`apps/kavach-api/src/worker.ts:149-153`), so kavach-api gains those settings now:

```bash
S=kavach-api; A=$(url $S)
gcloud run deploy $S --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/$S@sha256:<digest> --no-traffic --tag p4events \
  --update-env-vars "EVENT_TRANSPORT=pubsub,PUBSUB_PROJECT_ID=policing-apps,INTERNAL_OIDC_AUDIENCE=$A,CONNECTOR_MODE_CCTNS=simulator,CCTNS_SIM_BASE_URL=$(url cctns-simulator)/cctns/v1,CCTNS_SIM_CLIENT_ID=kavach-connector" \
  --update-secrets "KAVACH_WORKER_DATABASE_URL=kavach-worker-database-url:latest,CCTNS_SIM_CLIENT_SECRET=cctns-sim-client-secret:latest"
NEW=$(gcloud run services describe $S --project policing-apps --region asia-southeast1 --format='value(status.latestCreatedRevisionName)')
```

Startup log (`gcloud logging read 'resource.labels.service_name="kavach-api" AND resource.labels.revision_name="'$NEW'"' --project policing-apps --freshness=15m --limit=50 --format='value(textPayload,jsonPayload.msg)'`):
`kavach cctns.fir.v1 push route registered` and no `outbox relay disabled` line.
Probes on the tag (`T=https://p4events---kavach-api-ik2uvb7epq-as.a.run.app`):

```bash
curl -s -w ' %{http_code}\n' "$T/health"                                           # 200
curl -s -w ' %{http_code}\n' -X POST "$T/internal/pubsub/cctns.fir.v1"             # 401 PUSH_TOKEN_MISSING
curl -s -w ' %{http_code}\n' -X POST "$T/internal/outbox/sweep"                    # 401 OIDC_TOKEN_MISSING
curl -s -w ' %{http_code}\n' "$T/api/v1/auth/me"                                   # 401 TOKEN_MISSING (unchanged)
```

Switch: `gcloud run services update-traffic kavach-api --to-revisions $NEW=100 --project policing-apps --region asia-southeast1`.

### 5.2 dopams-api

```bash
S=dopams-api; A=$(url $S)
gcloud run deploy $S --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/$S@sha256:<digest> --no-traffic --tag p4events \
  --update-env-vars "EVENT_TRANSPORT=pubsub,PUBSUB_PROJECT_ID=policing-apps,INTERNAL_OIDC_AUDIENCE=$A"
```

Startup log: `[MIGRATE] Applied: 072_event_outbox.sql`, `[MIGRATE] Applied: 073_forensic_finding_link.sql`,
`[MIGRATE] Done. Processed 2 migration(s).`, then `dopams forensic.finding.v1 push route registered`. Any `FAILED`
line: no traffic, delete the tag, escalate. Probes on the tag: `/health` 200, `/ready` 200,
`POST /internal/pubsub/forensic.finding.v1` → 401, `POST /internal/outbox/sweep` → 401, `/api/v1/auth/me` → 401
`TOKEN_MISSING`. Switch with `update-traffic dopams-api --to-revisions $NEW=100`.

## 6. Push subscriptions

### 6.1 Create

```bash
gcloud pubsub subscriptions create kavach-fir --project policing-apps --topic cctns.fir.v1 \
  --push-endpoint "$(url kavach-api)/internal/pubsub/cctns.fir.v1" \
  --push-auth-service-account $PUSH_SA --push-auth-token-audience "$(url kavach-api)" \
  --enable-message-ordering --ack-deadline 60 \
  --dead-letter-topic cctns.fir.v1.dlq --max-delivery-attempts 5 \
  --min-retry-delay 10s --max-retry-delay 600s
gcloud pubsub subscriptions create dopams-forensic-finding --project policing-apps --topic forensic.finding.v1 \
  --push-endpoint "$(url dopams-api)/internal/pubsub/forensic.finding.v1" \
  --push-auth-service-account $PUSH_SA --push-auth-token-audience "$(url dopams-api)" \
  --enable-message-ordering --ack-deadline 60 \
  --dead-letter-topic forensic.finding.v1.dlq --max-delivery-attempts 5 \
  --min-retry-delay 10s --max-retry-delay 600s
# DLQ inspection subscriptions (pull; the replay tooling reads them)
for t in cctns.fir.v1 forensic.finding.v1 audit.event.v1; do
  gcloud pubsub subscriptions create "$t.dlq-inspect" --project policing-apps --topic "$t.dlq" --message-retention-duration=7d
done
```

The push route answers 204 for processed, duplicate (idempotent by `event_key`) or application-dead-lettered
messages, 400 for a body that is not a push envelope, 500 when the message could not be settled — Pub/Sub then
retries and, after 5 attempts, dead-letters it (`pubsub-push.ts:47-73`, R-P4-3).

### 6.2 Dead-letter permissions

```bash
for s in kavach-fir dopams-forensic-finding; do
  gcloud pubsub subscriptions add-iam-policy-binding "$s" --project policing-apps \
    --member "serviceAccount:service-$PN@gcp-sa-pubsub.iam.gserviceaccount.com" --role roles/pubsub.subscriber
done
```

## 7. Producers: forensic-api, social-media-api, platform-api

Same pattern as 5.2 (`--no-traffic --tag p4events`, then probes, then `update-traffic`):

```bash
for S in forensic-api social-media-api platform-api; do
  gcloud run deploy $S --project policing-apps --region asia-southeast1 \
    --image gcr.io/policing-apps/$S@sha256:<digest> --no-traffic --tag p4events \
    --update-env-vars "EVENT_TRANSPORT=pubsub,PUBSUB_PROJECT_ID=policing-apps,INTERNAL_OIDC_AUDIENCE=$(url $S)"
done
```

Expected startup logs (one service at a time; check before its traffic moves):

| Service | Migrations at start | Must not appear |
|---|---|---|
| forensic-api | `Applied: 053_event_outbox.sql`, `Done. Processed 1 migration(s).` | `forensic outbox relay disabled` |
| social-media-api | `Applied: 075_event_outbox.sql`, `Done. Processed 1 migration(s).` | `social-media outbox relay disabled` |
| platform-api | `migrate-runner: Applied: 009_event_outbox.sql`, `[SEED] hierarchy …`, `[SEED] app_registry …` | `platform-api outbox relay disabled`, `FAILED` |

Probes on each tag: `/health` 200, `POST /internal/outbox/sweep` → 401 without a token, the unchanged 401s of
policing-deploy §8 (platform-api: `/api/v1/platform/health` 200, `/api/v1/platform/apps` 401). forensic-api no
longer reads `DOPAMS_API_URL`; leave the variable on the service until the cleanup release (section 11).

Switch each: `gcloud run services update-traffic <S> --to-revisions <NEW>=100 --project policing-apps --region asia-southeast1`.

## 8. case-fir-api — first deploy

The only full env/secret list in this runbook (a new service). One instance: the poller holds the cursor lock
(`project.config.yaml` case-fir entry). Intervals 0: no in-process timers on Cloud Run (CPU is throttled between
requests, R-P4-2); work happens on Cloud Scheduler calls and after each commit.

```bash
gcloud run deploy case-fir-api --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/case-fir-api@sha256:<digest> --port 8080 \
  --allow-unauthenticated --min-instances 0 --max-instances 1 --memory 512Mi --cpu 1 \
  --add-cloudsql-instances policing-apps:asia-southeast1:policing-db-v2 \
  --update-env-vars "NODE_ENV=production,DATABASE_SSL=false,EVENT_TRANSPORT=pubsub,PUBSUB_PROJECT_ID=policing-apps,CONNECTOR_MODE_CCTNS=simulator,CCTNS_SIM_BASE_URL=$(url cctns-simulator)/cctns/v1,CCTNS_SIM_CLIENT_ID=case-fir,CASE_FIR_POLL_INTERVAL_MS=0,OUTBOX_RELAY_INTERVAL_MS=0" \
  --update-secrets "CCTNS_DATABASE_URL=case-fir-database-url:latest,CCTNS_SIM_CLIENT_SECRET=case-fir-cctns-client-secret:latest"
CF=$(url case-fir-api)
gcloud run services update case-fir-api --project policing-apps --region asia-southeast1 --update-env-vars "INTERNAL_OIDC_AUDIENCE=$CF"
```

On a new service `--update-env-vars` / `--update-secrets` set the initial lists; no `--set-*` flag is needed anywhere.
Then grant its runtime SA the Pub/Sub roles of 1.3 and `secretAccessor` on its two secrets.

Startup log: `[MIGRATE] Done. Applied 0 new migration(s).` (3.1 already applied them; `Re-applied: grants.sql` as the
runtime login is normal), no `INTERNAL_OIDC_AUDIENCE is not set` warning on the second revision, no
`outbox relay disabled` line. Probes:

```bash
curl -s -w ' %{http_code}\n' "$CF/health"                         # 200
curl -s -w ' %{http_code}\n' "$CF/ready"                          # 200 (database reachable; connector/relay state in the body)
curl -s -w ' %{http_code}\n' -X POST "$CF/internal/cctns/poll"    # 401
curl -s -w ' %{http_code}\n' -X POST "$CF/internal/outbox/sweep"  # 401
```

case-fir-api has no user API (CF-TOKEN out of scope, D-P4-7) and is not mounted on the edge.

## 9. Cloud Scheduler (OIDC)

```bash
gcloud scheduler jobs create http case-fir-cctns-poll --project policing-apps --location asia-southeast1 \
  --schedule "* * * * *" --http-method POST --uri "$(url case-fir-api)/internal/cctns/poll" \
  --oidc-service-account-email $SCHED_SA --oidc-token-audience "$(url case-fir-api)" --attempt-deadline 120s
for S in case-fir-api kavach-api dopams-api forensic-api social-media-api platform-api; do
  gcloud scheduler jobs create http "$S-outbox-sweep" --project policing-apps --location asia-southeast1 \
    --schedule "* * * * *" --http-method POST --uri "$(url $S)/internal/outbox/sweep" \
    --oidc-service-account-email $SCHED_SA --oidc-token-audience "$(url $S)" --attempt-deadline 60s
done
```

Each sweep answers `200 {"published":n,"failed":m}`; 503 `RELAY_DISABLED` means that revision lacks
`EVENT_TRANSPORT` (fix the env, not the job). Run one of each now: `gcloud scheduler jobs run <job> --project policing-apps --location asia-southeast1`.

## 10. Verification

1. **Scheduler:** `gcloud scheduler jobs describe case-fir-cctns-poll --project policing-apps --location asia-southeast1 --format='value(status,lastAttemptTime)'`
   shows a successful attempt; same for the six sweep jobs (no 401 in `gcloud logging read 'resource.type="cloud_scheduler_job"' --project policing-apps --freshness=10m`).
2. **No outbox backlog** (R-P4-2), through the proxy, per database (owner or runtime login):

   | Database | Query |
   |---|---|
   | platform (`policing_platform`) | `SELECT count(*) FROM platform.event_outbox WHERE published_at IS NULL AND created_at < now() - interval '2 minutes';` |
   | dopams / forensic / social_media | `SELECT count(*) FROM public.event_outbox WHERE published_at IS NULL AND created_at < now() - interval '2 minutes';` |
   | kavach | `SELECT count(*) FROM kavach.event_outbox WHERE published_at IS NULL AND created_at < now() - interval '2 minutes';` |
   | case_fir | `SELECT count(*) FROM case_fir.event_outbox WHERE published_at IS NULL AND created_at < now() - interval '2 minutes';` |

   All 0. Rows with `attempts > 0` carry `last_error`: read it before anything else.
3. **audit.event.v1:** sign in at `https://police-case-history.adssoftek.com/login`; within one sweep the platform
   outbox row of the sign-in is published (`published_at` set). Optional look at the messages:
   `gcloud pubsub subscriptions create audit-verify --project policing-apps --topic audit.event.v1 --expiration-period=1d`,
   trigger an audited action, `gcloud pubsub subscriptions pull audit-verify --project policing-apps --limit 5 --auto-ack`
   (attributes `schema=audit.event.v1`, `producer=identity-postings`), then delete `audit-verify`.
4. **forensic.finding.v1:** an officer confirms a forensic finding in a case that exists in DOPAMS (or re-runs
   `POST /api/v1/dopams-sync/:caseId`, which re-enqueues idempotently). Then in dopams:
   `SELECT finding_id, forensic_case_id, dopams_case_id, state, row_version FROM forensic_finding_link ORDER BY received_at DESC LIMIT 5;`
   and `gcloud pubsub subscriptions describe dopams-forensic-finding --project policing-apps` (no backlog in
   Monitoring: `pubsub.googleapis.com/subscription/num_undelivered_messages` = 0).
5. **cctns.fir.v1:** when the simulator has a new change (or `scripts/inject.ts` run once against `cctns_sim` by the
   simulator owner), `case_fir.connector_cursor.updated_at` moves after the next poll, the topic's subscription
   `kavach-fir` delivers (204 in kavach-api request logs for `/internal/pubsub/cctns.fir.v1`) and
   `SELECT count(*) FROM analytics.fir_event WHERE enriched_at > now() - interval '10 minutes'` in kavach rises.
   `kavach.connector_cursor.updated_at` does **not** change any more.
6. **DLQs empty:** `gcloud pubsub subscriptions pull cctns.fir.v1.dlq-inspect --project policing-apps --limit 1` (no
   `--auto-ack`) returns nothing; same for the other two.
7. **Unchanged behaviour:** the Phase 3 end-to-end acceptance (sign in once, open `/dopams/ /forensic/ /social/ /kavach/`,
   sign out) and `gcloud logging read 'resource.labels.service_name=~"(dopams|forensic|social-media|kavach|case-fir|platform)-api" AND severity>=ERROR' --project policing-apps --freshness=30m --limit=20`
   with no new error class.

Record revisions, digests, the startup-log lines of 5–8 and the verification output in the deploy record.

## 11. Rollback

Every step is reversible without a data change; new tables are additive and old code ignores them.

| Step | Rollback | Effect |
|---|---|---|
| 5–7 any API | `gcloud run services update-traffic <svc> --to-revisions <rev from 0.2>=100 --project policing-apps --region asia-southeast1` | the old revision keeps its env snapshot (no `EVENT_TRANSPORT`); outbox rows written meanwhile stay unpublished and harmless; forensic's old revision pushes to dopams over HTTP again (`DOPAMS_API_URL` still set) |
| env only (keep the new image) | `gcloud run services update <svc> --project policing-apps --region asia-southeast1 --remove-env-vars EVENT_TRANSPORT` | relay disabled with one startup line; events wait in the outbox and publish when re-enabled |
| 8 case-fir-api | `gcloud scheduler jobs pause case-fir-cctns-poll --project policing-apps --location asia-southeast1`, then `gcloud run services update case-fir-api --project policing-apps --region asia-southeast1 --max-instances 0` | no polling; the cursor stays where it is |
| 6 subscriptions | `gcloud pubsub subscriptions delete kavach-fir dopams-forensic-finding --project policing-apps` | consumers stop receiving; topic retention keeps 31 d for a later seek |
| 9 scheduler | `gcloud scheduler jobs pause <job> --project policing-apps --location asia-southeast1` | in-request kick-after-commit still publishes |
| 3.3 cursor | none needed: `kavach.connector_cursor` is unchanged; a rolled-back kavach has no poller in production anyway | — |
| 4 simulator | `update-traffic cctns-simulator --to-revisions <rev from 0.2>=100` | case-fir client unknown again |

Cleanup release (not this window, D-P4-7): drop `kavach.consumed_event` and forensic `dopams_sync_event` once no
rollback target needs them, remove `DOPAMS_API_URL` from forensic-api with `--remove-env-vars`, retire
`kavach.connector_cursor`.
