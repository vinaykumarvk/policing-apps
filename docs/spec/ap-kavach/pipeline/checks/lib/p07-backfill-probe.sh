#!/usr/bin/env bash
# P07-X3 — every unit mapped in deploy/hierarchy/org-unit-map.csv has organization_unit.hierarchy_path set
# after migrate + applyHierarchyBackfill (FR-008 §10, CAV-B04). Read-only (SELECTs in BEGIN..ROLLBACK).
# CSV contract (lld/FR-008.md §10.2): header `app,unit_key,node_code`; app in dopams|forensic|social-media;
# unit_key = organization_unit.code (dopams, forensic) or unit_id uuid text (social-media).
# Inputs (env; local throwaway test DBs migrated by each app's scripts/migrate.ts):
#   P07_PROBE_DOPAMS_URL  P07_PROBE_FORENSIC_URL  P07_PROBE_SM_URL
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
. docs/spec/ap-kavach/pipeline/checks/lib/sql-probe.sh
CSV=deploy/hierarchy/org-unit-map.csv
command -v psql >/dev/null || { red "psql not installed"; exit 1; }
[ -s "$CSV" ] || { red "missing $CSV"; exit 1; }
[ "$(head -1 "$CSV" | tr -d '\r')" = "app,unit_key,node_code" ] && grn "$CSV header" || red "$CSV header is not app,unit_key,node_code"

for triple in dopams:DOPAMS:code forensic:FORENSIC:code social-media:SM:unit_id; do
  IFS=: read -r app key col <<<"$triple"; var="P07_PROBE_${key}_URL"
  keys=$(awk -F, -v a="$app" 'NR>1 && $1==a {gsub(/\r/,"",$2); gsub(/'\''/,"",$2); printf "%s'\''%s'\''", (n++?",":""), $2}' "$CSV")
  [ -n "$keys" ] || { red "$CSV has no rows for $app"; continue; }
  need_url "$var" || continue
  zero P07-X3 "${!var}" "$app: mapped units with NULL hierarchy_path" \
    "SELECT count(*) FROM organization_unit WHERE hierarchy_path IS NULL AND ${col}::text = ANY (ARRAY[$keys])"
  zero P07-X3 "${!var}" "$app: mapped units missing from organization_unit (map must match seed)" \
    "SELECT count(*) FROM unnest(ARRAY[$keys]) k WHERE NOT EXISTS (SELECT 1 FROM organization_unit o WHERE o.${col}::text = k)"
done

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P07-X3 backfill probe' || echo 'RED — P07-X3 backfill probe') =="
exit $fail
