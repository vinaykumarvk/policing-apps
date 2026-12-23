# ADR-006 Phase 7 (Operations) — exit report

Phase: P7-09 of `docs/spec/adr006-p7/phased-plan.yaml`. Date: 2026-12-14. Branch `adr006-p7-run` (base tag
`adr006-p7-base`). Nothing was deployed, pushed or changed in the cloud (G-P7-003, OD-P7-5); the production rollout is
the human-run runbook `docs/spec/adr006-p7/deploy-runbook.md`, which has **not** been run.

ADR exit criterion (`docs/adr/006-unified-police-platform-microservices.md`, row 7): "One trace follows a request from
the shell to a Kafka consumer". The catalogue contract is CF-TRACE (`packages/api-integrations/src/platform-catalogue/conformance.json`,
hard gate phase 7), unchanged in this phase (G-P7-001).

Verdict and the P7-09 oracle runs: section 2.

## 1. What changed, per phase, with evidence

All oracles: `docs/spec/pipeline-adr006-p7/checks/p7-0N.sh`. "Aggregate" = the line `ok aggregate: p7-0N still GREEN`
(or `GREEN on retry`) in a P7-09 run (section 2), which re-runs every earlier oracle in full. Blocker records:
`docs/spec/adr006-p7/blockers.md`.

