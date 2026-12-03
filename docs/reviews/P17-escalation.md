# P17 escalation — operator before_exit input missing (LLM key + SEALED/MIXED sets)

*Status: OPEN only for the operator input. Branch `ap-kavach-p17`. Last check `p17-20261203-200030`: every criterion ok
except "P17-V recorded SEALED + MIXED runs". No oracle edited.*

## Resolved (operator decisions 2026-12-03)
- Model gate RED (first run): resolved by AM-013-2 (P17-X1 = recorded verdicts, P17-X1b = capability coverage) and
  AM-010-2. dbscan, kmeans and iforest stay REJECTED. `anomaly_poisson` was designed on train only and evaluated once on
  fresh hold-out seed 45: precision 0.819, recall 0.845. It is APPROVED, so every capability has an APPROVED version
  (evidence §0).
- Grants finding: resolved by AM-013-1 and implemented in the kavach migrations (`00f9490`).

## Still open (escalate_when: operator before_exit input not available)
No OPEN_AI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY in the environment, and `apps/kavach-api/eval/sets/sealed.v1.json`
and `mixed.v1.json` are absent (RB-P13 / RB-P14). `eval.ts --set SEALED --record` prints "operator input missing". The
`--record` path is implemented and tested with stub values (TC-040/041). To close it, supply the key (shell env only) and
the sets, then run `npm --workspace apps/kavach-api run eval -- --set SEALED --record && … --set MIXED --record`.
