# ADR-006 Phase 7 pipeline: operations (tracing, service-to-service auth, manifests, on-prem proof, per-service CI/CD)

**Plan:** `docs/spec/adr006-p7/phased-plan.yaml`. It records operator decisions OD-P7-1..5 (2026-12-13) and makes no
catalogue amendment.

**How it runs:**
- The driver is `run.sh`, generic and unchanged.
- Each phase runs in one fresh agent session. The driver then runs that phase's oracle outside the model.
- All gates are `auto` (standing operator instruction).

**What no phase does:** deploy, push, call gcloud, or touch a shared database or cloud resource. The cloud rollout is
the P7-09 runbook, run later with its own operator approval (OD-P7-5).

The contract the oracles test is `checks/p7-contract.md`. Agent rules are in `prompts/_rules.md`. The oracle files are
pinned by `checks/oracle.sha256`. An amendment commit must begin with `adr006-p7 oracle amendment (operator):` and touch
only docs/spec/.

| Phase | Name | Oracle | What GREEN proves |
|---|---|---|---|
| P7-01 | Service tracing chassis | `checks/p7-01.sh` | Static and wiring checks: one api-core preload (`register.ts`); every Node API Dockerfile CMD uses `node --import`; kavach-analytics uses Python OTel. Package suites pass. `_otel_probe.mjs` runs under the real preload against Jaeger and finds: the exports; inbound traceparent continued with a SERVER span (service.name, correlation_id); X-Correlation-Id echoed; tracedFetch sends traceparent and X-Request-Id as a CLIENT span; trace_id and span_id in logs. With no exporter there is no network and requests still work. The P6 kit passes CF-TOKEN and CF-TRACE against the real read-side-api image. In the conformance baseline every in-repo row has CF-TRACE=pass. |
| P7-02 | Trace context through events | `checks/p7-02.sh` | Each producer has an add-only `trace_context jsonb` migration. `_event_trace_probe.mjs` uses the real api-core, Postgres, Kafka and Jaeger. It checks: the stored context, and NULL outside a span; the relay PRODUCER span and the Kafka headers; the consumer CONSUMER span under it; a NULL row starts a fresh root; chained events stay in one trace; the DLQ keeps the headers; Pub/Sub push attributes are continued. Suites pass. |
| P7-03 | Edge and shell | `checks/p7-03.sh` | The real platform-web image runs on the P6 echo stub with Jaeger as the gRPC sink. A valid traceparent is continued with the edge span as parent; an invalid one is replaced; a missing one is created; the D-P2-2 ids are unchanged; the request without a token still gets 401. In bare mode traceparent passes through. `newTraceparent()` produces the right format. The UIs build. |
| P7-04 | Collector, Jaeger and the one-URL stack | `checks/p7-04.sh` | The local and cloud collector configs pass `otelcol validate`. The stack has the collector and Jaeger; the up script prints JAEGER_URL and OTLP_HTTP_URL. `_stack_trace_probe.mjs` sees one trace: edge → dopams-api SERVER, correlation_id = X-Request-Id. Every producer database's event_outbox has trace_context after the real migration runners. |
| P7-05 | Internal caller auth | `checks/p7-05.sh` | `_guard_probe.mjs guard`: 11 cases on the real api-core guard (off, on, missing, invalid, wrong email, fail-closed config; X-Serverless-Authorization, not Authorization). `callers`: callers.json covers every registered edge. Receivers and kavach are wired, with suites passing. |
| P7-06 | Manifests | `checks/p7-06.sh` | `_manifests_check.mjs` covers all 15 deployables: base, cloudrun and onprem renders through `scripts/render-manifests.mjs`; ingress, egress, OTEL and INTERNAL_CALLER env; secrets by reference only; no run.googleapis.com in onprem; Kafka on onprem; the mesh (STRICT, default-deny with exactly the allowed namespaces, AuthorizationPolicy). The cloudrun render equals the operator's live snapshot except the reasoned entries of `intended-diff.yaml`, and none of those entries is stale. kubeconform passes. No snapshot is committed. |
| P7-07 | On-prem proof on kind | `checks/p7-07.sh` | `deploy/kind/up.sh` (versions pinned, safe to run twice) brings the four services up Ready under Knative + Istio STRICT. A non-mesh pod in `policing` cannot reach dopams-api, and an injected pod can. A meshed pod in a foreign namespace is blocked by the NetworkPolicy. Sign-in works through the kind edge. `down.sh` deletes the cluster. |
| P7-08 | Per-service CI/CD | `checks/p7-08.sh` | `_workflows_check.mjs` covers: reusable CI (npm ci, typecheck, tests, image, Trivy); CD stage (WIF, render, `services replace` in asia-southeast1, sha tag, /health probe); promote (environment `production`, update-traffic); one svc-*.yml per deployable with paths that cover its sources, manifests, workflow and imported packages; the decoy deploy workflow is gone. The generator `--check` and its tests pass. actionlint is clean. The CI steps and images for platform-api and dopams-api pass locally. |
| P7-09 | Exit | `checks/p7-09.sh` | The runbook, exit report and ADR row 7 are complete. `_trace_journey.mjs` runs on the one-URL stack AND on kind. The officer signs in at the edge and creates a DOPAMS subject with the oracle's own shell span S. entity-registry resolves the subject. Jaeger has ONE trace: platform-shell → platform-web (parent S) → dopams-api SERVER → outbox insert → PRODUCER entity.observed.v1 → entity-registry-api CONSUMER (kafka), with correlation_id = the edge X-Request-Id. The P2/P3 and P5 journeys pass. p7-01..08 are re-run, with one retry each, printed. |

