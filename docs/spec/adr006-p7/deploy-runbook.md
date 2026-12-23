# ADR-006 Phase 7 (Operations) — cloud rollout runbook

**Two stages (operator decision 2026-12-23).** Stage 1 is the section right below: code and tracing only. Sections 3
(invoker grants), 4 (enforcement, VPC egress), 5 and 6 are **stage 2** and stay blocked by the list below.

## Stage 1 — code and tracing (DONE 2026-12-23; record: deploy-readiness addendum of that date)

In: the new images, `OTEL_*`, `EDGE_TRACE_SAMPLE_RATIO`, the additive `trace_context` migrations, the collector (sections
1 and 2, public ingress accepted by the operator 2026-12-23). Out: `INTERNAL_CALLER_*`, VPC egress, ingress changes.

1. Officers get one working day's notice (0.4; waived by the operator for the 2026-12-23 run). No revision is staged and no traffic moves before it has passed; a
   staged API revision runs its migration when it starts.
2. Sections 0.3, 0.5, 1 and 2.
3. entity-registry-api, read-side-api, case-fir-api and kavach-api replace the image CMD with a serve command, so their
   migrations run from the operator machine first, as the `*-migrator-database-url` logins. The new code fails in the outbox
   sweep without `trace_context`. The other APIs migrate at container start.
4. Per service, in the order entity-registry-api, dopams-api, read-side-api, case-fir-api, kavach-api, platform-api,
   forensic-api, social-media-api, kavach-analytics, the four UIs, platform-web:

```bash
gcloud run services describe "$S" --project policing-apps --region asia-southeast1 --format=json > "$S.live.json"
node scripts/adr006-p7/render-stage1.mjs --service "$S" --image "gcr.io/policing-apps/$S@$D" --live "$S.live.json" > "$S.yaml" \
  && gcloud run services replace "$S.yaml" --project policing-apps --region asia-southeast1
```

   The script keeps 100% on the serving revision, tags the new one `p7s1` at 0%, and prints no YAML if anything but the
   image, `OTEL_*` and `EDGE_TRACE_SAMPLE_RATIO` would change. Then the tag-URL checks, promote and rollback of section 4
   (without the `INTERNAL_CALLER_*` check). cctns-simulator has no code change and is not deployed.
5. Section 7: one production trace.

GitHub deploy credentials (section 6) stay absent through stage 1: CD renders the full overlay, which is stage 2.

## Stage 2 blockers

**DO NOT RUN STAGE 2 YET — blockers found in the pre-flight of 2026-12-23** (read-only; drift check 159 ok, 0 RED):

