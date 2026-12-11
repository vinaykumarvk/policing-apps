#!/usr/bin/env bash
# install.sh [--with-alt] [--dry-run-no 1|2] — fresh AMB-10 VM → rehearsal-ready bundle (LLD FR-007 §4; AC-007-1, NFR-4).
# Idempotent and resumable: each step writes run/steps/<n>.done and is skipped on re-run (TC-007-13). Any failure exits
# non-zero naming the step. Prints elapsed minutes per step. Budget ≈ 85 min (< 2 h).
# SYNTHETIC DATA ONLY (BR-G1; PPB-001). Never run against a database that holds real data.
set -euo pipefail
cd "$(dirname "$0")"
BUNDLE_DIR="$PWD"
WITH_ALT=0
DRY_RUN_NO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --with-alt) WITH_ALT=1 ;;
    --dry-run-no) DRY_RUN_NO="${2:-}"; shift ;;
    *) echo "usage: ./install.sh [--with-alt] [--dry-run-no 1|2]" >&2; exit 2 ;;
  esac
  shift
done
case "$DRY_RUN_NO" in ""|1|2) ;; *) echo "--dry-run-no must be 1 or 2" >&2; exit 2 ;; esac

T0=$(date +%s)
log(){ echo "[install +$(( ($(date +%s) - T0) / 60 ))m] $*"; }
die(){ echo "[install] FAILED at step $STEP: $*" >&2; exit 1; }
STEP=0
mkdir -p run/steps
dc(){ docker compose "$@"; }
DCRUN=(docker compose run --rm -T)
# bundle-init / rehearsal write into run/ and docs/reviews: they run as the invoking user so those files stay operator-owned
DCRUN_USER=(docker compose run --rm -T --user "$(id -u):$(id -g)")
step(){ # step <n> <name> <command…>
  STEP="$1"; local name="$2"; shift 2
  if [ -e "run/steps/${STEP}.done" ]; then log "step ${STEP} ${name}: done earlier — skipped"; return 0; fi
  log "step ${STEP} ${name} …"
  "$@" || die "$name"
  date -u +%FT%TZ > "run/steps/${STEP}.done"
  log "step ${STEP} ${name}: ok"
}

# ── step 0: preconditions (not skippable) ──
STEP=0
[ -f .env ] || { echo "[install] .env missing — run ./gen-env.sh <public-host> first" >&2; exit 1; }
set -a; . ./.env; set +a
if [ -z "${OPEN_AI_API_KEY:-}" ] && [ -z "${GEMINI_API_KEY:-}" ]; then
  echo "[install] FAILED at step 0: OPEN_AI_API_KEY or GEMINI_API_KEY must be set in .env (D-7.11: DOCS/MIXED items need embeddings)" >&2
  exit 1
fi
for f in secrets/minio-root.env secrets/db-tls/ca.crt secrets/db-tls/server.crt secrets/db-tls/server.key tls/tls.crt tls/tls.key; do
  [ -s "$f" ] || die "$f missing — run ./gen-env.sh <public-host>"
done
command -v docker >/dev/null || die "docker not installed (README step 4)"
dv=$(docker version --format '{{.Server.Version}}' 2>/dev/null | cut -d. -f1); [ "${dv:-0}" -ge 26 ] || die "Docker Engine >= 26 required (found ${dv:-none})"
docker compose version >/dev/null 2>&1 || die "docker compose v2 plugin required"
cpus=$(nproc 2>/dev/null || echo 0); memk=$(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null || echo 0)
root=$(docker info -f '{{.DockerRootDir}}'); freeg=$(df -BG --output=avail "$root" 2>/dev/null | tail -1 | tr -dc 0-9 || echo 0)
[ "$cpus" -ge 8 ] || log "WARNING: $cpus vCPU (AMB-10 profile: 8)"
[ "$memk" -ge $((30 * 1024 * 1024)) ] || log "WARNING: $((memk / 1024 / 1024)) GiB RAM (AMB-10 profile: 32)"
[ "${freeg:-0}" -ge 150 ] || log "WARNING: ${freeg:-?} GB free on Docker data-root $root (AMB-10 profile: 200 GB SSD)"
if [ -s "$HOME/kavach-install-start" ]; then INSTALL_START=$(cat "$HOME/kavach-install-start"); else INSTALL_START=$(date -u +%FT%TZ); fi
[ -s run/install-start ] || echo "$INSTALL_START" > run/install-start
INSTALL_START=$(cat run/install-start)
log "step 0 preconditions: ok (install clock started ${INSTALL_START})"

