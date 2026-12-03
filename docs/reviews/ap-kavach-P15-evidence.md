# AP KAVACH P15 — Crime pattern analytics service (FR-010): phase-executor evidence

Branch `ap-kavach-p15` (sandbox, not pushed), based on `feat/ap-kavach-p01` (includes `2dcd64b`). Date 2026-12-03.
Executor: phase-executor (Claude Opus 5.5). Check: `bash docs/spec/ap-kavach/pipeline/checks/p15.sh` → see §4.

## 1. Phase-executor block

```text
objective: services/analytics (FR-010) — hotspots (DBSCAN/K-means/KDE), STL trends + D-3 SARIMAX forecast, isolation-forest
  anomalies, LR/RF repeat-offender risk with per-prediction contributions; time-ordered protocols (§7); CANDIDATE-only
  registry + train CLI; INT-ANALYTICS bearer auth; kavach-api analytics client (SR-SERVICE-SCOPE) and the risk-scoring
  worker job raising RISK_FLAG ai_outputs (CAV-B09); migration 010.
changed_files: §2
tests_run: §3
results: p15.sh §4 (X1, X2, X3, X4, V)
traceability_updates: §6 (docs/spec/traceability.json absent — table here)
remaining_risks: §8
verification_gaps: §9
```

### Commits of this phase

| SHA | Subject |
|---|---|
| `59f3352` | services/analytics core — algorithms, protocols, registry, train CLI, unit suite |
| `90b2f88` | migration 010, DB suite (registry, train --all, FR-009 loader parity, AN-001..004, scheduler, MV, invariants) |
| `aade229` | kavach-api analytics client, risk-scoring worker job, Dockerfile.analytics |
| `ee9904c` | review fixes M2, M3, L1, L2, L5, L6, L7; venv outside services/ |
| (this) | evidence + manifest phase record |

## 2. Changed files → spec

| Spec | Files |
|---|---|
| LLD §2, §10 | `services/analytics/{pyproject.toml,requirements.lock,constraints.txt,.gitignore}`, `Dockerfile.analytics` |
| §4 | `kavach_analytics/common/frames.py` (FIR/accused contracts, analytics + CCTNS loaders, FR-009 geo rule, hierarchy mapping) |
| D-1, D-2, D-3 | `common/heads.py`, `common/weeks.py` |
| AC-013-4 | `common/splits.py` (`assert_time_ordered`, `time_split` — no date on both sides) |
| §6.5, D-6, D-10 | `common/registry.py` (advisory-lock versioning, sha256, joblib inside ANALYTICS_ARTIFACT_DIR only, serving version, NoApprovedModel) |
| §6.4 | `common/contributions.py` (LR log-odds → probability; RF Saabas via decision_path), `risk.py` |
| §6.1, AMB-15 | `hotspots.py`, `common/geo.py` (projection, polygons, 0.01° cells, pure-Python H3 res-8) |
| §6.2 | `trends.py` · §6.3 `anomaly.py` |
| §5 | `app.py` (AN-001..004, AN-008; auth middleware before body parsing; ENV-API-CORE envelope) |
| §9 | `scheduler.py` · §6.5 CLI `train.py` · §7 `protocols/{hotspot,forecast,anomaly,risk}_protocol.py` |
| config / db | `config.py` (env-contract vars only, JSON logs), `db.py` (`connect` = kavach_analytics; `truth_connect` READ ONLY, offline only) |
| TH-DB-READY | `devenv.py` (throwaway `p15-analytics-<tag>-*` containers on 127.0.0.1:575xx, removed with volumes) |
| §3.2 | `apps/kavach-api/migrations/010_analytics_fr010.sql` (idempotent over 001/002); `migrate.test.ts` order list + count (10) |
| §5, §11, SR-SERVICE-SCOPE | `apps/kavach-api/src/analytics/client.ts` |
| §8, CAV-B09 | `apps/kavach-api/src/analytics/risk-raise.ts`, `src/worker/jobs.ts` (job registered) |
| tests | `services/analytics/tests/**` (unit 69, db 15, fixture `h3_r8_reference.json`, `helpers/fr009_ingest.ts`), `apps/kavach-api/src/__tests__/{risk-raise,analytics-client}.test.ts`, `helpers/analytics-stub.ts` |
| hygiene | `.gitignore` (`.venv-analytics/`) |

