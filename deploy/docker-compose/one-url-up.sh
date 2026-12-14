#!/usr/bin/env bash
# Bring up the one-URL local stack (ADR-006 Phase 2, P2-06; compose file deploy/docker-compose/one-url.yml, project
# policing-one-url): one Postgres, platform-api, the four domain APIs (dopams, forensic, social-media, kavach) on
# migrated databases, their four UI images, the platform-web edge and a TLS 1.3 front on https://localhost:<port>.
#
#   ONE_URL_PASSWORD=... ONE_URL_OTP=<6 digits> [ONE_URL_USER=oneurl.officer] [ONE_URL_PORT=9443] \
#     bash deploy/docker-compose/one-url-up.sh
#
# Creates platform user ONE_URL_USER with password ONE_URL_PASSWORD and a platform_app_role for all four audiences, and
# runs platform-api with PLATFORM_MFA_MODE=otp, PLATFORM_OTP_USERS=<that user>, PLATFORM_OTP_CODE=ONE_URL_OTP. Both
# values come from the caller's environment only. Every other secret (DB password, session secret, Ed25519 signing key,
# PII key) is generated for this run and lives only in this process's environment and the containers.
# Waits until every service is healthy and the edge answers, then prints KAFKA_BROKERS=127.0.0.1:<port> (the broker's
# loopback listener, ADR-006 P4-06) and EDGE_URL=<https origin> as the last line of stdout (everything else goes to
# stderr). The Phase 4 services (kafka, cctns-simulator, case-fir-api, kavach-worker) get their CCTNS token secret and
# OAuth client secrets generated here as well. Inject FIR changes with one-url-fir-inject.sh <count>. Tear down with
# deploy/docker-compose/one-url-down.sh.
# ADR-006 Phase 5 (P5-06, D-P5-6): also starts entity-registry-api and read-side-api, generates one entity fingerprint
# key per run (ENTITY_FINGERPRINT_KEY + ENTITY_FINGERPRINT_KEY_ID, given to case-fir-api, dopams-api and
# social-media-api only; never printed, never written to disk), registers the simulator's case-fir client with
# cctns.person.identifiers.read, and prints ENTITY_REGISTRY_URL=http://127.0.0.1:<port> and
# READ_MODELS_URL=http://127.0.0.1:<port> before KAFKA_BROKERS=... and EDGE_URL=... (still the last line).
# ADR-006 Phase 6 (P6-09, D-P6-9): also builds IQW from IQW_REPO (default ~/compliant-parser) and Knowledge (api, web,
# worker) from KB_REPO (default ~/Generic-RAG-app), starts the Pub/Sub emulator first and creates the audit.event.v1
# topic, mounts both apps at /iqw/ and /knowledge/ on the edge, creates a second platform user ONE_URL_STATION_USER
# (default oneurl.sho; same password and OTP; an SHO posting at NTR PS 01) next to ONE_URL_USER (state posting), grants
# both the iqw and knowledge app roles, seeds IQW cases and Knowledge case documents at that station, at another station
# of the same district, in another district and at the state level (plus Knowledge reference documents), and prints
# PUBSUB_EMULATOR_HOST=127.0.0.1:<port> and PUBSUB_PROJECT_ID=<id> before KAFKA_BROKERS=... (EDGE_URL stays last).
# ADR-006 Phase 7 (P7-04, D-P7-4): also starts jaeger (all-in-one) and otel-collector (deploy/otel-collector/
# config.local.yaml); every Node API exports OTLP/HTTP to the collector and the edge exports OTLP/gRPC. Prints
# JAEGER_URL=http://127.0.0.1:<port> (Jaeger query) and OTLP_HTTP_URL=http://127.0.0.1:<port> (the collector's 4318)
# before KAFKA_BROKERS=... (EDGE_URL stays last).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
COMPOSE_FILE_PATH="deploy/docker-compose/one-url.yml"
PROJECT="policing-one-url"
log() { echo "one-url-up: $*" >&2; }
die() { log "ERROR: $*"; exit 1; }

