#!/usr/bin/env bash
# Schema-parity oracle (D-P3-4). Migrates a fresh database per service through the service's migration entry point,
# then snapshots: pg_dump --schema-only (with privileges), the migration ledger keys, and exact row counts per table.
#   bash docs/spec/pipeline-adr006-p3/checks/schema.sh verify [service...]   # default: all five
#   bash docs/spec/pipeline-adr006-p3/checks/schema.sh image [service...]    # same, but migrates with the service's Docker
#        image: builds Dockerfile.<svc>-api and runs the part of its CMD before the first "&&" inside the image
#   bash docs/spec/pipeline-adr006-p3/checks/schema.sh capture [service...]  # operator only: writes fixtures/schema/
# verify: the snapshot must equal fixtures/schema/<svc>.txt byte for byte (captured from the pre-Phase-3 runners at
# adr006-p3-base), and a SECOND migrate run must leave it unchanged (idempotent; a deployed DB whose ledger holds the
# fixture's keys applies nothing). Entry points (verify): `npm --workspace apps/<svc>-api run -s migrate` for all five.
source "$(dirname "$0")/_lib.sh"
mode="${1:?capture|verify|image}"; shift
svcs=("$@"); [ ${#svcs[@]} -gt 0 ] || svcs=(dopams forensic social-media platform kavach)
FIX="$PIPE/checks/fixtures/schema"; mkdir -p "$FIX"
KV_CONTAINER=""
DOCKER_IMGS=()
cleanup_kv(){ [ -n "$KV_CONTAINER" ] && docker rm -f -v "$KV_CONTAINER" >/dev/null 2>&1; [ -n "$PG_CONTAINER" ] && docker rm -f "$PG_CONTAINER" >/dev/null 2>&1; PG_CONTAINER=""; cleanup; local i; for i in "${DOCKER_IMGS[@]:-}"; do [ -n "$i" ] && docker rmi "$i" >/dev/null 2>&1; done; }
trap cleanup_kv EXIT

# snap <container> <db> -> normalized snapshot on stdout
snap(){ local c="$1" db="$2"
  echo "## schema"
  docker exec "$c" pg_dump -U postgres -h 127.0.0.1 -d "$db" --schema-only --no-owner 2>/dev/null \
    | grep -vE '^(--|SET |SELECT pg_catalog\.set_config|\\)' | grep -v '^[[:space:]]*$'
  echo "## ledger"
  docker exec "$c" psql -U postgres -h 127.0.0.1 -d "$db" -qtAX -c "
    SELECT 'public._migrations '||filename FROM public._migrations WHERE to_regclass('public._migrations') IS NOT NULL
    " 2>/dev/null | sort
  docker exec "$c" psql -U postgres -h 127.0.0.1 -d "$db" -qtAX -c "SELECT 'platform.schema_migrations '||filename FROM platform.schema_migrations" 2>/dev/null | sort
  echo "## rows"
  printf '%s\n' "SELECT format('SELECT %L||'' ''||count(*) FROM %I.%I', n.nspname||'.'||c.relname, n.nspname, c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema','pg_toast','_timescaledb_catalog','_timescaledb_config','_timescaledb_internal','_timescaledb_cache','_timescaledb_functions','timescaledb_information','timescaledb_experimental','topology','tiger','tiger_data')
      AND n.nspname NOT LIKE 'pg_temp%' AND c.relname NOT IN ('spatial_ref_sys')
    ORDER BY 1" '\gexec' | docker exec -i "$c" psql -U postgres -h 127.0.0.1 -d "$db" -qtAX -v ON_ERROR_STOP=1 | grep -v '^$' | sort
}

# image mode: the CMD's migration step, run inside the service image on a private network
img_cmd(){ node -e 'const m=require("fs").readFileSync(process.argv[1],"utf8").match(/^CMD\s+(\[.*\])\s*$/m); if(!m) process.exit(1); const a=JSON.parse(m[1]); const sh=a[0]==="sh"&&a[1]==="-c"?a[2]:a.join(" "); console.log(sh.split("&&")[0].trim())' "Dockerfile.$1-api"; }
migrate_img(){ local s="$1" db="$2" cmd v e=()
  cmd="$(img_cmd "$s")" || { echo "no CMD in Dockerfile.$s-api"; return 1; }
  echo "[oracle] image migrate step: $cmd"
  case "$s" in
    dopams|forensic|social-media) v="$(url_var "$s")"; e=(-e DATABASE_SSL=false -e NODE_ENV=test -e "$v=postgres://postgres:oracle@$PG_CONTAINER:5432/$db") ;;
    platform) e=(-e NODE_ENV=test -e "DATABASE_URL=postgres://postgres:oracle@$PG_CONTAINER:5432/$db") ;;
    kavach) e=(-e DATABASE_SSL=false -e NODE_ENV=test -e "KAVACH_MIGRATOR_DATABASE_URL=${KV_MIGRATOR_URL_NET}") ;;
  esac
  docker run --rm --network "$DOCKER_NET" "${e[@]}" "adr006-p3-$s-api:oracle" sh -c "$cmd"
}
# migrate <svc> <db> <capture|verify|image>: runs the service's migration entry point against the throwaway DB
migrate(){ local s="$1" db="$2" m="$3" v
  [ "$m" = image ] && { migrate_img "$s" "$db"; return; }
  case "$s" in
    dopams|forensic|social-media)
      v="$(url_var "$s")"
      env DATABASE_SSL=false NODE_ENV=test "$v=$PG_BASE/$db" npm --workspace "apps/$s-api" run -s migrate ;;
    platform)
      if [ "$m" = capture ]; then env DATABASE_URL="$PG_BASE/$db" NODE_ENV=test npx tsx apps/platform-api/src/migrate-runner.ts
      else env DATABASE_URL="$PG_BASE/$db" NODE_ENV=test npm --workspace apps/platform-api run -s migrate; fi ;;
    kavach)
      env DATABASE_SSL=false NODE_ENV=test KAVACH_MIGRATOR_DATABASE_URL="$KV_MIGRATOR_URL" npm --workspace apps/kavach-api run -s migrate ;;
  esac
}

