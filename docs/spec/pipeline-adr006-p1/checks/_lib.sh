#!/usr/bin/env bash
# Shared helpers for the ADR-006 Phase 1 oracles. Sourced by p1-*.sh; run by the DRIVER, outside the model.
set -uo pipefail
ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || exit 2
PIPE=docs/spec/pipeline-adr006-p1
P1=docs/spec/adr006-p1
CAT=packages/api-integrations/src/platform-catalogue
# BASE: tag created before --execute (see README). Scope checks diff against it, so per-phase commits are covered.
BASE="$(git rev-parse -q --verify adr006-p1-base 2>/dev/null || git rev-parse HEAD)"
DOMAINS="dopams forensic social-media kavach"
fail=0
TMPD="$(mktemp -d)"; PG_CONTAINER=""
cleanup(){ [ -n "$PG_CONTAINER" ] && docker rm -f "$PG_CONTAINER" >/dev/null 2>&1; rm -rf "$TMPD"; }
trap cleanup EXIT
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
need_absent(){ if [ -e "$1" ]; then red "should be deleted: $1"; else grn "deleted: $1"; fi; }
run(){ local label="$1"; shift; if "$@" >"$TMPD/out" 2>&1; then grn "$label"; else red "$label"; tail -20 "$TMPD/out" | sed 's/^/       /'; fi; }
assert(){ node "$PIPE/checks/_assert.mjs" "$@" || fail=1; }
# A workspace keeps typecheck and its full vitest suite green (G-P1-004).
ws_green(){ local w; for w in "$@"; do
  run "$w typecheck" npm --workspace "$w" run -s typecheck
  run "$w vitest (full suite)" npm --workspace "$w" run -s test
  if grep -q "DB-backed tests will skip" "$TMPD/out" 2>/dev/null; then red "$w ran without its test database (DB-backed tests skipped)"; fi
done; return $fail; }
# Domain API suites (dopams, forensic, social-media) need a migrated + seeded database on their URL env var; without one
# their DB-backed tests skip and the "requires the database (DB_READY)" tests fail. kavach's suite starts its own
# throwaway container (vitest globalSetup). api_green <app...> provisions one fresh DB per app, then runs ws_green.
url_var(){ case "$1" in dopams) echo DOPAMS_DATABASE_URL;; forensic) echo FORENSIC_DATABASE_URL;; social-media) echo SM_DATABASE_URL;; esac; }
api_green(){ local a db v; for a in "$@"; do
  if [ "$a" = kavach ]; then ws_green apps/kavach-api; continue; fi
  [ -n "$PG_CONTAINER" ] || pg_up || return 1
  db="${a//-/_}"; v="$(url_var "$a")"   # canonical name: grants.sql refuses any other database name
  psql_c -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null 2>&1
  migrate_app "$a" "$db" || continue
  run "seed $a -> $db" env DATABASE_SSL=false NODE_ENV=test "$v=$PG_BASE/$db" npm --workspace "apps/$a-api" run -s seed
  ( export DATABASE_SSL=false "$v=$PG_BASE/$db"; ws_green "apps/$a-api" ) || fail=1
done; }
ws_build(){ local w; for w in "$@"; do run "$w build" npm --workspace "$w" run -s build; done; }
# Changed files since BASE (committed + working tree + untracked), for scope rules.
changed(){ { git diff --name-only "$BASE" -- "$@"; git ls-files --others --exclude-standard -- "$@"; } | sort -u; }

# Oracle integrity: the phase agent must not edit the checks. oracle.sha256 pins every file in checks/.
oracle_guard(){
  ( cd "$PIPE/checks" && shasum -a 256 -c oracle.sha256 >/dev/null 2>&1 ) && grn "oracle files match oracle.sha256" || red "oracle files changed (checks/ tampered)"
  if git ls-files --error-unmatch "$PIPE/checks/oracle.sha256" >/dev/null 2>&1; then
    git diff --quiet HEAD -- "$PIPE" && grn "pipeline dir clean vs HEAD" || red "uncommitted edits under $PIPE"
    # oracle.sha256 may change only in an operator amendment commit: subject prefix below and no file outside docs/spec/.
    local c bad=""; for c in $(git log --diff-filter=M --format=%H -- "$PIPE/checks/oracle.sha256"); do
      git log -1 --format=%s "$c" | grep -q '^adr006-p1 oracle amendment (operator):' || bad="$bad $c"
      [ -z "$(git show --name-only --format= "$c" | grep -v '^docs/spec/')" ] || bad="$bad $c"
    done
    [ -z "$bad" ] && grn "oracle.sha256 changed only by operator amendments" || red "oracle.sha256 modified outside an operator amendment:$bad"
  fi
}
# G-P1-001 frozen catalogues; G-P1-002 existing migrations never edited (kavach grants.sql only in P1-09).
frozen_guard(){
  # Exception (operator decision B-P1-08-1 (a), 2026-12-09): conformance.json + catalogue.lock.json may change, and only
  # in commits whose subject starts "adr006-p1 catalogue amendment (operator):" that bump catalogue_version.
  local cf c badc=""
  cf="$(changed "$CAT" | grep -vxE "$CAT/(conformance\.json|catalogue\.lock\.json)")"
  [ -z "$cf" ] && grn "platform catalogues untouched except the operator conformance amendment (G-P1-001)" || red "platform catalogue files changed (G-P1-001): $cf"
  git diff --quiet HEAD -- "$CAT" && [ -z "$(git ls-files --others --exclude-standard -- "$CAT")" ] || red "uncommitted platform catalogue edits (G-P1-001)"
  for c in $(git log --format=%H "$BASE"..HEAD -- "$CAT"); do git log -1 --format=%s "$c" | grep -q '^adr006-p1 catalogue amendment (operator):' || badc="$badc $c"; done
  [ -z "$badc" ] && grn "catalogue changed only by operator amendments" || red "catalogue changed outside an operator amendment:$badc"
  if [ -n "$(changed "$CAT")" ]; then
    [ "$(git show "$BASE:$CAT/catalogue.lock.json" | node -pe 'JSON.parse(require("fs").readFileSync(0)).catalogue_version')" != "$(node -pe "require('./$CAT/catalogue.lock.json').catalogue_version")" ] && grn "catalogue_version bumped for the amendment" || red "catalogue changed without a catalogue_version bump"
  fi
  run "catalogue freeze check" node scripts/check-platform-catalogue.mjs
  local edited; edited="$(git diff --name-only --diff-filter=MDR "$BASE" -- 'apps/*/migrations/*.sql' 'apps/platform-api/src/migrations/*.sql')"
  [ -z "$edited" ] && grn "no existing migration edited/deleted (G-P1-002)" || red "existing migrations edited: $edited"
}
# No secret literals added (G-P1-005): private JWK "d" members or PEM private keys outside test fixtures.
secret_guard(){
  local hits; hits="$(git diff "$BASE" -- . ':!**/__tests__/**' ':!**/*.test.*' ':!**/fixtures/**' ':!docs/**' | grep -E '^\+' | grep -E '"d"\s*:\s*"[A-Za-z0-9_-]{30,}"|BEGIN (EC |RSA |OPENSSH )?PRIVATE KEY' | head -3)"
  [ -z "$hits" ] && grn "no private key literals added (G-P1-005)" || red "private key literal added: $hits"
}

