# ADR-006 Phase 5 — Entity Registry, Case360 and Search production runbook

Status: **not executed.** Authored in P5-06 (D-P5-6). No gcloud command, database statement or deploy was executed while
writing it (G-P5-003). A human operator executes it in one window and records revisions, digests and results in
`docs/reviews/deploy-readiness-platform-2026-07-02.md` as a new addendum (the Phase 4 addendum of 2026-12-11 is the
model, including its deviations, which this runbook already folds in: migrations from the operator machine, one runtime
service account per new service, `INTERNAL_OIDC_ALLOWED_EMAILS` on every push/internal route).

What changes in production (D-P5-1..D-P5-5, `docs/spec/adr006-p5/phased-plan.yaml`):

| Change | Where in code | Production effect |
|---|---|---|
| Fingerprint chassis (normalizers, keyed HMAC-SHA256, observation builder) | `packages/api-core/src/entity/**` | the three producers compute fingerprints in-process; nothing else holds the key (OD-2, R-P5-2) |
| `entity.observed.v1` producers | `apps/case-fir-api/src/entity-observations.ts`, `apps/dopams-api/src/events/entity-observations.ts`, `apps/social-media-api/src/events/entity-observations.ts` | an observation is enqueued in each business transaction (FIR accused, DOPAMS subject, social-media actor); without the key one `entity observations disabled` line, nothing emitted |
| CCTNS identifiers scope | `apps/cctns-simulator/src/routes/firs.ts:94-114`, migration `006_person_identifiers_scope.sql` | `GET /firs/:id` returns unmasked `mobile_no` / `uid_no` only to a client holding `cctns.person.identifiers.read` |
| Entity Registry (new service `entity-registry-api`, database `entity_registry`) | `apps/entity-registry-api/**` | consumes `entity.observed.v1`; proposes candidates only (OD-1); officer accept / reject / revert; publishes `entity.resolved.v1`, `entity.linked.v1`, `audit.event.v1` |
| Read side (new service `read-side-api`, database `read_side`, audiences `read-models` + `search`) | `apps/read-side-api/**` | Case360 (`platform.case360.v2`) and Search built purely from five topics; platform-api's fixture Case360 is gone (P5-04) |
| Edge routes | `deploy/edge/render-edge.sh:79-80`, `deploy/edge/api-routes.conf.template` | `/api/entity-registry/` and `/api/read-models/` on the one URL, rendered only when `ENTITY_REGISTRY_API_HOST` / `READ_MODELS_API_HOST` are set |
| platform-web views | `apps/platform-web/src/components/workspace/**` | `#search`, `#cases/<caseId>`, `#entities/review`, `#entities/<id>`, shown only with a role on the audience |
| Token audiences | `packages/authz` (audiences), platform-api migration `010_entity_audiences.sql` | `platform_app_role` accepts `entity-registry` (viewer / reviewer) and `read-models` (viewer) |

Conventions (`.claude/skills/policing-deploy/SKILL.md` §2–§4, §7): project `policing-apps`, region `asia-southeast1`,
database instance `policing-db-v2`. Pass `--project policing-apps` (and `--region asia-southeast1` where the command takes
one) on **every** gcloud command; never rely on `gcloud config`. Existing services (case-fir-api, dopams-api,
social-media-api, platform-api, platform-web, cctns-simulator) are redeployed **image-only** plus `--update-env-vars` /
`--update-secrets` for the new values only — never a flag that replaces the whole env or secret set (policing-deploy §4;
the live services carry out-of-band variables). Full env and secret lists appear only in the first deploys of the two
new services. Every revision of an existing service is created `--no-traffic --tag p5entity`, probed on its tag, then
receives traffic with `gcloud run services update-traffic <svc> --to-revisions <rev>=100`.

Shell variables used below (set once per shell; none holds a secret value):

```bash
P=policing-apps; R=asia-southeast1
PN=$(gcloud projects describe $P --format='value(projectNumber)')
PUSH_SA=pubsub-push-invoker@$P.iam.gserviceaccount.com      # Phase 4 push identity (exists)
SCHED_SA=outbox-scheduler@$P.iam.gserviceaccount.com         # Phase 4 scheduler identity (exists)
ER_SA=entity-registry-run@$P.iam.gserviceaccount.com         # new, section 1.2
RS_SA=read-side-run@$P.iam.gserviceaccount.com               # new, section 1.2
FP_SECRET=entity-fingerprint-key                             # Secret Manager secret NAME (the value never leaves it)
FP_KEY_ID=fpk-2026-12                                         # key id carried in every observation (D-P5-1 /^[a-z0-9][a-z0-9-]{0,31}$/)
url(){ gcloud run services describe "$1" --project $P --region $R --format='value(status.url)'; }
host(){ url "$1" | sed 's#^https://##'; }
```