# ---- inputs (env only) ---------------------------------------------------------------------------------------------
export ONE_URL_USER="${ONE_URL_USER:-oneurl.officer}"
[[ "$ONE_URL_USER" =~ ^[A-Za-z0-9._-]{3,64}$ ]] || die "ONE_URL_USER must match ^[A-Za-z0-9._-]{3,64}$"
[ -n "${ONE_URL_PASSWORD:-}" ] || die "ONE_URL_PASSWORD must be set in the environment"
[ "${#ONE_URL_PASSWORD}" -ge 12 ] || die "ONE_URL_PASSWORD must be at least 12 characters"
[[ "${ONE_URL_OTP:-}" =~ ^[0-9]{6}$ ]] || die "ONE_URL_OTP must be set to a 6-digit code"
export ONE_URL_PASSWORD ONE_URL_OTP
export ONE_URL_STATION_USER="${ONE_URL_STATION_USER:-oneurl.sho}"
[[ "$ONE_URL_STATION_USER" =~ ^[A-Za-z0-9._-]{3,64}$ ]] || die "ONE_URL_STATION_USER must match ^[A-Za-z0-9._-]{3,64}$"
[ "$ONE_URL_STATION_USER" != "$ONE_URL_USER" ] || die "ONE_URL_STATION_USER must differ from ONE_URL_USER"
# D-P6-9: the two external repositories the stack builds IQW and Knowledge from (their checked-out work branches)
export IQW_REPO="${IQW_REPO:-$HOME/compliant-parser}" KB_REPO="${KB_REPO:-$HOME/Generic-RAG-app}"
[ -f "$IQW_REPO/Dockerfile" ] || die "IQW_REPO ($IQW_REPO) has no Dockerfile"
[ -f "$KB_REPO/Dockerfile.api" ] && [ -f "$KB_REPO/Dockerfile.web" ] && [ -f "$KB_REPO/apps/worker/Dockerfile" ] \
  || die "KB_REPO ($KB_REPO) lacks Dockerfile.api, Dockerfile.web or apps/worker/Dockerfile"
export ONE_URL_PORT="${ONE_URL_PORT:-9443}"
[[ "$ONE_URL_PORT" =~ ^[0-9]{2,5}$ ]] || die "ONE_URL_PORT must be numeric"
export ONE_URL_EDGE_ORIGIN="https://localhost:${ONE_URL_PORT}"

command -v docker >/dev/null || die "docker not found"
docker info >/dev/null 2>&1 || die "docker engine not running"
command -v node >/dev/null || die "node not found (generates the platform signing key)"
command -v openssl >/dev/null || die "openssl not found"

# ---- per-run secrets (never written to disk) ----------------------------------------------------------------------
export ONE_URL_DB_PASSWORD="$(openssl rand -hex 24)"
export ONE_URL_SESSION_SECRET="$(openssl rand -hex 32)"
export ONE_URL_JWT_SECRET="$(openssl rand -hex 32)"
export ONE_URL_PII_KEY="$(openssl rand -hex 32)"
ONE_URL_SIGNING_KEY="$(node scripts/generate-platform-signing-key.mjs --kid one-url-local 2>/dev/null)" \
  || die "could not generate the platform signing key (npm ci at the repo root installs jose)"
export ONE_URL_SIGNING_KEY

# ---- ADR-006 Phase 4 (P4-06): Kafka host port, CCTNS simulator token secret and OAuth clients ----------------------
# The simulator stores only scrypt hashes (CCTNS_SIM_CLIENTS); the plain client secrets go to case-fir-api and the
# kavach worker through this process's environment. Nothing is written to disk.
ONE_URL_KAFKA_PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')" \
  || die "could not pick a free port for the Kafka host listener"
export ONE_URL_KAFKA_PORT
export ONE_URL_CCTNS_TOKEN_SECRET="$(openssl rand -hex 32)"
export ONE_URL_CCTNS_CASE_FIR_SECRET="$(openssl rand -hex 32)"
export ONE_URL_CCTNS_WORKER_SECRET="$(openssl rand -hex 32)"
ONE_URL_CCTNS_CLIENTS="$(node -e '
  const { scryptSync, randomBytes } = require("crypto");
  const h = (s) => { const salt = randomBytes(16); return `scrypt$16384$8$1$${salt.toString("base64")}$${scryptSync(s, salt, 32, { N: 16384, r: 8, p: 1 }).toString("base64")}`; };
  const all = ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"];
  // D-P5-6: only the case-fir client may read unmasked person identifiers (entity observations of FIR accused)
  console.log(JSON.stringify([
    { client_id: "case-fir", client_secret_hash: h(process.env.ONE_URL_CCTNS_CASE_FIR_SECRET), scopes: [...all, "cctns.person.identifiers.read"] },
    { client_id: "kavach-worker", client_secret_hash: h(process.env.ONE_URL_CCTNS_WORKER_SECRET), scopes: all },
  ]));')" || die "could not hash the CCTNS simulator client secrets"
