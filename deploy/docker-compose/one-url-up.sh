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

# ---- TLS certificate (git-ignored deploy/tls/certs, SAN localhost) --------------------------------------------------
if [ ! -s deploy/tls/certs/tls.crt ] || [ ! -s deploy/tls/certs/tls.key ] \
   || ! openssl x509 -checkend 86400 -noout -in deploy/tls/certs/tls.crt >/dev/null 2>&1; then
  log "creating the local TLS certificate"
  bash deploy/tls/make-dev-cert.sh >&2
fi

dc() { docker compose -p "$PROJECT" -f "$COMPOSE_FILE_PATH" "$@"; }

# ---- build and start -----------------------------------------------------------------------------------------------
log "building images (first run takes several minutes; later runs use the build cache)"
dc build >&2 || die "image build failed"

log "starting the stack and waiting for every service to be healthy"
if ! dc up -d --wait --wait-timeout 1500 >&2; then
  log "the stack did not become healthy; service states and recent logs follow"
  dc ps -a >&2 || true
  for s in postgres kafka cctns-simulator case-fir-api kavach-worker platform-api dopams-api forensic-api social-media-api kavach-api entity-registry-api read-side-api platform-web one-url-tls; do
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
log "creating platform user $ONE_URL_USER with roles for dopams, forensic, social-media, kavach, entity-registry, read-models and a state posting"
dc exec -T -e ONE_URL_USER -e ONE_URL_PASSWORD platform-api node /app/one-url-seed-user.cjs >&2 \
  || die "seeding the platform user failed"

# The officer's actor row in each api-core domain (dopams, forensic, social_media), as ADR-006 Phase 1 left every real
# officer: the domains match the token's preferred_username to user_account.username (D-P1-8) and keep their own UUID
# user_id. Identity columns only, no credential. (Without a row the chassis inserts user_id = sub, and a platform sub
# "user-<uuid>" is not a valid UUID for these tables; kavach keys actors by username and needs no row.)
for db in dopams forensic social_media; do
  printf '%s\n' "INSERT INTO user_account (username, full_name) VALUES (:'u', 'One-URL Officer') ON CONFLICT (username) DO NOTHING;" \
    | dc exec -T postgres psql -U postgres -d "$db" -X -q -v ON_ERROR_STOP=1 -v u="$ONE_URL_USER" >&2 \
    || die "creating the $db actor for $ONE_URL_USER failed"
done

# ---- the edge answers on the TLS origin ----------------------------------------------------------------------------
ok=""
for _ in $(seq 1 60); do
  code="$(curl -sk -o /dev/null -w '%{http_code}' "$ONE_URL_EDGE_ORIGIN/api/v1/platform/health" || true)"
  if [ "$code" = "200" ]; then ok=1; break; fi
  sleep 2
done
[ -n "$ok" ] || die "edge $ONE_URL_EDGE_ORIGIN did not answer /api/v1/platform/health"
for m in dopams forensic social kavach; do
  code="$(curl -sk -o /dev/null -w '%{http_code}' "$ONE_URL_EDGE_ORIGIN/$m/")"
  [ "$code" = "200" ] || die "edge mount /$m/ answered $code"
done
# D-P5-5: the edge's registry and read-side routes are live (no token -> 401 from the service), and the host ports answer
for a in entity-registry read-models; do
  code="$(curl -sk -o /dev/null -w '%{http_code}' "$ONE_URL_EDGE_ORIGIN/api/$a/v1/candidates")"
  [ "$code" = "401" ] || die "edge route /api/$a/ answered $code without a token (want 401)"
done
for p in "$ONE_URL_ENTITY_REGISTRY_PORT" "$ONE_URL_READ_MODELS_PORT"; do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$p/health")"
  [ "$code" = "200" ] || die "http://127.0.0.1:$p/health answered $code"
done
log "stack healthy"
# D-P5-6: the registry and read-side host ports; D-P4-6: the broker's loopback listener; the edge origin last
echo "ENTITY_REGISTRY_URL=http://127.0.0.1:$ONE_URL_ENTITY_REGISTRY_PORT"
echo "READ_MODELS_URL=http://127.0.0.1:$ONE_URL_READ_MODELS_PORT"
echo "KAFKA_BROKERS=127.0.0.1:$ONE_URL_KAFKA_PORT"
echo "EDGE_URL=$ONE_URL_EDGE_ORIGIN"