## 0. Before you start

### 0.1 Build commit and prerequisites

- Build every image from one commit: `main` after `adr006-p5-run` (P5-01 … P5-06) is merged. Record `git rev-parse HEAD`.
- Phase 4 is live (deploy record addendum 2026-12-11): Pub/Sub topics `cctns.fir.v1`, `forensic.finding.v1`,
  `audit.event.v1` (31 d) and their DLQs, the push / scheduler service accounts and seven scheduler jobs exist.
- Operator catalogue follow-up **B-P5-04-1** (`docs/spec/adr006-p5/blockers.md`): the `read-models` origin ref to the
  deleted `case-projection.ts` must be dropped in a catalogue amendment before the api-integrations suite is green in CI.
  It does not affect any image.
- Cloud SQL proxy for every database step: `cloud-sql-proxy "policing-apps:asia-southeast1:policing-db-v2" --port 15436 --gcloud-auth`
  (never 15435). Database URLs are read from their secrets at run time, host rewritten to `127.0.0.1:15436` in memory,
  never written down (policing-deploy §7). Operator-machine jobs run with `DATABASE_SSL=false` and without
  `NODE_ENV=production`.

### 0.2 Record the rollback targets

```bash
for s in platform-api platform-web dopams-api social-media-api case-fir-api cctns-simulator; do
  gcloud run services describe "$s" --project policing-apps --region asia-southeast1 \
    --format='value(metadata.name,status.traffic[0].revisionName,status.traffic[0].percent,spec.template.spec.serviceAccountName)'
done | tee pre-adr006-p5-revisions.txt
gcloud secrets versions list cctns-sim-clients --project policing-apps --limit 1 | tee -a pre-adr006-p5-revisions.txt
```

### 0.3 Order and why

1. Pub/Sub topic `entity.observed.v1` + `entity.observed.v1.dlq`, retention on the entity topics, service accounts, IAM.
2. Databases `entity_registry` and `read_side`, logins, group roles and secrets on `policing-db-v2`; secret
   `entity-fingerprint-key`.
3. Migrations from the operator machine (`entity_registry`, `read_side`).
4. **Consumers first:** `entity-registry-api` and `read-side-api` first deploys (`EVENT_TRANSPORT=pubsub`), so their push
   routes exist.
5. Push subscriptions: `entity.observed.v1` → registry and read side; `entity.resolved.v1`, `entity.linked.v1`,
   `cctns.fir.v1`, `forensic.finding.v1` → read side.
6. Seek the two read-side subscriptions on the Phase 4 topics back to the start of their retention (section 10.1), so
   Case360 has the FIRs and findings already published.
7. cctns-simulator: add `cctns.person.identifiers.read` to the case-fir client.
8. **Producers:** platform-api (migration 010, audiences), then case-fir-api, dopams-api, social-media-api with the
   fingerprint key (`--update-secrets`) and their images.
9. Producer backfills (`emit-entity-observations`), outbox sweep jobs for the two new services.
10. Edge: platform-web with `ENTITY_REGISTRY_API_HOST` / `READ_MODELS_API_HOST`; grant officers their roles.
11. Verification (section 11), then the deploy record.

A producer that publishes before a topic's subscription exists loses those messages for that subscription (recoverable
only by a seek within retention, R-P5-5). That is why 4–5 precede 8.

## 1. Pub/Sub

### 1.1 Topics and dead-letter topics

Catalogue names (`packages/api-integrations/src/platform-catalogue/events.json`). Ordering key = the catalogue key:
`entity.observed.v1` → `data.source_key`, `entity.resolved.v1` → `data.entity_id`, `entity.linked.v1` → `data.link_id`.

```bash
gcloud pubsub topics create entity.observed.v1     --project policing-apps --message-retention-duration=31d
gcloud pubsub topics create entity.observed.v1.dlq --project policing-apps --message-retention-duration=7d
# the registry's own topics (its relay calls ensureTopics at start; create them here so retention and IAM are explicit)
for t in entity.resolved.v1 entity.linked.v1; do
  gcloud pubsub topics create "$t"     --project policing-apps --message-retention-duration=31d
  gcloud pubsub topics create "$t.dlq" --project policing-apps --message-retention-duration=7d
done
```

All three are catalogue retention `replay`; 31 d is the Pub/Sub maximum (R-P5-5, the same residual gap as Phase 4).

### 1.2 Service accounts

