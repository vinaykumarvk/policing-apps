#!/usr/bin/env bash
# Shared helpers for the ADR-006 Phase 5 oracles. Sourced by p5-*.sh; run by the DRIVER, outside the model.
set -uo pipefail
ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || exit 2
PIPE=docs/spec/pipeline-adr006-p5
P5=docs/spec/adr006-p5
CAT=packages/api-integrations/src/platform-catalogue
# BASE: tag created before --execute (see README). Scope checks diff against it, so per-phase commits are covered.
BASE="$(git rev-parse -q --verify adr006-p5-base 2>/dev/null || git rev-parse HEAD)"
fail=0
TMPD="$(mktemp -d)"; PG_CONTAINER=""; DOCKER_OBJS=(); DOCKER_NET=""
cleanup(){
  [ -n "$PG_CONTAINER" ] && docker rm -f "$PG_CONTAINER" >/dev/null 2>&1
  local c; for c in "${DOCKER_OBJS[@]:-}"; do [ -n "$c" ] && docker rm -f "$c" >/dev/null 2>&1; done
  [ -n "$DOCKER_NET" ] && docker network rm "$DOCKER_NET" >/dev/null 2>&1
  rm -rf "$TMPD"
}
trap cleanup EXIT
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
run(){ local label="$1"; shift; if "$@" >"$TMPD/out" 2>&1; then grn "$label"; else red "$label"; tail -20 "$TMPD/out" | sed 's/^/       /'; fi; }
assert(){ node "$PIPE/checks/_assert.mjs" "$@" || fail=1; }
# A workspace keeps typecheck and its full vitest suite green (G-P5-004).
ws_green(){ local w; for w in "$@"; do
  run "$w typecheck" npm --workspace "$w" run -s typecheck
  # One re-run of a RED full suite (operator amendment: load flakes after image builds / other suites, seen in P2 and
  # P3-02 — each green alone; carried into Phase 5). A retry pass is printed with the first run's failing tests; a second RED stays RED.
  if npm --workspace "$w" run -s test >"$TMPD/out" 2>&1; then grn "$w vitest (full suite)"
  else
    local first; first="$(grep -E '^ *(FAIL|×) ' "$TMPD/out" | head -4 | tr -s ' ' | tr '\n' ';')"
    if npm --workspace "$w" run -s test >"$TMPD/out" 2>&1; then grn "$w vitest (full suite) GREEN on retry — FLAKY first run: ${first:-see log}"
    else red "$w vitest (full suite)"; tail -20 "$TMPD/out" | sed 's/^/       /'; fi
  fi
  if grep -q "DB-backed tests will skip" "$TMPD/out" 2>/dev/null; then red "$w ran without its test database (DB-backed tests skipped)"; fi
done; return $fail; }
ws_build(){ local w; for w in "$@"; do run "$w build" npm --workspace "$w" run -s build; done; }
# Shared packages other workspaces import from dist/.
pkg_build(){ local p; for p in packages/shared packages/authz packages/api-core; do run "$p build" npm --workspace "$p" run -s build; done; }
# Changed files since BASE (committed + working tree + untracked), for scope rules.
changed(){ { git diff --name-only "$BASE" -- "$@"; git ls-files --others --exclude-standard -- "$@"; } | sort -u; }