1. **No VPC.** The runbook and the overlays need Direct VPC egress on network `default` for platform-web, kavach-api and
   case-fir-api. No live service has it (section 5 calls kavach-api's "live"; it is not) and `compute.googleapis.com` is
   disabled in `policing-apps`. With `all-traffic` egress, destinations outside Google need Cloud NAT, which is not planned here.
2. **Order in section 4.** `dopams-api` is rolled out with `INTERNAL_CALLER_AUTH=required` before `kavach-api` sends the ID
   token, so delegated commands to DOPAMS would fail in between.
3. **Token signature (open, PR #1 review).** Cloud Run may strip the signature of `X-Serverless-Authorization` before the
   container sees it; `createInternalCallerGuard` would then reject every caller. Prove it on a tag URL before enforcing.
4. **Missing secrets.** The overlays read `PLATFORM_TOKEN_JWKS_URL` / `PLATFORM_TOKEN_PUBLIC_KEYS` from the secrets
   `platform-token-jwks-url` / `platform-token-public-keys`, which do not exist. The drift check does not report this
   (it treats redacted values as equal), nor volumes (kavach-analytics' model bucket was missing; fixed 2026-12-23).
5. **Labels.** Cloud Run rejects the `app.kubernetes.io/name` label the overlays carry; `render-stage1.mjs` drops it, the CD
   workflow and section 4 do not. Validate every render with `gcloud run services replace --dry-run` first.

Status: **not executed.** Authored in P7-09 (D-P7-9). No gcloud command, deploy or database statement was run while
writing it (G-P7-003). It is a separate change with its own operator approval (OD-P7-5): nothing in the Phase 7
pipeline changed production. A human operator runs it, **one service at a time**, and records revisions, digests and
results in `docs/reviews/deploy-readiness-platform-2026-07-02.md` as a new addendum.

What reaches production (`docs/spec/adr006-p7/phased-plan.yaml` D-P7-1..D-P7-8; exit report
`docs/spec/adr006-p7/exit-report.md`):

| Change | Where in code | Production effect |
|---|---|---|
| OTel chassis (D-P7-1) | `packages/api-core/src/telemetry/**`, every `Dockerfile.*-api` CMD `--import` preload | SERVER spans with `correlation_id`, W3C propagation, trace ids in logs; exports only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (no-op otherwise) |
| Trace context through events (D-P7-2) | `packages/api-core/src/events/**`, one additive `trace_context` migration per producer schema | relay sends `traceparent` / `tracestate` as Pub/Sub attributes in a PRODUCER span; the push handler continues it in a CONSUMER span; old rows start a fresh root |
| Edge and shell (D-P7-3) | `Dockerfile.platform-web`, `deploy/edge/**`, `packages/shared/src/traceparent.ts` | the shell sends `traceparent` per action; the edge forwards it and, only with `EDGE_OTLP_GRPC_ENDPOINT`, exports its own SERVER span |
| Collector (D-P7-4) | `deploy/otel-collector/config.cloud.yaml` | new Cloud Run service `otel-collector` (googlecloud exporter → **Cloud Trace**) |
| Internal callers (D-P7-5) | `packages/api-core/src/auth/internal-auth.ts` (`createInternalCallerGuard`), `deploy/manifests/callers.json` | the FR-012 delegated commands and the delegation-token call carry a Google ID token in `X-Serverless-Authorization`; receivers check it against `INTERNAL_CALLER_EMAILS` when `INTERNAL_CALLER_AUTH=required`; ingress `internal` for every service except platform-web, which gets **Direct VPC egress** |
| Manifests (D-P7-6) | `deploy/manifests/**`, `scripts/render-manifests.mjs`, `deploy/manifests/intended-diff.yaml` | the rendered cloudrun overlay = live config + the intended differences listed in `intended-diff.yaml` |
| CI/CD (D-P7-8) | `.github/workflows/_service-ci.yml`, `_service-cd.yml`, `svc-*.yml` | on `main`: Workload Identity auth, `gcloud run services replace` of a no-traffic tagged revision, smoke probe; promote behind the GitHub `production` environment |

## Conventions

- Project `policing-apps`, region `asia-southeast1`: pass `--project policing-apps` (and `--region asia-southeast1` where
  the command takes one) on **every** gcloud command; never rely on `gcloud config` (policing-deploy §2, T-P6).
- Existing services change only through (a) `gcloud run services replace` of the **rendered** cloudrun overlay (the
  same path the CD workflow uses), with traffic held on the serving revision and a tag on the new one, or (b)
  `gcloud run services update` with `--update-env-vars` / `--remove-env-vars` / `--ingress` for one named value. Never
  a flag that replaces the whole env or secret set (policing-deploy §4: live services carry out-of-band variables; the
  P7-06 drift check is what proves the rendered overlay still carries them).
- Traffic moves only with `gcloud run services update-traffic <svc> --to-revisions <rev>=100`. **Rollback** of a
  revision is the same command with the recorded previous revision.
- Ingress is a **service-level** setting: it applies to every revision at once, so it is never changed in the same step
  as an image. It is flipped per service, after the new revision serves, and rolled back with `--ingress all`.
- Every step below names its command, its **check** and its **rollback**. Stop at the first failed check, roll back
  that step, record it, and end the window.

Shell variables (set once per shell; none holds a secret value):

```bash
P=policing-apps; R=asia-southeast1; PN="$(gcloud projects describe policing-apps --format='value(projectNumber)')"
EDGE=https://police-case-history.adssoftek.com
url(){ gcloud run services describe "$1" --project policing-apps --region asia-southeast1 --format='value(status.url)'; }
# the revision serving 100%; never status.traffic[0], which is an old 0% tagged revision on most services
rev(){ gcloud run services describe "$1" --project policing-apps --region asia-southeast1 --format=json \
  | jq -er '[.status.traffic[] | select(.percent == 100)][0].revisionName // error("no revision at 100%")'; }
```

## 0. Before the window

### 0.1 Build commit and CI evidence

- The operator pushes `adr006-p7-run`, opens the pull request and reads the per-service CI runs (`svc-*.yml`, first
  real run of the new workflows). Merge to `main` and record `git rev-parse origin/main`.
- **Do not create the GitHub `production` environment or the WIF secrets yet** (section 6). Without
  `GCP_WORKLOAD_IDENTITY_PROVIDER` the `_service-cd.yml` stage job fails at auth, so no CD run can `services replace`
  a service before this runbook has applied the changes by hand. This matters: a CD replace applies the rendered
  `run.googleapis.com/ingress: internal` at once (service-level), which this runbook instead flips one service at a time.

### 0.2 Snapshot re-export and drift check (R-P7-4)

Live config may have changed since P7-06. Re-export and re-run the drift check on the merge commit:

```bash
bash scripts/adr006-p7/export-cloudrun-snapshots.sh            # read-only; writes ~/.cache/adr006-p7/snapshots, never commit
bash docs/spec/pipeline-adr006-p7/checks/probe.sh manifests     # render vs snapshot, field by field, against intended-diff.yaml
```

Check: the probe prints no `RED`. Any difference not in `deploy/manifests/intended-diff.yaml` is drift: stop, update
the overlay in a reviewed commit (render-manifests), re-run. Rollback: none (read-only).

### 0.3 Record the rollback targets

```bash
for s in platform-api dopams-api forensic-api social-media-api kavach-api case-fir-api entity-registry-api read-side-api \
         kavach-analytics platform-web dopams-ui forensic-ui social-media-ui kavach-ui cctns-simulator; do
  gcloud run services describe "$s" --project policing-apps --region asia-southeast1 --format=json | jq -r '
    [.metadata.name, ([.status.traffic[] | select(.percent == 100)][0].revisionName // "NONE-AT-100"),
     .metadata.annotations["run.googleapis.com/ingress"], .spec.template.spec.serviceAccountName] | @tsv'
done | tee pre-adr006-p7-revisions.txt
```

### 0.4 Announce

Announce the window to the officers of every domain at least one working day ahead: sign-in and the domains stay up;
a service may answer 5xx for a few seconds while its ingress flips; old hosts (police-dopams / -forensic / -smmt) keep
redirecting. Name the window and the contact.

### 0.5 Images

Build each in-scope image from the merge commit with the image-only Cloud Build configs (policing-deploy §3), e.g.

```bash
gcloud builds submit --config cloudbuild-api-generic.yaml --project policing-apps \
  --gcs-source-staging-dir=gs://policing-apps_cloudbuild/source \
  --substitutions=_SERVICE_NAME=dopams-api,_DOCKERFILE=Dockerfile.dopams-api .
DIGEST="$(gcloud container images describe gcr.io/policing-apps/dopams-api:latest --project policing-apps --format='value(image_summary.digest)')"
```

Record each digest. The migrations of D-P7-2 are additive (one nullable `trace_context` column per outbox) and run in the
container CMD (`[MIGRATE] … Processed 1 migration(s)` on the first start, then 0).

## 1. Cloud Trace and IAM

```bash
gcloud services enable cloudtrace.googleapis.com --project policing-apps
gcloud iam service-accounts create otel-collector-run --project policing-apps --display-name "ADR-006 P7 otel-collector"
gcloud projects add-iam-policy-binding policing-apps \
  --member "serviceAccount:otel-collector-run@policing-apps.iam.gserviceaccount.com" --role roles/cloudtrace.agent
```

Check: `gcloud projects get-iam-policy policing-apps --flatten bindings --filter 'bindings.role=roles/cloudtrace.agent' --format 'value(bindings.members)'`
lists the account. Rollback: `gcloud projects remove-iam-policy-binding policing-apps --member "serviceAccount:otel-collector-run@policing-apps.iam.gserviceaccount.com" --role roles/cloudtrace.agent`.

## 2. The otel-collector service

The config is `deploy/otel-collector/config.cloud.yaml` (OTLP in, googlecloud out, project from `GOOGLE_CLOUD_PROJECT`,
credentials from the runtime service account — no key file). It is mounted from Secret Manager (it holds no secret; the
mount is just the file transport):

```bash
gcloud secrets create otel-collector-config --project policing-apps --data-file=deploy/otel-collector/config.cloud.yaml
gcloud secrets add-iam-policy-binding otel-collector-config --project policing-apps \
  --member "serviceAccount:otel-collector-run@policing-apps.iam.gserviceaccount.com" --role roles/secretmanager.secretAccessor
gcloud run deploy otel-collector --project policing-apps --region asia-southeast1 \
  --image docker.io/otel/opentelemetry-collector-contrib:0.117.0 \
  --service-account otel-collector-run@policing-apps.iam.gserviceaccount.com \
  --port 4318 --args=--config=/etc/otelcol/config.yaml \
  --update-secrets=/etc/otelcol/config.yaml=otel-collector-config:latest \
  --update-env-vars GOOGLE_CLOUD_PROJECT=policing-apps \
  --memory 512Mi --min-instances 1 --max-instances 3 --no-cpu-throttling \
  --ingress all --allow-unauthenticated
```

**Operator decision (ingress of the collector).** The rendered overlays point every Node API at
`https://otel-collector-ik2uvb7epq-as.a.run.app` (check: `url otel-collector` prints that host; if not, stop: the overlay
value must change first). Only platform-web, kavach-api and case-fir-api have Direct VPC egress; the other APIs reach a
`*.run.app` host over the public path, so an `internal` collector would refuse their spans. The collector therefore
starts with ingress `all` and no invoker check (OTLP exporters send no ID token). Exposure: anyone who knows the URL can
write spans (cost, noise); nothing can be read. `--max-instances 3` and the collector's `memory_limiter` bound it. The
follow-up that closes it (not part of this runbook): Direct VPC egress on every API, then
`gcloud run services update otel-collector --ingress internal --project policing-apps --region asia-southeast1`.

Check: `gcloud run services logs read otel-collector --project policing-apps --region asia-southeast1 --limit 50` shows
`Everything is ready` and no exporter error; `curl -s -o /dev/null -w '%{http_code}' -X POST "$(url otel-collector)/v1/traces" -H 'content-type: application/json' -d '{"resourceSpans":[]}'` → 200.
Rollback: `gcloud run services delete otel-collector --project policing-apps --region asia-southeast1` (no API exports
until its env is set in section 4, so deleting it is harmless before that).

## 3. Runtime service accounts and the caller map

`deploy/manifests/callers.json` maps each deployable to its runtime account and lists every service-to-service edge.
The overlay renders the callers of each receiver into `INTERNAL_CALLER_EMAILS` (JSON deployable → email).

```bash
node -e 'const c=require("./deploy/manifests/callers.json");for(const [d,a] of Object.entries(c.service_accounts))console.log(d,a)' |
while read -r d a; do
  gcloud iam service-accounts describe "$a@policing-apps.iam.gserviceaccount.com" --project policing-apps --format='value(email)' \
    || echo "MISSING $d -> $a"
done
```

Create each missing account as an identity only (`gcloud iam service-accounts create <id> --project policing-apps`); the
overlays keep each service's live `serviceAccountName`, so no service changes identity in this runbook. The guard
(`createInternalCallerGuard`) only admits `kavach-api` (account `kavach-run`, live) on `/api/v1/ai-outputs*` of dopams,
forensic and social-media and on `POST /api/v1/platform/delegation-tokens` of platform-api.

Grant the HTTP callers `roles/run.invoker` on their targets, so the ID token is also valid for Cloud Run IAM and a later
switch to `--no-allow-unauthenticated` needs no new grant:

```bash
for t in dopams-api forensic-api social-media-api platform-api kavach-analytics; do
  gcloud run services add-iam-policy-binding "$t" --project policing-apps --region asia-southeast1 \
    --member "serviceAccount:kavach-run@policing-apps.iam.gserviceaccount.com" --role roles/run.invoker
done
```

Check: `gcloud run services get-iam-policy dopams-api --project policing-apps --region asia-southeast1` lists
`kavach-run` with `roles/run.invoker` (and `allUsers`, unchanged). Rollback: `remove-iam-policy-binding` with the same
arguments. Pub/Sub push (`pubsub-push-invoker`) and Cloud Scheduler (`outbox-scheduler`) keep their existing
`INTERNAL_OIDC_ALLOWED_EMAILS` check; no change.

## 4. Roll each service to its rendered overlay — one service at a time

Order (the exit journey's chain first, the senders before the receivers that enforce):
`entity-registry-api` → `dopams-api` → `read-side-api` → `case-fir-api` → `kavach-api` (sends the ID token) →
`platform-api`, `forensic-api`, `social-media-api` (enforce it) → `kavach-analytics` → `cctns-simulator` → the UIs →
`platform-web` last.

For each service `S` with digest `D`:

```bash
S=dopams-api; IMG="gcr.io/policing-apps/$S@$D"; CUR="$(rev $S)"; TAG="p7s2"; [ -n "$CUR" ] || echo "STOP: no serving revision"
node scripts/render-manifests.mjs --overlay cloudrun --service "$S" --image "$IMG" > "$S.yaml"
# hold traffic and ingress: 100% stays on $CUR, tag p7s2 at 0% on the new revision, ingress kept at its live value
node -e '
  const fs=require("fs"),Y=require("yaml");const [f,cur,tag,ing]=process.argv.slice(1);const d=Y.parse(fs.readFileSync(f,"utf8"));
  d.metadata.annotations["run.googleapis.com/ingress"]=ing; d.spec.template.metadata.name=`${d.metadata.name}-${tag}-1`;
  d.spec.traffic=[{revisionName:cur,percent:100},{revisionName:d.spec.template.metadata.name,tag,percent:0}];
  fs.writeFileSync(f,Y.stringify(d));' "$S.yaml" "$CUR" "$TAG" "$(gcloud run services describe $S --project policing-apps --region asia-southeast1 --format='value(metadata.annotations["run.googleapis.com/ingress"])')"
diff <(gcloud run services describe "$S" --project policing-apps --region asia-southeast1 --format export) "$S.yaml"   # read it: only intended-diff.yaml fields + image + traffic
gcloud run services replace "$S.yaml" --project policing-apps --region asia-southeast1
```

Checks on the tag URL (`TAGURL=https://p7s2---$(url $S | sed 's#https://##')`):
- `curl -s "$TAGURL/health"` → 200, and `/ready` → 200 for APIs; UIs: `curl -s -H 'X-Platform-Edge: 1' "$TAGURL/<mount>/"` → 200.
- Start log: `[MIGRATE] Done.` with the one `trace_context` migration on the first producer start; no
  `OTLP exporter` error; one line with `trace_id`.
- Receivers that enforce (platform-api, forensic-api, social-media-api, dopams-api): through `$TAGURL`, a request to
  `/api/v1/ai-outputs` with a delegation token and **no** `X-Serverless-Authorization` → 401
  `INTERNAL_CALLER_TOKEN_MISSING`; an officer's own request → unchanged.

Promote: `gcloud run services update-traffic "$S" --to-revisions "$S-p7s2-1=100" --project policing-apps --region asia-southeast1`.
Check: through the edge, the domain's smoke (policing-deploy §8) and, for kavach after the receivers, one FR-012
delegated command succeeds (no `INTERNAL_CALLER_TOKEN_INVALID` in the receiver log; if the log shows a token whose
signature was replaced by Cloud Run, roll back the receiver and record it). **Rollback:**
`gcloud run services update-traffic "$S" --to-revisions "$CUR=100" --project policing-apps --region asia-southeast1`
(env, egress and identity are revision-scoped, so this restores all of them; the additive column stays and is ignored).

platform-web: its revision brings Direct VPC egress (`run.googleapis.com/network-interfaces`
`[{"network":"default","subnetwork":"default"}]`, `vpc-access-egress: all-traffic`). Before it, confirm the subnet
`default` in `asia-southeast1` has Private Google Access
(`gcloud compute networks subnets describe default --region asia-southeast1 --project policing-apps --format='value(privateIpGoogleAccess)'` → `True`;
otherwise `gcloud compute networks subnets update default --region asia-southeast1 --project policing-apps --enable-private-ip-google-access`, rollback `--no-enable-private-ip-google-access`).
Check after promote: every edge route of policing-deploy §8 answers as before. `EDGE_OTLP_GRPC_ENDPOINT` stays unset
in production for now (the edge's nginx module exports OTLP/gRPC to a plain `host:port`; a TLS Cloud Run endpoint needs
a collector sidecar in platform-web, a follow-up). The edge still forwards the shell's `traceparent`, so the API spans
join the shell's trace.

## 5. Ingress `internal` — one service at a time (R-P7-2)

Only after section 4 is done and platform-web serves with VPC egress. For each service except platform-web and except
the decision list below:

```bash
gcloud run services update "$S" --ingress internal --project policing-apps --region asia-southeast1
```

Checks: `curl -s -o /dev/null -w '%{http_code}' "$(url $S)/health"` from the operator machine → 404 (refused at the
Google front end); through the edge the domain's routes answer as before; for Pub/Sub push targets
(entity-registry-api, read-side-api, dopams-api, kavach-api) the push subscription's
`subscription/num_undelivered_messages` does not grow and the service log shows push deliveries; for Cloud Scheduler
targets the next `/internal/outbox/sweep` run logs 200. Rollback: `gcloud run services update "$S" --ingress all --project policing-apps --region asia-southeast1`.

Decision list — keep ingress `all` until the condition holds, and record why:
- `dopams-ui`, `forensic-ui`, `social-media-ui`: their domain mappings (police-dopams / -forensic / -smmt) answer the
  old-host 301 (policing-deploy §5); internal ingress would end it. Flip once their 301 traffic stops.
- Services whose callers lack VPC egress: kavach-api's calls leave through its own Direct VPC egress (live), so its
  targets may go internal; any other caller found in the logs keeps its target at `all`.

## 6. GitHub: Workload Identity Federation and the `production` environment

```bash
gcloud iam workload-identity-pools create github --project policing-apps --location global --display-name GitHub
gcloud iam workload-identity-pools providers create-oidc policing-apps --project policing-apps --location global \
  --workload-identity-pool github --issuer-uri https://token.actions.githubusercontent.com \
  --attribute-mapping 'google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref' \
  --attribute-condition "assertion.repository=='<owner>/policing-apps' && assertion.ref=='refs/heads/main'"
gcloud iam service-accounts create github-deployer --project policing-apps
for role in roles/run.developer roles/artifactregistry.writer roles/storage.admin; do
  gcloud projects add-iam-policy-binding policing-apps --member "serviceAccount:github-deployer@policing-apps.iam.gserviceaccount.com" --role "$role"
done
# act as each runtime service account named in the overlays (serviceAccountName), nothing else
gcloud iam service-accounts add-iam-policy-binding dopams-run@policing-apps.iam.gserviceaccount.com --project policing-apps \
  --member "serviceAccount:github-deployer@policing-apps.iam.gserviceaccount.com" --role roles/iam.serviceAccountUser
gcloud iam service-accounts add-iam-policy-binding github-deployer@policing-apps.iam.gserviceaccount.com --project policing-apps \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/$PN/locations/global/workloadIdentityPools/github/attribute.repository/<owner>/policing-apps"
```

Repeat the `serviceAccountUser` grant for every distinct `serviceAccountName` in
`deploy/manifests/overlays/cloudrun/*/service-patch.yaml`. In GitHub: create the production environment (`production`) with required
reviewers (Settings → Environments), and the repository secrets `GCP_WORKLOAD_IDENTITY_PROVIDER`
(`projects/$PN/locations/global/workloadIdentityPools/github/providers/policing-apps`) and `GCP_SERVICE_ACCOUNT`
(`github-deployer@policing-apps.iam.gserviceaccount.com`). No JSON service-account key is created anywhere (G-P7-005).

Check: the next `svc-<service>.yml` run on `main` stages a tagged revision at 0% (`gcloud run services describe <svc> --project policing-apps --region asia-southeast1 --format='value(status.traffic)'`)
and waits for approval in the `production` environment; its `services replace` keeps ingress as section 5 left it only
if the overlay agrees, so finish section 5 (or set the overlay's ingress for the decision-list services) before enabling.
Rollback: delete the two repository secrets (CD stops at auth), `gcloud iam workload-identity-pools providers disable policing-apps --workload-identity-pool github --location global --project policing-apps`.

## 7. Production trace check on Pub/Sub (OD-P7-4)

Production carries events on **Pub/Sub**, not Kafka; the exit trace was proven on the one-URL stack and on kind. Check one
production trace by hand, as an officer with a DOPAMS role (create a clearly named test subject and record its id):

```bash
T="$(openssl rand -hex 16)"; S="$(openssl rand -hex 8)"
# sign in at $EDGE in a browser, copy the request as curl from the network panel, add:  -H "traceparent: 00-$T-$S-01"
# to a POST /api/dopams/v1/subjects; note the X-Request-Id of the reply
curl -s -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  "https://cloudtrace.googleapis.com/v1/projects/policing-apps/traces/$T" | jq '[.spans[] | {name, kind, labels}]'
```

Check: within two minutes the trace `$T` holds a `dopams-api` SERVER span with label `correlation_id` = the X-Request-Id,
a PRODUCER span for `entity.observed.v1`, and an `entity-registry-api` CONSUMER span (Pub/Sub push) whose
`correlation_id` is the same. The platform-web span is absent until the edge exports (section 4). In the Cloud Trace
console the same trace id shows the chain. Rollback: none (read-only); delete the test subject through the DOPAMS UI.

## 8. Rollback summary

| Step | Rollback |
|---|---|
| 1 Cloud Trace IAM | `gcloud projects remove-iam-policy-binding … --role roles/cloudtrace.agent` |
| 2 collector | `gcloud run services delete otel-collector --project policing-apps --region asia-southeast1` after reverting step 4 |
| 3 invoker grants | `gcloud run services remove-iam-policy-binding <t> … --role roles/run.invoker` |
| 4 revisions | `gcloud run services update-traffic <svc> --to-revisions <previous>=100 --project policing-apps --region asia-southeast1` (from `pre-adr006-p7-revisions.txt`) |
| 5 ingress | `gcloud run services update <svc> --ingress all --project policing-apps --region asia-southeast1` |
| 6 GitHub CD | delete the repository secrets; disable the WIF provider |

Record in the deploy-readiness addendum: each service's new revision, digest, the checks' outputs, the ingress of each
service at the end, and the production trace id of section 7.