```bash
gcloud iam service-accounts create entity-registry-run --project policing-apps --display-name "ADR-006 P5 entity-registry-api runtime"
gcloud iam service-accounts create read-side-run       --project policing-apps --display-name "ADR-006 P5 read-side-api runtime"
for SA in $ER_SA $RS_SA; do
  gcloud projects add-iam-policy-binding policing-apps --member "serviceAccount:$SA" --role roles/cloudsql.client
done
```

### 1.3 IAM

```bash
# producers of entity.observed.v1: the runtime SAs of case-fir-api (case-fir-run), dopams-api and social-media-api (0.2)
for SA in case-fir-run@$P.iam.gserviceaccount.com <dopams-api SA from 0.2> <social-media-api SA from 0.2>; do
  for t in entity.observed.v1 entity.observed.v1.dlq; do
    gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps --member "serviceAccount:$SA" --role roles/pubsub.publisher
    gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps --member "serviceAccount:$SA" --role roles/pubsub.viewer
  done
done
# entity-registry publishes entity.resolved.v1, entity.linked.v1 and audit.event.v1; read-side publishes audit.event.v1
for t in entity.resolved.v1 entity.linked.v1 audit.event.v1 entity.resolved.v1.dlq entity.linked.v1.dlq audit.event.v1.dlq entity.observed.v1.dlq; do
  gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps --member "serviceAccount:$ER_SA" --role roles/pubsub.publisher
  gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps --member "serviceAccount:$ER_SA" --role roles/pubsub.viewer
done
for t in audit.event.v1 audit.event.v1.dlq cctns.fir.v1.dlq forensic.finding.v1.dlq entity.observed.v1.dlq entity.resolved.v1.dlq entity.linked.v1.dlq; do
  gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps --member "serviceAccount:$RS_SA" --role roles/pubsub.publisher
  gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps --member "serviceAccount:$RS_SA" --role roles/pubsub.viewer
done
# dead-lettering: Pub/Sub's service agent publishes to the new DLQ topics
for t in entity.observed.v1.dlq entity.resolved.v1.dlq entity.linked.v1.dlq; do
  gcloud pubsub topics add-iam-policy-binding "$t" --project policing-apps \
    --member "serviceAccount:service-$PN@gcp-sa-pubsub.iam.gserviceaccount.com" --role roles/pubsub.publisher
done
```

As in Phase 4 the push and scheduler identities need no `roles/run.invoker`: the services stay
`--allow-unauthenticated` (the edge calls them) and the internal routes check the Google OIDC token and its email
against `INTERNAL_OIDC_ALLOWED_EMAILS` themselves.

## 2. Databases, logins and secrets on `policing-db-v2`

### 2.1 `entity_registry` and `read_side`

As the cloudsqlsuperuser login of the domain DB secrets, through the proxy, passwords generated in the shell and stored
only in Secret Manager. The group roles are the ones the always-applied grant files grant to
(`apps/entity-registry-api/migrations-grants/*.sql`, `apps/read-side-api/migrations-grants/*.sql`):

```sql
-- psql "<admin url via 127.0.0.1:15436>/postgres" -v ON_ERROR_STOP=1 -v er_mig=... -v er_api=... -v rs_mig=... -v rs_api=...
CREATE DATABASE entity_registry;
REVOKE CONNECT, TEMPORARY ON DATABASE entity_registry FROM PUBLIC;
SELECT format('CREATE ROLE entity_registry_migrator LOGIN PASSWORD %L NOCREATEDB NOCREATEROLE', :'er_mig') \gexec
SELECT format('CREATE ROLE entity_registry_api LOGIN PASSWORD %L NOCREATEDB NOCREATEROLE', :'er_api') \gexec
CREATE ROLE entity_registry_runtime NOLOGIN;
GRANT entity_registry_runtime TO entity_registry_api;
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE entity_registry TO entity_registry_migrator;
GRANT CONNECT ON DATABASE entity_registry TO entity_registry_api;
ALTER DATABASE entity_registry OWNER TO entity_registry_migrator;

CREATE DATABASE read_side;
REVOKE CONNECT, TEMPORARY ON DATABASE read_side FROM PUBLIC;
SELECT format('CREATE ROLE read_side_migrator LOGIN PASSWORD %L NOCREATEDB NOCREATEROLE', :'rs_mig') \gexec
SELECT format('CREATE ROLE read_side_api LOGIN PASSWORD %L NOCREATEDB NOCREATEROLE', :'rs_api') \gexec
CREATE ROLE read_side_runtime NOLOGIN;
GRANT read_side_runtime TO read_side_api;
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE read_side TO read_side_migrator;
GRANT CONNECT ON DATABASE read_side TO read_side_api;
ALTER DATABASE read_side OWNER TO read_side_migrator;
```

Neither database holds a raw identifier, name or age: only fingerprints (registry) and record ids (read side) (OD-2).

