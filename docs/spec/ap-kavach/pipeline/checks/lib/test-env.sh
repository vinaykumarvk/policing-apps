#!/usr/bin/env bash
# Throwaway test environment for the AP KAVACH phase checks (P02 and later): two local kavach-db:pg15 containers.
#
#   eval "$(bash docs/spec/ap-kavach/pipeline/checks/lib/test-env.sh up)"    # build, migrate, seed; print exports
#   bash docs/spec/ap-kavach/pipeline/checks/lib/test-env.sh down            # remove the containers
#
# up (idempotent: an existing kv-env-* environment is removed and rebuilt from scratch, because the domain suites
# are not re-runnable on a used database):
#   kv-env-apps  (port KV_ENV_APP_PORT,   default 56501): dopams, forensic, social_media — each app's
#                scripts/migrate.ts + scripts/seed.ts as the superuser (TS-FR001-INT-01 / P02-X2 / P02-X5 DBs)
#   kv-env-probe (port KV_ENV_PROBE_PORT, default 56502): the same three DBs built the CAV-B05 way —
#                deploy/db-roles/bootstrap.sql as superuser, then each app's scripts/migrate.ts TWICE as
#                <prefix>_migrator (<PREFIX>_MIGRATOR_DATABASE_URL); runtime logins <prefix>_api for the P02-X3 probe
#   stdout: only `export …` lines (DATABASE_SSL, DATABASE_URL, DOPAMS_/FORENSIC_/SM_DATABASE_URL,
#           P02_PROBE_{DOPAMS,FORENSIC,SM}_URL, PII_ENCRYPTION_KEY). Everything else goes to stderr, passwords masked.
#
# Secrets: every password and key is generated at run time (openssl rand) and exists only in the containers and in
# the printed exports (which the caller eval's); nothing is written to disk or committed.
# Safety: targets only a local Docker engine and localhost ports; refuses anything else. Containers are throwaway.
# Portable to macOS bash 3.2 (no associative arrays, no mapfile).
set -euo pipefail

ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || (cd "$(dirname "$0")/../../../../../.." && pwd))"
IMAGE="${KV_ENV_IMAGE:-kavach-db:pg15}"
APP_PORT="${KV_ENV_APP_PORT:-56501}"
PROBE_PORT="${KV_ENV_PROBE_PORT:-56502}"
HOST="${KV_ENV_HOST:-localhost}"
C_APPS="kv-env-apps"
C_PROBE="kv-env-probe"
# app-dir:db-name:env-prefix:login-prefix
APPS="dopams-api:dopams:DOPAMS:dopams forensic-api:forensic:FORENSIC:forensic social-media-api:social_media:SM:sm"

log(){ echo "[test-env] $*" >&2; }
die(){ echo "[test-env] ERROR: $*" >&2; exit 1; }
mask(){ printf '%s' "$1" | sed -E 's#(://[^:/@]+:)[^@]+@#\1***@#g'; }

guard_local(){
  case "$HOST" in localhost|127.0.0.1|::1) ;; *) die "KV_ENV_HOST=$HOST is not localhost; refusing (throwaway local containers only)";; esac
  case "${DOCKER_HOST:-}" in ""|unix://*|npipe://*) ;; *) die "DOCKER_HOST=$DOCKER_HOST is not a local engine; refusing";; esac
  case "$APP_PORT$PROBE_PORT" in *[!0-9]*) die "ports must be numeric";; esac
  [ "$APP_PORT" != "$PROBE_PORT" ] || die "KV_ENV_APP_PORT and KV_ENV_PROBE_PORT must differ"
  command -v docker >/dev/null || die "docker not installed"
  command -v psql >/dev/null || die "psql not installed"
  command -v openssl >/dev/null || die "openssl not installed"
}

rand(){ openssl rand -hex "${1:-16}"; }

down(){
  local c
  for c in "$C_APPS" "$C_PROBE"; do
    if docker ps -a --format '{{.Names}}' | grep -qx "$c"; then docker rm -f -v "$c" >/dev/null && log "removed $c"; fi
  done
}

start(){ # name port password
  docker run -d --name "$1" -e POSTGRES_PASSWORD="$3" -p "$2:5432" "$IMAGE" >/dev/null
  local i
  for i in $(seq 1 90); do
    if pg_isready -h "$HOST" -p "$2" >/dev/null 2>&1 && PGPASSWORD="$3" psql -h "$HOST" -p "$2" -U postgres -X -q -t -c "select 1" >/dev/null 2>&1; then
      sleep 2; return 0
    fi
    sleep 1
  done
  die "$1 did not become ready on port $2"
}

psql_su(){ # port password db sql
  PGPASSWORD="$2" psql -h "$HOST" -p "$1" -U postgres -d "$3" -X -q -v ON_ERROR_STOP=1 -c "$4" >/dev/null
}

migrate(){ # app-dir prefix url [migrator-url]
  local app="$1" p="$2" url="$3" mig="${4:-}" out
  if [ -n "$mig" ]; then
    out=$(cd "$ROOT/apps/$app" && env -u DATABASE_URL DATABASE_SSL=false NODE_ENV=test "${p}_DATABASE_URL=$url" "${p}_MIGRATOR_DATABASE_URL=$mig" npx tsx scripts/migrate.ts 2>&1) \
      || { echo "$out" | tail -n 20 >&2; die "migrate $app as migrator failed"; }
  else
    out=$(cd "$ROOT/apps/$app" && env -u DATABASE_URL DATABASE_SSL=false NODE_ENV=test "${p}_DATABASE_URL=$url" npx tsx scripts/migrate.ts 2>&1) \
      || { echo "$out" | tail -n 20 >&2; die "migrate $app failed"; }
  fi
  echo "$out" | grep -E "Done\." | sed "s/^/[test-env]   $app: /" >&2 || true
}