kv_up(){
  local img=kavach-db:pg15 pw="kv$$x" mpw="kvm$$x" lpw="kvl$$x"
  docker image inspect "$img" >/dev/null 2>&1 || docker build -q -t "$img" deploy/kavach-db >/dev/null || { red "build $img"; return 1; }
  KV_CONTAINER="adr006-p3-kv-$$"
  docker run -d --name "$KV_CONTAINER" -e POSTGRES_PASSWORD="$pw" -p 127.0.0.1::5432 "$img" >/dev/null || { red "run $img"; return 1; }
  local i ok=0; for i in $(seq 1 90); do
    if docker exec "$KV_CONTAINER" psql -U postgres -h 127.0.0.1 -qtAX -c 'SELECT 1' >/dev/null 2>&1; then ok=$((ok+1)); [ $ok -ge 3 ] && break; else ok=0; fi; sleep 1.5; done
  local port; port="$(docker port "$KV_CONTAINER" 5432/tcp | head -1 | sed 's/.*://')"
  local kq=(docker exec -i "$KV_CONTAINER" psql -U postgres -h 127.0.0.1 -X -q -v ON_ERROR_STOP=1)
  "${kq[@]}" -d postgres -c "CREATE DATABASE kavach" >/dev/null || { red "createdb kavach"; return 1; }
  "${kq[@]}" -d kavach -c "CREATE EXTENSION IF NOT EXISTS ltree; CREATE EXTENSION IF NOT EXISTS postgis; CREATE EXTENSION IF NOT EXISTS vector; CREATE SCHEMA IF NOT EXISTS kavach; CREATE SCHEMA IF NOT EXISTS analytics;" >/dev/null || { red "kavach extensions"; return 1; }
  "${kq[@]}" -d kavach -v db=kavach -v migrator=kavach_migrator -v logins=kavach_api,kavach_worker,kavach_analytics \
    -v schemas=public,kavach,analytics -v migrator_password="$mpw" -v login_password="$lpw" -f - < deploy/db-roles/bootstrap.sql >/dev/null || { red "kavach role bootstrap"; return 1; }
  "${kq[@]}" -d postgres -c "GRANT CONNECT ON DATABASE kavach TO kavach_api, kavach_worker, kavach_analytics" >/dev/null
  KV_MIGRATOR_URL="postgres://kavach_migrator:$mpw@127.0.0.1:$port/kavach"
  KV_MIGRATOR_URL_NET="postgres://kavach_migrator:$mpw@$KV_CONTAINER:5432/kavach"
  [ -n "$DOCKER_NET" ] && docker network connect "$DOCKER_NET" "$KV_CONTAINER"
  grn "kavach database provisioned the deployed way (kavach-db image, deploy/db-roles/bootstrap.sql)"
}

