#!/usr/bin/env bash
# Throwaway EVALUATION environment for the AP KAVACH phase checks (P13 / P14 / P17 / P19): what
# `npm --workspace apps/kavach-api run eval -- --set SEALED|SCOPE_ESCAPE|MIXED|IMAGES10 [--record]` and the
# real-gateway cases of `test:perf -- query-latency` need. Companion of lib/test-env.sh (which builds the domain DBs).
#
#   eval "$(bash docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh up)"    # build everything; print exports
#   bash docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh down            # remove the containers (docker rm -f -v)
#
# up (idempotent: an existing kv-eval-* environment is removed and rebuilt from scratch):
#   kv-eval-db    (kavach-db:dev, 127.0.0.1:KV_EVAL_DB_PORT, default 56511)
#     kavach      built the CAV-B05 / demo-bundle way: extensions + schemas as superuser, deploy/db-roles/bootstrap.sql
#                 (migrator kavach_migrator; logins kavach_api, kavach_worker, kavach_analytics), scripts/migrate.ts as
#                 kavach_migrator, then scripts/bootstrap-roles.sql as the migrator (bundle-init --phase logins group
#                 grants), sync-prompts, load-station-scope + load-hierarchy-ref (apps/cctns-simulator/data/ap-hierarchy.json),
#                 load-eval-sets --set SEALED and --set MIXED (NO --compute-expected: the committed expected results are
#                 the oracle and are never rewritten), register-eval-sets (llm-sealed / llm-mixed), and the D-DOCS corpus
#                 (ingest-corpus --dir docs/tests/fixtures/kavach-docs, real embeddings, as the runtime login kavach_api).
#     cctns_sim   D-SIM-1K exactly as docs/reviews/ap-kavach-evalsets-evidence.md §1 (and LLD FR-004 §13.1):
#                 apps/cctns-simulator/scripts/bootstrap-roles.sql as superuser, scripts/migrate.ts as cctns_sim_migrator,
#                 `generate --seed 42 --firs 1000 --profile train` as the owner; the run_id must be the evidence's
#                 5b3f7207-a684-55af-82b9-6eee32e01efd (else up FAILS: the SEALED/MIXED expected rows would not match).
#                 Queried as the scoped read-only login kavach_api (kavach_query + kavach_scope_binder, RLS).
#   kv-eval-minio (kavach-demo/minio-source, 127.0.0.1:KV_EVAL_MINIO_PORT, default 56512): SSE-S3 (KMS key), buckets +
#                 least-privilege kavach-rw user by deploy/kavach-demo/minio/init.sh (host name rewritten to 127.0.0.1).
#   stdout: only `export …` lines — KAVACH_DATABASE_URL (kavach_api), KAVACH_MIGRATOR_DATABASE_URL (eval --record),
#           KAVACH_WORKER_DATABASE_URL, CCTNS_QUERY_DATABASE_URL (kavach_api @ cctns_sim), CCTNS_SIM_MIGRATOR_DATABASE_URL
#           (SCOPE_ESCAPE owner), DATABASE_SSL, MINIO_*, IMAGE_POLICY=testing, PII_ENCRYPTION_KEY, LLM_EMBEDDING_MODEL,
#           GEMINI_MODEL, GEMINI_THINKING_LEVEL. Everything else goes to stderr, passwords masked.
#
# LLM key: GEMINI_API_KEY must already be in the CALLER's environment (corpus embeddings at up; the eval runs read it
# from the environment too). This script never reads any .env file and never prints the key; it is not exported here.
# Model defaults (caller's values win): GEMINI_MODEL=gemini-3.1-pro-preview, GEMINI_THINKING_LEVEL=low,
# LLM_EMBEDDING_MODEL=gemini-embedding-001 (the corpus is embedded with it, so queries must use the same model).
# Secrets: every password / key is generated at run time (openssl rand) and lives only in the containers and the
# printed exports; passwords reach docker/psql through the environment or stdin, never argv. Nothing is written to disk.
# Safety: local Docker engine and 127.0.0.1 only; refuses anything else. Portable to macOS bash 3.2.
set -euo pipefail

ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || (cd "$(dirname "$0")/../../../../../.." && pwd))"
DB_IMAGE="${KV_EVAL_DB_IMAGE:-kavach-db:dev}"
MINIO_IMAGE="${KV_EVAL_MINIO_IMAGE:-kavach-demo/minio-source:RELEASE.2025-04-22T22-12-26Z}"
DB_PORT="${KV_EVAL_DB_PORT:-56511}"
MINIO_PORT="${KV_EVAL_MINIO_PORT:-56512}"
HOST="127.0.0.1"
C_DB="kv-eval-db"
C_MINIO="kv-eval-minio"
API="$ROOT/apps/kavach-api"
SIM="$ROOT/apps/cctns-simulator"
HIERARCHY="$SIM/data/ap-hierarchy.json"
DDOCS="$ROOT/docs/tests/fixtures/kavach-docs"
EXPECTED_RUN_ID="5b3f7207-a684-55af-82b9-6eee32e01efd"   # evidence §1: generate --seed 42 --firs 1000 --profile train
EXPECTED_DOCS=11                                          # evidence §4: D-DOCS manifest
BUCKET_IMAGES="kavach-images"
BUCKET_DOCS="kavach-documents"

