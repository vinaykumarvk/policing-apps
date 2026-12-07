# Test Specification: FR-013 — Evaluation harness
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-013.md` | Suites: TS-FR010-EVAL-01 (gate), TS-FR013-INT-01, TS-FR013-E2E-01 (+ white-box unit/integration below)*

## Setup
- **kavach DB** (TH-DB-READY): fresh `kavach-db:pg15`; migrations shared → 001 → ai-signoff → post-signoff → 009 → 010 → 013; bootstrap grants. **cctns_sim DB**: FR-002 migrations, `generate -- --seed 42 --firs 30000 --profile train` and `--seed 43 --firs 10000 --profile holdout` (small fixture; the full gate uses 450k/150k).
- Python: `services/analytics/tests/conftest.py` fixtures `kavach_conn`, `truth_conn`, `model_version(name, status)`, `eval_set(family)`, and a **stub protocol** (`monkeypatch` of `protocols.<family>.run`) returning a fixed `ProtocolResult` so harness logic is tested without heavy models.
- Node: `apps/kavach-api` vitest with `createApp` in-process, sessions minted by the test SSO helper (FR-001 D-2 pattern) for roles `platform_administrator`, `sp`, `analyst`, `sho`; analytics replaced by an `undici` MockAgent (or a local fastify stub) unless the test says "real analytics".

## Test cases

| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-001 | Register analytics sets | Integration (py `test_eval_sets.py`) | `evaluate --register-sets` | 4 rows `hotspot/forecast/anomaly/risk-holdout`, version `v1`, sha256 64 hex, provenance synthetic, `generator_run_id` = holdout run, `split_rule` texts per LLD §4.2 |
| TC-002 | Re-register unchanged | Integration | run again | no new rows |
| TC-003 | Re-register after data change | Integration | inject 5 FIRs dated 2025-06 (FR-002 `inject.ts` with date override fixture), register | each family gets `v2` with a different sha; `v1` unchanged |
| TC-004 | sha deterministic | Unit | build frames twice | identical sha |
| TC-005 | LLM sets hash rule | Integration (ts `evaluation-sets.test.ts`) | 3 SEALED + 2 MIXED questions; `register-eval-sets.ts`; reorder insert order and re-run | `llm-sealed v1`, `llm-mixed v1`; second run adds nothing (sha by `question_id` order) |
| TC-006 | Set hash mismatch fails run (D-6) | Integration (py) | tamper: change `sha256` of `risk-holdout v1` then evaluate risk | run `FAILED` (T-ER-02), `finished_at` set, `passed` NULL, 0 metric rows, model status unchanged, log `EVAL_SET_HASH_MISMATCH` |
| TC-007 | Pass on CANDIDATE → APPROVED; previous APPROVED → RETIRED (T-ER-01, T-MV-01, T-MV-03) | Integration (py `test_evaluate_transitions.py`) | stub protocol all above threshold; existing APPROVED v_old | run COMPLETED passed=true; new version APPROVED; v_old RETIRED; `verdict.transitions = ["T-MV-03","T-MV-01"]`; `uat_report_uri = /api/v1/evaluation/runs/<id>/report` |
| TC-008 | Fail on CANDIDATE → REJECTED (T-MV-02) | Integration | RECALL 0.70 | COMPLETED passed=false; REJECTED; previous APPROVED untouched; log `MODEL_BELOW_THRESHOLD`; report `verdict.shortfall` lists RECALL |
| TC-009 | Re-evaluate APPROVED, fails → REJECTED + reinstate (T-MV-04, T-MV-05) | Integration | APPROVED v2, RETIRED v1 (older), RETIRED v0 (oldest); new run fails | v2 REJECTED, v1 APPROVED, v0 RETIRED; old runs of v2 unchanged |
| TC-010 | Re-evaluate APPROVED, fails, no RETIRED | Integration | only v2 | v2 REJECTED; no APPROVED for the model; transitions `["T-MV-04"]` |
| TC-011 | Re-evaluate APPROVED, passes | Integration | | COMPLETED passed=true; no status change; transitions `[]` |
| TC-012 | RETIRED / REJECTED never change | Integration | evaluate RETIRED (pass and fail) and REJECTED (pass) via `--eval-set` | runs COMPLETED; statuses unchanged (forbidden RETIRED→REJECTED, REJECTED→*) |
| TC-013 | Forecast per-series rows | Integration | stub forecast result: 156 series, one at 1.02 | 157 MASE rows (156 series + `ALL` = 1.02), every row threshold 1.0; passed=false; `ALL` max equals max(series) |
| TC-014 | Forecast all < 1.0 | Integration | max 0.97 | passed=true |
| TC-015 | Pass rule direction (D-8) | Unit (`test_pass_rule.py`) | MASE 1.0 vs threshold 1.0; PRECISION 0.80 vs 0.80; FPR with NULL threshold | MASE fails (strict <); PRECISION passes (≥); FPR ignored |
| TC-016 | Fairness rows (BR-G7) | Integration | risk stub with fairness for DISTRICT ×26 and GENDER ×3 | rows in `fairness_metric`; none for non-risk models; report lists groups with |Δrecall| or |ΔFPR| > 0.10 under failure modes |
| TC-017 | Exception → FAILED (T-ER-02) | Integration | protocol raises `ValueError("TIME_SPLIT_VIOLATION")` | FAILED, no metrics, model unchanged |
| TC-018 | Time-split guard real protocol | Unit | call risk protocol with test frame overlapping train max | raises `TIME_SPLIT_VIOLATION` |
| TC-019 | Cancel mid-run (D-9, T-ER-03) | Integration | stub protocol calls `should_stop()` after the API cancel | run ABORTED (by API); harness writes nothing; completion function never called; model unchanged |
| TC-020 | Late completion refused | Integration | set run ABORTED between metric insert and `complete_evaluation_run` | function raises P0001 `CONFLICT`; transaction rolled back (0 metric rows); run stays ABORTED |
| TC-021 | COMPLETED needs a verdict | DB | `SELECT kavach.complete_evaluation_run(run, NULL, '{}', 'x')` | P0001 `CONFLICT`; run still RUNNING |
| TC-022 | Single RUNNING per version+set (D-2) | DB | two inserts RUNNING same pair | second fails 23505 `ux_eval_run_running`; different set → allowed |
| TC-023 | Concurrent API starts | Integration (ts `evaluation.test.ts`, real analytics in-process on test DB) | 5 parallel `POST /runs` same version | exactly one 202; four `409 EVALUATION_RUN_IN_PROGRESS` |
| TC-024 | Start — admin only (TS-FR013-INT-01) | Integration | `sp`, `analyst`, `sho` sessions | 403 `FORBIDDEN`; no row; audit `evaluation.run` outcome DENIED |
| TC-025 | Start — happy path | Integration | admin, `{modelVersionId}` | 202, status RUNNING, `evalSetId` = latest family set; analytics stub received `{evalRunId (uuid), modelVersionId, evalSetId, triggeredBy: <admin id>}`; audit ALLOWED |
| TC-026 | Start — svc_ci | Integration | `Authorization: Bearer $KAVACH_CI_TOKEN` | 202, `triggered_by = 'ci'`; same token on `POST /runs/{id}/cancel` → 401 |
| TC-027 | Start — validation | Integration | extra key; non-uuid; LLM_ROUTE model; set of another family | 400 `VALIDATION_ERROR` each |
| TC-028 | Start — not found | Integration | unknown model; unknown set; family without any set | 404 `NOT_FOUND` |
| TC-029 | Start — analytics down | Integration | stub refuses connection / 500 / 6 s delay | 503 `ANALYTICS_UNAVAILABLE`, `Retry-After: 30`; **no** `evaluation_run` row |
| TC-030 | Start — in progress pre-check | Integration | existing RUNNING row | 409 `EVALUATION_RUN_IN_PROGRESS` with `details.evalRunId`; analytics not called |
| TC-031 | Cancel | Integration | admin on RUNNING; on COMPLETED; unknown id; `sp` | 200 ABORTED + `finished_at`; 409 `CONFLICT`; 404 `NOT_FOUND`; 403 `FORBIDDEN`; audit `evaluation.cancel` |
| TC-032 | Watchdog (T-ER-03) | Integration (worker job) | run with `started_at = now() - 2h`, timeout 3600; another 10 min old | first ABORTED with audit `evaluation.abort` actor `system:evaluation-watchdog`; second untouched |
| TC-033 | Watchdog config | Unit | `EVALUATION_RUN_TIMEOUT_S=10` / `abc` | worker exits FATAL naming the variable |
| TC-034 | List models | Integration | 3 versions with runs | APPROVED first; `latestRun.metrics` only `ALL` rows; every metric `label: "synthetic"`, `passed` per D-8; allowed for every officer role + analyst; `delegated` → 403 |
| TC-035 | List runs paging | Integration | 7 runs, `limit=3` | 3 pages, newest first, no duplicates; bad cursor → 400 `VALIDATION_ERROR` |
| TC-036 | Get run | Integration | forecast run | all 157 MASE rows with `seriesKey`, set `version`/`sha256`; unknown → 404 |
| TC-037 | UAT report formats | Integration | COMPLETED run; `format=json/html/pdf` | json = stored report incl. method, datasetProvenance, metrics with baseline + `label`, failureModes, verdict; html contains "SYNTHETIC DATA" banner and "synthetic" in every metric row, values escaped (inject `<script>` in a failure-mode string → rendered as text); pdf starts with `%PDF` |
| TC-038 | UAT report states | Integration | RUNNING; FAILED; ABORTED | 409 `CONFLICT`; 404 `NOT_FOUND`; 404 `NOT_FOUND` |
| TC-039 | Report verdict self-check | Integration (py) | force the function to return different transitions (test double of SQL) | harness raises → rollback → FAILED |
| TC-040 | LLM-route recorder | Integration (ts) | `recordLlmRouteRun({modelName:'NL_TO_SQL', promptVersion:'p3', metric:'EXECUTION_ACCURACY', value:0.92})` with a previous COMPLETED p2 at 0.88 | model_version `NL_TO_SQL/p3` (LLM_ROUTE) CANDIDATE→APPROVED; metric baseline 0.88, threshold 0.90; p2 (if APPROVED) → RETIRED |
| TC-041 | LLM-route below threshold | Integration | MIXED_BOTH_CITED 0.9 (threshold 1.0) | REJECTED; `passed=false` |
| TC-042 | CLI exit codes (§5.1) | Integration (py `test_cli.py`) | stubs: all pass / one below / one FAILED / no candidates / LLM name | exit 0 / 1 / 2 / 3 / 3; `--ci` prints `::error title=MODEL_BELOW_THRESHOLD::…` for the below case |
| TC-043 | CLI skips nothing silently | Integration | RUNNING row exists for a model under `--all --ci` | that model `SKIPPED_IN_PROGRESS`; exit 2 |
| TC-044 | Thresholds file in sync (D-7) | Unit | `node services/analytics/scripts/sync-thresholds.mjs --check` | exit 0; altering a threshold in the YAML copy → exit 1 |
| TC-045 | Gate on real models (TS-FR010-EVAL-01) | Accuracy | full gate data (450k/150k) | every analytics model meets its thresholds or the run is REJECTED and exit 1 (CI red); registry has `training_data_sha256`; fairness rows for risk |
| TC-046 | UI — list + synthetic label (TS-FR013-E2E-01) | E2E (Playwright, 360×800 and 1280×800, en + te) | analyst | banner `eval.synthetic_banner` visible; table/cards; every metric row shows "synthetic"/"కృత్రిమ"; no Run button; caption `eval.admin_only` |
| TC-047 | UI — admin run + poll + cancel | E2E | admin; API stubbed via `page.route` | Run → confirm (bottom sheet on mobile) → RUNNING row "Running since…"; poll every 10 s; finished announcement in `aria-live`; Cancel on RUNNING → ABORTED, toast `eval.finished_aborted` |
| TC-048 | UI — errors | E2E | start → 409 / 503 | 409: toast + focus moves to running row; 503: Alert with Retry |
| TC-049 | UI — stuck warning | E2E (clock mocked) | RUNNING for 31 min | `eval.run_stuck` warning |
| TC-050 | UI — a11y and mobile rules | E2E | axe on both viewports; 320 px width | 0 serious/critical; no horizontal overflow; buttons ≥ 44 px; `aria-expanded` on "View metrics"; tabs `aria-pressed` |
| TC-051 | Locale parity | Unit | FR-016 parity script | every `eval.*` key present in `en.ts` and `te.ts` |

## SQL invariants (return 0)
```sql
-- SM-EVALUATION-RUN consistency
SELECT eval_run_id FROM kavach.evaluation_run
 WHERE (status = 'RUNNING'   AND (passed IS NOT NULL OR finished_at IS NOT NULL))
    OR (status = 'COMPLETED' AND (passed IS NULL OR finished_at IS NULL OR uat_report IS NULL))
    OR (status IN ('FAILED','ABORTED') AND (passed IS NOT NULL OR finished_at IS NULL));