export ONE_URL_CCTNS_CLIENTS

# ---- ADR-006 Phase 5 (P5-06, D-P5-6): fingerprint key and the registry / read-side host ports -------------------
# One HMAC key per run (64 hex characters) with a per-run key id. one-url.yml passes it as ENTITY_FINGERPRINT_KEY /
# ENTITY_FINGERPRINT_KEY_ID to case-fir-api, dopams-api and social-media-api only (R-P5-2). Never printed.
ONE_URL_ENTITY_FINGERPRINT_KEY="$(openssl rand -hex 32)"
ONE_URL_ENTITY_FINGERPRINT_KEY_ID="one-url-$(openssl rand -hex 4)"
export ONE_URL_ENTITY_FINGERPRINT_KEY ONE_URL_ENTITY_FINGERPRINT_KEY_ID
free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
ONE_URL_ENTITY_REGISTRY_PORT="$(free_port)" || die "could not pick a free port for entity-registry-api"
ONE_URL_READ_MODELS_PORT="$(free_port)" || die "could not pick a free port for read-side-api"
[ "$ONE_URL_ENTITY_REGISTRY_PORT" != "$ONE_URL_READ_MODELS_PORT" ] || ONE_URL_READ_MODELS_PORT="$(free_port)"
export ONE_URL_ENTITY_REGISTRY_PORT ONE_URL_READ_MODELS_PORT

# ---- ADR-006 Phase 6 (P6-09, D-P6-9): the Pub/Sub emulator's loopback port and project ---------------------------
ONE_URL_PUBSUB_PORT="$(free_port)" || die "could not pick a free port for the Pub/Sub emulator"
while [ "$ONE_URL_PUBSUB_PORT" = "$ONE_URL_ENTITY_REGISTRY_PORT" ] || [ "$ONE_URL_PUBSUB_PORT" = "$ONE_URL_READ_MODELS_PORT" ] \
   || [ "$ONE_URL_PUBSUB_PORT" = "$ONE_URL_KAFKA_PORT" ]; do ONE_URL_PUBSUB_PORT="$(free_port)"; done
export ONE_URL_PUBSUB_PORT ONE_URL_PUBSUB_PROJECT_ID="one-url-local"

# ---- ADR-006 Phase 7 (P7-04, D-P7-4): Jaeger query and the collector's OTLP/HTTP receiver on loopback ports --------
taken() { local p="$1" q; shift; for q in "$@"; do [ "$p" = "$q" ] && return 0; done; return 1; }
ONE_URL_JAEGER_PORT="$(free_port)" || die "could not pick a free port for Jaeger"
while taken "$ONE_URL_JAEGER_PORT" "$ONE_URL_ENTITY_REGISTRY_PORT" "$ONE_URL_READ_MODELS_PORT" "$ONE_URL_KAFKA_PORT" "$ONE_URL_PUBSUB_PORT"; do
  ONE_URL_JAEGER_PORT="$(free_port)"; done
ONE_URL_OTLP_HTTP_PORT="$(free_port)" || die "could not pick a free port for the collector's OTLP/HTTP receiver"
while taken "$ONE_URL_OTLP_HTTP_PORT" "$ONE_URL_ENTITY_REGISTRY_PORT" "$ONE_URL_READ_MODELS_PORT" "$ONE_URL_KAFKA_PORT" "$ONE_URL_PUBSUB_PORT" "$ONE_URL_JAEGER_PORT"; do
  ONE_URL_OTLP_HTTP_PORT="$(free_port)"; done
export ONE_URL_JAEGER_PORT ONE_URL_OTLP_HTTP_PORT

# ---- TLS certificate (git-ignored deploy/tls/certs, SAN localhost) --------------------------------------------------
if [ ! -s deploy/tls/certs/tls.crt ] || [ ! -s deploy/tls/certs/tls.key ] \
   || ! openssl x509 -checkend 86400 -noout -in deploy/tls/certs/tls.crt >/dev/null 2>&1; then
  log "creating the local TLS certificate"
  bash deploy/tls/make-dev-cert.sh >&2
fi

dc() { docker compose -p "$PROJECT" -f "$COMPOSE_FILE_PATH" "$@"; }