### 2.2 Database URL secrets

Unix-socket URLs, `?host=/cloudsql/policing-apps:asia-southeast1:policing-db-v2`, like the other `*-database-url` secrets:

```bash
printf '%s' "postgres://entity_registry_migrator:<er_mig>@/entity_registry?host=/cloudsql/policing-apps:asia-southeast1:policing-db-v2" \
  | gcloud secrets create entity-registry-migrator-database-url --project policing-apps --data-file=-
printf '%s' "postgres://entity_registry_api:<er_api>@/entity_registry?host=/cloudsql/policing-apps:asia-southeast1:policing-db-v2" \
  | gcloud secrets create entity-registry-database-url --project policing-apps --data-file=-
printf '%s' "postgres://read_side_migrator:<rs_mig>@/read_side?host=/cloudsql/policing-apps:asia-southeast1:policing-db-v2" \
  | gcloud secrets create read-side-migrator-database-url --project policing-apps --data-file=-
printf '%s' "postgres://read_side_api:<rs_api>@/read_side?host=/cloudsql/policing-apps:asia-southeast1:policing-db-v2" \
  | gcloud secrets create read-side-database-url --project policing-apps --data-file=-
gcloud secrets add-iam-policy-binding entity-registry-database-url --project policing-apps --member "serviceAccount:$ER_SA" --role roles/secretmanager.secretAccessor
gcloud secrets add-iam-policy-binding read-side-database-url       --project policing-apps --member "serviceAccount:$RS_SA" --role roles/secretmanager.secretAccessor
```

### 2.3 Secret `entity-fingerprint-key` (R-P5-2)

One HMAC key shared by the three producers and **only** them (case-fir-api, dopams-api, social-media-api). The registry
and the read side never get it. 64 hex characters, generated and piped straight into Secret Manager, never echoed,
never in a file:

```bash
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create $FP_SECRET --project policing-apps --data-file=- \
  --labels=adr006=p5,key-id=$FP_KEY_ID
for SA in case-fir-run@$P.iam.gserviceaccount.com <dopams-api SA from 0.2> <social-media-api SA from 0.2>; do
  gcloud secrets add-iam-policy-binding $FP_SECRET --project policing-apps --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor
done
```

If dopams-api and social-media-api run as the default compute account, that account (shared by other services) would
gain access to the key: give each its own runtime SA first (policing-deploy §4 style image-only redeploy with
`--service-account`), or record the exception in the deploy record. Rotation = a new secret version **and** a new
`ENTITY_FINGERPRINT_KEY_ID`, then the producer backfills of section 9 (observations under the new key id; the registry
matches only fingerprints of the same key id).

## 3. Migrations from the operator machine

As in Phase 4 deviation 1 the runtime logins have no CREATE on their database, so the images' migrate-then-serve CMD is
replaced on Cloud Run by the serve command (section 4) and the migrations run here, from the build commit, as the
migrator logins (`ENTITY_MIGRATOR_DATABASE_URL` / `READSIDE_MIGRATOR_DATABASE_URL` read from their secrets, host
rewritten to the proxy):

```bash
DATABASE_SSL=false npm --workspace apps/entity-registry-api run migrate
#   Applied: 001_entity_registry_schema.sql, Applied: 002_event_outbox.sql, Re-applied: grants (entity_registry_runtime)
DATABASE_SSL=false npm --workspace apps/entity-registry-api run migrate   # second run: Applied 0
DATABASE_SSL=false npm --workspace apps/read-side-api run migrate
#   Applied: 001_read_side_schema.sql, Applied: 002_event_outbox.sql, Re-applied: grants (read_side_runtime)
DATABASE_SSL=false npm --workspace apps/read-side-api run migrate         # second run: Applied 0
```

Producers migrate at start as before: dopams `074_entity_observation_seq.sql`, social-media `076_entity_observation_seq.sql`,
platform-api `010_entity_audiences.sql`; cctns-simulator `006_person_identifiers_scope.sql` runs with the simulator's
own migrate step (its Cloud Run runbook, `deploy/kavach-cloudrun/RUNBOOK.md`).

## 4. Consumers: first deploys of `entity-registry-api` and `read-side-api`

Build all images first (section 0.1 commit):

```bash
for a in entity-registry-api read-side-api case-fir-api dopams-api social-media-api platform-api platform-web; do
  gcloud builds submit --config cloudbuild-api-generic.yaml --project policing-apps \
    --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
    --substitutions=_SERVICE_NAME=$a,_DOCKERFILE=Dockerfile.$a .
done   # record each digest gcr.io/policing-apps/<svc>@sha256:...
```

