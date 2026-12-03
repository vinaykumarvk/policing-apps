# P17 escalation — operator before_exit inputs missing; model gate RED as a model result

*Status: OPEN — operator decision needed. Branch `ap-kavach-p17`. Check run `p17-20261203-173500` (exit 1). No oracle edited.*

## 1. Trigger (escalate_when)
"Operator before_exit input not available: LLM API key (recorded SEALED/MIXED runs)". No OPEN_AI_API_KEY /
ANTHROPIC_API_KEY / GEMINI_API_KEY in the environment, and the operator sets `apps/kavach-api/eval/sets/sealed.v1.json`
and `mixed.v1.json` are absent (same as release blockers RB-P13 / RB-P14). `eval.ts --set SEALED --record` prints
`[EVAL] operator input missing: the held-out SEALED question set … is not present`. The `--record` path is implemented
and tested with stub values (TC-040/041); it has not recorded a real measurement.

## 2. P17-X1 is RED as a model result (not a code defect — no repair attempted)
Hold-out gate (train seed 42/450k, hold-out seed 43/150k): hotspot_dbscan RECALL 0.500 < 0.75, hotspot_kmeans all three
metrics, anomaly_iforest PRECISION 0.790 < 0.80 → REJECTED (T-MV-02). hotspot_kde, forecast_sarima (median 0.720, share
0.987), risk_lr, risk_rf APPROVED. Consequence: **no APPROVED anomaly_iforest version**. Full table:
`docs/reviews/ap-kavach-P17-evidence.md` §5. Thresholds, features and data were not changed.

## 3. Decisions requested
1. Supply the LLM key (shell env only) and SEALED / MIXED sets; then run
   `npm --workspace apps/kavach-api run eval -- --set SEALED --record && … --set MIXED --record`.
2. Accept the REJECTED analytics models as the recorded outcome, or order a new candidate / new hold-out seed per
   FR-010 O-2 (never retuning against seed 43).
3. Amendment candidates surfaced: grants for evaluation-set registration and DB-level enforcement of "only
   complete_evaluation_run moves status" (evidence §8 R-3); LLD FR-013 D-8 / TC-013 text vs THR-MODEL-FORECAST v4.