# ---- build and start -----------------------------------------------------------------------------------------------
log "building images (first run takes several minutes; later runs use the build cache)"
# A parallel build opens many registry connections at once; on some hosts (seen on Colima: DNS drops at the VM's host
# resolver, connection resets from auth.docker.io) one of them fails. Then fall back to one service at a time, with
# retries; the build cache keeps finished layers, so this only redoes what failed.
if ! dc build >&2; then
  log "parallel image build failed; building one service at a time"
  build_svcs="$(dc config --format json | python3 -c 'import json,sys; print(" ".join(k for k,v in json.load(sys.stdin)["services"].items() if "build" in v))')"
  for svc in $build_svcs; do
    ok=0
    for attempt in 1 2 3 4; do
      if dc build "$svc" >&2; then ok=1; break; fi
      log "build of $svc failed (attempt $attempt); retrying"
      sleep $((attempt * 5))
    done
    [ "$ok" = 1 ] || die "image build failed ($svc)"
  done
fi

# D-P6-9: the emulator first, then the audit topic, so the apps' outbox relays never publish to a missing topic
log "starting the Pub/Sub emulator and creating topic audit.event.v1"
dc up -d --wait --wait-timeout 300 pubsub >&2 || die "the Pub/Sub emulator did not become healthy"
PUBSUB_URL="http://127.0.0.1:$ONE_URL_PUBSUB_PORT/v1/projects/$ONE_URL_PUBSUB_PROJECT_ID/topics/audit.event.v1"
code=""
for _ in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H 'content-type: application/json' -d '{}' "$PUBSUB_URL" || true)"
  # 200 created, 409 already exists
  if [ "$code" = "200" ] || [ "$code" = "409" ]; then break; fi
  sleep 2
done
[ "$code" = "200" ] || [ "$code" = "409" ] || die "creating topic audit.event.v1 on the emulator answered $code"

log "starting the stack and waiting for every service to be healthy"
if ! dc up -d --wait --wait-timeout 1500 >&2; then
  log "the stack did not become healthy; service states and recent logs follow"
  dc ps -a >&2 || true
  for s in postgres kafka jaeger otel-collector cctns-simulator case-fir-api kavach-worker platform-api dopams-api forensic-api social-media-api kavach-api entity-registry-api read-side-api pubsub iqw knowledge-api knowledge-worker knowledge-web platform-web one-url-tls; do
    echo "----- $s -----" >&2
    dc logs --no-color --tail 40 "$s" >&2 || true
  done
  # last on stderr (callers often keep only the tail): the services that are not running healthy, with their last lines
  bad="$(dc ps -a --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null | awk '!($2=="running" && ($3=="healthy" || $3==""))')"
  if [ -n "$bad" ]; then
    while read -r s st _; do
      [ -n "$s" ] && [ "$st" != "created" ] || continue
      echo "----- not healthy: $s (last lines) -----" >&2
      dc logs --no-color --tail 6 "$s" 2>&1 | cut -c1-240 >&2 || true
    done <<<"$bad"
    log "not running healthy: $(printf '%s' "$bad" | tr '\n' ';')"
  fi
  die "stack not healthy"
fi

# ---- the journey officer -------------------------------------------------------------------------------------------
log "creating platform user $ONE_URL_USER (roles for every audience, state posting) and $ONE_URL_STATION_USER (iqw and knowledge, station posting)"
dc exec -T -e ONE_URL_USER -e ONE_URL_PASSWORD -e ONE_URL_STATION_USER platform-api node /app/one-url-seed-user.cjs >&2 \
  || die "seeding the platform users failed"

# The officer's actor row in each api-core domain (dopams, forensic, social_media), as ADR-006 Phase 1 left every real
# officer: the domains match the token's preferred_username to user_account.username (D-P1-8) and keep their own UUID
# user_id. Identity columns only, no credential. (Without a row the chassis inserts user_id = sub, and a platform sub
# "user-<uuid>" is not a valid UUID for these tables; kavach keys actors by username and needs no row.)
for db in dopams forensic social_media; do
  printf '%s\n' "INSERT INTO user_account (username, full_name) VALUES (:'u', 'One-URL Officer') ON CONFLICT (username) DO NOTHING;" \
    | dc exec -T postgres psql -U postgres -d "$db" -X -q -v ON_ERROR_STOP=1 -v u="$ONE_URL_USER" >&2 \
    || die "creating the $db actor for $ONE_URL_USER failed"
done