The only full env/secret lists in this runbook (two new services). `PLATFORM_TOKEN_JWKS_URL` is platform-api's JWKS on
the one URL (https, required with `NODE_ENV=production`, `packages/authz/src/delegation.ts:324-331`). Intervals 0: no
in-process timers on Cloud Run (R-P4-2); the relay runs after each commit and on the scheduler sweep (section 8).
`INTERNAL_OIDC_AUDIENCE` = the service's own run.app URL, which is deterministic
(`https://<svc>-ik2uvb7epq-as.a.run.app`): set it **on the first deploy** — with `EVENT_TRANSPORT=pubsub` the services
exit at start without it (deviation 1 of the 2026-12-11 rollout). Set `INTERNAL_OIDC_ALLOWED_EMAILS` there too.

```bash
EDGE=https://police-case-history.adssoftek.com
COMMON="NODE_ENV=production,DATABASE_SSL=false,EVENT_TRANSPORT=pubsub,PUBSUB_PROJECT_ID=policing-apps,OUTBOX_RELAY_INTERVAL_MS=0,PLATFORM_TOKEN_JWKS_URL=$EDGE/api/v1/platform/.well-known/jwks.json,PLATFORM_LOGIN_URL=$EDGE/,ALLOWED_ORIGINS=$EDGE"
gcloud run deploy entity-registry-api --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/entity-registry-api@sha256:<digest> --port 8080 \
  --service-account $ER_SA --allow-unauthenticated --min-instances 0 --max-instances 2 --memory 512Mi --cpu 1 \
  --add-cloudsql-instances policing-apps:asia-southeast1:policing-db-v2 \
  --command node --args apps/entity-registry-api/dist/index.js \
  --update-env-vars "$COMMON" \
  --update-secrets "ENTITY_DATABASE_URL=entity-registry-database-url:latest"
gcloud run deploy read-side-api --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/read-side-api@sha256:<digest> --port 8080 \
  --service-account $RS_SA --allow-unauthenticated --min-instances 0 --max-instances 2 --memory 512Mi --cpu 1 \
  --add-cloudsql-instances policing-apps:asia-southeast1:policing-db-v2 \
  --command node --args apps/read-side-api/dist/index.js \
  --update-env-vars "$COMMON" \
  --update-secrets "READSIDE_DATABASE_URL=read-side-database-url:latest"
for S in entity-registry-api read-side-api; do
  gcloud run services update $S --project policing-apps --region asia-southeast1 \
    --update-env-vars "^##^INTERNAL_OIDC_AUDIENCE=$(url $S)##INTERNAL_OIDC_ALLOWED_EMAILS=$PUSH_SA,$SCHED_SA"
done
```

`INTERNAL_OIDC_ALLOWED_EMAILS` must list exactly the push and scheduler identities (Phase 4 security fix `e77bf6e`; the
verifier refuses every token when it is unset). Neither service gets `ENTITY_FINGERPRINT_KEY` or `PII_ENCRYPTION_KEY`.

Startup log (`gcloud logging read 'resource.labels.service_name="entity-registry-api"' --project policing-apps --freshness=15m --limit=50`):
the push route(s) registered, no `outbox relay disabled` line, no database URL, no 64-hex value. Probes:

```bash
for S in entity-registry-api read-side-api; do U=$(url $S)
  curl -s -w ' %{http_code}\n' "$U/health"                                            # 200
  curl -s -w ' %{http_code}\n' "$U/ready"                                             # 200
  curl -s -w ' %{http_code}\n' -X POST "$U/internal/outbox/sweep"                     # 401
  curl -s -w ' %{http_code}\n' -X POST "$U/internal/pubsub/entity.observed.v1"        # 401
done
curl -s -w ' %{http_code}\n' "$(url entity-registry-api)/api/v1/candidates"           # 401 (no token)
curl -s -w ' %{http_code}\n' "$(url read-side-api)/api/v1/search?q=x"                 # 401 (no token)
```

## 5. Push subscriptions

```bash
sub(){ # name topic service
  gcloud pubsub subscriptions create "$1" --project policing-apps --topic "$2" \
    --push-endpoint "$(url $3)/internal/pubsub/$2" \
    --push-auth-service-account $PUSH_SA --push-auth-token-audience "$(url $3)" \
    --enable-message-ordering --ack-deadline 60 \
    --dead-letter-topic "$2.dlq" --max-delivery-attempts 5 \
    --min-retry-delay 10s --max-retry-delay 600s
}
sub entity-registry-observed entity.observed.v1  entity-registry-api   # push endpoint .../internal/pubsub/entity.observed.v1
sub read-side-observed       entity.observed.v1  read-side-api
sub read-side-resolved       entity.resolved.v1  read-side-api
sub read-side-linked         entity.linked.v1    read-side-api
sub read-side-fir            cctns.fir.v1        read-side-api
sub read-side-finding        forensic.finding.v1 read-side-api
for s in entity-registry-observed read-side-observed read-side-resolved read-side-linked read-side-fir read-side-finding; do
  gcloud pubsub subscriptions add-iam-policy-binding "$s" --project policing-apps \
    --member "serviceAccount:service-$PN@gcp-sa-pubsub.iam.gserviceaccount.com" --role roles/pubsub.subscriber
done
for t in entity.observed.v1 entity.resolved.v1 entity.linked.v1; do
  gcloud pubsub subscriptions create "$t.dlq-inspect" --project policing-apps --topic "$t.dlq" --message-retention-duration=7d
done
```

