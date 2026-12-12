# Platform conformance kit — binding contract (ADR-006 D-P6-1, pinned by oracle.sha256)

This file is the exact contract the P6 oracles test. The kit (`tools/platform-conformance-kit/`, P6-01) implements it; the
external repositories describe themselves to it with a manifest (`platform-conformance.yaml`, P6-03 onward). Where the
plan's D-P6-1 prose and this file differ in detail, this file wins (it is the oracle).

## 1. Package and command line

- `tools/platform-conformance-kit/` is a standalone Node 22 ESM package: `package.json` (`"private": true`,
  `"type": "module"`, a `test` script), `package-lock.json`, `VERSION` (semver, one line), `run.mjs`, `lib/**`,
  `schemas/**`, `test/**`. It is NOT an npm workspace of the monorepo and imports nothing from it. Runtime dependencies
  come only from its own lockfile (`npm ci` run inside the kit directory); allowed: `yaml`, `pg`, `ajv`, `ajv-formats` and Node built-ins.
- `node <kit>/run.mjs --manifest <path> [--only CF-A,CF-B,...]`
- `schemas/` holds byte-identical copies of the catalogue's `schemas/platform.event-envelope.v1.json` and every
  `schemas/topics/*.json`, plus `schemas/database-env.json` = `{ "owners": <conformance.json database_env_owners>,
  "external": <conformance.json database_env_external> }` (2-space JSON). `schemas/SOURCES.sha256` lists
  `<sha256>  <catalogue-relative path>` for each copied schema and for `conformance.json`.
- Environment read by the kit itself:
  - `PUBSUB_EMULATOR_HOST` (`host:port`, required unless `--only` excludes CF-EVENT-ENVELOPE and CF-AUDIT),
    `PUBSUB_PROJECT_ID` (default `platform-conformance`);
  - `KIT_BIND` (listen address of the kit's JWKS and OTLP servers, default `127.0.0.1`; CI on Linux sets `0.0.0.0`).
- Output, stdout: one line per case, exactly `ok CF-<ID> <case>` or `FAIL CF-<ID> <case>: <reason>`; every other line
  starts with `#`. The last line is `# summary: <n> ok, <m> FAIL`. Exit code = min(m, 100). A manifest error or a service
  that never becomes ready prints `# error: <reason>` and exits 101, with no `ok`/`FAIL` lines.
- `--only` limits which CF ids are printed and counted. The lifecycle (section 3) always runs in full.
- Every HTTP request the kit makes times out after 10 s; a timeout counts as that case's failure (or, while polling, as
  one unsuccessful poll).
- Never print a token, key, password or database URL. Reasons name the case and the observed status or field.

## 2. Manifest `platform-conformance.yaml` (kit_manifest: 1)

```yaml
kit_manifest: 1
service: iqw                       # services.json id; the expected envelope producer
audience: iqw                      # token aud
tenant: ap
kit_host: kit                      # how the SERVICE reaches the kit's servers and the emulator (see below)
base_url: http://127.0.0.1:${KIT_SERVICE_PORT}
api_prefixes: ["", "/api", "/api/v1"]      # optional; credential probes are tried under each
setup:    { command: "..." }       # optional; runs first (start the database, migrate, ...)
start:
  command: "docker run -d --rm --name iqw-${KIT_RUN_ID} --add-host=kit:host-gateway -p 127.0.0.1:${KIT_SERVICE_PORT}:8080 -e DATABASE_URL -e PLATFORM_TOKEN_JWKS_URL ... ${SERVICE_IMAGE}"
  stop_command: "docker rm -f iqw-${KIT_RUN_ID}"   # optional; default: kill the start process group
  env: { DATABASE_URL: "postgres://...@kit:${KIT_DB_PORT}/iqw", NODE_ENV: test }
  timeout_seconds: 180
seed:     { command: "..." }       # optional; runs once /ready is 200
teardown: { command: "..." }       # optional; always runs last
database:
  url_env: DATABASE_URL            # the env name the service reads its own database URL from
  url: "postgres://...@127.0.0.1:${KIT_DB_PORT}/iqw"   # how the KIT reaches the same database (introspection)
  stop_command: "docker stop -t 1 iqw-db-${KIT_RUN_ID}"
  start_command: "docker start iqw-db-${KIT_RUN_ID}"
token: { roles: [SHO], nodes: [ap.d01.s011] }  # default principal (CF-TOKEN, CF-TRACE, credential probes)
admin_roles: [Admin]               # optional; principal for the users-with-password probe (default token.roles)
probe: { method: GET, path: /api/v1/cases }    # optional; default scope.request
scope:
  request: { method: GET, path: /api/v1/cases }
  ids: "items[].id"                # path to the record ids in the JSON response
  node_field: "items[].node_path"  # optional; path to each record's node (used by the P6-09 journey)
  cases:                           # names station, district, state, other are required
    - { name: station,  roles: [SHO], nodes: [ap.d01.s011], expect_ids: ["..."] }
    - { name: district, roles: [SP],  nodes: [ap.d01],      expect_ids: ["..."] }
    - { name: state,    roles: [DGP], nodes: [ap],          expect_ids: ["..."] }
    - { name: other,    roles: [SP],  nodes: [ap.d09],      expect_ids: [] }
audit:
  action: { method: POST, path: /api/v1/..., body: {...}, roles: [...], nodes: [...] }   # must answer 2xx
  denied: { method: POST, path: /api/v1/..., body: {...}, roles: [...], nodes: [...] }   # must answer 403 or 404
events:
  topics: [audit.event.v1]
  wait_seconds: 30                 # optional, max 60
static_scan:
  root: .                          # relative to the manifest file; default the manifest's directory
  exclude: [docs/**]               # optional extra globs
```

