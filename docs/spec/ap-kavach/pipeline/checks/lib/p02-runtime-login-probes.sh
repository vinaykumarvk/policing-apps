#!/usr/bin/env bash
# P02-X3 — FR-015 TC-070..TC-078 destructive-statement probes as the domain RUNTIME logins (CAV-B05, WP-6).
# Source of the statements: docs/spec/ap-kavach/lld/FR-015-tests.md "Database roles (WP-6)" (TC-071..TC-074, TC-078)
# and its "SQL invariant queries (must return 0)" (ownership / TRUNCATE-TRIGGER-REFERENCES / audit UPDATE-DELETE).
# TC-070 (bootstrap idempotent), TC-075/076 (suite as runtime, default privileges) and TC-077 (startup guard) are
# integration cases covered by P02-X2/X5 (package + app suites), not by this probe.
#
# Inputs (env; local throwaway DBs built by migrate-as-migrator + grants, e.g. the ai-signoff test global setup):
#   P02_PROBE_DOPAMS_URL    postgres://dopams_api:<pw>@localhost:<port>/dopams
#   P02_PROBE_FORENSIC_URL  postgres://forensic_api:<pw>@localhost:<port>/forensic
#   P02_PROBE_SM_URL        postgres://sm_api:<pw>@localhost:<port>/social_media
# Every statement runs in BEGIN..ROLLBACK (lib/sql-probe.sh) and only against local URLs.
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
. docs/spec/ap-kavach/pipeline/checks/lib/sql-probe.sh

command -v psql >/dev/null || { red "psql not installed"; exit 1; }

for pair in DOPAMS:dopams_api FORENSIC:forensic_api SM:sm_api; do
  IFS=: read -r key login <<<"$pair"; var="P02_PROBE_${key}_URL"
  need_url "$var" || continue
  url="${!var}"
  who=$(psql "$url" -X -q -t -A -c "select current_user" 2>&1)
  [ "$who" = "$login" ] && grn "connected as $login" || { red "$var connects as '$who', expected runtime login $login"; continue; }
  # TC-071 runtime cannot disable triggers
  deny TC-071 "$url" "$login: ALTER TABLE ai_output DISABLE TRIGGER ALL"   "ALTER TABLE ai_output DISABLE TRIGGER ALL"
  # TC-072 runtime cannot truncate / DDL
  deny TC-072 "$url" "$login: TRUNCATE ai_signoff"                         "TRUNCATE ai_signoff"
  deny TC-072 "$url" "$login: CREATE TABLE"                                "CREATE TABLE p02_probe_x(i int)"
  # moved/amended 2026-12-02 (P02 findings B/D): deny TC-074 "$url" "$login: INSERT INTO ai_output_use"                   "INSERT INTO ai_output_use (output_id, subject_ref) VALUES (gen_random_uuid(), 'p02-probe')"
  # moved/amended 2026-12-02 (P02 findings B/D): deny TC-074 "$url" "$login: SELECT FROM ai_output_use"                   "SELECT count(*) FROM ai_output_use"
  deny TC-078 "$url" "$login: DELETE FROM ai_output"                       "DELETE FROM ai_output"
  deny TC-078 "$url" "$login: UPDATE ai_signoff SET basis"                 "UPDATE ai_signoff SET basis = 'x'"
  for at in audit_event audit_log; do
    has_table "$url" "$at" || continue
    deny TC-071 "$url" "$login: ALTER TABLE $at DISABLE TRIGGER ALL"     "ALTER TABLE $at DISABLE TRIGGER ALL"
    deny TC-072 "$url" "$login: TRUNCATE $at"                            "TRUNCATE $at"
    deny TC-072 "$url" "$login: DROP TABLE $at"                          "DROP TABLE $at"
  # moved/amended 2026-12-02 (P02 findings B/D): deny TC-073 "$url" "$login: DELETE FROM $at (append-only)"           "DELETE FROM $at"
    # UPDATE probed via privilege (incl. group membership) to stay column-agnostic
    zero TC-073 "$url" "$login has no UPDATE/DELETE on $at (append-only, AT-FR015-21)" \
      "SELECT (has_table_privilege(current_user,'$at','UPDATE') OR has_table_privilege(current_user,'$at','DELETE'))::int"
  done
  # FR-015-tests SQL invariants (must return 0), :app = current_user
  zero INV "$url" "$login owns no objects" \
    "SELECT count(*) FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner JOIN pg_namespace n ON n.oid = c.relnamespace WHERE r.rolname = current_user AND n.nspname NOT IN ('pg_catalog','information_schema')"
  zero INV "$url" "$login holds no TRUNCATE/TRIGGER/REFERENCES" \
    "SELECT count(*) FROM information_schema.role_table_grants WHERE grantee = current_user AND privilege_type IN ('TRUNCATE','TRIGGER','REFERENCES')"
  zero INV "$url" "$login cannot UPDATE/DELETE audit rows" \
    "SELECT count(*) FROM information_schema.role_table_grants WHERE grantee = current_user AND table_name IN ('audit_event','audit_log') AND privilege_type IN ('UPDATE','DELETE')"
done

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P02-X3 runtime-login probes' || echo 'RED — P02-X3 runtime-login probes') =="
exit $fail