set_env(){ # set_env KEY — value from the environment variable NEWVAL; single-quoted in .env (no interpolation)
  KEY="$1" awk 'BEGIN{k=ENVIRON["KEY"]; v=ENVIRON["NEWVAL"]} index($0, k"=")==1 {print k"='"'"'"v"'"'"'"; next} {print}' .env > .env.tmp
  chmod 600 .env.tmp && mv .env.tmp .env
}

# ── step 1: build ──
step 1 "docker compose build" dc --profile alt --profile tools build

# ── step 1b: client-secret hashes with the repository's own code (scrypt: simulator; argon2id: platform-api) ──
fill_hashes(){
  if [ -z "${CCTNS_SIM_CLIENTS:-}" ]; then
    local h
    h=$(printf %s "$CCTNS_SIM_CLIENT_SECRET" | docker compose run --rm -T --no-deps --entrypoint npx cctns-simulator tsx scripts/hash-secret.ts) || return 1
    NEWVAL="[{\"client_id\":\"${CCTNS_SIM_CLIENT_ID}\",\"client_secret_hash\":\"${h}\",\"scopes\":[\"cctns.fir.read\",\"cctns.person.read\",\"cctns.changes.read\"]}]" set_env CCTNS_SIM_CLIENTS
  fi
  if [ -z "${KAVACH_SERVICE_CLIENT_SECRET_HASH:-}" ]; then
    local a
    a=$(printf %s "$KAVACH_SERVICE_CLIENT_SECRET" | docker compose run --rm -T --no-deps --entrypoint node platform-api -e \
      'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=require("argon2");a.hash(s,{type:a.argon2id}).then(h=>process.stdout.write(h))})') || return 1
    case "$a" in '$argon2id$'*) ;; *) return 1 ;; esac
    NEWVAL="$a" set_env KAVACH_SERVICE_CLIENT_SECRET_HASH
  fi
}
step 1b "client-secret hashes" fill_hashes
set -a; . ./.env; set +a

# ── step 2: stateful services ──
wait_healthy(){ # wait_healthy <timeout-s> <service…>
  local t="$1"; shift; local end=$(( $(date +%s) + t )) s st
  for s in "$@"; do
    while :; do
      st=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$(dc ps -q "$s")" 2>/dev/null || echo none)
      [ "$st" = healthy ] && break
      [ "$(date +%s)" -lt "$end" ] || return 1
      sleep 3
    done
  done
}
step 2 "start kavach-db, kafka, minio" sh -c 'docker compose up -d kavach-db kafka minio'
STEP=2; wait_healthy 300 kavach-db kafka minio || die "kavach-db/kafka/minio not healthy within 5 min"

# ── step 3: databases, owners, extensions ──
step 3 "bundle-init --phase databases" "${DCRUN_USER[@]}" bundle-init --phase databases
# ADR-006 D-P4-2: database case_fir owned by the case-fir login of CCTNS_DATABASE_URL (case-fir-api migrates it at
# start). Login, password and database are parsed from the URL; the password goes to psql on stdin, never on argv.
case_fir_db(){
  local u="${CCTNS_DATABASE_URL:?CCTNS_DATABASE_URL missing in .env}"
  u="${u#*://}"
  local user="${u%%:*}" rest="${u#*:}"
  local pw="${rest%%@*}" db="${u##*/}"
  db="${db%%\?*}"
  { printf '\\set user %s\n\\set pw %s\n\\set db %s\n' "$user" "$pw" "$db"
    cat <<'SQL'
SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE', :'user') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'user') \gexec
SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', :'user', :'pw') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'db', :'user') WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec
SQL
  } | dc exec -T kavach-db psql -U postgres -v ON_ERROR_STOP=1 -q -X >/dev/null
}
step 3b "case-fir database (case_fir, owner = CCTNS_DATABASE_URL login)" case_fir_db

