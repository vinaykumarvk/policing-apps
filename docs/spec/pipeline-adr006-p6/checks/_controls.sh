#!/usr/bin/env bash
# Oracle-owned negative and positive controls for the conformance kit (D-P6-1, OD-3). The kit under test is
# tools/platform-conformance-kit; the service under test is checks/_control.mjs, conformant or with exactly one rule
# broken (VIOLATE). GREEN = the kit passes the conformant control (protobuf and JSON OTLP) and, for every violation,
# fails that rule's check and nothing else.
#   bash _controls.sh all     every variant (P6-01)
#   bash _controls.sh quick   conformant (protobuf) + one variant per check (later phases)
source "$(dirname "$0")/_lib.sh"
mode="${1:-all}"
echo "== kit controls ($mode) =="
VARIANTS_ALL=(CF-TOKEN/alg-none CF-TOKEN/hs256 CF-TOKEN/typ CF-TOKEN/iss CF-TOKEN/aud CF-TOKEN/exp CF-TOKEN/sig
  CF-NO-LOCAL-LOGIN/route CF-NO-LOCAL-LOGIN/column CF-NO-LOCAL-LOGIN/table CF-SCOPE/all CF-SCOPE/prefix
  CF-HEALTH/leak CF-HEALTH/ready CF-TRACE/span CF-TRACE/corr CF-EVENT-ENVELOPE/extra CF-EVENT-ENVELOPE/payload
  CF-AUDIT/denied CF-AUDIT/actor CF-AUDIT/corr CF-NO-CROSS-DB/env CF-NO-CROSS-DB/static)
VARIANTS_QUICK=(CF-TOKEN/sig CF-NO-LOCAL-LOGIN/table CF-SCOPE/prefix CF-HEALTH/ready CF-TRACE/span CF-EVENT-ENVELOPE/payload CF-AUDIT/actor CF-NO-CROSS-DB/static)
[ -f "$KIT/run.mjs" ] || { red "$KIT/run.mjs missing"; finish "kit controls"; }
docker_ok || finish "kit controls"
kit_install || finish "kit controls"
pg_up && pubsub_up || finish "kit controls"
psql_c -d postgres -c "CREATE DATABASE control" >/dev/null || red "createdb control"
DB="$PG_BASE/control"
CTRL="$TMPD/_control.mjs"; cp "$PIPE/checks/_control.mjs" "$CTRL"
reset_db(){ docker start "$PG_CONTAINER" >/dev/null 2>&1; local i; for i in $(seq 1 30); do docker exec "$PG_CONTAINER" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
  psql_c -d control -c "DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; CREATE TABLE item (id text PRIMARY KEY, node text NOT NULL);" >/dev/null
  case "$1" in
    CF-NO-LOCAL-LOGIN/column) psql_c -d control -c "CREATE TABLE app_user (id int PRIMARY KEY, username text, password_hash text);" >/dev/null ;;
    CF-NO-LOCAL-LOGIN/table) psql_c -d control -c "CREATE TABLE user_session (id int PRIMARY KEY, username text, expires_at timestamptz);" >/dev/null ;;
  esac; }
one(){ local v="$1" enc="$2" exp scan="$TMPD/scan-${1//\//_}-$2" man="$TMPD/control-${1//\//_}-$2.yaml"
  mkdir -p "$scan"; cp "$CTRL" "$scan/app.mjs"; printf 'PORT=8080\nDATABASE_URL=\n' >"$scan/.env.example"
  [ "$v" = CF-NO-CROSS-DB/static ] && printf 'DATABASE_URL=\nDOPAMS_DATABASE_URL=postgres://legacy-host/dopams\n' >"$scan/legacy.env"
  reset_db "$v"
  node "$PIPE/checks/_ctrl_manifest.mjs" "$man" "$v" "$enc" "$DB" "$PG_CONTAINER" "$scan" "$CTRL"
  if [ "$v" = none ]; then exp=green; else exp="violation:${v%%/*}"; fi
  kit_eval "control $v ($enc OTLP)" "$man" "$exp"
}
one none protobuf
if [ "$mode" = all ]; then one none json; VARS=("${VARIANTS_ALL[@]}"); else VARS=("${VARIANTS_QUICK[@]}"); fi
for v in "${VARS[@]}"; do one "$v" protobuf; done
# --only is honoured: a CF-SCOPE violation is invisible when only CF-TOKEN is selected.
reset_db none; scan="$TMPD/scan-only"; mkdir -p "$scan"; cp "$CTRL" "$scan/app.mjs"
node "$PIPE/checks/_ctrl_manifest.mjs" "$TMPD/only.yaml" CF-SCOPE/all protobuf "$DB" "$PG_CONTAINER" "$scan" "$CTRL"
kit_eval "--only CF-TOKEN hides the CF-SCOPE violation" "$TMPD/only.yaml" green CF-TOKEN
finish "kit controls"
