# ADR-006 Phase 7 blockers

## B-P7-01-1 (2026-12-14): P7-01 oracle RED only on pre-existing suite failures outside the phase's files

**Phase:** P7-01. **Oracle:** `bash docs/spec/pipeline-adr006-p7/checks/p7-01.sh` exits 1.

### What is green (the P7-01 deliverable)

From the oracle run of 2026-12-14:

- Static wiring: `register.ts`, the api-core `@opentelemetry/*` deps and exports, the `trace_id` log fields, the
  X-Correlation-Id handling, test coverage, all 8 `Dockerfile.*-api` CMDs (`--import …/telemetry/register.js`), and
  kavach-analytics (`opentelemetry-instrumentation-fastapi`, `FastAPIInstrumentor`, the X-Correlation-Id echo).
- api-core build, typecheck and full suite. The baseline is current, with CF-TRACE pass for all 9 in-repo services.
- These API suites pass: platform-api, case-fir-api, entity-registry-api, read-side-api.
- `telemetry probe (export): 12 ok` and `telemetry probe (no exporter): runs, nothing breaks`.
- The read-side-api image under the kit: `CF-TOKEN, CF-TRACE: 16 ok, 0 FAIL`. The image without an exporter answers
  /health and echoes X-Correlation-Id.

### RED 1: apps/kavach-api, 6 tests (pre-existing, caused by 1ddc2e4)

Failing tests:

- `trust-proxy.test.ts`: "two real clients via the proxy have separate buckets…".
- `shared-auth-state.test.ts`: "the global limiter (one bucket per IP across routes)…".
- `recommendations.test.ts`: 4 tests, each hit by HTTP 429 (`expected [429,'ERROR'] to deeply equal [400,'VALIDATION_ERROR']`).

Cause: commit 1ddc2e4 (2026-12-12, "fix(api-core): rate limits per verified user") changed `rateLimitKey` in
`packages/api-core/src/app-builder.ts` to `user:<id>` for authenticated requests. These tests send every request with
one user's cookie and still expect per-IP buckets, or more than RATE_LIMIT_MAX requests per minute from one user.

Evidence that P7-01 did not cause them: api-core was rebuilt from HEAD's sources (the P7-01 api-core changes removed),
and the three kavach client files P7-01 touched were restored from HEAD. `vitest run trust-proxy shared-auth-state
recommendations` then gives the same 6 failures, with the same names, as on the P7-01 tree.

Fixing them means choosing between the per-user limiter (1ddc2e4) and the per-IP expectations (AM-P12-TRUSTPROXY,
PPB-002). Both options sit outside P7-01's files: rewriting kavach tests (G-P7-004 risk), or changing api-core
rate-limit behaviour (G-P7-006).

### RED 2: dopams-api / forensic-api / social-media-api migrate + `legacy-gate` tests (oracle assumption vs code)

The output reads `[MIGRATE] FAILED grants.sql (always-apply): domain runtime section applied to unexpected database
suite_dopams`, and the same for `suite_forensic` and `suite_social_media`. The follow-on failure is `role
"dopams_runtime" does not exist` (and `forensic_runtime`, `sm_runtime`) in `legacy-gate.test.ts`.

Cause: `apps/{dopams,forensic,social-media}-api/migrations-grants/grants.sql:33-36` maps `current_database()` to a
role prefix only for the database names `dopams`, `forensic` and `social_media`, and raises otherwise.
`checks/_lib.sh` `api_green` creates `suite_${a//-/_}` (e.g. `suite_dopams`). P7-01 touched no migration or grants
file.

Fixing it needs either an oracle amendment (operator: database names the grants accept, or a role-prefix override) or
a change to the existing grants files. Both are outside this session's remit.

### Operator decisions needed

1. kavach rate-limit tests vs the 1ddc2e4 per-user limiter: which behaviour is intended?
2. The `api_green` database names vs `grants.sql`: amend the oracle or the grants?

Then re-run `p7-01.sh`.

### Also noted

The kavach-analytics `requirements.lock` entries for the OTel closure (`opentelemetry-*` 1.46.1 / 0.67b1, `protobuf`
7.37.0, `requests` 2.34.2, `urllib3` 2.8.0, `charset-normalizer` 3.5.3, `wrapt` 2.5.2, `asgiref` 3.13.0,
`googleapis-common-protos` 1.76.0) were resolved from the PyPI JSON API, with every file hash, because `uv` and the
`.venv-analytics` Python were not approved in this session.