# Oracle integrity: the phase agent must not edit the checks. oracle.sha256 pins every file in checks/.
oracle_guard(){
  ( cd "$PIPE/checks" && shasum -a 256 -c oracle.sha256 >/dev/null 2>&1 ) && grn "oracle files match oracle.sha256" || red "oracle files changed (checks/ tampered)"
  if git ls-files --error-unmatch "$PIPE/checks/oracle.sha256" >/dev/null 2>&1; then
    git diff --quiet HEAD -- "$PIPE" && grn "pipeline dir clean vs HEAD" || red "uncommitted edits under $PIPE"
    # oracle.sha256 may change only in an operator amendment commit: subject prefix below and no file outside docs/spec/.
    local c bad=""; for c in $(git log --diff-filter=M --format=%H -- "$PIPE/checks/oracle.sha256"); do
      git log -1 --format=%s "$c" | grep -q '^adr006-p5 oracle amendment (operator):' || bad="$bad $c"
      [ -z "$(git show --name-only --format= "$c" | grep -v '^docs/spec/')" ] || bad="$bad $c"
    done
    [ -z "$bad" ] && grn "oracle.sha256 changed only by operator amendments" || red "oracle.sha256 modified outside an operator amendment:$bad"
  fi
}
# G-P5-001 frozen catalogues (amendment 1.3.0 is in the base commit); G-P5-002 migrations are add-only.
MIG_PATHS=('apps/*/migrations/*' 'apps/platform-api/src/migrations/*' 'apps/*/src/migrations/*' 'domains/*/migrations/*' 'packages/*/migrations/*')
frozen_guard(){
  local cf mig
  # Operator catalogue amendments (subject '^adr006-p5 catalogue amendment <ver> (operator):', touching only the catalogue
  # and the conformance baseline) move the freeze point; anything else that changes the catalogue stays RED.
  local cbase="$BASE" c files
  for c in $(git log --format=%H "$BASE..HEAD" -- "$CAT"); do
    git log -1 --format=%s "$c" | grep -qE '^adr006-p5 catalogue amendment [0-9]+\.[0-9]+\.[0-9]+ \(operator\):' || { cbase="$BASE"; break; }
    files="$(git show --name-only --format= "$c" | grep -vE "^$CAT/|^docs/spec/adr006-p0/conformance-baseline.json$")"
    [ -z "$files" ] || { cbase="$BASE"; break; }
    [ "$cbase" = "$BASE" ] && cbase="$c"   # newest qualifying amendment (git log lists newest first)
  done
  cf="$({ git diff --name-only "$cbase" -- "$CAT"; git ls-files --others --exclude-standard -- "$CAT"; } | sort -u)"
  [ -z "$cf" ] && grn "platform catalogues untouched since ${cbase:0:7} (G-P5-001)" || red "platform catalogue files changed (G-P5-001): $cf"
  run "catalogue check" node scripts/check-platform-catalogue.mjs
  mig="$(git diff --name-status "$BASE" -- "${MIG_PATHS[@]}" | grep -vE '^A[[:space:]]' | head -5)"
  [ -z "$mig" ] && grn "no existing migration edited, renamed or deleted (G-P5-002)" || red "existing migration files changed (G-P5-002): $mig"
}
# new_migration <glob...>: at least one migration file added since BASE (committed or untracked) under the globs.
new_migration(){ local n; n="$({ git diff --name-only --diff-filter=A "$BASE" -- "$@"; git ls-files --others --exclude-standard -- "$@"; } | sort -u | grep -c .)"; [ "$n" -ge 1 ]; }
# No secret literals added (G-P5-005): private JWK "d" members, PEM private keys, or a password/OTP literal in the one-URL stack.
secret_guard(){
  local hits; hits="$(git diff "$BASE" -- . ':!**/__tests__/**' ':!**/*.test.*' ':!**/fixtures/**' ':!docs/**' | grep -E '^\+' | grep -E '"d"\s*:\s*"[A-Za-z0-9_-]{30,}"|BEGIN (EC |RSA |OPENSSH )?PRIVATE KEY' | head -3)"
  [ -z "$hits" ] && grn "no private key literals added (G-P5-005)" || red "private key literal added: $hits"
  hits="$(git diff "$BASE" -- deploy e2e | grep -E '^\+' | grep -iE '(ONE_URL_PASSWORD|ONE_URL_OTP|PLATFORM_OTP_CODE)[=:][[:space:]]*["'"'"']?[A-Za-z0-9!@#%^&*]{4,}' | grep -v '\${' | head -3)"
  [ -z "$hits" ] && grn "no one-URL password/OTP literal committed (G-P5-005)" || red "one-URL credential literal committed: $hits"
  hits="$(git diff "$BASE" -- . ':!**/__tests__/**' ':!**/*.test.*' ':!**/fixtures/**' ':!docs/spec/pipeline-adr006-p5/**' | grep -E '^\+' | grep -E 'ENTITY_FINGERPRINT_KEY[[:space:]]*[=:][[:space:]]*["'"'"']?[A-Za-z0-9+/_-]{16,}' | grep -v '\${' | head -3)"
  [ -z "$hits" ] && grn "no fingerprint-key literal committed (G-P5-005)" || red "ENTITY_FINGERPRINT_KEY literal committed: $hits"
}