Every push route answers 204 for processed, duplicate (idempotent by `event_key`, then version-gated) or
application-dead-lettered messages and 500 when it could not settle — Pub/Sub retries, then dead-letters after 5.
`entity.resolved.v1` / `entity.linked.v1` list more catalogue consumers (dopams, forensic, kavach, …); none of them
consumes yet (D-P5-7), so only the read side subscribes.

## 6. cctns-simulator: identifiers scope for the case-fir client (R-P5-1)

`cctns.person.identifiers.read` is a **simulator contract**: GET `/firs/:id` adds unmasked `mobile_no` / `uid_no` only for
a token holding it. Real CCTNS may not expose unmasked identifiers — this is recorded as an integration requirement for
the real connector; without it case-fir still emits name-key and age-band observations, which give weak candidates only.

Update the `case-fir` entry of the `cctns-sim-clients` registry to scope
`cctns.changes.read cctns.fir.read cctns.person.read cctns.person.identifiers.read` (keep its hash and every other entry
unchanged; `kavach-connector` does **not** get it) and add the result as a new secret version
(`gcloud secrets versions add cctns-sim-clients --project policing-apps --data-file=-`). New revision of the simulator
image from the build commit (migration 006 widens the `oauth_client` scope CHECK):

```bash
gcloud run deploy cctns-simulator --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/cctns-simulator@sha256:<digest> --no-traffic --tag p5entity \
  --update-secrets CCTNS_SIM_CLIENTS=cctns-sim-clients:latest
```

Check on the tag: a `case-fir` client-credentials token request asking for `cctns.person.identifiers.read` answers 200
and the token's scope lists it; the same request as `kavach-connector` is refused. Then `update-traffic cctns-simulator
--to-revisions <NEW>=100 --project policing-apps --region asia-southeast1`.

## 7. Producers

### 7.1 platform-api (audiences and role keys)

```bash
gcloud run deploy platform-api --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/platform-api@sha256:<digest> --no-traffic --tag p5entity
```

Startup log: `migrate-runner: Applied: 010_entity_audiences.sql`; the fixture Case360 route and
`services/case-projection.ts` are removed (P5-04). Probes per policing-deploy §8, then `update-traffic platform-api --to-revisions <NEW>=100`.

### 7.2 case-fir-api, dopams-api, social-media-api with the fingerprint key

The secret is mounted with `--update-secrets` on these three services only:

```bash
for S in case-fir-api dopams-api social-media-api; do
  gcloud run deploy $S --project policing-apps --region asia-southeast1 \
    --image gcr.io/policing-apps/$S@sha256:<digest> --no-traffic --tag p5entity \
    --update-env-vars "ENTITY_FINGERPRINT_KEY_ID=$FP_KEY_ID" \
    --update-secrets "ENTITY_FINGERPRINT_KEY=${FP_SECRET}:latest"
done
```

case-fir-api keeps its Phase 4 command (`node apps/case-fir-api/dist/index.js`, max one instance). Expected startup:

| Service | At start | Must not appear |
|---|---|---|
| case-fir-api | the next poll succeeds (a token refused for `cctns.person.identifiers.read` means section 6 is missing) | `entity observations disabled`, `FAILED` |
| dopams-api | `Applied: 074_entity_observation_seq.sql` | `entity observations disabled`, `FAILED` |
| social-media-api | `Applied: 076_entity_observation_seq.sql`; `POST /api/v1/actors` exists (401 without a token) | `entity observations disabled`, `FAILED` |

A FATAL naming `ENTITY_FINGERPRINT_KEY` or `ENTITY_FINGERPRINT_KEY_ID` means only one is set or the key id is invalid
(fingerprinterFromEnv throws): no traffic, fix, redeploy. Probes on each tag: `/health` 200, `/ready` 200,
`POST /internal/outbox/sweep` → 401, and the unchanged 401s. Switch each: `gcloud run services update-traffic <S>
--to-revisions <NEW>=100 --project policing-apps --region asia-southeast1`.

## 8. Cloud Scheduler sweeps for the new services

```bash
for S in entity-registry-api read-side-api; do
  gcloud scheduler jobs create http "$S-outbox-sweep" --project policing-apps --location asia-southeast1 \
    --schedule "* * * * *" --http-method POST --uri "$(url $S)/internal/outbox/sweep" \
    --oidc-service-account-email $SCHED_SA --oidc-token-audience "$(url $S)" --attempt-deadline 60s
  gcloud scheduler jobs run "$S-outbox-sweep" --project policing-apps --location asia-southeast1