### Interpretations / deviations (no oracle edited)
1. **Hotspot protocol = contract, not LLD §7.1.** THR-MODEL-HOTSPOT v2 / requirements AMB-15 (H3 res-8 cells; precision = top cells
   holding ≥ 1 held-out FIR; recall = planted hotspots intersected by a top cell; PAI ≥ 2.0) supersede the LLD's 0.01° /
   radius-hit / PAI-report-only text; the conductor brief states the same. No Python H3 binding is registered, so
   `common/geo.py` implements the H3 grid (face-gnomonic, Class II aperture-7, hex2d→IJK). Verified against the
   reference h3 4.1.2 in a scratch venv (not a dependency): 60 000 AP points, **0 partition mismatches, centre error
   6e-14°**; 600 recorded vectors are asserted by `tests/test_common.py::test_h3_res8_partition_equals_reference_vectors`.
2. **Forecast pass rule = THR-MODEL-FORECAST v4** (median MASE < 1.0 AND ≥ 95 % of series < 1.0; ALL row = median). TC-044's
   "ALL = max / fails iff any series ≥ 1" text predates the operator decision; TC-044 is implemented against the contract.
   Constant (non-evaluable) series are written with 0/0, listed in failure modes, excluded from median/share.
3. **Analytics DB URL = `ANALYTICS_DATABASE_URL`** (env-contract, login split) — the LLD/test spec still say KAVACH_DATABASE_URL.
4. **Audit action `analytics.risk_score`** (auth-matrix AUTH-AN-004, LLD FR-012 A-8), resource `analytics:risk_score:ap`; the
   job's "already ran today" lookup keys on `detail.runDate` (IST date of the job clock) rather than `created_at`.
5. **forecast_result "UPSERT" = DELETE + INSERT** in one transaction: `kavach_analytics_runtime` holds INSERT/SELECT/DELETE on
   result tables (schema-roles.sql), not UPDATE. risk_score uses ON CONFLICT DO UPDATE on the 4 granted columns only.
6. `ACCUSED_COLUMNS` adds `node_path` (AN-004 filter, risk_score.node_path). AN-004 response adds `modelName`, `version`
   (modelRef of the RISK_FLAG). `TIME_SPLIT_VIOLATION` is an internal `ValueError` message (LLD §11), not an API code.
7. Analytics refuses (400) a body whose path — or `ap` for a state-level call — is outside its own `scopePaths` (defence in depth;
   kavach-api already refuses with OUT_OF_SCOPE before any call).
8. Training excludes holdout-run prior FIRs (serial ≥ 90001, GENERATOR_CARD.md) and refuses a train end ≥ 2025-01-01 when a
   holdout run is loaded.
9. TG-LICENCE: `constraints.txt` pins psycopg 3.2.10 and typing-extensions 4.12.2, whose newer releases publish only a PEP 639
   licence expression that the allow-only list does not match (licences unchanged).
10. Environment: the venv lives at repo-root `.venv-analytics/` (contracts/validate.py scans `services/*` for env reads and
    would otherwise walk site-packages). The check needs it **appended** to PATH so `python3` stays the system one with PyYAML.

## 3. Tests run

| Command | Result |
|---|---|
| `cd services/analytics && pytest -q` | 69 passed (unit: TC-001..025, 029..031, 043..046 + H3, scope, static guards) |
| `cd services/analytics && pytest -q -m db` | 15 passed (TC-026, 027, 028, 032..038, 048, SQL invariants, grants, hotspot idempotence) |
| `npm --workspace apps/kavach-api run test -- risk-raise analytics-client migrate` | 24 passed (TC-039..042, TS-AN-AUTH-01, migrate order) |
| `python -m kavach_analytics.train --all` (local fallback, 20 000 FIRs) | 7 JSON lines, exit 0, ~78 s |
| pip-licenses allow-only | exit 0 |
| `npx tsc --noEmit -p apps/kavach-api/tsconfig.json` | clean |
| `python3 docs/spec/ap-kavach/contracts/validate.py` | PASS |
| `node scripts/check-error-codes.mjs services/analytics apps/kavach-api/src/analytics` | ok, all codes in taxonomy |

No test deleted or skipped; DB tests fail (never skip) when the throwaway databases cannot be built.

## 4. Check script — last output

**Re-run after AM-010-1 (merge `286468c`, frozen linked scores):** `p15.sh` exit 0, GREEN, every criterion ok
(log dir `docs/spec/ap-kavach/pipeline/logs/checks/p15-20261203-154739/`). Earlier run:

