#!/usr/bin/env bash
# Exit-criteria for P15 — Crime pattern analytics service (FR-010).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: auto.
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p15; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P15 exit-criteria =="

for f in services/analytics/pyproject.toml services/analytics/requirements.lock services/analytics/kavach_analytics/train.py \
         services/analytics/kavach_analytics/risk.py Dockerfile.analytics apps/kavach-api/src/analytics/client.ts \
         apps/kavach-api/src/analytics/risk-raise.ts apps/kavach-api/migrations/010_analytics_fr010.sql; do need_file "$f"; done
preflight_gate P15

# P15-X1
run_ok P15-X1 "analytics pytest + pytest -m db" "cd services/analytics && pytest -q && pytest -q -m db"
# P15-X2
run_ok P15-X2 "kavach-api risk-raise + analytics-client" "npm --workspace apps/kavach-api run test -- risk-raise analytics-client"
# P15-X3  train --all: exit 0 + one JSON line per model (lld/FR-010.md: {model_name, model_version_id, version,
#   training_data_sha256}); registration status CANDIDATE is a DB fact asserted by the db tests, not by stdout.
run_ok P15-X3 "train --all" "cd services/analytics && python -m kavach_analytics.train --all"
python3 - "$CHECK_LOG_DIR/P15-X3.log" <<'PY' && grn "P15-X3 one JSON line per model (7 models)" || red "P15-X3 JSON lines missing for some model"
import json,sys
want={"hotspot_dbscan","hotspot_kmeans","hotspot_kde","forecast_sarima","anomaly_iforest","risk_lr","risk_rf"}
seen=set()
try:
    for line in open(sys.argv[1], encoding="utf-8", errors="replace"):
        line=line.strip()
        if line.startswith("{"):
            try: seen.add(json.loads(line).get("model_name"))
            except Exception: pass
except FileNotFoundError: sys.exit(1)
missing=want-seen
if missing: print("         | missing:", sorted(missing))
sys.exit(1 if missing else 0)
PY
# P15-X4  TG-LICENCE (pip-licenses allow-only)
run_ok P15-X4 "pip-licenses allow-only" \
  "cd services/analytics && pip-licenses --from=mixed --partial-match --allow-only=\"MIT;BSD;Apache;PostgreSQL;ISC;Python Software Foundation;Mozilla Public License 2.0;GNU Lesser General Public License\""

# Plan verification_commands
run_ok P15-V "analytics auth tests" "cd services/analytics && pytest -q tests/test_auth.py"
run_ok P15-V "verify.sh + contracts + error codes" \
  "bash docs/spec/ap-kavach/data-model/verify.sh && python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-error-codes.mjs services/analytics"

human_note "reviewer: time-ordered splits, fixed seeds; holdout failures never fixed by retuning against the holdout (FR-010 O-2)"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P15 exit-criteria met' || echo 'RED — P15 not complete') =="
exit $fail