log(){ echo "[eval-env] $*" >&2; }
die(){ echo "[eval-env] ERROR: $*" >&2; exit 1; }
mask(){ printf '%s' "$1" | sed -E 's#(://[^:/@]+:)[^@]+@#\1***@#g'; }

guard_local(){
  case "${DOCKER_HOST:-}" in ""|unix://*|npipe://*) ;; *) die "DOCKER_HOST is not a local engine; refusing";; esac
  case "$DB_PORT$MINIO_PORT" in *[!0-9]*) die "ports must be numeric";; esac
  [ "$DB_PORT" != "$MINIO_PORT" ] || die "KV_EVAL_DB_PORT and KV_EVAL_MINIO_PORT must differ"
  command -v docker >/dev/null || die "docker not installed"
  command -v psql >/dev/null || die "psql not installed"
  command -v openssl >/dev/null || die "openssl not installed"
  command -v curl >/dev/null || die "curl not installed"
}

rand(){ openssl rand -hex "${1:-16}"; }

down(){
  local c
  for c in "$C_DB" "$C_MINIO"; do
    if docker ps -a --format '{{.Names}}' | grep -qx "$c"; then docker rm -f -v "$c" >/dev/null && log "removed $c"; fi
  done
}

# psql_su <db> <sql>  /  psql_su_file <db> < script   — superuser; the password comes from the environment (PGPASSWORD)
psql_su(){ PGPASSWORD="$SU_PW" psql -h "$HOST" -p "$DB_PORT" -U postgres -d "$1" -X -q -v ON_ERROR_STOP=1 -c "$2" >/dev/null; }
psql_su_file(){ PGPASSWORD="$SU_PW" psql -h "$HOST" -p "$DB_PORT" -U postgres -d "$1" -X -q -v ON_ERROR_STOP=1 -f - >/dev/null; }
psql_su_val(){ PGPASSWORD="$SU_PW" psql -h "$HOST" -p "$DB_PORT" -U postgres -d "$1" -X -q -t -A -v ON_ERROR_STOP=1 -c "$2"; }

# run_step <label> <dir> <command…> — runs with the step's env (set by the caller via `env`), output kept off stdout;
# on failure the tail goes to stderr (masked) and up stops.
run_step(){
  local label="$1" dir="$2" out; shift 2
  if out=$(cd "$dir" && "$@" 2>&1); then
    log "  $label: ok"
    LAST_OUT="$out"
  else
    mask "$out" | tail -n 25 >&2; echo >&2
    die "$label failed"
  fi
}

start_db(){
  log "starting $C_DB on $HOST:$DB_PORT ($DB_IMAGE)"
  POSTGRES_PASSWORD="$SU_PW" docker run -d --name "$C_DB" -e POSTGRES_PASSWORD -p "$HOST:$DB_PORT:5432" "$DB_IMAGE" >/dev/null
  local i ok=0
  for i in $(seq 1 120); do
    if PGPASSWORD="$SU_PW" psql -h "$HOST" -p "$DB_PORT" -U postgres -d postgres -X -q -t -c "select 1" >/dev/null 2>&1; then
      ok=$((ok + 1)); [ "$ok" -ge 3 ] && return 0   # past the image's init-phase restart
    else ok=0; fi
    sleep 1
  done
  die "$C_DB did not become ready on port $DB_PORT"
}