Run: `PATH="$PATH:$PWD/.venv-analytics/bin" bash docs/spec/ap-kavach/pipeline/checks/p15.sh` → **exit 0, GREEN**, log dir
`docs/spec/ap-kavach/pipeline/logs/checks/p15-20261203-103507/` (gitignored). P15-X1: 69 passed + 15 passed (`-m db`);
P15-X2: 17 passed; P15-X3: 7 JSON lines (one per model); P15-X4: exit 0; verify.sh 235 passed / 0 failed; validate.py PASS;
error closure ok. No env exported: DBs are self-provisioned throwaway containers.

```text
== P15 exit-criteria ==
  ok   services/analytics/pyproject.toml
  ok   services/analytics/requirements.lock
  ok   services/analytics/kavach_analytics/train.py
  ok   services/analytics/kavach_analytics/risk.py
  ok   Dockerfile.analytics
  ok   apps/kavach-api/src/analytics/client.ts
  ok   apps/kavach-api/src/analytics/risk-raise.ts
  ok   apps/kavach-api/migrations/010_analytics_fr010.sql
  ok   P15-X1 analytics pytest + pytest -m db
  ok   P15-X2 kavach-api risk-raise + analytics-client
  ok   P15-X3 train --all
  ok   P15-X3 one JSON line per model (7 models)
  ok   P15-X4 pip-licenses allow-only
  ok   P15-V analytics auth tests
  ok   P15-V verify.sh + contracts + error codes
  HUMAN reviewer: time-ordered splits, fixed seeds; holdout failures never fixed by retuning against the holdout (FR-010 O-2)
== GREEN — P15 exit-criteria met ==
```

## 5. Model metrics (time-ordered VALIDATION inside the train profile — NOT the holdout)

Holdouts were not touched (seed 43 retired, seed 44 used once for TC-026); the gate on the holdout is FR-013/P17 (TC-047).
Nothing was tuned after seeing these numbers. `train --all --firs 100000 --report …` (seed 42, train profile 2022–2024):

| Model | Validation | Metric vs threshold |
|---|---|---|
| hotspot_dbscan (eps 600 m, min_pts 12) | 6 × 4-week windows (selection windows) | precision@top-decile **0.818** ≥ 0.80 ✔; recall **0.714** < 0.75 ✘; PAI **15.5** ≥ 2.0 ✔ (baseline 0.068 / 0.980 / 0.69) |
| hotspot_kmeans (k_div 20) | same | precision 0.254 ✘; recall 0.714 ✘; PAI 0.90 ✘ |
| hotspot_kde (800 m) | same | PAI 0.735 (report only) |
| forecast_sarima | last 52 train weeks, rolling origin, 156 series | median MASE **0.719** < 1.0 ✔; share < 1.0 **0.904** < 0.95 ✘ (seasonal-naive median 1.020) |
| anomaly_iforest | fit + threshold on weeks before 2024, scored on 2024 | precision **0.929** ✔, recall **1.000** ✔, FPR 0.00015 |
| risk_lr (thr 0.36) | last 20 % of units by index date (threshold chosen here) | precision **0.868** ✔, recall **0.793** ✔, AUC 0.975 |
| risk_rf (thr 0.23) | same | precision **0.872** ✔, recall **0.796** ✔, AUC 0.972 |

At the 20 000-FIR check scale: dbscan 1.00/0.02/5.36, kmeans 0.17/0.11/0.51, forecast median 0.862 / share 0.712,
anomaly 0.940/1.000, risk_lr/rf 0.875/0.814 (AUC 0.976/0.977) — volume-starved for hotspots and forecasts.
Fairness rows (DISTRICT, GENDER × PRECISION/RECALL/FPR/SELECTION_RATE) are in each risk version's `params.validation`.

## 6. Traceability