up(){
  guard_local
  [ -d "$ROOT/node_modules" ] || die "run npm ci in $ROOT first"
  if [ ! -f "$ROOT/packages/api-core/dist/index.js" ] || [ ! -f "$ROOT/packages/ai-signoff/dist/index.js" ]; then
    log "building workspace packages (npm run build:packages)"
    (cd "$ROOT" && npm run build:packages >&2 && npm --workspace packages/authz run build >&2)
  fi
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    log "image $IMAGE missing: building deploy/kavach-db"
    docker build -q -t "$IMAGE" "$ROOT/deploy/kavach-db" >&2
  fi
  down

  local su_apps su_probe mig_pw login_pw pii
  su_apps=$(rand); su_probe=$(rand); mig_pw=$(rand); login_pw=$(rand); pii=$(rand 32)

  log "starting $C_APPS on $HOST:$APP_PORT and $C_PROBE on $HOST:$PROBE_PORT ($IMAGE)"
  start "$C_APPS" "$APP_PORT" "$su_apps"
  start "$C_PROBE" "$PROBE_PORT" "$su_probe"

  local spec app db p r url
  for spec in $APPS; do
    IFS=: read -r app db p r <<EOF
$spec
EOF
    psql_su "$APP_PORT" "$su_apps" postgres "create database $db"
    psql_su "$PROBE_PORT" "$su_probe" postgres "create database $db"

    # app DBs: migrate + seed as the superuser (the TS-FR001-INT-01 fixture)
    url="postgres://postgres:$su_apps@$HOST:$APP_PORT/$db"
    migrate "$app" "$p" "$url"
    (cd "$ROOT/apps/$app" && env -u DATABASE_URL DATABASE_SSL=false NODE_ENV=test PII_ENCRYPTION_KEY="$pii" "${p}_DATABASE_URL=$url" npx tsx scripts/seed.ts >/dev/null 2>&1) \
      || die "seed $app failed"
    log "  $app: seeded ($(mask "$url"))"

    # probe DBs: CAV-B05 — DBA bootstrap, then the migrate job twice as the migrator
    PGPASSWORD="$su_probe" psql -h "$HOST" -p "$PROBE_PORT" -U postgres -d "$db" -X -q -v ON_ERROR_STOP=1 \
      -v db="$db" -v migrator="${r}_migrator" -v logins="${r}_api,${r}_worker" -v schemas=public \
      -v migrator_password="$mig_pw" -v login_password="$login_pw" \
      -f "$ROOT/deploy/db-roles/bootstrap.sql" >/dev/null 2>&1 || die "bootstrap.sql on $db failed"
    migrate "$app" "$p" "postgres://${r}_api:$login_pw@$HOST:$PROBE_PORT/$db" "postgres://${r}_migrator:$mig_pw@$HOST:$PROBE_PORT/$db"
    migrate "$app" "$p" "postgres://${r}_api:$login_pw@$HOST:$PROBE_PORT/$db" "postgres://${r}_migrator:$mig_pw@$HOST:$PROBE_PORT/$db"
    log "  $app: probe DB built as ${r}_migrator (x2)"
  done

  # PUDA (apps/api) DB for P08-X2 "no new PUDA failures": migrate + seed as the superuser
  psql_su "$APP_PORT" "$su_apps" postgres "create database puda"
  local purl="postgres://postgres:$su_apps@$HOST:$APP_PORT/puda"
  (cd "$ROOT" && env DATABASE_URL="$purl" DATABASE_SSL=false NODE_ENV=test npm --workspace apps/api run migrate >/dev/null 2>&1) || die "puda migrate failed"
  (cd "$ROOT" && env DATABASE_URL="$purl" DATABASE_SSL=false NODE_ENV=test npm --workspace apps/api run seed >/dev/null 2>&1) || die "puda seed failed"
  log "  puda: migrated + seeded ($(mask "$purl"))"

  log "ready. app DBs: $(mask "postgres://postgres:$su_apps@$HOST:$APP_PORT/<db>")  probe DBs: $(mask "postgres://<prefix>_api:$login_pw@$HOST:$PROBE_PORT/<db>")"
  log "the domain suites are not re-runnable on a used DB: run 'up' again for a fresh environment"

  local base="postgres://postgres:$su_apps@$HOST:$APP_PORT"
  local pr="@$HOST:$PROBE_PORT"
  cat <<EOF
export DATABASE_SSL=false
export DATABASE_URL='$base/dopams'
export DOPAMS_DATABASE_URL='$base/dopams'
export FORENSIC_DATABASE_URL='$base/forensic'
export SM_DATABASE_URL='$base/social_media'
export P02_PROBE_DOPAMS_URL='postgres://dopams_api:$login_pw$pr/dopams'
export P02_PROBE_FORENSIC_URL='postgres://forensic_api:$login_pw$pr/forensic'
export P02_PROBE_SM_URL='postgres://sm_api:$login_pw$pr/social_media'
export PII_ENCRYPTION_KEY='$pii'
export PUDA_TEST_DATABASE_URL='$base/puda'
export P07_PROBE_DOPAMS_URL='$base/dopams'
export P07_PROBE_FORENSIC_URL='$base/forensic'
export P07_PROBE_SM_URL='$base/social_media'
export P12_PROBE_DOPAMS_URL='$base/dopams'
export P12_PROBE_FORENSIC_URL='$base/forensic'
export P12_PROBE_SM_URL='$base/social_media'
EOF
}

case "${1:-}" in
  up) up ;;
  down) guard_local; down ;;
  *) echo "usage: bash $0 up|down   (eval \"\$(bash $0 up)\")" >&2; exit 2 ;;
esac