# Throwaway Postgres with the extensions the migrations need (postgis, vector, timescaledb, ltree, ...).
PG_IMAGE="${ADR006_PG_IMAGE:-timescale/timescaledb-ha:pg16}"
pg_up(){
  PG_CONTAINER="adr006-p1-pg-$$"
  docker run -d --rm --name "$PG_CONTAINER" -e POSTGRES_PASSWORD=oracle -e POSTGRES_USER=postgres -p 127.0.0.1::5432 "$PG_IMAGE" >/dev/null 2>"$TMPD/pg.err" || { red "docker run $PG_IMAGE failed: $(head -2 "$TMPD/pg.err")"; return 1; }
  local i; for i in $(seq 1 60); do docker exec "$PG_CONTAINER" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
  PG_PORT="$(docker port "$PG_CONTAINER" 5432/tcp | head -1 | sed 's/.*://')"
  PG_BASE="postgres://postgres:oracle@127.0.0.1:$PG_PORT"
  sleep 2; grn "throwaway postgres up ($PG_IMAGE)"
}
psql_c(){ docker exec -i "$PG_CONTAINER" psql -U postgres -h 127.0.0.1 -v ON_ERROR_STOP=1 -qtA "$@"; }
pg_db(){ psql_c -d postgres -c "CREATE DATABASE \"$1\"" >/dev/null; echo "$PG_BASE/$1"; }
# Run one app's full migration chain on a fresh database. $1 app (dopams|forensic|social-media|kavach|platform) $2 db name
migrate_app(){
  local app="$1" db="$2" url; url="$(pg_db "$db")" || { red "createdb $db"; return 1; }
  case "$app" in
    dopams) run "migrate $app -> $db" env DATABASE_SSL=false NODE_ENV=test DOPAMS_DATABASE_URL="$url" DOPAMS_MIGRATOR_DATABASE_URL= npm --workspace apps/dopams-api run -s migrate ;;
    forensic) run "migrate $app -> $db" env DATABASE_SSL=false NODE_ENV=test FORENSIC_DATABASE_URL="$url" FORENSIC_MIGRATOR_DATABASE_URL= npm --workspace apps/forensic-api run -s migrate ;;
    social-media) run "migrate $app -> $db" env DATABASE_SSL=false NODE_ENV=test SM_DATABASE_URL="$url" SM_MIGRATOR_DATABASE_URL= npm --workspace apps/social-media-api run -s migrate ;;
    kavach) run "migrate $app -> $db" env DATABASE_SSL=false NODE_ENV=test KAVACH_DATABASE_URL="$url" KAVACH_MIGRATOR_DATABASE_URL= npm --workspace apps/kavach-api run -s migrate ;;
    platform) run "migrate $app -> $db" env DATABASE_SSL=false NODE_ENV=test DATABASE_URL="$url" npx tsx apps/platform-api/src/migrate-runner.ts ;;
  esac
}
# Does a relation / column exist? $1 db $2 schema-qualified table [$3 column]
pg_has(){ if [ $# -eq 3 ]; then
  psql_c -d "$1" -c "SELECT count(*) FROM information_schema.columns WHERE (table_schema||'.'||table_name)='$2' AND column_name='$3'"
else psql_c -d "$1" -c "SELECT CASE WHEN to_regclass('$2') IS NULL THEN 0 ELSE 1 END"; fi; }

finish(){ echo "== $([ $fail -eq 0 ] && echo "GREEN — $1 exit-criteria met" || echo "RED — $1 not complete") =="; exit $fail; }