**Check-authoring gap:** none. Every phase is `gate: auto` with a real oracle. The limits are listed below.

## Validation done at planning time (2026-12-13/14)

- **Syntax.** `bash -n` passes on every shell file, and `node --check` on every .mjs file.
- **Guard probe.** All 11 cases passed against a scratch reference guard, kept outside the repo. A negative control
  that reads `Authorization` instead of `X-Serverless-Authorization` went RED on the 2 cases that should catch it.
  The callers mode passed on a sample callers.json.
- **Baseline and catalogue.** `check-platform-conformance.mjs --check` is green on main. No CF-TRACE amendment is
  needed: its detectors already recognise `@opentelemetry/` and `traceparent`.
- **Checkers against today's repo.** `_workflows_check.mjs` and `_manifests_check.mjs` run to completion and go RED
  (the artefacts don't exist yet), as expected.
- **Journey.** `_trace_journey.mjs` makes the same sign-in, subject and by-source calls as the green P5 journey.
- **Not yet run end to end:** the Jaeger-, Kafka- and kind-backed probes, because the Docker disk is nearly full (see
  below). The first `--execute` of P7-01 is also their first live run. If an oracle defect appears, fix it with an
  operator amendment.

## Limits (honest)

- **mTLS on kind.** The kind proof covers STRICT mTLS and NetworkPolicy. It does not cover per-caller
  AuthorizationPolicy, because Knative's activator and gateway hide the caller's identity (D-P7-7).
- **Cloud.** No phase exercises Cloud Run, Cloud Trace, Pub/Sub, WIF or the GitHub `production` environment. Cloud
  behaviour is proven by the runbook steps, under approval. In the cloud, the guard is only as good as the
  INTERNAL_CALLER_EMAILS values the operator sets.
- **CI/CD.** The workflows are checked statically (actionlint plus structure), and their CI steps are run locally for
  two services. GitHub itself is not exercised before the first PR.
- **Snapshot drift.** The drift check compares the fields in contract §6, not the whole spec.

## Operator prerequisites before `--execute`

1. **Docker disk.** It was 98% full on 2026-12-13 (1 GB free). P7-04, P7-07 and P7-09 need at least 30 GB free.
   Run `docker system prune` or grow the disk image. Check with
   `bash docs/spec/pipeline-adr006-p7/checks/tools.sh disk`.
2. **Snapshots for P7-06.** These are read-only. Run
   `bash scripts/adr006-p7/export-cloudrun-snapshots.sh` (needs gcloud auth for project policing-apps). The output goes
   to `~/.cache/adr006-p7/snapshots`, and the script scrubs secret-like values. Never commit it: the repository is
   public.
3. **Base tag and branch.** Commit this directory. Then `git tag adr006-p7-base` and `git switch -c adr006-p7-run`
   (the driver refuses `main`).

## Usage

```bash
./docs/spec/pipeline-adr006-p7/run.sh             # dry run: show the plan
./docs/spec/pipeline-adr006-p7/run.sh --status
CLAUDE_FLAGS="--permission-mode acceptEdits --settings docs/spec/pipeline-adr006-p7/agent-settings.json" \
  ./docs/spec/pipeline-adr006-p7/run.sh --execute  # on adr006-p7-run only
```

Each phase logs a `git reset --hard <rev>` rollback line. If a phase is RED the run stops. Fix the cause or the
blocker, then run again; phases already done are skipped.