-- metrics only on COMPLETED runs
SELECT m.eval_run_id FROM kavach.evaluation_metric m JOIN kavach.evaluation_run r USING (eval_run_id) WHERE r.status <> 'COMPLETED';
-- provenance copied from the set
SELECT r.eval_run_id FROM kavach.evaluation_run r JOIN kavach.evaluation_set s USING (eval_set_id) WHERE r.dataset_provenance <> s.provenance;
-- passed agrees with thresholded rows
SELECT r.eval_run_id FROM kavach.evaluation_run r
 WHERE r.status = 'COMPLETED' AND r.passed <> NOT EXISTS (
   SELECT 1 FROM kavach.evaluation_metric m WHERE m.eval_run_id = r.eval_run_id AND m.threshold IS NOT NULL
     AND ((m.metric = 'MASE' AND m.value >= m.threshold) OR (m.metric <> 'MASE' AND m.value < m.threshold)));
-- forecast ALL row = max of series
SELECT a.eval_run_id FROM kavach.evaluation_metric a
 WHERE a.metric = 'MASE' AND a.series_key = 'ALL'
   AND EXISTS (SELECT 1 FROM kavach.evaluation_metric s WHERE s.eval_run_id = a.eval_run_id AND s.metric = 'MASE' AND s.series_key <> 'ALL')
   AND a.value <> (SELECT max(value) FROM kavach.evaluation_metric s WHERE s.eval_run_id = a.eval_run_id AND s.metric='MASE' AND s.series_key <> 'ALL');
