# Test Specification: FR-010 — Crime pattern analytics service
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-010.md` | Suites: TS-FR010-UNIT-01 (pytest), TS-FR010-EVAL-01 (accuracy, run by the FR-013 harness), kavach-api integration for §8*

## Setup
- Python: `cd services/analytics && python3.12 -m venv .venv && . .venv/bin/activate && pip install -r requirements.lock && pip install -e .`.
- Unit tests use in-memory frames built by `tests/factories.py` (seeded numpy `default_rng(0)`), no DB.
- DB tests (`-m db`) need `KAVACH_DATABASE_URL` (fresh kavach DB: shared/* → `001_kavach_schema.sql` → ai-signoff → post-signoff → `009` → `010`) and `CCTNS_TRUTH_DATABASE_URL` (cctns_sim built per FR-002 and loaded with `--seed 42 --firs 20000 --profile train` + `--seed 43 --firs 8000 --profile holdout`). In CI `DB_READY` must be true (TH-DB-READY rule).
- The accuracy suite uses the evaluation dataset of FR-002 D-6.

## Test cases

| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-001 | Top head mapping | Unit | `PRP_THF`, `CAW_POC`, `OTH` | `PRP`, `CAW`, `OTH`; unknown prefix → `ValueError` |
| TC-002 | IST week start | Unit | `2025-01-05T18:31:00Z` (= Mon 00:01 IST) | `2025-01-06`; `2025-01-05T18:29:00Z` → `2024-12-30` |
| TC-003 | Fourier exog | Unit | `t = 0..3`, K=2, period 52 | 4×4 matrix; column order sin1, cos1, sin2, cos2; values match closed form to 1e-12 |
| TC-004 | Time split guard (AC-013-4) | Unit | `assert_time_ordered(train_max=2025-01-06, test_min=2025-01-06)` | raises `ValueError("TIME_SPLIT_VIOLATION")`; `2025-01-05` vs `2025-01-06` passes |
| TC-005 | No random splits in code | Unit | grep `kavach_analytics/` for `train_test_split|ShuffleSplit|KFold\(` | 0 matches |
| TC-006 | DBSCAN finds planted cluster | Unit | 30 points within 300 m of a centre + 200 uniform background points over 20×20 km | exactly 1 cluster; polygon contains the centre; `fir_count` 28–32; noise not clustered |
| TC-007 | DBSCAN eps in metres | Unit | two points 390 m apart, `eps_m=400`, `min_pts=2` | same cluster; at 410 m apart → noise |
| TC-008 | KMEANS k rule + small clusters dropped | Unit | n=200, `k_div=40` | `k = 5`; clusters with < 5 points absent |
| TC-009 | Polygon degenerate cases | Unit | 2 identical points; 3 collinear points | MultiPolygon/Polygon valid (`shapely.is_valid`), area > 0 |
| TC-010 | KDE top cells | Unit | 1 000 points | ≤ 500 rows; `cluster_no` 1 = highest density; cells are 0.01° squares |
| TC-011 | Hotspot determinism | Unit | same input twice | identical result rows (geometry WKT, counts, order) |
| TC-012 | Weekly counts fill gaps | Unit | events in weeks 1 and 3 | week 2 count 0 |
| TC-013 | STL only with ≥ 104 weeks | Unit | 103-week series; 156-week series | components NULL; components non-NULL and `trend+seasonal+resid = count` (1e-6) |
| TC-014 | Forecast shape and clipping | Unit | Poisson series mean 0.4, 156 weeks | 4 rows; `0 ≤ lower_80 ≤ predicted ≤ upper_80`; 2 dp |
| TC-015 | Forecast fallback | Unit | constant-zero series | no exception; fallback order `(0,0,0)` used; log contains series key |
| TC-016 | Forecast accuracy on simulated series (D-3 evidence) | Unit (slow mark) | 30 simulated series mean 5/week, 15 % seasonality, seed 0, protocol §7.2 on synthetic arrays | mean MASE < 0.85 |
| TC-017 | Anomaly features | Unit | trailing mean 0.5, y = 9 | `f1 = (9−0.5)/sqrt(1.5)`; `f2 = −log10(sf(8, 0.6))` capped 50 |
| TC-018 | Anomaly threshold selection | Unit | scores + labels where precision ≥ 0.90 first reached at s = 0.71 | threshold 0.71; no threshold reaches 0.90 → max-precision threshold |
| TC-019 | Risk features exact list (BR-G7) | Unit | `risk.FEATURES` | equals the 14 names of LLD §6.4 in order; no name matches `/caste|religion|community|name|surname|house|gender|district|dist_cd/i` |
| TC-020 | Index FIR rule | Unit | person with accused FIRs on 2023-01-10, 2023-06-01, 2025-03-01 | index FIRs: 2023-01-10 and 2025-03-01 (2023-06-01 is within 365 d); label of first index = 1 |
| TC-021 | Prior features | Unit | accused FIRs 2022-02-01 and 2023-06-01 (index) | `prior_366_1095 = 1`, `prior_count_3y = 1` |
| TC-022 | LR contributions sum | Unit | fitted LR on factory data, 50 rows | `baseline + Σ contributions = predict_proba` within 1e-6; zero feature deviation → zero contribution |
| TC-023 | RF contributions sum | Unit | fitted RF (n_estimators=20) | same identity within 1e-6 |
| TC-024 | Risk threshold selection uses time-ordered validation | Unit | units with index dates 2022–2024 | validation = last 20 % by date; chosen threshold has validation precision ≥ 0.85; `assert_time_ordered` called |
| TC-025 | Estimator determinism | Unit | train risk_rf, anomaly_iforest twice on the same frame | identical `predict_proba` / scores (bitwise) |
| TC-026 | Registration | DB | `register_candidate` twice on the same day | versions `<yyyymmdd>.1`, `<yyyymmdd>.2`; status `CANDIDATE`; `training_data_sha256` = recomputed hash; `artifact_uri` file exists; `params.features`, `params.threshold` present for risk |
| TC-027 | Concurrent registration | DB | 2 threads register the same model_name | distinct versions, no unique violation |
| TC-028 | Loader parity (D-4) | DB | 2 000 FIRs ingested through FR-009 into the analytics store **and** read from CCTNS | `load_firs_analytics` == `load_firs_cctns`; `load_accused_analytics` == `load_accused_cctns` (sorted, dtypes equal) |
| TC-029 | Serving never opens the truth DB | Unit | import graph of `app.py`, `scheduler.py` | `db.truth_connect` not referenced (AST scan) |
| TC-030 | Auth | Integration (FastAPI TestClient) | no token; wrong token; right token | 401 `AUTHENTICATION_REQUIRED` ×2; 200 |
| TC-031 | Validation | Integration | AN-001 `windowTo < windowFrom`; window 400 d; `eps_m=50`; `method=FOO`; `crimeHead=XYZ` | 400 `VALIDATION_ERROR` each |
| TC-032 | No approved model | Integration (DB) | AN-001 with only CANDIDATE versions | 503 `ANALYTICS_UNAVAILABLE`, `reason NO_APPROVED_MODEL`; no rows written |
| TC-033 | AN-001 writes results with params | Integration (DB) | APPROVED `hotspot_dbscan`, override `eps_m=600` | rows have the serving `model_version_id`, `params.eps_m = 600`; `area_path` = request; only OCCURRENCE FIRs used (a STATION-precision FIR in the area is not counted) |
| TC-034 | AN-002 stores forecasts + STL | Integration (DB) | APPROVED `forecast_sarima`; 160 weeks of data for 2 districts | 4 `forecast_result` rows per (district, head); `trend_component` rows for each district and `ap`; re-run replaces, no duplicates |
| TC-035 | AN-003 anomaly rows | Integration (DB) | APPROVED `anomaly_iforest` | one `anomaly_result` row per station × head for the week; `flagged` = count `is_anomaly` |
| TC-036 | AN-004 population + upsert keeps output link | Integration (DB) | person with an index FIR 10 days ago under node; second call after setting `output_id` | 1 score; second call after setting `output_id` leaves `score` and `output_id` unchanged (AM-010-1: linked rows frozen); a second call on an unlinked row updates `score`; a person whose latest accused FIR is 120 days old is not scored |
| TC-037 | Scheduler lock | Integration (DB) | two scheduler instances, `daily-trends` due | one runs, the other logs skip |
| TC-038 | MV refresh job | Integration (DB) | empty MV, then job twice | first non-concurrent refresh, second `CONCURRENTLY`; row counts equal `fir_current` aggregation |
| TC-039 | Risk raise job (kavach-api, §8) | Integration (vitest, kavach-api, DB + stub analytics) | stub AN-004 returns 3 scores (2 ≥ threshold) at 02:10 IST (fake clock) | 2 `ai_output` rows `RISK_FLAG`, status `PENDING_REVIEW`, `requested_by` `system:risk-scoring`, `subject_ref` `risk_score:<mv>:<person>`; `risk_score.output_id` set for those 2; audit `analytics.risk.score` ALLOWED; second tick same day does nothing |
| TC-040 | Risk view hides unsigned scores (CAV-B09) | Integration (DB) | after TC-039 | `v_risk_score_usable` 0 rows; after a CONCUR sign-off (FR-012 path) on one output → 1 row; after REJECT on the other → still 1 |
| TC-041 | Review rule R-1 | Unit (kavach-api) | grep `apps/kavach-api/src/routes` for `analytics.risk_score` | 0 matches |
| TC-042 | Analytics down during risk job | Integration | stub AN-004 → 503 | no outputs; audit outcome ERROR; next tick retries within 02:00–02:59 |
| TC-043 | Hotspot protocol metrics | Unit | hand-built unit: 20 candidate cells, 2 planted hotspots, predicted polygons covering 1 | top set size `ceil(0.1×20)=2`; precision/recall/PAI equal hand-computed values |
| TC-044 | Forecast protocol rows | Unit | 3 synthetic series, one constant | 3 series rows + `ALL` = max; constant series `value 0`, listed in `failure_modes`; `passed` false iff any series ≥ 1.0 |
| TC-045 | Anomaly protocol | Unit | labels/scores fixture | PRECISION, RECALL, FPR and z>3 baseline equal hand-computed values |
| TC-046 | Risk protocol + fairness | Unit | fixture with 2 districts × 2 genders | metrics incl. AUC; baseline = better of majority and prior rule per metric; fairness rows for every group × {PRECISION, RECALL, FPR, SELECTION_RATE} with support |
| TC-047 | Accuracy thresholds (AC-010-5) | Accuracy (TS-FR010-EVAL-01) | evaluation dataset (FR-002 D-6), `python -m kavach_analytics.evaluate --all --ci` (FR-013) | each model meets THR-MODEL-*; failing model → `REJECTED`, exit 1; every metric row has `baseline_value` and label synthetic; fairness rows for risk models |
| TC-048 | Registry completeness (AC-010-6) | DB | after `train.py --all` | 7 `model_version` rows (`hotspot_dbscan`, `hotspot_kmeans`, `hotspot_kde`, `forecast_sarima`, `anomaly_iforest`, `risk_lr`, `risk_rf`), all CANDIDATE with non-null `training_data_sha256` |

## SQL invariants (return 0)
```sql
-- every hotspot row records the parameters used (D-11)
SELECT result_id FROM analytics.hotspot_result WHERE params = '{}'::jsonb;
-- forecasts only from forecast models; bounds ordered
SELECT 1 FROM analytics.forecast_result WHERE NOT (lower_80 <= predicted AND predicted <= upper_80 AND lower_80 >= 0);
-- top-level heads only in forecasts / anomalies / trends
SELECT 1 FROM analytics.forecast_result WHERE crime_head_cd NOT IN ('BOD','PRP','CAW','ECO','RTA','OTH');
SELECT 1 FROM analytics.anomaly_result  WHERE crime_head_cd NOT IN ('BOD','PRP','CAW','ECO','RTA','OTH');
-- a linked risk score points at a RISK_FLAG output of the same person
SELECT 1 FROM analytics.risk_score r JOIN ai_output o ON o.output_id = r.output_id
 WHERE o.output_type <> 'RISK_FLAG' OR o.subject_ref <> 'risk_score:' || r.model_version_id || ':' || r.person_ref;
-- FR-010 never creates non-CANDIDATE versions (checked right after train.py, before evaluation)
SELECT 1 FROM kavach.model_version WHERE status <> 'CANDIDATE' AND model_type <> 'LLM_ROUTE' AND created_at > :train_started_at AND NOT EXISTS
 (SELECT 1 FROM kavach.evaluation_run e WHERE e.model_version_id = model_version.model_version_id);
```

## Verification commands
```bash
cd services/analytics && pytest -q                                    # TS-FR010-UNIT-01 (TC-001..025, 029..031, 043..046)
cd services/analytics && pytest -q -m db                              # TC-026..028, 032..038, 048
npm --workspace apps/kavach-api run test -- risk-raise                # TC-039..042
cd services/analytics && python -m kavach_analytics.train --all && python -m kavach_analytics.evaluate --all --ci   # TS-FR010-EVAL-01 (TC-047)
```

## Coverage checklist
- [x] each algorithm happy path + determinism · [x] auth valid/invalid · [x] validation boundaries · [x] no-approved-model failure · [x] external failure (analytics down for risk job) · [x] concurrency (registration, scheduler lock, risk link race via `output_id IS NULL`) · [x] sign-off gate interplay (CAV-B09) · [x] BR-G7 feature guard · [x] time-split guard · [x] SQL invariants