done
```

The Phase 4 sweep jobs of case-fir-api, dopams-api and social-media-api already publish `entity.observed.v1` rows (one
relay per outbox). Each sweep answers `200 {"published":n,"failed":m}`; 503 `RELAY_DISABLED` = `EVENT_TRANSPORT` missing.

## 9. Producer backfills (`emit-entity-observations`)

Existing records have no observation yet. Run from the build commit on the operator machine (proxy URLs, the producer's
own runtime login, `PII_ENCRYPTION_KEY` and the fingerprint key read from Secret Manager into the process environment
only, never printed). Each script enqueues into the producer's outbox; the running service's relay / sweep publishes.
Idempotent: a record that already has an observation is skipped.

```bash
# dopams subjects (DOPAMS_DATABASE_URL, PII_ENCRYPTION_KEY, ENTITY_FINGERPRINT_KEY + ENTITY_FINGERPRINT_KEY_ID in env)
(cd apps/dopams-api && DATABASE_SSL=false npx tsx scripts/emit-entity-observations.ts --dry-run)   # count only
(cd apps/dopams-api && DATABASE_SSL=false npx tsx scripts/emit-entity-observations.ts)
# social-media actors (SM_DATABASE_URL + the fingerprint key)
(cd apps/social-media-api && DATABASE_SSL=false npx tsx scripts/emit-entity-observations.ts --dry-run)
(cd apps/social-media-api && DATABASE_SSL=false npx tsx scripts/emit-entity-observations.ts)
```

case-fir has no backfill script: accused are observed when their FIR next changes. A full CCTNS backfill is a cursor
reset (`apps/case-fir-api/scripts/reset-connector-cursor.ts --to 0`, audited) that re-reads every FIR and re-publishes
`cctns.fir.v1` (consumers are idempotent by `event_key`) — an operator decision, not part of this window. Watch the
candidate queue volume after each backfill (R-P5-3): the queue lists strong-basis candidates by default; weak ones
appear only with `?basis=weak|all`.

## 10. Read-side rebuild (seek) and edge

### 10.1 Seek-based rebuild of the read side (R-P5-5)

The read side holds no data of its own: every table is rebuilt from the five topics. First fill (step 6 of 0.3) and any
later rebuild:

```bash
# 1. stop delivery while the tables are emptied
for s in read-side-observed read-side-resolved read-side-linked read-side-fir read-side-finding; do
  gcloud pubsub subscriptions modify-push-config "$s" --project policing-apps --push-endpoint ""   # pull mode
done
# 2. (rebuild only) as read_side_migrator: TRUNCATE the read_side tables and read_side.event_consumed
# 3. replay everything still in retention (31 d), then deliver again
for s in read-side-observed read-side-resolved read-side-linked read-side-fir read-side-finding; do
  gcloud pubsub subscriptions seek "$s" --project policing-apps --time "$(date -u -v-31d +%Y-%m-%dT%H:%M:%SZ)"
  t=$(gcloud pubsub subscriptions describe "$s" --project policing-apps --format='value(topic)' | sed 's#.*/##')
  gcloud pubsub subscriptions modify-push-config "$s" --project policing-apps \
    --push-endpoint "$(url read-side-api)/internal/pubsub/$t" \
    --push-auth-service-account $PUSH_SA --push-auth-token-audience "$(url read-side-api)"
done
```

Anything older than 31 d comes back only from the producer backfills (section 9) and a case-fir cursor reset; order is
safe because every consumer is version-gated (a stale version never overwrites a newer one).

### 10.2 Edge (platform-web)

```bash
gcloud run deploy platform-web --project policing-apps --region asia-southeast1 \
  --image gcr.io/policing-apps/platform-web@sha256:<digest> --no-traffic --tag p5entity \
  --update-env-vars "ENTITY_REGISTRY_API_HOST=$(host entity-registry-api),READ_MODELS_API_HOST=$(host read-side-api)"