# ---- docker helpers (oracle only) ----
docker_ok(){ docker info >/dev/null 2>&1 && grn "docker available" || { red "docker not running"; return 1; }; }
net_up(){ DOCKER_NET="adr006-p5-net-$$"; docker network create "$DOCKER_NET" >/dev/null || { red "docker network create"; return 1; }; }
# img_build <tag> <dockerfile> [build args...]
img_build(){ local tag="$1" df="$2"; shift 2
  if DOCKER_BUILDKIT=1 docker build -q -f "$df" -t "$tag" "$@" . >"$TMPD/build.$tag.log" 2>&1; then grn "image builds: $df"; else red "image build failed: $df"; tail -25 "$TMPD/build.$tag.log" | sed 's/^/       /'; return 1; fi; }
# ctr_run <name> [docker run args...] -> container started detached and registered for cleanup
ctr_run(){ local n="$1"; shift; DOCKER_OBJS+=("$n"); docker run -d --name "$n" "$@" >"$TMPD/run.$n.log" 2>&1 || { red "docker run $n: $(tail -2 "$TMPD/run.$n.log")"; return 1; }; }
host_port(){ docker port "$1" "${2:-8080}/tcp" | head -1 | sed 's/.*://'; }
wait_http(){ local url="$1" i; for i in $(seq 1 60); do curl -sk -o /dev/null "$url" && return 0; sleep 1; done; return 1; }

# ---- throwaway Postgres (domain API suites need a migrated + seeded DB) ----
url_var(){ case "$1" in dopams) echo DOPAMS_DATABASE_URL;; forensic) echo FORENSIC_DATABASE_URL;; social-media) echo SM_DATABASE_URL;; case-fir) echo CCTNS_DATABASE_URL;; entity-registry) echo ENTITY_DATABASE_URL;; read-side) echo READSIDE_DATABASE_URL;; esac; }
# apps whose suites need no seed step
no_seed(){ case "$1" in case-fir|entity-registry|read-side) return 0;; *) return 1;; esac; }
PG_IMAGE="${ADR006_PG_IMAGE:-timescale/timescaledb-ha:pg16}"
pg_up(){
  PG_CONTAINER="adr006-p5-pg-$$"
  docker run -d --rm --name "$PG_CONTAINER" -e POSTGRES_PASSWORD=oracle -e POSTGRES_USER=postgres -p 127.0.0.1::5432 "$PG_IMAGE" >/dev/null 2>"$TMPD/pg.err" || { red "docker run $PG_IMAGE failed: $(head -2 "$TMPD/pg.err")"; return 1; }
  local i; for i in $(seq 1 60); do docker exec "$PG_CONTAINER" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
  # Join the oracle network first: connecting re-publishes the port, so read it afterwards.
  [ -n "$DOCKER_NET" ] && docker network connect --alias "$PG_CONTAINER" "$DOCKER_NET" "$PG_CONTAINER" >/dev/null 2>&1
  PG_PORT="$(docker port "$PG_CONTAINER" 5432/tcp | head -1 | sed 's/.*://')"
  PG_BASE="postgres://postgres:oracle@127.0.0.1:$PG_PORT"
  sleep 2; grn "throwaway postgres up ($PG_IMAGE)"
}
psql_c(){ docker exec -i "$PG_CONTAINER" psql -U postgres -h 127.0.0.1 -v ON_ERROR_STOP=1 -qtA "$@"; }
migrate_app(){
  local app="$1" db="$2" url="$PG_BASE/$2"
  psql_c -d postgres -c "CREATE DATABASE \"$db\"" >/dev/null || { red "createdb $db"; return 1; }
  case "$app" in
    dopams) run "migrate $app" env DATABASE_SSL=false NODE_ENV=test DOPAMS_DATABASE_URL="$url" DOPAMS_MIGRATOR_DATABASE_URL= npm --workspace apps/dopams-api run -s migrate ;;
    forensic) run "migrate $app" env DATABASE_SSL=false NODE_ENV=test FORENSIC_DATABASE_URL="$url" FORENSIC_MIGRATOR_DATABASE_URL= npm --workspace apps/forensic-api run -s migrate ;;
    social-media) run "migrate $app" env DATABASE_SSL=false NODE_ENV=test SM_DATABASE_URL="$url" SM_MIGRATOR_DATABASE_URL= npm --workspace apps/social-media-api run -s migrate ;;
    case-fir) run "migrate $app" env DATABASE_SSL=false NODE_ENV=test CCTNS_DATABASE_URL="$url" CCTNS_MIGRATOR_DATABASE_URL= npm --workspace apps/case-fir-api run -s migrate ;;
    entity-registry) run "migrate $app" env DATABASE_SSL=false NODE_ENV=test ENTITY_DATABASE_URL="$url" ENTITY_MIGRATOR_DATABASE_URL= npm --workspace apps/entity-registry-api run -s migrate ;;
    read-side) run "migrate $app" env DATABASE_SSL=false NODE_ENV=test READSIDE_DATABASE_URL="$url" READSIDE_MIGRATOR_DATABASE_URL= npm --workspace apps/read-side-api run -s migrate ;;
  esac
}
# api_green <app...>: one fresh migrated + seeded DB per domain API, then its full suite; kavach starts its own container.
api_green(){ local a db v; for a in "$@"; do
  if [ "$a" = kavach ]; then ws_green apps/kavach-api; continue; fi
  if [ "$a" = platform ]; then ws_green apps/platform-api; continue; fi
  [ -n "$PG_CONTAINER" ] || pg_up || return 1
  db="${a//-/_}"; v="$(url_var "$a")"
  psql_c -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null 2>&1
  migrate_app "$a" "$db" || continue
  no_seed "$a" || run "seed $a" env DATABASE_SSL=false NODE_ENV=test "$v=$PG_BASE/$db" npm --workspace "apps/$a-api" run -s seed
  ( export DATABASE_SSL=false "$v=$PG_BASE/$db"; ws_green "apps/$a-api" ) || fail=1
done; }