start_minio(){
  log "starting $C_MINIO on $HOST:$MINIO_PORT ($MINIO_IMAGE)"
  MINIO_ROOT_USER="$MINIO_ROOT_USER" MINIO_ROOT_PASSWORD="$MINIO_ROOT_PW" MINIO_KMS_SECRET_KEY="$MINIO_KMS" \
    docker run -d --name "$C_MINIO" -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD -e MINIO_KMS_SECRET_KEY \
      -v "$ROOT/deploy/kavach-demo/minio:/init:ro" -p "$HOST:$MINIO_PORT:9000" "$MINIO_IMAGE" server /data >/dev/null
  local i
  for i in $(seq 1 90); do
    curl -fsS -o /dev/null "http://$HOST:$MINIO_PORT/minio/health/ready" 2>/dev/null && break
    [ "$i" = 90 ] && die "$C_MINIO did not become ready on port $MINIO_PORT"
    sleep 1
  done
  # deploy/kavach-demo/minio/init.sh verbatim, except the compose host name `minio` → the container's own loopback
  local out
  out=$(MINIO_ROOT_USER="$MINIO_ROOT_USER" MINIO_ROOT_PASSWORD="$MINIO_ROOT_PW" MINIO_ACCESS_KEY="$MINIO_APP_USER" MINIO_SECRET_KEY="$MINIO_APP_PW" \
    MINIO_BUCKET_IMAGES="$BUCKET_IMAGES" MINIO_BUCKET_DOCUMENTS="$BUCKET_DOCS" \
    docker exec -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD -e MINIO_ACCESS_KEY -e MINIO_SECRET_KEY -e MINIO_BUCKET_IMAGES -e MINIO_BUCKET_DOCUMENTS \
      "$C_MINIO" sh -c 'sed "s#http://minio:9000#http://127.0.0.1:9000#" /init/init.sh > /tmp/minio-init.sh && sh /tmp/minio-init.sh' 2>&1) \
    || { echo "$out" | tail -n 15 >&2; die "minio init.sh failed"; }
  log "  minio: $(echo "$out" | tail -n 1)"
}