# ── step 4: simulator migrations as the owner ──
step 4 "cctns-simulator migrate" "${DCRUN[@]}" --no-deps -e CCTNS_SIM_MIGRATOR_DATABASE_URL="$CCTNS_SIM_MIGRATOR_DATABASE_URL" \
  --entrypoint npx cctns-simulator tsx scripts/migrate.ts

# (LLD step 5 "bundle-init --phase logins" runs as 7b: its group grants need the kavach migrations of 7a)
# ── step 6: D-SIM-100K (LLD FR-007 D-7.10; ≤ 30 min) ──
step 6 "generate D-SIM-100K (seed 42, 100000 FIRs, profile train)" "${DCRUN[@]}" --no-deps \
  -e CCTNS_SIM_MIGRATOR_DATABASE_URL="$CCTNS_SIM_MIGRATOR_DATABASE_URL" --entrypoint npx cctns-simulator \
  tsx scripts/generate.ts --seed 42 --firs 100000 --profile train

# ── step 7: kavach migrations, prompts, reference data, eval sets — as the migration owner ──
kv(){ "${DCRUN[@]}" --no-deps -e KAVACH_MIGRATOR_DATABASE_URL="$KAVACH_MIGRATOR_DATABASE_URL" -e KAVACH_DATABASE_URL="$KAVACH_MIGRATOR_DATABASE_URL" \
  -v "$BUNDLE_DIR/boundaries:/boundaries:ro" --entrypoint node kavach-api "apps/kavach-api/dist/scripts/$1" "${@:2}"; }
step 7a "kavach migrate" "${DCRUN[@]}" --no-deps -e KAVACH_MIGRATOR_DATABASE_URL="$KAVACH_MIGRATOR_DATABASE_URL" -e KAVACH_DATABASE_URL="$KAVACH_MIGRATOR_DATABASE_URL" \
  --entrypoint node kavach-api packages/api-core/dist/migrations/cli.js apps/kavach-api/dist/src/migration-manifest.js
step 7b "bundle-init --phase logins" "${DCRUN_USER[@]}" bundle-init --phase logins
step 7c "sync-prompts" kv sync-prompts.js
step 7d "load-hierarchy-ref" kv load-hierarchy-ref.js --file apps/cctns-simulator/data/ap-hierarchy.json
step 7e "load-station-scope" kv load-station-scope.js --file apps/cctns-simulator/data/ap-hierarchy.json
step 7f "load-area-boundaries (OSM, ODbL-1.0; AM-P16-BOUNDARY)" kv load-area-boundaries.js --file /boundaries/ap-districts.osm.geojson
load_sets(){
  local s
  for s in SEALED MIXED; do
    if [ -s "../../apps/kavach-api/eval/sets/$(echo "$s" | tr 'A-Z' 'a-z').v1.json" ]; then kv load-eval-sets.js --set "$s" || return 1
    else log "  eval set $s not present (operator input RB-P13/RB-P14) — skipped"; fi
  done
  kv rehearsal.js load-set --set REHEARSAL || return 1
  kv register-eval-sets.js || return 1
}
step 7g "eval sets (SEALED, MIXED when present; REHEARSAL) + register" load_sets

# ── step 8: object store ──
step 8 "minio-init (buckets, kavach-rw policy, SSE-S3)" docker compose run --rm -T minio-init

# ── step 9: rehearsal analyst (operator; platform admin UI) ──
if [ ! -s run/rehearsal-credentials.json ]; then
  log "step 9 rehearsal analyst: run/rehearsal-credentials.json missing — OPERATOR: README step 9 (create 'rehearsal.analyst'"
  log "        posted at state node 'ap' with TOTP in the platform admin UI, then write {username,password,totpSecret} there, mode 600)."
  log "        The install continues; the rehearsal CLI exits 3 until the file exists."
fi

# ── step 10: everything up and healthy ──
step 10 "docker compose up -d" docker compose up -d
STEP=10
for i in $(seq 1 120); do ./health-report.sh --quiet && break; [ "$i" = 120 ] && die "services not healthy within 10 min (./health-report.sh)"; sleep 5; done