# ---- event brokers (oracle-owned; D-P5-1) ----
free_port(){ node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
KAFKA_IMAGE=apache/kafka:3.8.1
PUBSUB_IMAGE=gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators
# kafka_up -> KAFKA_BROKERS=127.0.0.1:<port> (KRaft single node, auto-create off, like the kavach test broker)
kafka_up(){ [ -n "${KAFKA_BROKERS:-}" ] && return 0
  local n="adr006-p5-kafka-$$" port; port="$(free_port)"
  # With DOCKER_NET set (net_up), containers on that network reach the broker at $KAFKA_INTERNAL (listener INTERNAL).
  local netargs=() lis="PLAINTEXT://:9092,CONTROLLER://:9093" adv="PLAINTEXT://127.0.0.1:$port" map="PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT"
  if [ -n "$DOCKER_NET" ]; then netargs=(--network "$DOCKER_NET" --network-alias "$n")
    lis="$lis,INTERNAL://:19092"; adv="$adv,INTERNAL://$n:19092"; map="$map,INTERNAL:PLAINTEXT"; export KAFKA_INTERNAL="$n:19092"; fi
  ctr_run "$n" ${netargs[@]+"${netargs[@]}"} -p "127.0.0.1:$port:9092" -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
    -e "KAFKA_LISTENERS=$lis" -e "KAFKA_ADVERTISED_LISTENERS=$adv" -e KAFKA_INTER_BROKER_LISTENER_NAME=PLAINTEXT \
    -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER -e "KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=$map" \
    -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093 -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
    -e KAFKA_AUTO_CREATE_TOPICS_ENABLE=false -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 "$KAFKA_IMAGE" || return 1
  local i ok=""; for i in $(seq 1 90); do
    if KB="127.0.0.1:$port" node -e 'const {Kafka,logLevel}=require("kafkajs");const a=new Kafka({clientId:"oracle",brokers:[process.env.KB],connectionTimeout:1500,retry:{retries:0},logLevel:logLevel.NOTHING}).admin();const t=setTimeout(()=>process.exit(1),4000);a.connect().then(()=>a.describeCluster()).then(()=>{clearTimeout(t);return a.disconnect()}).then(()=>process.exit(0),()=>process.exit(1))' >/dev/null 2>&1; then ok=1; break; fi
    sleep 1; done
  [ -n "$ok" ] || { red "kafka did not become reachable"; return 1; }
  export KAFKA_BROKERS="127.0.0.1:$port"; grn "throwaway kafka up ($KAFKA_IMAGE, auto-create off)"
}
# pubsub_up -> PUBSUB_EMULATOR_HOST=127.0.0.1:<port>, PUBSUB_PROJECT_ID=adr006-p5-oracle
pubsub_up(){ [ -n "${PUBSUB_EMULATOR_HOST:-}" ] && return 0
  local n="adr006-p5-pubsub-$$" port; port="$(free_port)"
  ctr_run "$n" -p "127.0.0.1:$port:8085" "$PUBSUB_IMAGE" gcloud beta emulators pubsub start --host-port=0.0.0.0:8085 --project=adr006-p5-oracle || return 1
  wait_http "http://127.0.0.1:$port/" || { red "pubsub emulator did not answer"; return 1; }
  export PUBSUB_EMULATOR_HOST="127.0.0.1:$port" PUBSUB_PROJECT_ID=adr006-p5-oracle; grn "pubsub emulator up"
}

finish(){ echo "== $([ $fail -eq 0 ] && echo "GREEN — $1 exit-criteria met" || echo "RED — $1 not complete") =="; exit $fail; }

# ---- static source checks (non-test source only; working tree incl. untracked) ----
NOTEST=(':!**/__tests__/**' ':!**/*.test.*' ':!**/*.spec.*' ':!**/dist/**' ':!**/node_modules/**' ':!**/fixtures/**')
src_grep(){ local re="$1"; shift; git grep -nE --untracked -e "$re" -- "$@" "${NOTEST[@]}" 2>/dev/null; }
src_has(){ local label="$1" re="$2"; shift 2; if [ -n "$(src_grep "$re" "$@" | head -1)" ]; then grn "$label"; else red "$label (no /$re/ in $*)"; fi; }
src_lacks(){ local label="$1" re="$2" hits; shift 2; hits="$(src_grep "$re" "$@" | head -3)"; if [ -z "$hits" ]; then grn "$label"; else red "$label: $hits"; fi; }
test_has(){ local label="$1" re="$2" hits; shift 2; hits="$(git grep -lE --untracked -e "$re" -- "$@" 2>/dev/null | grep -E '(__tests__/|\.test\.)' | head -1)"; [ -n "$hits" ] && grn "$label ($hits)" || red "$label (no test under $* matches /$re/)"; }
# One shared outbox implementation: no app/package other than api-core claims event_outbox rows itself.
no_outbox_copies(){ local hits; hits="$(src_grep 'event_outbox[^;]*(SKIP LOCKED|published_at *= *(now|NOW|CURRENT))|(SKIP LOCKED|UPDATE)[^;]*event_outbox' apps packages domains ':!packages/api-core/**' | head -3)"
  [ -z "$hits" ] && grn "relay implemented only in api-core (no outbox claim/publish SQL elsewhere)" || red "outbox relay SQL outside api-core: $hits"; }

# ---- edge echo upstream (carried from the Phase 2 oracle): every upstream alias answers with what it received ----
stub_up(){
  local a=(); local h; for h in platform-api dopams-ui dopams-api forensic-ui forensic-api social-media-ui social-media-api kavach-ui kavach-api entity-registry-api read-models-api; do a+=(--network-alias "$h"); done
  ctr_run "adr006-p5-stub-$$" --network "$DOCKER_NET" "${a[@]}" -v "$ROOT/$PIPE/checks:/o:ro" node:22-alpine node /o/_stub.mjs
}
# The fingerprint key every oracle container shares for one run (never printed; G-P5-005).
ORACLE_FP_KEY="oracle-$(openssl rand -hex 24)"; ORACLE_FP_KEY_ID="oracle-k1"
