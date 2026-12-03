# P13 escalation — operator inputs missing; pre-existing RED criteria; oracle notes

*Phase P13 (FR-004 natural-language query over CCTNS), branch `ap-kavach-p13`, 2026-12-03. Executor: phase-executor (Claude Opus 5.5). Evidence: `docs/reviews/ap-kavach-P13-evidence.md`.*

The implementation is complete and every criterion that does not need an operator input or a pre-existing fix is GREEN
when run (evidence §4). The session ends here per `escalate_when` because two `before_exit` operator inputs are absent.

## E-1 Operator input missing: LLM API key (chat) for TS-FR004-ACC-01 — blocks P13-X2, P13-X4 (NFR-1 case)

- No provider key is present in the executor environment (checked: `OPEN_AI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` unset; no `llm_provider_config` row). No real LLM call was made in this phase; every suite uses the scripted gateway (`apps/kavach-api/test/helpers/query-env.ts` `stubGateway`).
- `scripts/eval.ts` refuses to run a real-gateway set without a provider (`[EVAL] operator input missing: no LLM provider is configured`), and `src/__tests__/perf/query-latency.test.ts` fails its NFR-1 case with `operator input missing: no LLM API key …` (never skips).
- **Operator action:** export ONE of `OPEN_AI_API_KEY` (+ optional `OPEN_AI_MODEL`), `ANTHROPIC_API_KEY` (+ `ANTHROPIC_MODEL`), `GEMINI_API_KEY` (+ `GEMINI_MODEL`) in the driver shell only (never a file), then run `bash docs/spec/ap-kavach/pipeline/checks/p13.sh`. Only synthetic data reaches the provider and every part is PII-masked by the gateway (PPB-001 stays open: residual Telugu-name-without-cue risk, LLD D-4.10).

## E-2 Operator input missing: held-out SEALED question set (50) — blocks P13-X2, the file gate of p13.sh, TC-004-58

- `apps/kavach-api/eval/sets/sealed.v1.json` does not exist and was never created, read or seen by the executor. `p13.sh` therefore stops at its artifact pre-flight (`missing/too-small: apps/kavach-api/eval/sets/sealed.v1.json`); all other criteria were run with `CHECK_FULL=1`.
- Expected format (LLD FR-004 §13.1): JSON array of exactly 50 `{id, language: "en"|"te", question, expected_sql, expected_result: {columns, rows, orderSensitive}, expects_docs: false, scope_paths: ["ap"]}`, ≥ 15 Telugu, ≥ 10 paraphrase pairs; `expected_result` computed on D-SIM-1K (`generate --seed 42 --firs 1000 --profile train`) with `npm --workspace apps/kavach-api run load-eval-sets -- --set SEALED --compute-expected` (author time, operator only — it rewrites the file) and frozen.
- **Operator action:** place the file, then `npm --workspace apps/kavach-api run test -- sealed-separation` (TC-004-58: 0 overlap with `apps/kavach-api/prompts/**`) and `npm --workspace apps/kavach-api run eval -- --set SEALED` (exit 0 iff ≥ 45/50). Accuracy shortfalls are repaired only within the TUNING few-shot set / a new prompt version, never by editing the sealed file.
- `eval --record` needs FR-013's `recordLlmRouteRun` (P17); until then `--record` exits 1 with a message (plan: "--record once P17 lands").

## E-3 Pre-existing RED outside P13's scope (no new failures added)

| Criterion | State on base `8fc239b` | State on P13 HEAD | Note |
|---|---|---|---|
| P13-X5 `npm --workspace apps/api run test` | 11 known failures (`docs/reviews/P08-puda-known-failures.txt`, P08 escalation) | the same 11, **0 new** (JSON diff, evidence §3) | coordinator decision after P08: "no new PUDA failures versus base"; exit code stays 1 |
| P13-V `contracts/validate.py` | FAIL: `TEST_HOOK_SLEEP_MS` read in `apps/kavach-api/src` not in env-contract (P10) | same single problem | P13 adds no env var |
| P13-V `check-error-codes apps/kavach-api` | 5 literals from P10 (`STATION_NOT_MAPPED`, `CRIME_DETAILS_MISSING`, `DATE_TIME_INVALID`, `VERSION_BEHIND`) | same 5 | the checker does not parse list-form `reason_codes`; P13's `PARSE_ERROR` reason is declared in error-taxonomy l.87 |

Requested: an amendment (or fix in the owning phase) for `TEST_HOOK_SLEEP_MS` and the P10 DLQ reason literals, and for the checker to read `reason_codes` lists.

## E-4 Oracle notes (no oracle edited)

1. **CCTNS_DB_UNAVAILABLE.** `api.openapi.yaml` `kavachAskQuestion` now lists `CCTNS_DB_UNAVAILABLE` (LLD amendment A-4 applied to the contract), while LLD D-4.16 and TC-004-55 still say 500 `INTERNAL_ERROR`. Implemented: 500 `INTERNAL_ERROR` (LLD + test spec). Requested: decide whether the LLD/test move to 503 `CCTNS_DB_UNAVAILABLE`.
2. **D-NLSQL fixture path.** acceptance-cases.yaml (l.83) names `packages/api-core/src/__tests__/fixtures/nl-sql/scope-escape.v1.json` (FX-004-01..15); the plan/LLD name `apps/kavach-api/eval/sets/scope-escape.v1.json`. Implemented the plan/LLD file with FX-004-01..15 (semantics inferred from the AT cases that cite them) + 21 more items (36). Requested: align the acceptance fixture path.
3. **UI composition.** LLD §12.1/§12.2 compose SCR-002 from `@puda/nl-assistant` `NlQueryPanel`; its panel lacks the SCR-002 behaviours (labelled field + validation, still-working, Rephrase refill/focus, Try-again resubmit, 200-row cards). The console is built from kavach-ui components with the same contract (`apps/kavach-ui/src/views/QueryConsole.tsx`); the P08 nl-assistant extensions are unchanged. Requested: accept or amend §12.1.
4. **Test-harness container names.** `src/__tests__/db-env.ts` / `kafka-env.ts` use fixed container names (`p09-kavach-api-test`, `p10-kafka-test`); making them overridable needs env vars that env-contract does not list (validate.py closure), so the override was removed again. Concurrent executors must serialise kavach-api suite runs. Requested: a test-only env-contract category or an amendment.

## Resolution (2026-12-03)

E-3 resolved by the P11 merge and the shared PUDA known-failure helper (P13-X5 and P13-V now GREEN). E-4.1..E-4.4
decided as LLD FR-004 AM-004-2, -3, -1, -4 and implemented (`08a77ca`). Open: E-1 (LLM key) and E-2 (SEALED set) —
operator inputs; they are the only RED criteria of `p13.sh` (sealed file gate, P13-X2, real-LLM case of P13-X4).