Neither the lock nor `services/analytics/tests/test_telemetry.py` has been run through uv or pytest. Run
`uv pip compile …` (pyproject header) and `pytest -q` in services/analytics to confirm. All the new packages carry
licences on the TG-LICENCE allow-list (Apache-2.0, MIT, BSD).

### Resolution (operator, 2026-12-14)

1. **Kavach rate-limit tests.** The per-user limiter of 1ddc2e4 is the intended behaviour. Commit 30bed3c brings the
   kavach tests in line with it:
   - `RATE_LIMIT_MUTATION_MAX` (default 30) is added; the FR-011 fixture stubs it, as it already stubs `RATE_LIMIT_MAX`.
   - trust-proxy now asserts `request.ip`.
   - shared-auth-state asserts the per-user global bucket and the separate mutation bucket.
2. **Database names.** This was an oracle defect. The oracle amendment gives `api_green` the real database names
   (`dopams`, `forensic`, `social_media`, …), the only names the grants accept. The kit's read-side database becomes
   `kit_read_side`.

The work of P7-01 (9310db6) is unchanged. p7-01.sh is re-run by the operator.

## B-P7-04-1 (2026-12-14): the pinned collector image does not start on this Docker engine

**Phase:** P7-04. **Oracle:** `bash docs/spec/pipeline-adr006-p7/checks/p7-04.sh`. Not run to the end, because it
needs the same image for "collector config validates" and for the `otel-collector` stack service.

### Evidence

`bash docs/spec/pipeline-adr006-p7/checks/tools.sh otelcol config.local.yaml` (twice, 2026-12-14). The first run
pulled `otel/opentelemetry-collector-contrib:0.116.0` (digest
`sha256:70217a89d27c678ead44f196d80aa8c2717cb68d0301dbdc40331dbec0a3e605`). Both runs printed

    exec /otelcol-contrib: no such file or directory

and exited 255 before reading any config. A third run of config.local.yaml and a run of
`tools.sh otelcol config.cloud.yaml` printed the same line. The host is `arm64` (`uname -m`). The Docker disk had 31 GB free
(`tools.sh disk`). The image's own entrypoint binary is missing or unusable in the container. Likely causes are an
incomplete or corrupted layer in the local image store, or a platform mismatch. This session cannot inspect, remove
or re-pull an image: G-P7-003 forbids running docker directly, and `docker image inspect` was denied.

### Work in the working tree (not committed; P7-04 is not done)

- `deploy/otel-collector/config.local.yaml`: OTLP gRPC 4317 + HTTP 4318 receivers, `memory_limiter` + `batch`, and
  the `otlp` exporter to `${env:JAEGER_OTLP_ENDPOINT}`.
- `deploy/otel-collector/config.cloud.yaml`: the same receivers, with the `googlecloud` exporter (project
  `${env:GOOGLE_CLOUD_PROJECT}`).
- `deploy/docker-compose/one-url.yml`: services `jaeger` (`jaegertracing/all-in-one:1.62.0`, query on 127.0.0.1:
  `ONE_URL_JAEGER_PORT`) and `otel-collector` (pinned image, `config.local.yaml`, 4318 on 127.0.0.1:
  `ONE_URL_OTLP_HTTP_PORT`). The 8 Node APIs get `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318` and their
  `OTEL_SERVICE_NAME`, and `platform-web` gets `EDGE_OTLP_GRPC_ENDPOINT=otel-collector:4317`. The oracle's
  compose-wiring script passes on its own: "ok 8 APIs".
- `deploy/docker-compose/one-url-up.sh`: picks both ports per run and waits for Jaeger `/api/services` and the
  collector's `/v1/traces`. It prints `JAEGER_URL=` and `OTLP_HTTP_URL=` before `KAFKA_BROKERS=`, so `EDGE_URL` stays
  the last line.

### Operator action needed

