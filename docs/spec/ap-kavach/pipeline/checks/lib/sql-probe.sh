#!/usr/bin/env bash
# SQL probe helpers (sourced). Used by the runtime-login and invariant probes of P02, P07, P09, P12.
#
# Safety rules (non-negotiable):
#   - Every probe statement runs inside BEGIN ... ROLLBACK, so even an unexpectedly ALLOWED destructive
#     statement leaves the database unchanged.
#   - Probes refuse any host that is not local (localhost / 127.0.0.1 / ::1 / a unix socket) unless
#     PROBE_ALLOW_REMOTE=1 is set by a human. Point probes only at throwaway test databases.
#   - URLs come from the environment; nothing is read from .env files and no password is written to disk.

probe_url_ok(){
  local url="$1"
  [ -n "$url" ] || return 1
  [ "${PROBE_ALLOW_REMOTE:-0}" = 1 ] && return 0
  case "$url" in
    *@localhost:*|*@localhost/*|*@127.0.0.1:*|*@127.0.0.1/*|*@\[::1\]*|*host=/*) return 0;;
    *) return 1;;
  esac
}

# need_url <ENV_NAME> — RED (not skipped) when a probe URL is missing or non-local.
need_url(){
  local name="$1" val="${!1:-}"
  if [ -z "$val" ]; then red "env $name not set (export a throwaway local test-DB URL for this probe)"; return 1; fi
  if ! probe_url_ok "$val"; then red "env $name is not a local URL (set PROBE_ALLOW_REMOTE=1 only for a throwaway DB)"; return 1; fi
  return 0
}

_psql_tx(){ # <url> <sql> — run sql in a rolled-back transaction, verbose errors, print everything
  psql "$1" -X -q -t -A -v ON_ERROR_STOP=1 -v VERBOSITY=verbose 2>&1 <<SQL
\set VERBOSITY verbose
BEGIN;
$2;
ROLLBACK;
SQL
}

# deny <id> <url> <label> <sql> — GREEN iff the statement is refused (42501 / permission denied / must be owner /
# AUDIT_APPEND_ONLY). Anything else (success, syntax error, missing table) is RED.
deny(){
  local id="$1" url="$2" label="$3" sql="$4" out
  out=$(_psql_tx "$url" "$sql")
  if echo "$out" | grep -qE '42501|permission denied|must be owner|AUDIT_APPEND_ONLY'; then grn "$id denied: $label"
  else red "$id NOT denied: $label"; echo "$out" | tail -n 3 | sed 's/^/         | /'; fi
}

# zero <id> <url> <label> <sql> — GREEN iff the scalar result is exactly 0.
zero(){
  local id="$1" url="$2" label="$3" sql="$4" out
  out=$(_psql_tx "$url" "$sql" | grep -vE '^(BEGIN|ROLLBACK)?$' | tail -n 1)
  if [ "$out" = 0 ]; then grn "$id $label (0)"; else red "$id $label (got: ${out:-<no result>})"; fi
}

# has_table <url> <regclass> — 0 if the relation exists.
has_table(){ [ "$(psql "$1" -X -q -t -A -c "select to_regclass('$2') is not null" 2>/dev/null)" = t ]; }
