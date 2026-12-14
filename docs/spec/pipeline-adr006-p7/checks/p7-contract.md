# ADR-006 Phase 7: the contract the oracles test

The plan (`docs/spec/adr006-p7/phased-plan.yaml`) says what and why. This file fixes the names, paths, signatures and
behaviour that the oracles (`checks/p7-0N.sh` and the `_*.mjs` probes) check. Where the plan and this file differ in
detail, this file wins. Anything not fixed here is the implementer's choice.

## 0. Deployables and names

| Group | Deployables |
|---|---|
| Node APIs (telemetry, events, internal callers) | `platform-api`, `dopams-api`, `forensic-api`, `social-media-api`, `kavach-api`, `case-fir-api`, `entity-registry-api`, `read-side-api` |
| Python API | `kavach-analytics` (`Dockerfile.analytics`, source `services/analytics/`) |
| Edge and UIs | `platform-web` (edge + shell), `dopams-ui`, `forensic-ui`, `social-media-ui`, `kavach-ui` |
| Test double | `cctns-simulator` (manifests and CI only; no telemetry requirement) |

All 15 have manifests (section 6) and a service workflow (section 8). `OTEL_SERVICE_NAME` and the trace `service.name`
are the deployable name. The edge is `platform-web`. The browser shell's own spans are `platform-shell`.

Producers with an outbox (section 2) and their migration directories:

| Deployable | Outbox migrations |
|---|---|
| platform-api | `apps/platform-api/src/migrations/` |
| dopams-api, forensic-api, social-media-api, kavach-api, case-fir-api, entity-registry-api, read-side-api | `apps/<deployable>/migrations/` |

## 1. Telemetry (P7-01)