up(){
  local t0; t0=$(date +%s)
  guard_local
  [ -n "${GEMINI_API_KEY:-}" ] || die "GEMINI_API_KEY is not set in the environment (needed for the D-DOCS corpus embeddings and the eval runs)"
  [ -d "$ROOT/node_modules" ] || die "run npm ci in $ROOT first"
  [ -s "$HIERARCHY" ] || die "missing $HIERARCHY"
  [ -s "$DDOCS/manifest.json" ] || die "missing D-DOCS corpus manifest ($DDOCS/manifest.json)"
  local s
  for s in sealed mixed; do [ -s "$API/eval/sets/$s.v1.json" ] || die "missing eval set apps/kavach-api/eval/sets/$s.v1.json"; done
  if [ ! -f "$ROOT/packages/api-core/dist/index.js" ] || [ ! -f "$ROOT/packages/ai-signoff/dist/index.js" ]; then
    log "building workspace packages (npm run build:packages)"
    (cd "$ROOT" && npm run build:packages >&2 && npm --workspace packages/authz run build >&2)
  fi
  if ! docker image inspect "$DB_IMAGE" >/dev/null 2>&1; then
    log "image $DB_IMAGE missing: building deploy/kavach-db"
    docker build -q -t "$DB_IMAGE" "$ROOT/deploy/kavach-db" >&2
  fi
  if ! docker image inspect "$MINIO_IMAGE" >/dev/null 2>&1; then
    log "image $MINIO_IMAGE missing: building deploy/kavach-demo/minio (from source; slow once)"
    docker build -q -t "$MINIO_IMAGE" "$ROOT/deploy/kavach-demo/minio" >&2
  fi
  down

  SU_PW=$(rand); local kmig_pw smig_pw login_pw pii
  kmig_pw=$(rand); smig_pw=$(rand); login_pw=$(rand); pii=$(rand 32)
  MINIO_ROOT_USER="kv-eval-root"; MINIO_ROOT_PW=$(rand); MINIO_APP_USER="kavach-eval"; MINIO_APP_PW=$(rand)
  MINIO_KMS="kavach-sse:$(openssl rand -base64 32)"
  local embed_model="${LLM_EMBEDDING_MODEL:-gemini-embedding-001}"
  local gemini_model="${GEMINI_MODEL:-gemini-3.1-pro-preview}"
  local thinking="${GEMINI_THINKING_LEVEL:-low}"

  start_db
  start_minio

  local base="$HOST:$DB_PORT"
  local K_MIG="postgres://kavach_migrator:$kmig_pw@$base/kavach"
  local K_API="postgres://kavach_api:$login_pw@$base/kavach"
  local K_WRK="postgres://kavach_worker:$login_pw@$base/kavach"
  local S_MIG="postgres://cctns_sim_migrator:$smig_pw@$base/cctns_sim"
  local S_QRY="postgres://kavach_api:$login_pw@$base/cctns_sim"
  local MINIO_EP="http://$HOST:$MINIO_PORT"

  # ── kavach: superuser part (db-env.ts provisionEmptyKavachDb / bundle-init --phase databases) ──
  log "kavach database"
  psql_su postgres "CREATE DATABASE kavach"
  psql_su kavach "CREATE EXTENSION IF NOT EXISTS ltree; CREATE EXTENSION IF NOT EXISTS postgis; CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS timescaledb; CREATE SCHEMA IF NOT EXISTS kavach; CREATE SCHEMA IF NOT EXISTS analytics"
  { printf '\\set db kavach\n\\set migrator kavach_migrator\n\\set logins kavach_api,kavach_worker,kavach_analytics\n\\set schemas public,kavach,analytics\n'
    printf "\\\\set migrator_password '%s'\n\\\\set login_password '%s'\n" "$kmig_pw" "$login_pw"
    cat "$ROOT/deploy/db-roles/bootstrap.sql"; } | psql_su_file kavach || die "deploy/db-roles/bootstrap.sql on kavach failed"
  psql_su postgres "GRANT CONNECT ON DATABASE kavach TO kavach_api, kavach_worker, kavach_analytics"
  # bundle-init --phase databases pre-creates every KAVACH_GROUPS role for the NOCREATEROLE migrator; bootstrap.sql covers
  # all but martin_rt (tile-server group of scripts/bootstrap-roles.sql)
  psql_su postgres "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'martin_rt') THEN CREATE ROLE martin_rt NOLOGIN; END IF; END \$\$; GRANT martin_rt TO kavach_migrator WITH ADMIN OPTION"
  log "  bootstrap.sql: kavach_migrator + kavach_api/kavach_worker/kavach_analytics"

  # ── kavach: migration owner part (install.sh step 7a–7g, demo bundle order) ──
  run_step "kavach migrate (as kavach_migrator)" "$API" env -u DATABASE_URL -u KAVACH_DATABASE_URL DATABASE_SSL=false \
    KAVACH_MIGRATOR_DATABASE_URL="$K_MIG" npx tsx scripts/migrate.ts
  log "    $(echo "$LAST_OUT" | grep -E 'Done\.' | tail -n 1)"
  PGPASSWORD="$kmig_pw" psql -h "$HOST" -p "$DB_PORT" -U kavach_migrator -d kavach -X -q -v ON_ERROR_STOP=1 -f "$API/scripts/bootstrap-roles.sql" >/dev/null 2>&1 \
    || die "scripts/bootstrap-roles.sql as kavach_migrator failed"
  log "  scripts/bootstrap-roles.sql (bundle-init --phase logins group grants): ok"
  local kv_env=(env -u DATABASE_URL -u KAVACH_WORKER_DATABASE_URL DATABASE_SSL=false KAVACH_MIGRATOR_DATABASE_URL="$K_MIG" KAVACH_DATABASE_URL="$K_MIG")
  run_step "sync-prompts" "$API" "${kv_env[@]}" npx tsx scripts/sync-prompts.ts
  log "    $(echo "$LAST_OUT" | grep -E 'SYNC-PROMPTS' | tail -n 1)"
  run_step "load-hierarchy-ref" "$API" "${kv_env[@]}" npx tsx scripts/load-hierarchy-ref.ts --file "$HIERARCHY"
  run_step "load-station-scope" "$API" "${kv_env[@]}" npx tsx scripts/load-station-scope.ts --file "$HIERARCHY"

  # ── cctns_sim: D-SIM-1K exactly as the evidence (evalsets-evidence §1) ──
  log "cctns_sim (D-SIM-1K)"
  psql_su postgres "CREATE DATABASE cctns_sim"
  # kavach_api / kavach_analytics already exist (cluster-wide logins): their password stays the login password,
  # and migrations-grants/grants.sql grants kavach_query + kavach_scope_binder to kavach_api
  { printf '\\set db cctns_sim\n'
    printf "\\\\set migrator_pw '%s'\n\\\\set app_pw '%s'\n\\\\set query_pw '%s'\n\\\\set eval_pw '%s'\n" "$smig_pw" "$login_pw" "$login_pw" "$login_pw"
    cat "$SIM/scripts/bootstrap-roles.sql"; } | psql_su_file cctns_sim || die "cctns-simulator bootstrap-roles.sql failed"
  log "  bootstrap-roles.sql: cctns_sim_migrator, cctns_sim_api, kavach_api (query), kavach_analytics (eval)"
  local sim_env=(env -u DATABASE_URL DATABASE_SSL=false CCTNS_SIM_MIGRATOR_DATABASE_URL="$S_MIG")
  run_step "cctns-simulator migrate (as cctns_sim_migrator)" "$SIM" "${sim_env[@]}" npx tsx scripts/migrate.ts
  run_step "generate --seed 42 --firs 1000 --profile train" "$ROOT" "${sim_env[@]}" \
    npm --workspace apps/cctns-simulator run generate -- --seed 42 --firs 1000 --profile train
  local summary; summary=$(echo "$LAST_OUT" | grep -E '^\{"run_id"' | tail -n 1)
  log "    $summary"
  case "$summary" in
    *"\"run_id\":\"$EXPECTED_RUN_ID\""*'"loaded":true'*) ;;
    *) die "D-SIM-1K run_id is not $EXPECTED_RUN_ID (or not loaded): the SEALED/MIXED expected results would not match" ;;
  esac
  local firs; firs=$(psql_su_val cctns_sim "SELECT count(*) FROM cctns.t_fir_registration")
  [ "$firs" = 1000 ] || die "cctns.t_fir_registration has $firs rows, expected 1000"
  local inq; inq=$(psql_su_val cctns_sim "SELECT pg_has_role('kavach_api','kavach_query','MEMBER') AND pg_has_role('kavach_api','kavach_scope_binder','MEMBER') AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname='kavach_api')")
  [ "$inq" = t ] || die "kavach_api is not a non-superuser member of kavach_query + kavach_scope_binder"
  psql_su cctns_sim "ANALYZE"
  log "  1000 FIRs; query login kavach_api (kavach_query + kavach_scope_binder, non-superuser)"

  # ── eval sets (NO --compute-expected), registration ──
  log "eval sets"
  for s in SEALED MIXED; do
    run_step "load-eval-sets --set $s" "$API" "${kv_env[@]}" npx tsx scripts/load-eval-sets.ts --set "$s"
    log "    $(echo "$LAST_OUT" | grep -E 'EVAL-SETS' | tail -n 1)"
  done
  run_step "register-eval-sets" "$API" "${kv_env[@]}" npx tsx scripts/register-eval-sets.ts
  echo "$LAST_OUT" | grep -E '^\{"family"' | sed 's/^/[eval-env]     /' >&2 || true
  local reg; reg=$(psql_su_val kavach "SELECT string_agg(name, ',' ORDER BY name) FROM kavach.evaluation_set WHERE name IN ('llm-sealed','llm-mixed')")
  [ "$reg" = "llm-mixed,llm-sealed" ] || die "llm-sealed / llm-mixed not registered (found: ${reg:-none})"

  # ── D-DOCS corpus (FR-005 §ingest): runtime login, MinIO, real embeddings ──
  log "D-DOCS corpus (embeddings: $embed_model)"
  # The product's own ingest outcome IS the environment: a document the product fails to ingest is reported here (and
  # then fails MIXED honestly), never patched around. Only an environment fault (embedding service unavailable, CLI
  # crash, empty corpus) stops `up`. Known product defect: docs/reviews/evalenv-escalation.md E-1 (U+0000 in PDF text).
  local ing_rc=0 ing_out
  ing_out=$(cd "$API" && env -u DATABASE_URL -u KAVACH_MIGRATOR_DATABASE_URL DATABASE_SSL=false \
    KAVACH_DATABASE_URL="$K_API" MINIO_ENDPOINT="$MINIO_EP" MINIO_ACCESS_KEY="$MINIO_APP_USER" MINIO_SECRET_KEY="$MINIO_APP_PW" \
    MINIO_REGION=us-east-1 MINIO_BUCKET_IMAGES="$BUCKET_IMAGES" MINIO_BUCKET_DOCUMENTS="$BUCKET_DOCS" PII_ENCRYPTION_KEY="$pii" \
    LLM_EMBEDDING_MODEL="$embed_model" GEMINI_MODEL="$gemini_model" GEMINI_THINKING_LEVEL="$thinking" \
    npx tsx scripts/ingest-corpus.ts --dir "$DDOCS" 2>&1) || ing_rc=$?
  echo "$ing_out" | grep -E '^(OK|DUPLICATE|FAILED|\[INGEST\])' | sed 's/^/[eval-env]     /' >&2 || true
  echo "$ing_out" | grep -qE '^\[INGEST\] ok [0-9]+' || { mask "$ing_out" | tail -n 25 >&2; die "ingest-corpus did not complete (exit $ing_rc)"; }
  if echo "$ing_out" | grep -qE '^FAILED LLM_UNAVAILABLE'; then die "ingest-corpus: embedding service unavailable (check GEMINI_API_KEY / LLM_EMBEDDING_MODEL)"; fi
  local docs chunks noemb models
  docs=$(psql_su_val kavach "SELECT count(*) FROM kavach.document")
  chunks=$(psql_su_val kavach "SELECT count(*) FROM kavach.document_chunk")
  noemb=$(psql_su_val kavach "SELECT count(*) FROM kavach.document d WHERE NOT EXISTS (SELECT 1 FROM kavach.document_chunk c WHERE c.document_id = d.document_id)")
  models=$(psql_su_val kavach "SELECT string_agg(DISTINCT embedding_model, ',') FROM kavach.document_chunk")
  [ "$docs" -gt 0 ] || die "kavach.document is empty after ingest-corpus"
  [ "$noemb" = 0 ] || die "$noemb document(s) without embedded chunks"
  log "  corpus: $docs/$EXPECTED_DOCS documents, $chunks embedded chunks (embedding_model $models)"
  if [ "$docs" != "$EXPECTED_DOCS" ]; then
    log "WARNING: D-DOCS corpus INCOMPLETE ($docs/$EXPECTED_DOCS, ingest-corpus exit $ing_rc); the product failed to ingest:"
    echo "$ing_out" | grep -E '^FAILED' | sed 's/^/[eval-env]   WARNING   /' >&2 || true
    log "WARNING: MIXED items whose expected documents are missing will fail (docs/reviews/evalenv-escalation.md E-1)"
  fi

  log "ready in $(( $(date +%s) - t0 ))s. kavach: $(mask "$K_API")  cctns_sim query: $(mask "$S_QRY")  minio: $MINIO_EP"
  log "LLM key: GEMINI_API_KEY stays in the caller's environment (not exported here)"

  cat <<EOF