Make the pinned image runnable on this engine (for example `docker rmi otel/opentelemetry-collector-contrib:0.116.0`
and pull it again, or check Docker Desktop's image store and platform settings). Confirm with
`bash docs/spec/pipeline-adr006-p7/checks/tools.sh otelcol config.local.yaml`, then resume P7-04. The stack loop and
the trace probe have not run yet.

### Resolution (operator, 2026-12-14)

Root cause: the upstream `otel/opentelemetry-collector-contrib:0.116.0` linux/arm64 image ships a dynamically linked
`/otelcol-contrib` (interpreter `/lib/ld-linux-aarch64.so.1`) in a scratch image with no loader, so exec fails with
ENOENT. A re-pull gave the same digest and the same error. 0.117.0 and 0.118.0 both run on this engine. The pin moves to
`0.117.0` in the oracle (oracle amendment) and in the P7-04 working-tree files. `tools.sh otelcol` passes for
config.local.yaml and config.cloud.yaml. The P7-04 oracle run's second failure (Docker Hub DNS lookup for
`nginx:1.27-alpine`) was transient; the registry now resolves.

## B-P7-04-2 (2026-12-14): Docker disk below the oracle's 30 GB floor

**Phase:** P7-04. **Oracle:** `bash docs/spec/pipeline-adr006-p7/checks/p7-04.sh`. This is an operator prerequisite
(_rules.md: "an operator prerequisite is missing (… Docker disk)"). The session cannot free space itself: G-P7-003
forbids running docker directly, so it cannot run `docker system prune`.

### Evidence

- `bash docs/spec/pipeline-adr006-p7/checks/tools.sh otelcol config.local.yaml` and `… config.cloud.yaml`: both exit 0
  on `otel/opentelemetry-collector-contrib:0.117.0`. The Configs loop is done.