# ---- D-P6-9: IQW cases and Knowledge documents at the station, its district, another district and the state ------
log "seeding IQW stations and cases"
dc exec -T -e PYTHONPATH=/app iqw python /opt/one-url/one-url-seed-iqw.py >&2 || die "seeding IQW failed"
log "seeding Knowledge reference and case documents and the two users' profiles"
dc exec -T postgres psql -U postgres -d knowledge -X -q -v ON_ERROR_STOP=1 \
  -v state_user="$ONE_URL_USER" -v station_user="$ONE_URL_STATION_USER" < deploy/docker-compose/one-url-seed-knowledge.sql >&2 \
  || die "seeding Knowledge failed"

# ---- the edge answers on the TLS origin ----------------------------------------------------------------------------
ok=""
for _ in $(seq 1 60); do
  code="$(curl -sk -o /dev/null -w '%{http_code}' "$ONE_URL_EDGE_ORIGIN/api/v1/platform/health" || true)"
  if [ "$code" = "200" ]; then ok=1; break; fi
  sleep 2
done
[ -n "$ok" ] || die "edge $ONE_URL_EDGE_ORIGIN did not answer /api/v1/platform/health"
for m in dopams forensic social kavach iqw knowledge; do
  code="$(curl -sk -o /dev/null -w '%{http_code}' "$ONE_URL_EDGE_ORIGIN/$m/")"
  [ "$code" = "200" ] || die "edge mount /$m/ answered $code"
done
# D-P5-5: the edge's registry and read-side routes are live (no token -> 401 from the service), and the host ports answer
for a in entity-registry read-models; do
  code="$(curl -sk -o /dev/null -w '%{http_code}' "$ONE_URL_EDGE_ORIGIN/api/$a/v1/candidates")"
  [ "$code" = "401" ] || die "edge route /api/$a/ answered $code without a token (want 401)"
done
# D-P6-2: the external apps' API routes are live (no token -> the edge's 401)
for a in iqw knowledge; do
  code="$(curl -sk -o /dev/null -w '%{http_code}' "$ONE_URL_EDGE_ORIGIN/api/$a/v1/health")"
  [ "$code" = "401" ] || die "edge route /api/$a/ answered $code without a token (want 401)"
done
for p in "$ONE_URL_ENTITY_REGISTRY_PORT" "$ONE_URL_READ_MODELS_PORT"; do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$p/health")"
  [ "$code" = "200" ] || die "http://127.0.0.1:$p/health answered $code"
done
# D-P7-4: Jaeger's query API answers on its loopback port; the collector's OTLP/HTTP receiver accepts an empty export
ok=""
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$ONE_URL_JAEGER_PORT/api/services" || true)"
  if [ "$code" = "200" ]; then ok=1; break; fi
  sleep 2
done
[ -n "$ok" ] || die "Jaeger http://127.0.0.1:$ONE_URL_JAEGER_PORT/api/services did not answer 200"
ok=""
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"resourceSpans":[]}' \
    "http://127.0.0.1:$ONE_URL_OTLP_HTTP_PORT/v1/traces" || true)"
  if [ "$code" = "200" ]; then ok=1; break; fi
  sleep 2
done
[ -n "$ok" ] || die "the collector's OTLP/HTTP receiver http://127.0.0.1:$ONE_URL_OTLP_HTTP_PORT/v1/traces did not answer 200"
log "stack healthy"
# D-P5-6: the registry and read-side host ports; D-P4-6: the broker's loopback listener; the edge origin last
echo "ENTITY_REGISTRY_URL=http://127.0.0.1:$ONE_URL_ENTITY_REGISTRY_PORT"
echo "READ_MODELS_URL=http://127.0.0.1:$ONE_URL_READ_MODELS_PORT"
# D-P6-9: the Pub/Sub emulator the apps publish audit.event.v1 to
echo "PUBSUB_EMULATOR_HOST=127.0.0.1:$ONE_URL_PUBSUB_PORT"
echo "PUBSUB_PROJECT_ID=$ONE_URL_PUBSUB_PROJECT_ID"
# D-P7-4: the Jaeger query UI/API and the collector's OTLP/HTTP receiver
echo "JAEGER_URL=http://127.0.0.1:$ONE_URL_JAEGER_PORT"
echo "OTLP_HTTP_URL=http://127.0.0.1:$ONE_URL_OTLP_HTTP_PORT"
echo "KAFKA_BROKERS=127.0.0.1:$ONE_URL_KAFKA_PORT"
echo "EDGE_URL=$ONE_URL_EDGE_ORIGIN"