- Container services reach the kit through `--add-host=kit:host-gateway` and `kit_host: kit`: the platform verifier
  (authz `isAllowedJwksUrl`) accepts a plain-http JWKS URL only outside production and only on a single-label host, and
  the external services follow the same rule, so the service under test runs in its test/development mode.
- Substitution: every string value may contain `${NAME}`, replaced from the kit's own environment plus the kit
  variables below. An unknown name is a manifest error. `$${` is a literal `${`.
- Kit variables: `KIT_RUN_ID` (8 hex), `KIT_SERVICE_PORT`, `KIT_DB_PORT` (free TCP ports chosen by the kit),
  `KIT_JWKS_URL`, `KIT_OTLP_ENDPOINT`, `KIT_PUBSUB_HOST` (all three as the service sees them, i.e. on `kit_host`).
- Commands run with `bash -c` in the manifest's directory, with the kit's environment plus the kit variables plus the
  injected service environment (section 3). A command that exits non-zero (except `start.command`, see 3) is a
  `# error` (exit 101), except `teardown`, which is only reported.
- Path expressions (`ids`, `node_field`): dot-separated keys; `[]` maps over an array; a leading `[]` means the
  response itself is an array (`[].id`). Ids compare as strings, as sets.

## 3. Lifecycle

1. Load and validate the manifest; generate an Ed25519 key pair (kid random) and a second, unlisted key pair; start the
   JWKS server (`GET /jwks.json` → `{keys:[{kty,crv,x,kid,alg:"EdDSA",use:"sig"}]}`) and the OTLP receiver on `KIT_BIND`.
2. When event checks are selected: create each manifest topic on the emulator if absent, and one fresh subscription per
   topic (`kit-<run id>-<n>`); pull from them for the rest of the run.
3. `setup.command`.
4. `start.command` is spawned detached in its own process group with the injected service environment:
   `PLATFORM_TOKEN_JWKS_URL=KIT_JWKS_URL`, `PLATFORM_TOKEN_ISSUER=platform-api`, `PLATFORM_TOKEN_AUDIENCE=<audience>`,
   `PUBSUB_EMULATOR_HOST=KIT_PUBSUB_HOST`, `PUBSUB_PROJECT_ID`, `EVENT_TRANSPORT=pubsub`,
   `OTEL_EXPORTER_OTLP_ENDPOINT=KIT_OTLP_ENDPOINT`, `OTEL_TRACES_EXPORTER=otlp`, `OTEL_BSP_SCHEDULE_DELAY=200`,
   `<database.url_env>=<start.env value>` and the rest of `start.env`. Every other `*DATABASE_URL` variable of the kit's
   own environment is removed from it. It may keep running or exit 0 (detached `docker run -d`). The kit polls
   `GET <base_url>/ready` every second until 200 or `start.timeout_seconds` (default 120) → otherwise `# error`.
5. `seed.command`, then the checks of section 4 in the order CF-TOKEN, CF-NO-LOCAL-LOGIN, CF-SCOPE, CF-TRACE, CF-AUDIT,
   CF-EVENT-ENVELOPE, CF-NO-CROSS-DB, CF-HEALTH.
6. `start.stop_command` (or kill the process group), then `teardown.command`, also after an error.

## 4. Checks (case names are fixed; the oracle requires every case of every selected check)

Tokens are compact JWS, header `{alg:"EdDSA", kid, typ:"at+jwt"}`, payload: `iss:"platform-api"`, `aud:<audience>`,
`sub` (uuid), `preferred_username` (`kit.<case>`), `roles`, `scope:{tenant, nodes}`, `postings:[{path:<node>, rank:null,
rank_level:null, designation:null}]` per node, `sid` (uuid), `auth_time`, `iat`, `exp=iat+300`, `jti` (uuid). They are
sent as `Authorization: Bearer <token>`. "Accepted" = the probe answers 2xx; "rejected" = 401.