- `tools.sh disk` before the first oracle run printed `ok   docker disk: 30 GB free`.
- Oracle run 1 passed every check up to and including `docker disk: 30 GB free (need 30)`, so it reached the stack
  step. It then printed `RED  one-url-up.sh failed`. The cause was an npm registry network error during the image
  build, at `Dockerfile.social-media-ui:17` (`RUN npm ci …`, "npm error network … behind a proxy or have bad network
  settings"). No P7-04 file is involved in that build step.
- Oracle run 2 passed all the static checks again, including "one-url.yml wiring: collector + jaeger present; 8 APIs
  export; edge exports", "up script prints JAEGER_URL and OTLP_HTTP_URL" and both config validations. It then printed
  `RED  docker disk: 29 GB free, need 30 GB (operator: docker system prune / grow the VM disk)` and stopped before
  the stack step. Run 1's partial image builds used up the margin.

### Work in the working tree (not committed; P7-04 is not done)

The files are unchanged from B-P7-04-1, apart from its 0.117.0 pin:
- `deploy/otel-collector/config.{local,cloud}.yaml`;
- the `jaeger` and `otel-collector` services and the OTEL env in `deploy/docker-compose/one-url.yml`;
- the per-run loopback ports, the readiness waits and the `JAEGER_URL=` / `OTLP_HTTP_URL=` lines in `one-url-up.sh`.

The stack, the trace probe and the `trace_context` database checks have not run yet.

### Operator action needed

1. Free Docker VM disk to at least 30 GB, with some headroom: each full stack build uses several GB. For example, run
   `docker system prune` / `docker builder prune`, or grow the Docker Desktop disk.
2. Confirm with `bash docs/spec/pipeline-adr006-p7/checks/tools.sh disk`.
3. Resume P7-04.

The run 1 npm network error was most likely transient. If it recurs, check the host's network or proxy settings for
Docker builds.

## B-P7-07-1 (2026-12-14): Docker disk below the oracle's 30 GB floor

**Phase:** P7-07. **Oracle:** `bash docs/spec/pipeline-adr006-p7/checks/p7-07.sh`. This is an operator prerequisite
(_rules.md: "an operator prerequisite is missing (… Docker disk)"; R-P7-6). The session cannot free space itself:
G-P7-003 forbids running docker directly, so it cannot run `docker system prune`.

### Evidence

- `tools.sh disk` at session start: `docker disk: 14 GB free`. With the kind cluster up: 8 GB. After `deploy/kind/down.sh`:
  13 GB.
- Oracle run (2026-12-14), after the cluster was torn down: every check passes up to the disk floor. That covers the
  oracle, frozen and secret guards; up.sh/down.sh present; "up.sh creates kind cluster adr006-p7"; "installs istio /
  knative / kafka / postgres / jaeger"; "component versions pinned"; "docker available". It then prints
  `RED  docker disk: 13 GB free, need 30 GB` and stops before `deploy/kind/up.sh`.
- `bash docs/spec/pipeline-adr006-p7/checks/p7-06.sh` with the overlay fixes below: GREEN (159 manifest checks ok;
  kubeconform 35/35 valid).

### What the session proved by hand on the cluster (within the 14 GB)

`bash deploy/kind/up.sh` was run three times; the third run exited 0. A fourth run on the existing cluster also exited
0, so the script is safe to run twice. Each successful run printed KIND_JAEGER_URL, KIND_OTLP_HTTP_URL, and then
KIND_EDGE_URL last. The four ksvcs were Ready, and the edge answered /api/v1/platform/health with 200. Then, with the
oracle's own probe commands:

- a non-mesh pod in `policing` reaching the dopams-api pod IP got `000`;
- an injected pod got `200`;
- an injected pod in a new namespace `p7-foreign` got `000`;
- the officer was seeded with the one-url-seed-user.cjs pipeline of up.sh. Sign-in through KIND_EDGE_URL then gave
  200, and tokens for dopams and entity-registry gave 200;
- POST /api/dopams/v1/subjects gave 201. entity-registry then resolved `dopams subject:<id>` from
  `entity.observed.v1` on the cluster Kafka;
- Jaeger listed platform-api, dopams-api, entity-registry-api and platform-web.

`bash deploy/kind/down.sh` deleted the cluster.

The runs with an officer used a throwaway password, because env-prefixed runs of up.sh were refused by the session's
permissions. Those runs fed the same seed script through `kubectl exec`. up.sh therefore also runs without
ONE_URL_PASSWORD/ONE_URL_OTP and then seeds no officer. The oracle always sets them.

### Work in the working tree (not committed; P7-07 is not done)

- `deploy/kind/`: up.sh and down.sh, istio.yaml (istioctl 1.24.3), `infra/{data,observability,edge,direct-mesh}.yaml`
  and `apps/<service>/kustomization.yaml`. The apps directories hold the onprem overlay plus the kind-only settings:
  image, small requests, NODE_ENV=development, the OTP Secret. Knative is knative-v1.17.0, with sha256-pinned release
  files.
- Onprem overlay fixes, found on kind:
  - KAFKA_BROKERS now points at `kafka.policing-data.svc` (contract section 7), in all 8 overlays;
  - `autoscaling.knative.dev/min-scale: "1"` on the 8 Node APIs, because their outbox relays and consumers run
    in-process;
  - entity-registry-api drops the base command/args. Without that, the image's migrate step and OTel preload never
    ran.

### Operator action needed

1. Free Docker VM disk to at least 30 GB, with headroom: the cluster itself used about 6 GB. For example, run
   `docker system prune` / `docker builder prune`, or grow the Docker Desktop disk.
2. Confirm with `bash docs/spec/pipeline-adr006-p7/checks/tools.sh disk`.
3. Re-run p7-07.sh, then commit the P7-07 files.

### Noted for the operator (outside P7-07)

The cloudrun overlay of entity-registry-api keeps the base `command: node …/index.js`. That bypasses the image's
`--import …/telemetry/register.js` preload, so on Cloud Run entity-registry-api would emit no spans. It mirrors the
live snapshot, so changing it belongs to an intended-diff decision.

## B-P7-08-1 (2026-12-14): the oracle's actionlint invocation is invalid, so p7-08.sh cannot go GREEN

The oracle cannot go GREEN without editing it. `actionlint_repo` (docs/spec/pipeline-adr006-p7/checks/_lib.sh:160)
runs the pinned `rhysd/actionlint:1.7.4` with `-color=never`. In 1.7.4 `-color` is a boolean flag (`-no-color` disables
colour), so actionlint exits 2 before it reads any workflow. The same call backs `tools.sh actionlint` and the P7-09
aggregate. Editing checks/ is operator-only (oracle.sha256), and the session may not run docker directly, so the
workflows could not be linted another way. No host actionlint or shellcheck exists (`which actionlint shellcheck`: not found).

### Evidence

`bash docs/spec/pipeline-adr006-p7/checks/p7-08.sh` (2026-12-14), every line except actionlint is ok:
- guards ok (oracle sha, catalogue, migrations, secret/WIF guard); generator file present; generator tests ok (9/9);
  `generator --check` ok; `workflows check: 135 ok`;
- package builds ok; platform-api typecheck + tests ok (green on the oracle's one retry, flaky first run);
  dopams migrate, seed, typecheck, tests ok;
- `RED actionlint`: `invalid boolean value "never" for -color: parse error` followed by the usage text;
- image builds ok: Dockerfile.platform-api, Dockerfile.dopams-api.
- `== RED — P7-08 not complete ==`

### Work in the working tree (not committed; P7-08 is not done)

- `.github/workflows/_service-ci.yml`, `_service-cd.yml` (reusable CI/CD, WIF only, asia-southeast1, promote behind
  `environment: production`), `svc-<deployable>.yml` x15 (generated);
- `scripts/gen-service-workflows.mjs` (+ `--check`) and `scripts/__tests__/gen-service-workflows.test.mjs`;
- `.github/workflows/deploy-cloudrun.yml` deleted (staged `git rm`); `ci.yml`: policing-api-tests and the platform-web
  build/test steps moved to the per-service workflows (their migrate-twice/seed-twice/DB-ready checks are kept in
  `_service-ci.yml`).
- The `.claude/skills/policing-deploy/SKILL.md` §3 edit was refused by the session (operator edit): replace the
  deploy-cloudrun.yml decoy line with "deleted in P7-08; per-service svc-*.yml workflows stage a no-traffic tagged
  revision and promote behind the production environment".
- Not verified locally: the stage step's kustomize traffic patch (a `kubectl kustomize` dry run was refused by the
  session's permissions). The workflows have never been linted, because actionlint never ran.

### Operator action needed

1. Oracle amendment (operator commit `adr006-p7 oracle amendment (operator): …`): in `_lib.sh:160` replace
   `-color=never` with `-no-color` (or drop the flag), and refresh `oracle.sha256`.
2. Re-run `bash docs/spec/pipeline-adr006-p7/checks/p7-08.sh`. If actionlint then reports findings in the new
   workflows, resume the P7-08 session to fix them, then commit the P7-08 files.

### Resolution (operator, 2026-12-14)

Oracle defect, confirmed: `rhysd/actionlint:1.7.4` takes `-no-color`, not `-color=never`. Oracle amendment: `actionlint_repo`
now passes `-no-color`. The policing-deploy SKILL.md §3 line is an operator edit; it is made separately.

## B-P7-08-2 (2026-12-14): the oracle amendment commit 0cd96a0 also deletes a workflow, so oracle_guard is RED

After the amendment, actionlint is clean: `bash docs/spec/pipeline-adr006-p7/checks/tools.sh actionlint` exits 0 with
no findings. `p7-08.sh` has exactly one RED:
`RED  oracle.sha256 modified outside an operator amendment: 0cd96a036235dbc72f23e7b7ac121b0281dfcfb2`.

Cause: `oracle_guard` (_lib.sh) accepts a commit that changes oracle.sha256 only when it touches nothing outside
docs/spec/. `git show --stat 0cd96a0` lists `.github/workflows/deploy-cloudrun.yml | 91 -----`. The P7-08 session had
left that deletion staged (`git rm`, see B-P7-08-1), and the amendment commit picked it up. A later commit cannot fix
this; only a history rewrite of 0cd96a0 can. That is an operator commit, so the session does not rewrite it.

### Operator action needed

1. Split 0cd96a0 (branch adr006-p7-run, not pushed) so it touches only docs/spec/. One way: an interactive rebase that
   stops at 0cd96a0; there, `git restore --source=HEAD~1 --staged --worktree .github/workflows/deploy-cloudrun.yml`,
   then `git commit --amend --no-edit` and `git rebase --continue`.
2. Delete `.github/workflows/deploy-cloudrun.yml` again in the working tree, unstaged, for the P7-08 commit.
3. Re-run p7-08.sh. Every other line was ok in the run that showed this RED, including actionlint.

## B-P7-09-1 (2026-12-14): Docker disk 12 GB after run 1; P7-09 needs 30 GB and its own aggregate needs 15–30 GB

Run 1 of `bash docs/spec/pipeline-adr006-p7/checks/p7-09.sh` started with `ok docker disk: 40 GB free (need 30)`. It
built the one-URL stack and the kind images. Afterwards `bash docs/spec/pipeline-adr006-p7/checks/tools.sh disk`
prints `docker disk: 12 GB free`. Neither down script removes images. So the run's own aggregate went RED on the disk
floor:
`RED aggregate: p7-04 RED — docker disk: 12 GB free, need 30 GB`, the same for p7-07, and p7-01 `13 GB free, need 15 GB`.
p7-01, p7-02, p7-05 and p7-08 also went RED on full unit suites (api-core, kavach-api, dopams-api) during that
low-disk aggregate. Standalone after the run, `bash docs/spec/pipeline-adr006-p7/checks/p7-02.sh` is
`== GREEN — P7-02 exit-criteria met ==`, including the api-core full suite, and
`npm --workspace packages/api-core run test` gives 519 passed, 0 failed.

What run 1 proved (evidence in `docs/spec/adr006-p7/exit-report.md` section 2):
- **one-URL journey:** every chain line ok. The one RED was `correlation_id` missing on the kafkajs CONSUMER span. It
  is fixed in `packages/api-core/src/telemetry/sdk.ts` (`kafkaCorrelationHook`, kafkajs producerHook / consumerHook),
  with the test `packages/api-core/src/__tests__/telemetry-kafka-hook.test.ts`.
- **kind journey:** every line ok, including the correlation_id line. Its images were built after the fix.
- P2/P3 and P5 journeys still green; aggregate p7-03 and p7-06 GREEN.

Docs: `deploy-runbook.md`, `exit-report.md` and the ADR row 7 note are written and match every keyword the oracle checks.
The fix, the test and the docs are left **uncommitted** in the working tree for the P7-09 commit once the oracle is
GREEN.

### Operator action needed

1. Free Docker VM disk to at least **60 GB free**, preferably by growing the VM disk (Docker Desktop → Settings →
   Resources → Disk). Keep the images from run 1: the next run reuses their layers, so it needs far less new space.
   A full `docker system prune -a` resets that, and one run uses about 28 GB (40 → 12). The aggregate's p7-04 and
   p7-07 then need 30 GB free after both journeys. Starting with only 30–40 GB free fails again in the same way.
2. Re-run `bash docs/spec/pipeline-adr006-p7/checks/p7-09.sh`. If it is GREEN, commit the working-tree files as
   `adr006-p7: P7-09 Exit`.

### Resolution (operator, 2026-12-14)

Disk: the Colima VM disk was grown from 60 to 120 GB (68 GB free); the user approved the restart. The re-run of p7-09.sh
then passed both journeys, but the aggregate's p7-01/02/05/08 were RED on full unit suites. Root cause (oracle defect):
`stack_up` exports `KAFKA_BROKERS`, `JAEGER_URL`, `OTLP_HTTP_URL` and `EDGE_URL`, and they outlive `stack_down`. The
aggregate's child oracles inherit the dead one-URL addresses. `api_green` then skips `kafka_up`, so the real-broker
tests (for example api-core `events-brokers.test.ts`) fail. This reproduces standalone: api-core with
`KAFKA_BROKERS=127.0.0.1:1` gives 4 failed, and without it 519 passed. Oracle amendment: `stack_down` unsets those
four variables.

Second oracle defect (operator, 2026-12-14): with the aggregate fixed, the one-URL journey still went RED in 2 of 3 runs.
dopams-api SERVER, outbox-insert and PRODUCER spans were missing. Reproduced with `stack_up`: only the first journey after
stack start fails. Jaeger queried afterwards holds the full 67-span trace with dopams-api, so no span was lost.
`_trace_journey.mjs` stopped polling once the entity-registry CONSUMER span appeared, and right after startup
dopams-api's batch export lands later. Oracle amendment: the wait condition also requires the dopams-api SERVER span
and the PRODUCER span (same 120 s cap). Validated: first-after-startup journey GREEN, 3 of 3.