| Phase | Decision | What changed | Evidence |
|---|---|---|---|
| **P7-01** api-core telemetry | D-P7-1 | `packages/api-core/src/telemetry/register.ts`, started by every Node API image (`CMD node --import …/telemetry/register.js`): OpenTelemetry Node SDK with http, undici, pg, kafkajs and pino instrumentation, W3C propagator, OTLP/HTTP export only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (no exporter, no network otherwise). `request.id` from `X-Request-Id` or `X-Correlation-Id`, both echoed; `correlation_id` on the SERVER span; `trace_id` / `span_id` in logs; `tracedFetch` for kavach's allowlisted calls; kavach-analytics with FastAPIInstrumentor. Conformance baseline regenerated: CF-TRACE pass for all 9 in-repo services. | `9310db6` (+ `30bed3c` kavach limiter tests, operator amendment `a69da24`); B-P7-01-1 (pre-existing suite failures, resolved) |
| **P7-02** Trace context through events | D-P7-2, R-P7-5 | One additive migration per producer schema adds `event_outbox.trace_context jsonb` (nullable, no default). `enqueueEvent` stores the active traceparent / tracestate; the relay publishes each row in a `SpanKind.PRODUCER` span `publish <topic>` parented on it (a new root for NULL rows) and sends `traceparent` / `tracestate` as Kafka headers / Pub/Sub attributes; `runKafkaConsumer` and `registerPubSubPush` run the handler in a `SpanKind.CONSUMER` span `process <topic>` (attributes `messaging.system`, `messaging.destination.name`, `correlation_id` from the envelope). The DLQ keeps the headers. | `029417c` |
| **P7-03** Edge and shell | D-P7-3 | platform-web on `nginx-unprivileged:1.27-alpine-otel` with `ngx_otel_module`: with `EDGE_OTLP_GRPC_ENDPOINT` a SERVER span (service platform-web, `correlation_id` = `$request_id`) per `/api/` request, sampled by `EDGE_TRACE_SAMPLE_RATIO`, parent-based; the forwarded traceparent's parent is that span. Without the endpoint nothing new is rendered (D-P2-2 unchanged, traceparent passed through). `packages/shared/src/traceparent.ts` `newTraceparent()`; the platform-session fetch and the shell's `/api/` calls send a fresh traceparent per action. | `781b242` |
| **P7-04** Collector and local observability | D-P7-4 | `deploy/otel-collector/config.local.yaml` (otlp → Jaeger) and `config.cloud.yaml` (googlecloud → Cloud Trace), `otel/opentelemetry-collector-contrib:0.117.0`; one-URL stack gains `otel-collector` and `jaeger` (all-in-one 1.62.0); every Node API gets `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_SERVICE_NAME`, the edge `EDGE_OTLP_GRPC_ENDPOINT`; `one-url-up.sh` prints `JAEGER_URL` and `OTLP_HTTP_URL` before `EDGE_URL`. | `60fffe8`; oracle amendment `291dfc6` (0.116.0 arm64 image cannot exec, B-P7-04-1); B-P7-04-2 (disk) |
| **P7-05** Service-to-service auth | D-P7-5, OD-P7-1 | `packages/api-core/src/auth/internal-auth.ts` `createInternalCallerGuard` (ID token only from `X-Serverless-Authorization`, 401 `INTERNAL_CALLER_TOKEN_MISSING` / `_INVALID`, 403 `INTERNAL_CALLER_FORBIDDEN`, fail closed on a bad `INTERNAL_CALLER_EMAILS`), applied with `callers: ["kavach-api"]` to delegation-token requests on `/api/v1/ai-outputs*` (dopams, forensic, social-media) and to `POST /api/v1/platform/delegation-tokens`; enforced only with `INTERNAL_CALLER_AUTH=required`. kavach-api's clients mint Google ID tokens (google-auth-library). `deploy/manifests/callers.json`: service accounts and every edge (delegated-command, identity, intra-domain, pubsub-push, scheduler-sweep). | `6e16ab6` |
| **P7-06** Manifests | D-P7-6, OD-P7-3, R-P7-4 | `deploy/manifests/base/<deployable>` (15 Knative `serving.knative.dev/v1` Services), `overlays/cloudrun/*` (live settings + ingress `internal` except platform-web, OTEL env, `INTERNAL_CALLER_*`, Direct VPC egress for platform-web / kavach-api / case-fir-api, Secret Manager refs), `overlays/onprem/*` (Kafka, k8s Secrets) and `overlays/onprem/mesh` (Istio `PeerAuthentication` STRICT, default-deny `NetworkPolicy`, namespace `AuthorizationPolicy`); `scripts/render-manifests.mjs`; `deploy/manifests/intended-diff.yaml` (64 intended differences from the operator's live snapshots, each with a reason). | `134de0b`; manifests check 159 ok, kubeconform 35/35 |
| **P7-07** On-prem proof on kind | D-P7-7, OD-P7-1 | `deploy/kind/up.sh` / `down.sh`: kind cluster `adr006-p7` with pinned Istio (STRICT), Knative Serving + net-istio, Kafka, Postgres, collector and Jaeger; platform-api, platform-web, dopams-api and entity-registry-api from the onprem overlays; the OTP user seeded; prints `KIND_JAEGER_URL`, `KIND_OTLP_HTTP_URL`, `KIND_EDGE_URL`. Out-of-mesh pod refused, in-mesh pod served, foreign namespace blocked. | `7e17606`; B-P7-07-1 (disk) |
| **P7-08** Per-service CI/CD | D-P7-8, OD-P7-2 | `.github/workflows/_service-ci.yml` (npm ci, builds, typecheck, tests, image, Trivy report), `_service-cd.yml` (Workload Identity auth, push `gcr.io/policing-apps/<service>`, `gcloud run services replace` of the rendered overlay with traffic held and tag `c<short sha>` at 0%, tag-URL smoke; `promote` behind `environment: production` with `update-traffic`), 15 generated `svc-<deployable>.yml`; `scripts/gen-service-workflows.mjs --check`; `deploy-cloudrun.yml` (decoy) deleted. | `5e202e4`; oracle amendment `ef266f1` (actionlint `-no-color`, B-P7-08-1/2) |
| **P7-09** Exit | D-P7-9 | This report, `deploy-runbook.md`, the ADR row 7 note. One fix the journey exposed: the kafkajs instrumentation opens its own PRODUCER / CONSUMER spans (`messaging.system=kafka`), which carried no `correlation_id` (run 1, one-URL: `{"api":"6f5c…d693","rid":"6f5c…d693"}`, no consumer value). `packages/api-core/src/telemetry/sdk.ts` `kafkaCorrelationHook` (kafkajs `producerHook` / `consumerHook`) copies the envelope's `correlation_id` Kafka header onto them; test `packages/api-core/src/__tests__/telemetry-kafka-hook.test.ts` (api-core 519 passed). | section 2 |

## 2. P7-09 oracle runs

Verdict: **GREEN (final run, 2026-12-14).** Both exit journeys passed and the P7-01..08 aggregate is all GREEN. Blocker
B-P7-09-1 (Docker disk) is resolved; its record in `blockers.md` also covers the two oracle amendments made between
run 1 and the final run (`185a2d2`, `683a4b7`).
The oracle does not print the trace id T. The journey's evidence is the edge X-Request-Id, the subject ids and
the span counts below.

| Run | Date | Result | Notes |
|---|---|---|---|
| 1 | 2026-12-14 | RED | Disk 40 GB free at start. Docs not yet written (doc lines RED). **one-URL journey:** every chain line ok (shell span, edge SERVER child of the shell span, dopams-api SERVER, `event_outbox` insert, PRODUCER `entity.observed.v1`, entity-registry-api CONSUMER descending from it, `messaging.system=kafka`, 67 spans across 6 services); one RED: `correlation_id` missing on the CONSUMER span (`{"api":"6f5c63346a135a6f55943441c909d693","rid":"6f5c63346a135a6f55943441c909d693"}`). Fixed in api-core (`kafkaCorrelationHook`) while the run continued. P2/P3 and P5 journeys still green; down script removed the stack. **kind journey (images built after the fix): every line ok**, including `correlation_id = the edge X-Request-Id on the dopams-api SERVER and the CONSUMER span`. Aggregate: p7-03 and p7-06 GREEN; p7-04 and p7-07 RED only on `docker disk: 12 GB free, need 30 GB`; p7-01 RED on the disk floor (13 GB, need 15) and the api-core full suite; p7-02, p7-05, p7-08 RED on full suites (api-core, kavach-api, dopams-api), run with the VM disk at 12–13 GB. |
| — | 2026-12-14 | p7-02 GREEN | Standalone `bash docs/spec/pipeline-adr006-p7/checks/p7-02.sh` after run 1, with the fix in the tree: `== GREEN — P7-02 exit-criteria met ==` (api-core full suite included). `npm --workspace packages/api-core run test`: 519 passed, 0 failed. |
| Re-runs | 2026-12-14 | RED, then fixed | VM disk grown from 60 to 120 GB. Two oracle defects, no product defect: (1) `stack_down` left the dead stack's `KAFKA_BROKERS`, `JAEGER_URL`, `OTLP_HTTP_URL` and `EDGE_URL` exported, so the aggregate's unit suites failed (`185a2d2`); (2) the journey stopped polling before dopams-api's first batch export arrived (`683a4b7`). |
| Final | 2026-12-14 | **GREEN** | one-URL: 67 spans across 6 services; kind: 65 spans across 5 services; aggregate P7-01..08 all GREEN. Recorded in the P7-09 commit `ee00938`. |

Run 1 (not the final run), the journeys, verbatim from the oracle output. Its one RED line was fixed as described above:

```
  ok   [one-url] platform sign-in at the edge (once)
  ok   [one-url] shell: POST /api/dopams/v1/subjects through the edge → 201
  ok   [one-url] edge returned X-Request-Id
  ok   [one-url] shell span exported to the collector (OTLP/HTTP 200)
  ok   [one-url] entity-registry consumed entity.observed.v1 and resolves dopams subject:e597539b-5112-4a08-af86-3105ac67d5a3
  ok   [one-url] trace has the platform-shell span
  ok   [one-url] platform-web edge SERVER span is the shell span's child
  ok   [one-url] dopams-api SERVER span below the edge span
  ok   [one-url] dopams-api postgresql span inserting into event_outbox below the request
  ok   [one-url] dopams-api PRODUCER span for entity.observed.v1 in the same trace, under the request
  ok   [one-url] entity-registry-api CONSUMER span for entity.observed.v1 descends from the PRODUCER span
  RED  [one-url] correlation_id = the edge X-Request-Id on the dopams-api SERVER and the CONSUMER span — {"api":"6f5c63346a135a6f55943441c909d693","rid":"6f5c63346a135a6f55943441c909d693"}
  ok   [one-url] the consumer read from Kafka (messaging.system=kafka)
  ok   [one-url] 67 spans across dopams-api, entity-registry-api, platform-web, read-side-api, platform-api, platform-shell
  ok   P2/P3 journey still green
  ok   P5 entity journey still green
  ok   [kind] platform sign-in at the edge (once)
  ok   [kind] shell: POST /api/dopams/v1/subjects through the edge → 201
  ok   [kind] edge returned X-Request-Id
  ok   [kind] shell span exported to the collector (OTLP/HTTP 200)
  ok   [kind] entity-registry consumed entity.observed.v1 and resolves dopams subject:756eba3d-2dde-4952-ac21-27a1da59564c
  ok   [kind] trace has the platform-shell span
  ok   [kind] platform-web edge SERVER span is the shell span's child
  ok   [kind] dopams-api SERVER span below the edge span
  ok   [kind] dopams-api postgresql span inserting into event_outbox below the request
  ok   [kind] dopams-api PRODUCER span for entity.observed.v1 in the same trace, under the request
  ok   [kind] entity-registry-api CONSUMER span for entity.observed.v1 descends from the PRODUCER span
  ok   [kind] correlation_id = the edge X-Request-Id on the dopams-api SERVER and the CONSUMER span
  ok   [kind] the consumer read from Kafka (messaging.system=kafka)
  ok   [kind] 65 spans across platform-web, dopams-api, entity-registry-api, platform-shell, platform-api
```

## 3. Operator decisions (OD-P7-1..5) and how they hold

- **OD-P7-1 (mTLS split by platform):** Cloud Run: the cloudrun overlay sets ingress `internal` for every service except
  platform-web, which reaches the APIs through Direct VPC egress, and the delegated commands carry a Google ID token in
  `X-Serverless-Authorization` checked by `createInternalCallerGuard` against `INTERNAL_CALLER_EMAILS` (from
  `callers.json`). On-prem: Istio `PeerAuthentication` STRICT, default-deny `NetworkPolicy` and a namespace-level
  `AuthorizationPolicy`, proven on kind (P7-07). Per-caller authorization through Istio AuthorizationPolicy is **not**
  proven: Knative routes in-mesh traffic through its gateway and activator, so the target sees the gateway's identity;
  per-caller checks stay in the application (D-P7-5, D-P7-7).
- **OD-P7-2 (CI/CD to a staged revision):** per-service CI on pull requests with path filters; on `main` CD stages a
  no-traffic tagged revision and probes it; traffic moves only behind the GitHub `production` environment. The first
  real run follows the operator's push.
- **OD-P7-3 (Knative YAML + kustomize):** one base per deployable, two overlays; `gcloud run services replace` takes
  the cloudrun render, Knative Serving on kind runs the onprem render of the same base.
- **OD-P7-4 (OTLP; Cloud Trace in the cloud, Jaeger locally):** the exit trace is proven in Jaeger on the one-URL stack
  (Kafka) and on kind; the production check on Pub/Sub in Cloud Trace is runbook section 7.
- **OD-P7-5 (separate rollout):** nothing in the pipeline touched production; the runbook names every gcloud command,
  its check and its rollback, one service at a time.

## 4. Decisions D-P7-1..9

| Decision | Where it holds |
|---|---|
| D-P7-1 telemetry chassis | P7-01; the journey's dopams-api SERVER span carries `correlation_id` = the edge X-Request-Id |
| D-P7-2 trace context through events | P7-02; the journey's PRODUCER `entity.observed.v1` descends from the request, the CONSUMER descends from the PRODUCER |
| D-P7-3 edge and shell | P7-03; the journey's platform-web SERVER span is the child of the shell span |
| D-P7-4 collector | P7-04; the journey's spans reach Jaeger through the collector on both environments |
| D-P7-5 internal callers | P7-05; cloud application through the runbook sections 3–5 |
| D-P7-6 manifests | P7-06; drift check re-run in runbook 0.2 |
| D-P7-7 kind | P7-07; the journey on kind (section 2) |
| D-P7-8 CI/CD | P7-08; actionlint and the generator drift check in the aggregate (p7-08) |
| D-P7-9 exit | section 2 |

## 5. Limits and risks (R-P7-1..6)

- **R-P7-1 (OTel preload breaks a service at start):** every API image boots in P7-01 with and without an exporter
  endpoint; no exporter endpoint = no exporter and no network. Re-checked by the aggregate (p7-01).
- **R-P7-2 (internal ingress cuts off a caller):** the caller map is generated from `http-allowlist.json` plus the push
  and sweep routes and checked against the manifests (P7-05, P7-06). The runbook flips ingress per service, separately
  from the image, with a rollback per step. Found while writing it: a CD `services replace` applies the rendered
  ingress at once for the whole service, so the runbook keeps the WIF secrets uncreated until it has run; the old-host
  domain mappings of dopams-ui, forensic-ui and social-media-ui need ingress `all` while their 301s are used; and only
  platform-web, kavach-api and case-fir-api have Direct VPC egress, so the cloud collector starts with ingress `all`
  (runbook section 2, operator decision, follow-up recorded).
- **R-P7-3 (kind proof heavy and flaky):** pinned versions, a 4-service subset, disk checked first; the P7-09 run used
  `deploy/kind/up.sh` unchanged from P7-07 (section 2).
- **R-P7-4 (snapshot drift):** the drift check is re-run on fresh snapshots as runbook step 0.2 before any replace.
- **R-P7-5 (trace column in eight producer schemas):** additive nullable column only, no backfill; NULL rows start a
  fresh root span (P7-02).
- **R-P7-6 (Docker disk):** two blockers (B-P7-04-2, B-P7-07-1) were disk; every heavy oracle checks the floor first.

Other limits:
- **Edge span in production:** the edge's nginx module exports OTLP/gRPC to a plain `host:port`. A Cloud Run collector
  is TLS on 443, so `EDGE_OTLP_GRPC_ENDPOINT` stays unset in production until a collector sidecar is added to
  platform-web (follow-up). The edge still forwards the shell's `traceparent`, so the production trace starts at the
  dopams-api SERVER span under the shell's trace id (runbook section 7).
- **Shell sampling:** the shell marks every action sampled (`-01`) and the edge is parent-based, so shell-initiated
  traces are kept at 100% regardless of `EDGE_TRACE_SAMPLE_RATIO` (0.1 in the cloud overlay applies to requests without
  a traceparent). Watch the Cloud Trace span volume after the rollout.
- **ID token through Cloud Run:** whether Cloud Run passes the `X-Serverless-Authorization` token to an
  `--allow-unauthenticated` service with its signature intact is checked on the tagged revision in runbook section 4,
  before the receivers enforce.
- **Not done by the pipeline:** pushing the branch, the first GitHub CI evidence, the GitHub `production` environment and
  WIF provider, the rollout and the production trace check (`operator_steps_after_exit`).