docker_ok || finish "schema parity"
if [ "$mode" = image ]; then
  net_up || finish "schema parity"
  for s in "${svcs[@]}"; do img_build "adr006-p3-$s-api:oracle" "Dockerfile.$s-api" || finish "schema parity (image)"; DOCKER_IMGS+=("adr006-p3-$s-api:oracle"); done
fi
for s in "${svcs[@]}"; do
  db="${s//-/_}"
  if [ "$s" = kavach ]; then kv_up || continue; c="$KV_CONTAINER"
  else
    if [ -z "$PG_CONTAINER" ]; then pg_up || finish "schema parity"; [ -n "$DOCKER_NET" ] && docker network connect "$DOCKER_NET" "$PG_CONTAINER"; fi
    c="$PG_CONTAINER"
    psql_c -d postgres -c "CREATE DATABASE \"$db\"" >/dev/null || { red "createdb $db"; continue; }
  fi
  if migrate "$s" "$db" "$mode" >"$TMPD/mig.$s.log" 2>&1; then grn "$s migrate (1st run)"; else red "$s migrate (1st run)"; tail -15 "$TMPD/mig.$s.log" | sed 's/^/       /'; continue; fi
  snap "$c" "$db" > "$TMPD/$s.1"
  [ "$(grep -c . "$TMPD/$s.1")" -gt 50 ] || { red "$s snapshot suspiciously small"; continue; }
  if [ "$mode" = capture ]; then cp "$TMPD/$s.1" "$FIX/$s.txt"; grn "captured $FIX/$s.txt ($(wc -l < "$FIX/$s.txt") lines)"; continue; fi
  if migrate "$s" "$db" "$mode" >"$TMPD/mig2.$s.log" 2>&1; then grn "$s migrate (2nd run)"; else red "$s migrate (2nd run)"; tail -15 "$TMPD/mig2.$s.log" | sed 's/^/       /'; continue; fi
  snap "$c" "$db" > "$TMPD/$s.2"
  if cmp -s "$TMPD/$s.1" "$FIX/$s.txt"; then grn "$s schema + ledger + row counts identical to the pre-Phase-3 fixture"
  else red "$s snapshot differs from fixtures/schema/$s.txt"; diff "$FIX/$s.txt" "$TMPD/$s.1" | head -30 | sed 's/^/       /'; fi
  if cmp -s "$TMPD/$s.1" "$TMPD/$s.2"; then grn "$s second migrate run changed nothing (idempotent)"
  else red "$s second migrate run changed the database"; diff "$TMPD/$s.1" "$TMPD/$s.2" | head -20 | sed 's/^/       /'; fi
  [ "$s" = kavach ] && { docker rm -f -v "$KV_CONTAINER" >/dev/null 2>&1; KV_CONTAINER=""; }
done
finish "schema parity ($mode)"