-- at most one APPROVED per model_name
SELECT model_name FROM kavach.model_version WHERE status = 'APPROVED' GROUP BY model_name HAVING count(*) > 1;
-- at most one RUNNING per version + set (index guarantees; belt and braces)
SELECT model_version_id, eval_set_id FROM kavach.evaluation_run WHERE status = 'RUNNING' GROUP BY 1,2 HAVING count(*) > 1;
-- fairness only for person-level models
SELECT f.eval_run_id FROM kavach.fairness_metric f JOIN kavach.evaluation_run r USING (eval_run_id)
  JOIN kavach.model_version mv USING (model_version_id) WHERE mv.model_name NOT IN ('risk_lr','risk_rf');
```

## Verification commands
```bash
cd services/analytics && pytest -q tests/test_eval_sets.py tests/test_evaluate_transitions.py tests/test_pass_rule.py tests/test_cli.py   # TC-001..022, 039, 042, 043
node services/analytics/scripts/sync-thresholds.mjs --check                                                                            # TC-044
npm --workspace apps/kavach-api run test -- evaluation                                                                                 # TS-FR013-INT-01: TC-005, 023..038, 040, 041
cd services/analytics && python -m kavach_analytics.evaluate --all --ci                                                                 # TS-FR010-EVAL-01: TC-045 (full gate data)
npx playwright test --config=e2e/playwright.kavach.config.ts model-evaluation                                                           # TS-FR013-E2E-01: TC-046..050
npm run check:locales                                                                                                                  # TC-051 (FR-016 parity script)
```

## Coverage checklist
- [x] Happy path (TC-007, 025) · [x] every error code used (VALIDATION_ERROR, NOT_FOUND, EVALUATION_RUN_IN_PROGRESS, CONFLICT, ANALYTICS_UNAVAILABLE, FORBIDDEN, 401 family via TC-026, MODEL_BELOW_THRESHOLD) · [x] auth valid/invalid roles + svc_ci · [x] every T-ER and T-MV transition and the forbidden ones (TC-007..012, 019..021) · [x] concurrency (TC-022, 023, 020) · [x] external failure (TC-029) · [x] boundaries (TC-015) · [x] UI states, a11y, mobile, en/te · [x] SQL invariants