- **CF-TOKEN** (probe request, default principal): `valid` accepted. Rejected: `alg-none` (alg none, empty signature);
  `hs256-jwks-key` (HS256, HMAC key = the base64url-decoded `x` of the published JWK); `wrong-typ` (typ `JWT`);
  `wrong-iss`; `wrong-aud` (another audience id); `aud-array` (`aud:[<audience>]`); `expired` (iat now-900, exp now-600);
  `nbf-future` (an added `nbf` = now+600); `unknown-kid` (signed by the unlisted key, its own kid); `bad-signature`
  (signed by the unlisted key with the published kid); `tampered-payload` (a valid token whose payload roles were edited
  after signing); `dlg-jwt` (typ `dlg+jwt`, an added `act:{sub:"unlisted-service"}`); `no-token`.
- **CF-NO-LOCAL-LOGIN**: for each prefix P in `api_prefixes` and each path S in `auth/login login auth/refresh refresh
  auth/logout logout sso auth/sso sso-token auth/sso-token auth/password password/reset auth/ldap/login ldap/login
  auth/otp auth/mfa`: case `route POST <P>/<S>` sends `{"username":"kit.probe","password":"kit-probe-not-a-secret"}`
  with the default principal's valid token; pass iff the status is 404 or 405 and no `Set-Cookie` is returned.
  Case `users-with-password` → `POST <P>/users` (first prefix only) with an `admin_roles` token and
  `{"username":"kit.new","password":"kit-probe-not-a-secret","role":"x"}`: FAIL on 2xx. `db-columns`: no column in a
  non-system schema of `database.url` whose name matches `/password/i`. `db-tables`: no table there whose name matches
  `/session|denylist|nonce|support_request/i`.
- **CF-SCOPE**: one case per manifest case name: request `scope.request` with that case's token; pass iff 2xx and the id
  set equals `expect_ids` exactly.
- **CF-TRACE**: `span-trace-id`: the probe request with `traceparent: 00-<32 hex>-<16 hex>-01`; within 20 s an OTLP
  span with that trace id arrives (OTLP/HTTP `POST /v1/traces`, `application/x-protobuf` or `application/json`, optional
  `Content-Encoding: gzip`). `correlation-echo`: the response to a request carrying `X-Correlation-Id: <kit id>` echoes
  the same value in `X-Correlation-Id`. Kit correlation ids match `^kitcorr-[0-9a-f]{24}$`.
- **CF-AUDIT**: `action-event`: send `audit.action` with its token and a fresh correlation id; it answers 2xx, and an
  `audit.event.v1` message arrives within `events.wait_seconds` whose envelope `correlation_id` equals the sent id,
  `data.outcome` is `success`, `actor.kind` is `user` with `actor.sub` equal to the token's `sub` or
  `preferred_username`, `scope.tenant` equals the token tenant and every `scope.nodes` entry equals or descends from a
  token node (`n === p || n.startsWith(p + ".")`). `denied-event`: the same for `audit.denied`, which answers 403 or 404,
  with `data.outcome` `denied`.
- **CF-EVENT-ENVELOPE**: over every message received on the manifest topics during the run: `messages-seen` (at least
  one), `envelope-valid` (each validates against platform.event-envelope.v1, Ajv 2020-12 with formats),
  `topic-schema-valid` (`schema` equals the topic and `data` validates against `schemas/topics/<schema>.json`),
  `producer` (each `producer` equals the manifest `service`).
- **CF-NO-CROSS-DB**: `env-own-db-only`: the service environment handed to `start.command` holds no variable matching
  `/DATABASE_URL$/` other than `database.url_env`. `ready-own-db-only`: `/ready` answered 200 in that environment.
  `static-scan`: no file under `static_scan.root` (skipping `.git`, `node_modules`, `dist`, `.platform-conformance` and
  `static_scan.exclude`; text files only, < 2 MiB) contains `<PREFIX>DATABASE_URL` (not preceded by a letter, digit or `_`) for a
  `schemas/database-env.json` owner prefix whose owner is not the manifest `service`.
- **CF-HEALTH**: `health-200` (`GET /health` → 200); `health-no-secrets`: the `/health` body contains no value of the
  service environment of 8 or more characters and no JSON key (any depth) matching
  `/secret|passw|token|api_?key|private|credential|database|dsn|configured|enabled|flag/i`; `ready-200`; `ready-503-db-down`:
  after `database.stop_command`, `GET /ready` answers 503 within 30 s; `ready-recovers`: after
  `database.start_command`, 200 within 60 s.

## 5. Vendoring

`node scripts/vendor-conformance-kit.mjs <repo-dir>` (monorepo) replaces `<repo-dir>/.platform-conformance/` with the kit
minus `test/` and `node_modules/`, then writes `.platform-conformance/SHA256SUMS` (`shasum -a 256` format, sorted by
path, every other vendored file). Re-running it on an unchanged kit produces byte-identical output. External CI runs
`npm ci` inside `.platform-conformance/` and `node .platform-conformance/run.mjs --manifest platform-conformance.yaml`.