```

Probes on the tag: `/api/entity-registry/v1/candidates` and `/api/read-models/v1/search?q=x` → 401 `TOKEN_MISSING`
without a cookie; the four domain mounts unchanged. Then `update-traffic platform-web --to-revisions <NEW>=100`.

### 10.3 Officer roles

Grant through the platform admin UI (or the admin API), never by SQL on production: reviewers get `entity-registry`
`reviewer` + `viewer`, readers `entity-registry` `viewer` and `read-models` `viewer`. Scope comes from the officer's
active postings (no posting → the registry and the read side show nothing).

## 11. Verification

1. **Scheduler:** both new sweep jobs 200 (`gcloud scheduler jobs describe entity-registry-api-outbox-sweep --project policing-apps --location asia-southeast1 --format='value(status,lastAttemptTime)'`).
2. **Observations flow:** after the backfills `gcloud pubsub subscriptions describe entity-registry-observed --project policing-apps`
   shows no growing backlog; `SELECT count(*) FROM entity_registry.observation;` rises to the backfilled count.
3. **No raw values (OD-2):** as the migrator logins, `SELECT count(*) FROM entity_registry.observation o WHERE o::text ~ '[6-9][0-9]{9}';`
   and the same over every `read_side` table — 0 (fingerprints are 64-hex; phone-like digit runs must not occur outside
   them; inspect any hit). The three producers' outbox rows on topic `entity.observed.v1` contain only hex fingerprints.
4. **The exit journey on production data (OD-1):** sign in at the one URL as a reviewer; `#entities/review` lists
   candidates only (nothing merged by itself); accept one with a reason, check `#entities/<id>` lists both records, then
   revert it with a reason and check they split again. Each decision produces an `audit.event.v1` with producer
   `entity-registry` and the officer as actor.
5. **Case360 / Search:** `#cases/fir:<fir_id>` for a FIR injected after step 8 shows the case, its findings and its
   accused; `#search` finds it by registration number; a reader posted to another district gets 404 / no result.
6. **Outbox backlog 0** in `entity_registry.event_outbox`, `read_side.event_outbox` and the three producers'.
7. **DLQs empty:** `gcloud pubsub subscriptions pull entity.observed.v1.dlq-inspect --project policing-apps --limit 1` returns nothing; same for the other two.
8. **Unchanged behaviour:** Phase 3 / 4 acceptance (sign in once, open the four domains, sign out; `cctns.fir.v1` still
   reaches kavach) and no new ERROR class on any API in the last 30 minutes.

Record revisions, digests, the startup lines of 4 and 7 and the verification output in the deploy record.

## 12. Rollback

Every step is reversible without a data change; the new databases, topics and tables are additive.

| Step | Rollback | Effect |
|---|---|---|
| 7.2 producers | `gcloud run services update-traffic <svc> --to-revisions <rev from 0.2>=100 --project policing-apps --region asia-southeast1` | the old revision has no key: no observations; outbox rows already written stay and publish harmlessly |
| key only (keep the image) | `gcloud run services update <svc> --project policing-apps --region asia-southeast1 --remove-secrets ENTITY_FINGERPRINT_KEY --remove-env-vars ENTITY_FINGERPRINT_KEY_ID` | one `entity observations disabled` line; everything else unchanged |
| key compromise (R-P5-2) | disable the secret version (`gcloud secrets versions disable <v> --secret $FP_SECRET --project policing-apps`), add a new one, new `ENTITY_FINGERPRINT_KEY_ID`, redeploy the three producers, run section 9 | old fingerprints stop matching new ones; merges stay until officers revert them |
| 7.1 platform-api | `update-traffic platform-api --to-revisions <rev from 0.2>=100` | migration 010 stays (additive CHECK widening); the old revision cannot mint the new audiences |
| 10.2 edge | `update-traffic platform-web --to-revisions <rev from 0.2>=100` | `/api/entity-registry/` and `/api/read-models/` disappear from the one URL; the shell hides the views |
| 4 new services | `gcloud run services update <svc> --project policing-apps --region asia-southeast1 --max-instances 0` and pause their sweep jobs | registry decisions and Case360 unavailable; nothing else depends on them |
| 5 subscriptions | `gcloud pubsub subscriptions delete <sub> --project policing-apps` | delivery stops; topic retention keeps 31 d for a later seek (10.1) |
| 6 simulator | `gcloud secrets versions disable <new v> --secret cctns-sim-clients --project policing-apps`, `update-traffic cctns-simulator --to-revisions <rev from 0.2>=100` | case-fir loses the identifiers scope; it still observes names and age bands |
| wrong merge (R-P5-6) | the officer reverts it in `#entities/<id>` (audited) | the records split; Case360 drops the other domains' records |

Not in this window (D-P5-7): forensic extracted entities, vehicle / account entities, dashboards, dropping
`platform.platform_case*`, the api-core rate-limit scoping issue of the 2026-12-11 deploy record.