# ── step 11: document corpus (operator input RB-P14) ──
if [ -s ../../docs/tests/fixtures/kavach-docs/manifest.json ]; then
  step 11 "ingest-corpus" "${DCRUN[@]}" --no-deps -v "$BUNDLE_DIR/../../docs/tests/fixtures:/fixtures:ro" --entrypoint node kavach-api \
    apps/kavach-api/dist/scripts/ingest-corpus.js --dir /fixtures/kavach-docs
else
  log "step 11 corpus: docs/tests/fixtures/kavach-docs/manifest.json not present (operator input RB-P14) — skipped"
fi

# ── step 12: alternate schema (AC-007-2) ──
if [ "$WITH_ALT" = 1 ]; then
  step 12a "bundle-init --phase alt (cctns_alt + fixture_cctns_alt)" "${DCRUN_USER[@]}" bundle-init --phase alt
  step 12b "start kavach-api-alt" docker compose --profile alt up -d kavach-api-alt
  step 12c "load ALT_SCHEMA set" kv rehearsal.js load-set --set ALT_SCHEMA
  STEP=12d
  for i in $(seq 1 60); do
    r=$(docker compose --profile alt exec -T kavach-api-alt wget -qO- http://127.0.0.1:8086/ready 2>/dev/null || true)
    # /ready reports the dictionary state only (not its schema list); that discovery over cctns_alt sees ONLY
    # fixture_cctns_alt is asserted by bundle-init.test.ts TC-007-09 and by the rehearsal's schema-only scoring
    echo "$r" | grep -q '"dictionary":"up"' && break
    [ "$i" = 60 ] && die "kavach-api-alt /ready does not report dictionary up within 5 min"
    sleep 5
  done
  log "step 12d kavach-api-alt dictionary up (cctns_alt): ok"
fi

# ── step 13: run records (CAV-B10 run header inputs) ──
STEP=13
FINISHED=$(date -u +%FT%TZ)
COMMIT=$(git -C "$BUNDLE_DIR" rev-parse HEAD 2>/dev/null || echo unknown)
printf '{"commit":"%s","installStartedAt":"%s","installFinishedAt":"%s","dryRunNo":%s,"withAlt":%s}\n' \
  "$COMMIT" "$INSTALL_START" "$FINISHED" "${DRY_RUN_NO:-null}" "$([ $WITH_ALT = 1 ] && echo true || echo false)" > run/bundle.json
docker compose --profile alt images --format json 2>/dev/null | python3 -c '
import json,sys
raw=sys.stdin.read().strip()
rows=json.loads(raw) if raw.startswith("[") else [json.loads(l) for l in raw.splitlines() if l.strip()]
out={}
for r in rows:
    svc=r.get("ContainerName") or r.get("Service") or "?"
    out[svc]="%s:%s@%s"%(r.get("Repository"),r.get("Tag"),r.get("ID"))
print(json.dumps(out,indent=1,sort_keys=True))' > run/image-digests.json || echo '{}' > run/image-digests.json
{
  crypt=""
  if command -v cryptsetup >/dev/null && [ -x scripts/check-disk-encryption.sh ]; then crypt=$(sudo -n bash scripts/check-disk-encryption.sh 2>&1 | tr '\n' ';' || true); fi
  python3 - "$cpus" "$memk" "$freeg" "$root" "$crypt" <<'PY'
import json,sys
cpus,memk,freeg,root,crypt=sys.argv[1:6]
os_name=""
try:
    for l in open("/etc/os-release"):
        if l.startswith("PRETTY_NAME="): os_name=l.split("=",1)[1].strip().strip('"')
except OSError: pass
print(json.dumps({"nproc":int(cpus or 0),"memGiB":round(int(memk or 0)/1048576,1),"dockerRootFreeGB":int(freeg or 0),"dockerRoot":root,"os":os_name,"diskEncryption":crypt or "not checked (run sudo scripts/check-disk-encryption.sh)"},indent=1))
PY
} > run/host-profile.json
log "install finished: started ${INSTALL_START}, finished ${FINISHED} — total $(( ($(date +%s) - T0) / 60 )) min in this invocation"
log "next: ./health-report.sh; README steps 9-11 (rehearsal analyst, rehearsal runs, presentation scoring)"