- `packages/api-core/src/telemetry/register.ts` is a side-effect module that starts the OpenTelemetry Node SDK. It is
  compiled to `packages/api-core/dist/telemetry/register.js` (platform-api's image: `dist/packages/api-core/src/telemetry/register.js`).
- Each Node API's Dockerfile `CMD` starts the service entry with `node --import <that register.js> <entry>`. The
  migrations CLI that runs first may run without it.
- Environment:
  - `OTEL_EXPORTER_OTLP_ENDPOINT`: the OTLP/HTTP base URL (`/v1/traces` is appended, per the OTel spec).
    Unset or empty means no exporter: the process runs normally and exports nothing.
  - `OTEL_SERVICE_NAME`.
  - `OTEL_TRACES_SAMPLER` / `_ARG` (SDK default `parentbased_always_on`).
- The SDK instruments inbound HTTP (Fastify / http), outbound `fetch` (undici: each call is a CLIENT span), `pg` and
  `kafkajs`.
- `@puda/api-core` exports:
  - `tracedFetch(input, init?, opts?: { correlationId?: string }): Promise<Response>`. It sends `traceparent` (and
    `tracestate` when present) of the active context, and `X-Correlation-Id` when `opts.correlationId` is given. It
    leaves the caller's own headers as they are, `Authorization` included.
  - `currentTraceparent(): string | undefined`.
  - `telemetryLogFields(): { trace_id?: string; span_id?: string }`.
- Inbound HTTP:
  - Each request gets a SERVER span that continues a valid inbound `traceparent`.
  - The span carries the attribute `correlation_id` = `request.id`.
  - `request.id` follows D-P2-7: a valid `X-Request-Id`, else a valid `X-Correlation-Id`
    (same pattern `^[A-Za-z0-9-]{8,64}$`), else a fresh UUID.
  - Every reply carries both `X-Request-Id` and `X-Correlation-Id` equal to `request.id`, errors and 404s included.
- Log lines written inside a request carry `trace_id` and `span_id`.
- `kavach-analytics`: `opentelemetry-instrumentation-fastapi` (`FastAPIInstrumentor`), the same env contract, and an
  `X-Correlation-Id` echo.

## 2. Trace context through events (P7-02)

- **Migrations.** Each producer gets one new migration whose file name contains `outbox_trace_context`. It adds
  `trace_context jsonb` (nullable, no default, no backfill) to that schema's `event_outbox` with
  `ADD COLUMN IF NOT EXISTS`. It is registered in the app's migration manifest. `outboxDdl()` includes the column.
- **Correlation.** An event enqueued while handling a request carries `envelope.correlation_id` = that request's
  `request.id` (D6). An event enqueued in a consumer handler carries the consumed envelope's `correlation_id`.
- **Enqueue.** `enqueueEvent` stores `{ "traceparent": …, "tracestate"?: … }` of the active context, or NULL when no
  span is active.
- **Relay.** For each row it publishes, the relay records a span with:
  - kind PRODUCER, name `publish <topic>`;
  - as parent, the stored context; a row with NULL `trace_context` gets a new root;
  - attributes `messaging.system` (`kafka` | `gcp_pubsub`), `messaging.destination.name` = topic,
    `messaging.message.id` = `event_id`, `correlation_id` = `envelope.correlation_id`.

  The message carries `traceparent` (and `tracestate`) of that PRODUCER span, as a Kafka header or a Pub/Sub
  attribute. The existing headers are unchanged.
- **Consumers.**
  - `HandleMessageMeta` gains `headers?: Record<string, string>`. `runKafkaConsumer` passes the message headers (as
    strings) and `registerPubSubPush` passes the message attributes.
  - `handleMessage` runs the handler inside a span with:
    - kind CONSUMER, name `process <topic>`;
    - as parent, a valid `traceparent` from `meta.headers`, otherwise a new root;
    - attributes `messaging.system`, `messaging.destination.name`, `messaging.message.id`, `correlation_id` =
      `envelope.correlation_id`.
  - An outbox row written inside the handler records the CONSUMER span's context, so chained events stay in one trace.
- **DLQ.** Messages published to `<topic>.dlq` keep `traceparent` / `tracestate`.
- **kavach-api.** Its own relay and consumer under `apps/kavach-api/src/events/` follow the same rules wherever they
  do not already use the api-core ones.

## 3. Edge and shell (P7-03)

- The edge (`Dockerfile.platform-web`, `deploy/edge/**`) reads two environment variables:
  - `EDGE_OTLP_GRPC_ENDPOINT` (`host:port`). When it is unset or empty, the edge creates no spans and passes an
    inbound `traceparent` through unchanged.
  - `EDGE_TRACE_SAMPLE_RATIO` (0..1, default `1.0`).
- With `EDGE_OTLP_GRPC_ENDPOINT` set, for every `/api/` request:
  - **Valid inbound traceparent.** The edge records a SERVER span, service.name `platform-web`, that is a child of
    the inbound `traceparent`. The upstream receives a `traceparent` with the same trace id, whose parent id is the
    edge span id.
  - **Missing or invalid inbound traceparent.** The upstream receives a fresh, valid `traceparent`, and the trace id
    differs from any invalid inbound value.
  - **Correlation ids.** D-P2-2 is unchanged: the upstream `X-Request-Id` and `X-Correlation-ID` are `$request_id`,
    and the response's `X-Request-Id` is the same value.
  - **Span attribute.** The edge span carries `correlation_id` = `$request_id`.
- **Shell.**
  - `packages/shared/src/traceparent.ts` exports `newTraceparent(): string`. It returns
    `00-<32 lowercase hex, not all zero>-<16 lowercase hex, not all zero>-01`, a fresh value on every call.
  - The authenticated fetch in `packages/shared/src/platform-session.ts` sets `traceparent` when the caller did not.
    The platform-web shell's own API calls (`apps/platform-web/src`) use it too.

## 4. Collector and the local stack (P7-04)

- `deploy/otel-collector/config.local.yaml`: the OTLP receivers (gRPC 4317, HTTP 4318) export through `otlp` to
  `${env:JAEGER_OTLP_ENDPOINT}`.
- `deploy/otel-collector/config.cloud.yaml`: the same receivers export through `googlecloud`, with project
  `${env:GOOGLE_CLOUD_PROJECT}`.
- Both configs pass `validate --config` with `otel/opentelemetry-collector-contrib:0.117.0`.
- `deploy/docker-compose/one-url.yml`:
  - adds the services `otel-collector` (that image, `config.local.yaml`) and `jaeger` (`jaegertracing/all-in-one:1.62.0`);
  - every Node API service gets `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318` and its `OTEL_SERVICE_NAME`;
  - `platform-web` gets `EDGE_OTLP_GRPC_ENDPOINT=otel-collector:4317`.
- `one-url-up.sh` prints `JAEGER_URL=http://127.0.0.1:<port>` (Jaeger query) and `OTLP_HTTP_URL=http://127.0.0.1:<port>`
  (the collector's 4318 on loopback), before `EDGE_URL`, which stays the last line.

## 5. Internal callers (P7-05)

- `packages/api-core/src/auth/internal-auth.ts` is exported from `@puda/api-core`. It provides
  `createInternalCallerGuard(opts)`, with these options:

  ```ts
  { callers: string[];                     // allowed caller deployables
    audience?: string;                     // default env.INTERNAL_CALLER_AUDIENCE
    verifyToken?: PushTokenVerifier;       // default: Google ID token verification
    env?: NodeJS.ProcessEnv;               // default process.env
    when?: (request: FastifyRequest) => boolean }  // default: every request
  ```

  It returns an async Fastify preHandler `(request, reply)`. Its behaviour:
  - **Not enforced.** Unless `env.INTERNAL_CALLER_AUTH === "required"`, or when `when(request)` is false, the request
    passes untouched.
  - **Token.** It is read only from `X-Serverless-Authorization: Bearer <t>`; `Authorization` is never read or
    changed.
  - **401.** No token gives `INTERNAL_CALLER_TOKEN_MISSING`; a token that fails verification gives
    `INTERNAL_CALLER_TOKEN_INVALID`.
  - **403.** `INTERNAL_CALLER_FORBIDDEN` unless the verified claims carry `email_verified: true` and an `email` that
    equals `INTERNAL_CALLER_EMAILS[c]` for some `c` in `callers`. `INTERNAL_CALLER_EMAILS` is a JSON object mapping
    deployable to email; a missing or unparsable value denies (fail closed).
  - Errors use the services' error body shape `{ error: { code, message } }`.
- **Receiving services.**
  - `dopams-api`, `forensic-api` and `social-media-api` apply the guard with `callers: ["kavach-api"]` to requests on
    `/api/v1/ai-outputs*` that carry a delegation token.
  - `platform-api` applies it with `callers: ["kavach-api"]` to `POST /api/v1/platform/delegation-tokens`, which kavach
    calls through `PLATFORM_API_URL` with HTTP Basic client credentials in `Authorization`.
  - The push and sweep routes keep `INTERNAL_OIDC_ALLOWED_EMAILS` unchanged.
- **kavach-api's calls** to `DOPAMS_API_URL`, `FORENSIC_API_URL`, `SOCIAL_MEDIA_API_URL`, `PLATFORM_API_URL` and
  `ANALYTICS_URL`:
  - go through `tracedFetch`;
  - when `INTERNAL_CALLER_AUTH=required`, add `X-Serverless-Authorization: Bearer <Google ID token>` for the target's
    audience (google-auth-library, metadata server).
- **`deploy/manifests/callers.json`:**

  ```json
  { "service_accounts": { "<deployable>": "<service account id, without @…>" },
    "edges": [ { "from": "<deployable>", "to": "<deployable>", "kind": "delegated-command|identity|intra-domain|pubsub-push|scheduler-sweep", "env": "<URL env, for http edges>" } ] }
  ```

  It holds one edge for every `http-allowlist.json` entry of kind `delegated-command`, `identity` or `intra-domain`.
  Each edge keeps that entry's kind and env, `from` is the entry's `used_by` app, and `to` is mapped as follows:

  | env | to |
  |---|---|
  | `DOPAMS_API_URL` | `dopams-api` |
  | `FORENSIC_API_URL` | `forensic-api` |
  | `SOCIAL_MEDIA_API_URL` | `social-media-api` |
  | `PLATFORM_API_URL` | `platform-api` |
  | `ANALYTICS_URL` | `kavach-analytics` |

  Every deployable named in an edge has a service account.

## 6. Manifests (P7-06)

- **Base.** `deploy/manifests/base/<deployable>/kustomization.yaml` and `service.yaml` hold one
  `serving.knative.dev/v1` `Service` named `<deployable>`, with:
  - one container image named `<deployable>`, replaced through kustomize `images`;
  - probes on `/health` (liveness) and `/ready` (readiness) for the APIs;
  - resources and `containerConcurrency`.
- **Overlays.** `deploy/manifests/overlays/cloudrun/<deployable>/` and `deploy/manifests/overlays/onprem/<deployable>/`,
  plus `deploy/manifests/overlays/onprem/mesh/`, which holds:
  - an Istio `PeerAuthentication` with `mtls.mode: STRICT` in namespace `policing`;
  - a `NetworkPolicy` with an empty `podSelector` and `policyTypes: [Ingress]`, plus allow rules for the namespaces
    `policing`, `knative-serving`, `istio-system` and `observability`;
  - an `AuthorizationPolicy` that allows only principals from those namespaces.
- **Render.** `node scripts/render-manifests.mjs --overlay <cloudrun|onprem> --service <deployable> [--image <ref>]`
  prints the rendered YAML to stdout, through `kubectl kustomize`. It has tests under `scripts/__tests__/`.
- **The cloudrun render.**
  - Ingress: service annotation `run.googleapis.com/ingress` is `internal` for every deployable except `platform-web`
    (`all`).
  - Egress: `platform-web` carries Direct VPC egress (`run.googleapis.com/network-interfaces` and
    `run.googleapis.com/vpc-access-egress`).
  - The Node APIs carry `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `INTERNAL_CALLER_AUTH=required` and
    `INTERNAL_CALLER_EMAILS`.
  - `serviceAccountName` is set.
  - Secrets use `valueFrom.secretKeyRef` (`name` = Secret Manager secret, `key` = version). No secret value appears.
- **The onprem render** uses Kafka (`EVENT_TRANSPORT=kafka`, `KAFKA_BROKERS`), Kubernetes Secrets by reference, and no
  `run.googleapis.com/*` annotation.
- **Snapshots.** `${ADR006_P7_SNAPSHOTS:-~/.cache/adr006-p7/snapshots}/<deployable>.yaml` is the operator's scrubbed
  export (`scripts/adr006-p7/export-cloudrun-snapshots.sh`). Values of secret-like env vars read `<redacted>`. Snapshots
  are never committed: this repository is public.
- **Drift check.** `deploy/manifests/intended-diff.yaml` is a list of `{ service, path, reason }`. The oracle compares
  the cloudrun render with the snapshot on these fields:
  - env: name → value, or `secretKeyRef` name and key; `<redacted>` matches any value;
  - `resources.limits`, `containerConcurrency`, `timeoutSeconds`, `serviceAccountName`;
  - the template annotations `autoscaling.knative.dev/minScale`, `autoscaling.knative.dev/maxScale`,
    `run.googleapis.com/cloudsql-instances`, `run.googleapis.com/vpc-access-egress`,
    `run.googleapis.com/network-interfaces`, `run.googleapis.com/cpu-throttling`,
    `run.googleapis.com/startup-cpu-boost`, `run.googleapis.com/execution-environment`;
  - the service annotation `run.googleapis.com/ingress`.

  Every difference must be listed as `{service, path}`, where `path` is one of:
  - `env.<NAME>`;
  - `resources.limits.<k>`;
  - `containerConcurrency`, `timeoutSeconds` or `serviceAccountName`;
  - `annotations.<key>` (template) or `service-annotations.<key>`.

## 7. kind (P7-07)

- **`deploy/kind/up.sh`.**
  - Creates kind cluster `adr006-p7` and installs pinned Istio, Knative Serving + net-istio, Kafka, Postgres,
    otel-collector and Jaeger.
  - Builds the images of `platform-api`, `platform-web`, `dopams-api` and `entity-registry-api`, loads them, and
    applies their onprem overlays plus `overlays/onprem/mesh`.
  - Seeds the OTP user from `ONE_URL_USER` / `ONE_URL_PASSWORD` / `ONE_URL_OTP` (as `one-url-up.sh` does).
  - Prints `KIND_JAEGER_URL=http://127.0.0.1:<port>` and `KIND_OTLP_HTTP_URL=http://127.0.0.1:<port>`, then
    `KIND_EDGE_URL=http://127.0.0.1:<port>` as the last line.
  - Running it twice is safe.
- **`deploy/kind/down.sh`** deletes the cluster and stops anything up.sh left running.
- **Namespaces:**
  - `policing`: the apps, with sidecar injection;
  - `policing-data`: Postgres as StatefulSet `postgres`, pod `postgres-0`, user `postgres`; Kafka;
  - `observability`, `istio-system`, `knative-serving`.
- **Postgres databases** are named as in the one-URL stack (`dopams`, `entity_registry`, `platform`, …), so the journey
  can query them with `psql -U postgres -d <db>`.

## 8. CI/CD (P7-08)

- `.github/workflows/_service-ci.yml` (`on: workflow_call`) takes the inputs `service`, `dockerfile` and `workspace`
  (empty for the Python service). It runs:
  - `npm ci`, the package builds, typecheck and tests of the workspace;
  - `docker build` of the Dockerfile;
  - Trivy in report mode.
- `.github/workflows/_service-cd.yml` (`on: workflow_call`) has two jobs:
  - **`stage`:**
    - `permissions: id-token: write`, and `google-github-actions/auth` with `workload_identity_provider` (no
      `credentials_json`);
    - builds the image and pushes it to `gcr.io/policing-apps/<service>`;
    - renders the cloudrun overlay with that image, then runs `gcloud run services replace` with `--region asia-southeast1`;
    - the rendered `traffic` block keeps 100% on the serving revision and puts tag `c<short sha>` at 0% on the new one;
    - probes `/health` (and `/ready` for APIs) on the tag URL.
  - **`promote`:** `needs: stage`, `environment: production`, and `gcloud run services update-traffic` (`--to-tags` or
    `--to-revisions`) with `--region asia-southeast1`.
- `.github/workflows/svc-<deployable>.yml` exists for each of the 15 deployables, triggered by `pull_request` and by
  `push` to `main`, with `paths` filters. It calls `_service-ci.yml`; on a push to `main` it also calls
  `_service-cd.yml`, which `needs` CI.
- `scripts/gen-service-workflows.mjs` writes those files. With `--check` it exits 0 only when the committed files equal
  its output. The paths of each workflow cover:
  - the app's source directory (`apps/<deployable>/**`; `services/analytics/**` for `kavach-analytics`) and its Dockerfile;
  - every workspace package the app imports, transitively, from its `package.json`;
  - `deploy/manifests/base/<deployable>/**` and `deploy/manifests/overlays/cloudrun/<deployable>/**`;
  - the workflow file itself.
- `.github/workflows/deploy-cloudrun.yml` is deleted. No workflow uses `asia-south1`.