| Case | Test (file:test) |
|---|---|
| TC-001..005, 012 | `services/analytics/tests/test_common.py` (`test_tc001…`, `test_tc005_no_random_splits_in_code`, `test_tc012…`) |
| TC-006..011 | `tests/test_hotspots.py` |
| TC-013..016 | `tests/test_trends.py` |
| TC-017..025 | `tests/test_anomaly_risk.py` |
| TC-029 | `tests/test_static.py::test_tc029_serving_never_references_truth_connect` |
| TC-030, 031 | `tests/test_auth.py` |
| TC-043..046 | `tests/test_protocols.py` |
| TC-026..028, 032..038, 048, invariants | `tests/test_db.py` |
| TC-039..042 | `apps/kavach-api/src/__tests__/risk-raise.test.ts` |
| TS-AN-AUTH-01 | `tests/test_auth.py` + `apps/kavach-api/src/__tests__/analytics-client.test.ts` |
| AT-FR010-01, 02 | TC-006, TC-033 (STATION FIR excluded), `test_only_occurrence_points_are_clustered` |
| AT-FR010-03 | TC-013, TC-014, TC-034 |
| AT-FR010-04, 05, 08, 10, 11 | protocols TC-043..046 (+ exactly-at-threshold cases); holdout gate = P17 TC-047 |
| AT-FR010-06 | anomaly threshold stored in `params.threshold`, served from the artefact (TC-035) |
| AT-FR010-07 | TC-022, TC-023, TC-036 (contributions in AN-004 response) |
| AT-FR010-09 | P17 (status changes belong to FR-013); FR-010 never writes non-CANDIDATE (`test_static`, TC-048 invariant) |
| AT-FR010-12 | TC-026 (recomputed hash), TC-048 |
| AT-FR010-13 | TC-019, TC-046 (fairness rows) |
| AT-FR010-14 | client failure mapping (`analytics-client.test.ts`); stored-layer reads with `stale` are FR-011 (P16) |

## 7. Review (fresh-context subagent: security + statistical leakage) → fixes

No HIGH findings. Train/holdout separation, label windows, trailing means, rolling origins, auth ordering, SQL
parameterisation and artefact containment were checked and found correct.

| # | Finding | Severity | Resolution |
|---|---|---|---|
| M1 | AN-004 upsert rewrites score/node of a row already linked to a (possibly signed) RISK_FLAG | MEDIUM | **Fixed after amendment AM-010-1** (conductor decision, `2bfe483` merged): `risk.run_score` upsert is `DO UPDATE … WHERE analytics.risk_score.output_id IS NULL`; a frozen row is reported as stored. Amended TC-036 + "signed score never changes on re-score" in `tests/test_db.py::test_tc036_…` |
| M2 | daily-hotspots can duplicate rows across instances / restarts | MEDIUM | Fixed: per-day idempotence check in `scheduler.job_daily_hotspots`; DB test `test_daily_hotspots_precompute_is_idempotent_per_day` |
| M3 | analytics did not require `ap` scope for state-level calls | MEDIUM | Fixed: `_check_scope(None, …)` for anomalies / trends without district; tests in `test_auth.py` |
| L1 | validation metrics optimistic (selection on same windows / threshold split) | LOW | Labelled in `params.validation.note`; §5 states it |
| L2 | train period could reach holdout data | LOW | Fixed: refuse `--train-end ≥ 2025-01-01` when a holdout run exists; warn on multiple train runs |
| L3 | analytics role has full UPDATE on model_version | LOW | Contract grant (schema-roles.sql) — reported; static test guards code |
| L4 | devenv passwords on command lines; fixed container names | LOW | Accepted for throwaway local containers (same as kavach-api db-env.ts); noted |
| L5 | half-configured env silently fell back to throwaway DBs | LOW | Fixed: fail when exactly one URL is set |
| L6 | training error log carried exception text | LOW | Fixed: error type only |
| L7 | malformed reg-num aborts the load | LOW | Fixed: regex-guarded cast |

## 8. Remaining risks
- R-1 (M1): RESOLVED by AM-010-1 — linked (pending/signed) risk scores are frozen. R-4 fixed on the integration branch (P13).
- **R-2:** validation metrics predict P17 failures for hotspot_kmeans (all metrics), hotspot_dbscan recall (0.71) and the
  forecast ≥ 95 % share (0.90). Per O-2 these are model results; no retuning was done. P17 decides on the holdout.
- R-3: `requirements.lock` includes the dev extra (pytest, pip-licenses) in the image.
- R-4: the kavach-api globalSetup uses fixed container names (`p09-kavach-api-test`, `p10-kafka-test`) — concurrent phases can collide.

## 9. Verification gaps
- Holdout evaluation (TC-047) is P17. `Dockerfile.analytics` was not built in this phase. AN-005..007 client methods are
  typed but their analytics routes belong to FR-013/FR-014.
