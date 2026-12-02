#!/usr/bin/env bash
# P12-X3 — FR-012-legacy §10 SQL invariants (must return 0 after any app test), on each domain TEST DB.
# Source: docs/spec/ap-kavach/lld/FR-012-legacy-enforcement.md §10 "SQL invariants". Read-only.
# :cutover is P12_CUTOVER (default '-infinity' = every confirmed AI-originated row on a test DB must be linked).
# Inputs (env; local throwaway DBs after the P12 suites, migrated with ai-signoff 001+002+003):
#   P12_PROBE_DOPAMS_URL  P12_PROBE_FORENSIC_URL  P12_PROBE_SM_URL   (owner/superuser login: the query reads
#   ai_output_use, which runtime logins cannot read by design — TC-074)
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
. docs/spec/ap-kavach/pipeline/checks/lib/sql-probe.sh
CUT="${P12_CUTOVER:--infinity}"
command -v psql >/dev/null || { red "psql not installed"; exit 1; }

for key in DOPAMS FORENSIC SM; do
  var="P12_PROBE_${key}_URL"; need_url "$var" || continue; url="${!var}"
  has_table "$url" ai_output_use && grn "$key: ai_output_use present (migration 002/001 applied)" || { red "$key: ai_output_use missing"; continue; }
  if has_table "$url" legal_mapping; then
    zero P12-X3 "$url" "$key: approved AI-originated legal_mapping rows without a usable bound output" \
      "SELECT count(*) FROM legal_mapping lm
        WHERE lm.mapping_source IS DISTINCT FROM 'MANUAL' AND lm.confirmed AND lm.confirmed_at > '$CUT'::timestamptz
          AND NOT EXISTS (SELECT 1 FROM ai_output o JOIN ai_output_use u USING (output_id)
                           WHERE o.output_id = lm.ai_output_id AND o.subject_ref = 'legal_mapping:' || lm.mapping_id
                             AND ai_output_is_usable(o.output_id))"
  else
    echo "  n/a  $key: no legal_mapping table — invariant 1 not applicable"
  fi
  zero P12-X3 "$url" "$key: outputs consumed for a different subject" \
    "SELECT count(*) FROM ai_output_use u JOIN ai_output o USING (output_id) WHERE o.subject_ref IS DISTINCT FROM u.subject_ref"
done

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P12-X3 legacy invariants' || echo 'RED — P12-X3 legacy invariants') =="
exit $fail