export DATABASE_SSL=false
export KAVACH_DATABASE_URL='$K_API'
export KAVACH_MIGRATOR_DATABASE_URL='$K_MIG'
export KAVACH_WORKER_DATABASE_URL='$K_WRK'
export CCTNS_QUERY_DATABASE_URL='$S_QRY'
export CCTNS_SIM_MIGRATOR_DATABASE_URL='$S_MIG'
export MINIO_ENDPOINT='$MINIO_EP'
export MINIO_ACCESS_KEY='$MINIO_APP_USER'
export MINIO_SECRET_KEY='$MINIO_APP_PW'
export MINIO_REGION='us-east-1'
export MINIO_BUCKET_IMAGES='$BUCKET_IMAGES'
export MINIO_BUCKET_DOCUMENTS='$BUCKET_DOCS'
export IMAGE_POLICY='testing'
export PII_ENCRYPTION_KEY='$pii'
export LLM_EMBEDDING_MODEL='$embed_model'
export GEMINI_MODEL='$gemini_model'
export GEMINI_THINKING_LEVEL='$thinking'
EOF
}

case "${1:-}" in
  up) up ;;
  down) guard_local; down ;;
  *) echo "usage: bash $0 up|down   (eval \"\$(bash $0 up)\")" >&2; exit 2 ;;
esac
