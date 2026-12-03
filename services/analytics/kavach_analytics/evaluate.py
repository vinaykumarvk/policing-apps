"""Evaluation harness and CI model gate (LLD FR-013 §5; AC-013-1..5, AC-010-5; TS-FR010-EVAL-01; CAV-005).

    python -m kavach_analytics.evaluate (--model <model_name> [--model …] | --all) [--eval-set <uuid>] [--ci]
    python -m kavach_analytics.evaluate (--all | --model …) --verdicts  (AM-013-2, P17-X1: exit 0 iff every run COMPLETED
                                                                      and each recorded verdict matches the thresholds)
    python -m kavach_analytics.evaluate --capabilities              (AM-013-2, P17-X1b: exit 0 iff >= 1 APPROVED version
                                                                      per capability: hotspot, forecast, anomaly, risk)
    python -m kavach_analytics.evaluate --register-sets             (analytics login; append-only, AM-013-1)
    python -m kavach_analytics.evaluate --run-id <evalRunId>        (internal: the AN-006 worker process)

Every model version is evaluated on the HOLD-OUT profile only (FR-010 §7, test period 2025), through the read-only
evaluation role (CCTNS_TRUTH_DATABASE_URL → kavach_eval) and the analytics login (ANALYTICS_DATABASE_URL). Thresholds
come from data/thresholds.json (generated from contracts/nfr-thresholds.yaml, D-7); nothing here is tuned on hold-out
results. Status changes (SM-EVALUATION-RUN T-ER-01, SM-MODEL-VERSION T-MV-01..05) happen only inside
kavach.complete_evaluation_run(), called in the same transaction that writes the metric rows (D-3); T-ER-02 (FAILED) is
written by run_evaluation on any error. Exit codes (§5.1): 0 every run COMPLETED and passed; 1 at least one COMPLETED
with passed = false (none FAILED/ABORTED); 2 at least one FAILED / ABORTED / SKIPPED_IN_PROGRESS; 3 usage or
configuration error or nothing to evaluate.

Without ANALYTICS_DATABASE_URL / CCTNS_TRUTH_DATABASE_URL (and NODE_ENV ≠ production) the CLI builds throwaway local
databases (devenv.py) at the CI gate sizes (LLD §9: 450 000 / 150 000 FIRs): p17-analytics-eval-* with train seed 42 +
hold-out seed 43 for every model except anomaly_poisson, and p17-analytics-eval45-* with train seed 42 + fresh hold-out
seed 45 for anomaly_poisson only (LLD FR-010 AM-010-2); each trains its models on the train profile, registers the sets
and evaluates; the containers are removed afterwards. Results are deterministic (fixed seeds), so a re-run reproduces
the same single evaluation.
"""
from __future__ import annotations

import argparse
import getpass
import json
import logging
import sys
import time
import uuid
from dataclasses import dataclass
from datetime import date, timedelta
from decimal import ROUND_HALF_EVEN, Decimal
from typing import Callable

import numpy as np
import psycopg

from . import anomaly, eval_sets, evaluation_runs, hotspots, risk, trends, uat_report
from .common import frames
from .common.heads import TOP_HEADS
from .common.registry import load_artifact
from .common.splits import assert_time_ordered
from .common.weeks import SERIES_START
from .config import ConfigError, Settings, load_settings, setup_logging
from .db import connect, truth_connect
from .eval_sets import ANALYTICS_MODELS, LLM_MODELS, EvalFrames
from .evaluation_runs import StartError
from .protocols import MetricRow, ProtocolResult, anomaly_protocol, forecast_protocol, hotspot_protocol, risk_protocol

log = logging.getLogger("kavach_analytics.evaluate")

SERVING_GROUPS = (("hotspot_kde",), ("forecast_sarima",), ("anomaly_iforest", "anomaly_poisson"), ("risk_lr", "risk_rf"))
HOTSPOT_FIRST_WINDOW = date(2025, 1, 6)  # first Monday of the hold-out period (FR-010 §7.1)
HOTSPOT_WINDOWS = 13
TEST_FIRST_WEEK = date(2025, 1, 6)
TEST_LAST_WEEK = date(2025, 12, 22)  # last Monday whose whole week lies inside 2025
REPORT_URI = "/api/v1/evaluation/runs/{}/report"
DEFAULT_LOCAL_TRAIN_FIRS = 450_000
DEFAULT_LOCAL_HOLDOUT_FIRS = 150_000
TRAIN_SEED, HOLDOUT_SEED = 42, 43
POISSON_HOLDOUT_SEED = 45  # LLD FR-010 AM-010-2 (fresh hold-out for anomaly_poisson)


class RunCancelled(Exception):
    """The run is no longer RUNNING (cancelled by an administrator or aborted by the watchdog, T-ER-03)."""


class UsageError(Exception):
    """CLI usage / configuration error → exit 3."""


# ───────────── pass rule (D-8; THR-MODEL-FORECAST v4) ─────────────

def round5(v) -> float:
    return float(Decimal(repr(float(v))).quantize(Decimal("0.00001"), rounding=ROUND_HALF_EVEN))


def row_passed(metric: str, value: float, threshold: float | None) -> bool | None:
    """NULL threshold → report-only (None); MASE passes iff value < threshold; every other metric iff value ≥ threshold."""
    if threshold is None:
        return None
    return bool(value < threshold) if metric == "MASE" else bool(value >= threshold)


@dataclass
class Graded:
    rows: list[dict]  # {metric, seriesKey, value, baselineValue, threshold, passed}
    passed: bool
    shortfall: list[dict]
    extra: dict


def grade(model_name: str, result: ProtocolResult, thresholds: dict) -> Graded:
    """Attach thresholds from thresholds.json, round to 5 dp and compute the run verdict on the stored values."""
    spec = thresholds["models"][model_name]["metrics"]
    rows: list[dict] = []
    not_evaluable: set[str] = set()
    for m in result.metrics:
        if m.metric not in spec:
            raise ValueError(f"protocol produced metric {m.metric} not configured for {model_name}")
        thr = spec[m.metric]["threshold"]
        # FR-010 §7.2: a constant training series is "not evaluable" and written as value 0 / baseline 0
        if m.series_key != "ALL" and m.metric == "MASE" and m.value == 0 and m.baseline_value == 0:
            not_evaluable.add(m.series_key)
        v, b = round5(m.value), (None if m.baseline_value is None else round5(m.baseline_value))
        rows.append({"metric": m.metric, "seriesKey": m.series_key, "value": v, "baselineValue": b,
                     "threshold": None if thr is None else float(thr), "passed": row_passed(m.metric, v, thr)})
    shortfall: list[dict] = []
    extra: dict = {}
    forecast_rule = next((s for s in spec.values() if s["rule"] == "median_max_exclusive"), None)
    if forecast_rule is not None:
        thr = float(forecast_rule["threshold"])
        share_min = float(forecast_rule["shareOfSeriesBelow1Min"])
        series = [r for r in rows if r["seriesKey"] != "ALL" and r["seriesKey"] not in not_evaluable]
        allrow = next(r for r in rows if r["seriesKey"] == "ALL")
        share = float(np.mean([r["value"] < thr for r in series])) if series else 0.0
        med = allrow["value"]
        passed = bool(series) and med < thr and share >= share_min
        if not med < thr:
            shortfall.append({"metric": "MASE", "seriesKey": "ALL", "value": med, "threshold": thr,
                              "rule": "median series MASE < 1.0"})
        if share < share_min:
            shortfall.append({"metric": "MASE", "seriesKey": "SHARE_BELOW_1", "value": round5(share),
                              "threshold": share_min, "rule": "share of series with MASE < 1.0 >= 0.95"})
        extra = {"forecastRule": {"medianMase": med, "shareBelow1": round5(share), "shareMin": share_min,
                                  "seriesEvaluated": len(series), "seriesNotEvaluable": sorted(not_evaluable),
                                  "seriesAtOrAbove1": sorted(r["seriesKey"] for r in series if r["value"] >= thr)}}
    else:
        graded = [r for r in rows if r["passed"] is not None]
        passed = all(r["passed"] for r in graded)
        shortfall = [{"metric": r["metric"], "seriesKey": r["seriesKey"], "value": r["value"], "threshold": r["threshold"]}
                     for r in graded if not r["passed"]]
    return Graded(rows, passed, shortfall, extra)


def expected_transitions(passed: bool, status: str, others: list[str]) -> tuple[list[str], str]:
    """D-3 rules in code (the report's verdict is asserted against the SQL function's result, LLD §7.1)."""
    if passed and status == "CANDIDATE":
        return (["T-MV-03", "T-MV-01"] if "APPROVED" in others else ["T-MV-01"]), "APPROVED"
    if not passed and status == "CANDIDATE":
        return ["T-MV-02"], "REJECTED"
    if not passed and status == "APPROVED":
        return (["T-MV-04", "T-MV-05"] if "RETIRED" in others else ["T-MV-04"]), "REJECTED"
    return [], status


# ───────────── protocol runners (FR-010 §7 on the hold-out frames) ─────────────

def _train_end(mv: dict) -> date | None:
    tp = (mv.get("params") or {}).get("train_period")
    return date.fromisoformat(tp[1]) if tp else None


def _check_train_before_test(mv: dict) -> None:
    """AC-013-4: a version must declare its training period and it must end before the hold-out period; a version
    without params.train_period cannot prove a time-ordered split and is refused (T-ER-02)."""
    te = _train_end(mv)
    if te is None:
        raise ValueError("TIME_SPLIT_VIOLATION")
    assert_time_ordered(te, eval_sets.TEST_START)


def run_hotspot(mv: dict, ef: EvalFrames, artifact_base: str, should_stop: Callable[[], bool]) -> tuple[ProtocolResult, dict]:
    _check_train_before_test(mv)
    name = mv["model_name"]
    method = hotspot_protocol_method(name)
    params = hotspots.effective_params(method, mv.get("params") or {}, None)
    stations = frames.station_coords()
    win = hotspot_protocol.windows(HOTSPOT_FIRST_WINDOW, HOTSPOT_WINDOWS)
    units = []
    for w in win:
        if should_stop():
            raise RunCancelled()
        units += hotspot_protocol.build_units(
            ef.firs, ef.labels, [w], lambda pts, p=params: hotspots.compute(method, pts, p),
            lambda lat, lon: hotspot_protocol.nearest_district(lat, lon, stations))
    res = hotspot_protocol.evaluate_units(units, name)
    split = {"trainPeriod": (mv.get("params") or {}).get("train_period"), "testPeriod": ["2025-01-06", "2025-12-28"],
             "testWindows": [w[0].isoformat() for w in win], "fitWeeksBeforeEachWindow": hotspot_protocol.FIT_WEEKS,
             "params": {k: params[k] for k in hotspots.PARAM_KEYS[method]}}
    return res, split


def hotspot_protocol_method(name: str) -> str:
    return {"hotspot_dbscan": "DBSCAN", "hotspot_kmeans": "KMEANS", "hotspot_kde": "KDE"}[name]


def run_forecast(mv: dict, ef: EvalFrames, artifact_base: str, should_stop: Callable[[], bool]) -> tuple[ProtocolResult, dict]:
    _check_train_before_test(mv)
    # forecast_sarima has no artefact: a version IS the D-3 specification (FR-010 §6.2) re-fitted at every origin; the
    # evaluated forecaster must be the one the version registered, otherwise the verdict would not describe it
    p = mv.get("params") or {}
    if any(p.get(k) != v for k, v in trends.FORECAST_PARAMS.items()):
        raise ValueError("FORECAST_PARAMS_MISMATCH")
    districts = sorted({p[1] for p in frames.station_paths().values()})
    keys = [(dp, h) for dp in districts for h in TOP_HEADS]
    weeks, series = trends.weekly_counts(ef.firs, SERIES_START, TEST_LAST_WEEK, keys)
    cut = weeks.index(TEST_FIRST_WEEK)
    split_series = {f"{h}|{frames.district_code(dp)}": (series[(dp, h)][:cut], series[(dp, h)][cut:]) for dp, h in keys}
    calls = [0]

    def forecaster(y, h):
        calls[0] += 1
        if calls[0] % forecast_protocol.STEP == 1 and should_stop():  # checked between origin batches
            raise RunCancelled()
        return trends.forecast_point(y, h)

    res = forecast_protocol.evaluate_series(split_series, weeks[cut - 1], weeks[cut], forecaster)
    split = {"trainPeriod": [SERIES_START.isoformat(), weeks[cut - 1].isoformat()],
             "testPeriod": [weeks[cut].isoformat(), (weeks[-1] + timedelta(days=6)).isoformat()],
             "origins": len(range(0, len(weeks) - cut, forecast_protocol.STEP)), "horizon": forecast_protocol.HORIZON,
             "series": len(split_series), "modelTrainPeriod": (mv.get("params") or {}).get("train_period")}
    return res, split


def run_anomaly(mv: dict, ef: EvalFrames, artifact_base: str, should_stop: Callable[[], bool]) -> tuple[ProtocolResult, dict]:
    _check_train_before_test(mv)
    art = load_artifact(mv.get("artifact_uri"), artifact_base)
    stations = sorted(frames.station_paths())
    weeks, keys, cube = anomaly.cell_counts(ef.firs, stations, SERIES_START, TEST_LAST_WEEK)
    cells = anomaly.cells_frame(weeks, keys, cube, from_week=TEST_FIRST_WEEK)
    if should_stop():
        raise RunCancelled()
    labels = anomaly.label_cells(cells, ef.labels)
    X = cells[anomaly.FEATURES].to_numpy(float)
    s = anomaly.score_cells(art["model"], X)
    res = anomaly_protocol.evaluate(labels, s, float(art["threshold"]), X[:, 0])
    split = {"trainPeriod": (mv.get("params") or {}).get("train_period"),
             "testPeriod": [TEST_FIRST_WEEK.isoformat(), (TEST_LAST_WEEK + timedelta(days=6)).isoformat()],
             "cells": int(len(cells)), "threshold": float(art["threshold"])}
    return res, split


def run_risk(mv: dict, ef: EvalFrames, artifact_base: str, should_stop: Callable[[], bool]) -> tuple[ProtocolResult, dict]:
    _check_train_before_test(mv)
    art = load_artifact(mv.get("artifact_uri"), artifact_base)
    s, e = eval_sets._dt(eval_sets.TEST_START), eval_sets._dt(eval_sets.TEST_END_EXCL)
    units = risk.training_units(ef.accused, s, e, with_labels=False)
    if len(units.frame) == 0:
        raise ValueError("no hold-out persons with an index FIR in the test period")
    te = _train_end(mv)
    if te is not None:
        assert_time_ordered(te, min(units.frame["index_at"]))
    if should_stop():
        raise RunCancelled()
    positives = set(ef.labels["person_ref"].astype(str))
    y = np.array([p in positives for p in units.frame["person_ref"].astype(str)], dtype=int)
    proba = risk.predict_proba(art["model"], units.X)
    rule = risk_protocol.rule_predictions(units.X["prior_366_1095"].to_numpy(), units.X["prior_count_3y"].to_numpy())
    districts = np.array([frames.district_code(x) for x in units.frame["district_path"]])
    res = risk_protocol.evaluate(y, proba, float(art["threshold"]), rule, districts, units.frame["gender_cd"].to_numpy())
    split = {"trainPeriod": (mv.get("params") or {}).get("train_period"), "testPeriod": ["2025-01-01", "2025-12-31"],
             "population": "hold-out persons at their first index FIR in 2025", "persons": int(len(y)),
             "positives": int(y.sum()), "label": "membership of cctns_truth.repeat_offender (hold-out run)"}
    return res, split


FORBIDDEN_HOLDOUT_SEEDS = {"anomaly_poisson": {43, 44}}  # LLD FR-010 AM-010-2: evaluated only on fresh seed 45


def run_anomaly_poisson(mv: dict, ef: EvalFrames, artifact_base: str, should_stop: Callable[[], bool]) -> tuple[ProtocolResult, dict]:
    """FR-010 §7.3 protocol for the seasonal-Poisson detector (AM-010-2): every station × head × week of the hold-out
    period, flagged iff the Poisson tail score ≥ −log10(α) with α from the TRAIN-selected params; λ uses only earlier weeks."""
    from . import anomaly_poisson as ap

    _check_train_before_test(mv)
    if ef.run.seed in FORBIDDEN_HOLDOUT_SEEDS["anomaly_poisson"]:
        raise ValueError("HOLDOUT_SEED_NOT_ALLOWED")
    art = load_artifact(mv.get("artifact_uri"), artifact_base)
    alpha = float(art["alpha"])
    if abs(alpha - float((mv.get("params") or {}).get("alpha", -1))) > 1e-15:
        raise ValueError("ARTIFACT_PARAMS_MISMATCH")
    stations = sorted(frames.station_paths())
    weeks, keys, cube = anomaly.cell_counts(ef.firs, stations, SERIES_START, TEST_LAST_WEEK)
    first = weeks.index(TEST_FIRST_WEEK)
    if should_stop():
        raise RunCancelled()
    ps, hd, wk, y, s, _lam = ap.cells(cube, keys, weeks, first)
    import pandas as pd

    labels = anomaly.label_cells(pd.DataFrame({"ps_cd": ps, "head": hd, "week_start": wk}), ef.labels)
    z = anomaly.cells_frame(weeks, keys, cube, from_week=TEST_FIRST_WEEK)  # same cells, same order (key, week)
    if len(z) != len(s) or not (z["ps_cd"].to_numpy() == ps).all():
        raise ValueError("CELL_ALIGNMENT")
    res = anomaly_protocol.evaluate(labels, s, ap.level(alpha), z[anomaly.FEATURES[0]].to_numpy(float))
    split = {"trainPeriod": (mv.get("params") or {}).get("train_period"),
             "testPeriod": [TEST_FIRST_WEEK.isoformat(), (TEST_LAST_WEEK + timedelta(days=6)).isoformat()],
             "cells": int(len(s)), "alpha": alpha, "holdoutSeed": ef.run.seed}
    return res, split


PROTOCOL_RUNNERS: dict[str, Callable] = {
    "hotspot-holdout": run_hotspot,
    "forecast-holdout": run_forecast,
    "anomaly-holdout": run_anomaly,
    "risk-holdout": run_risk,
}
MODEL_RUNNERS: dict[str, Callable] = {"anomaly_poisson": run_anomaly_poisson}  # family shared with anomaly_iforest


# ───────────── DB helpers ─────────────

def _row(cur, sql: str, params=None) -> dict | None:
    cur.execute(sql, params)
    r = cur.fetchone()
    if r is None:
        return None
    return {d.name: v for d, v in zip(cur.description, r)}


def load_model_version(conn, mv_id: str) -> dict | None:
    with conn.cursor() as cur:
        return _row(cur, """SELECT model_version_id::text, model_name, version, model_type, status, training_data_sha256,
                                   params, artifact_uri, created_at FROM kavach.model_version WHERE model_version_id = %s""",
                    (mv_id,))


def start_run(conn, eval_run_id: str, model_version_id: str, eval_set_id: str, triggered_by: str) -> dict:
    """LLD §5.2 — creates the RUNNING row (D-1); shared with AN-006. Raises StartError(404/400/409)."""
    return evaluation_runs.start(conn, eval_run_id, model_version_id, eval_set_id, triggered_by)


def _status(settings: Settings, eval_run_id: str) -> str | None:
    with connect(settings, autocommit=True) as c:
        r = c.execute("SELECT status FROM kavach.evaluation_run WHERE eval_run_id = %s", (eval_run_id,)).fetchone()
    return None if r is None else r[0]


def mark_failed(settings: Settings, eval_run_id: str) -> bool:
    """T-ER-02 (guard: status = RUNNING; separate transaction; no metrics; model version unchanged)."""
    with connect(settings, autocommit=True) as c:
        r = c.execute("""UPDATE kavach.evaluation_run SET (status, finished_at) = ROW('FAILED', now())
                          WHERE eval_run_id = %s AND status = 'RUNNING' RETURNING eval_run_id""", (eval_run_id,)).fetchone()
    return r is not None


def _call_complete(cur, eval_run_id: str, passed: bool, report: dict) -> tuple[str, str, list[str]]:
    """The single place that applies T-ER-01 + T-MV-01..05 (kavach.complete_evaluation_run, D-3)."""
    cur.execute("SELECT status_before, status_after, transitions FROM kavach.complete_evaluation_run(%s, %s, %s::jsonb, %s)",
                (eval_run_id, passed, json.dumps(report, default=str), REPORT_URI.format(eval_run_id)))
    sb, sa, t = cur.fetchone()
    return sb, sa, list(t or [])


def _before_complete(eval_run_id: str) -> None:
    """Test seam (TC-020): called after the metric rows are inserted, before the completion function."""


class TransitionMismatch(Exception):
    pass


# ───────────── run ─────────────

def run_evaluation(settings: Settings, eval_run_id: str) -> dict:
    """LLD §5.3. Returns {evalRunId, modelName, version, status, passed, transitions, shortfall}."""
    t0 = time.monotonic()
    with connect(settings, autocommit=True) as conn:
        with conn.cursor() as cur:
            run = _row(cur, """SELECT eval_run_id::text, model_version_id::text, eval_set_id::text, status, triggered_by,
                                      started_at FROM kavach.evaluation_run WHERE eval_run_id = %s""", (eval_run_id,))
        if run is None:
            raise UsageError(f"evaluation run {eval_run_id} not found")
        mv = load_model_version(conn, run["model_version_id"])
        st = eval_sets.get_set(conn, run["eval_set_id"])
    base = {"evalRunId": eval_run_id, "modelName": mv["model_name"], "version": mv["version"]}
    if run["status"] != "RUNNING":
        return {**base, "status": run["status"], "passed": None, "transitions": []}

    status_conn = connect(settings, autocommit=True)  # one connection for the cooperative cancellation checks (D-9)

    def should_stop() -> bool:
        r = status_conn.execute("SELECT status FROM kavach.evaluation_run WHERE eval_run_id = %s", (eval_run_id,)).fetchone()
        return r is None or r[0] != "RUNNING"

    try:
        return _run_body(settings, eval_run_id, run, mv, st, base, should_stop, t0)
    finally:
        status_conn.close()


def _run_body(settings, eval_run_id, run, mv, st, base, should_stop, t0) -> dict:
    try:
        thresholds = eval_sets.load_thresholds()
        fam = st["name"]
        if should_stop():
            raise RunCancelled()
        with truth_connect(settings) as truth:
            hold = eval_sets.holdout_run(truth, st["generator_run_id"])
            ef = eval_sets.build_frames(truth, fam, hold)
        if ef.sha256 != st["sha256"]:
            log.error("EVAL_SET_HASH_MISMATCH", extra={"evalRunId": eval_run_id, "set_name": fam, "version": st["version"]})
            raise ValueError("EVAL_SET_HASH_MISMATCH")
        if should_stop():
            raise RunCancelled()
        runner = MODEL_RUNNERS.get(mv["model_name"]) or PROTOCOL_RUNNERS[fam]
        result, split = runner(mv, ef, settings.artifact_dir, should_stop)
        if should_stop():
            raise RunCancelled()
        g = grade(mv["model_name"], result, thresholds)
        failure_modes = list(result.failure_modes)
        if fam == "risk-holdout":
            overall = {r["metric"]: r["value"] for r in g.rows if r["seriesKey"] == "ALL"}
            fair = [{"groupDimension": f.group_dimension, "groupValue": f.group_value, "metric": f.metric,
                     "value": round5(f.value), "support": int(f.support)} for f in result.fairness]
            failure_modes += uat_report.fairness_disparities(fair, overall)
        else:
            fair = []
        if fam == "forecast-holdout":
            fr = g.extra["forecastRule"]
            failure_modes.append(f"{len(fr['seriesAtOrAbove1'])} of {fr['seriesEvaluated']} evaluable series have MASE >= 1.0"
                                 + (f": {', '.join(fr['seriesAtOrAbove1'])}" if fr["seriesAtOrAbove1"] else ""))
        outcome = _complete(settings, eval_run_id, run, mv, st, hold, result, split, g, fair, failure_modes)
    except RunCancelled:
        log.warning("EVALUATION_RUN_ABORTED", extra={"evalRunId": eval_run_id, "by": "user|watchdog"})
        return {**base, "status": "ABORTED", "passed": None, "transitions": []}
    except Exception as e:  # noqa: BLE001 — T-ER-02: any error other than cancellation fails the run
        reason = str(e) if isinstance(e, (ValueError, TransitionMismatch)) and str(e).isupper() else type(e).__name__
        if isinstance(e, ValueError) and "TIME_SPLIT_VIOLATION" in str(e):
            reason = "TIME_SPLIT_VIOLATION"
        failed = mark_failed(settings, eval_run_id)
        log.error("EVALUATION_RUN_FAILED", extra={"evalRunId": eval_run_id, "reason": reason, "error_type": type(e).__name__})
        return {**base, "status": "FAILED" if failed else (_status(settings, eval_run_id) or "FAILED"), "passed": None,
                "transitions": [], "reason": reason}
    outcome["durationMs"] = int((time.monotonic() - t0) * 1000)
    return {**base, **outcome}


def _complete(settings, eval_run_id, run, mv, st, hold, result, split, g: Graded, fair, failure_modes) -> dict:
    with connect(settings) as conn:
        try:
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute("""SELECT model_version_id::text, status FROM kavach.model_version
                                    WHERE model_name = %s ORDER BY model_version_id FOR UPDATE""", (mv["model_name"],))
                    statuses = {r[0]: r[1] for r in cur.fetchall()}
                    status_before = statuses[mv["model_version_id"]]
                    others = [s for k, s in statuses.items() if k != mv["model_version_id"]]
                    trans, status_after = expected_transitions(g.passed, status_before, others)
                    verdict = {"passed": g.passed, "modelStatusBefore": status_before, "modelStatusAfter": status_after,
                               "transitions": trans, "shortfall": g.shortfall}
                    cur.execute("SELECT now()")
                    finished = cur.fetchone()[0]
                    report = uat_report.build(
                        run={"evalRunId": eval_run_id, "status": "COMPLETED", "triggeredBy": run["triggered_by"],
                             "startedAt": run["started_at"], "finishedAt": finished},
                        model={"modelVersionId": mv["model_version_id"], "modelName": mv["model_name"],
                               "version": mv["version"], "modelType": mv["model_type"],
                               "trainingDataSha256": mv["training_data_sha256"],
                               "params": {k: v for k, v in (mv["params"] or {}).items() if k != "validation"}},
                        eval_set=st, generator={"seed": hold.seed, "profile": "holdout", "runId": hold.run_id},
                        method=result.method, split=split, metrics=g.rows, fairness=fair, failure_modes=failure_modes,
                        verdict=verdict, extra=g.extra or None)
                    cur.execute("""INSERT INTO kavach.evaluation_metric (eval_run_id, metric, series_key, value, baseline_value, threshold)
                                   SELECT %s, m, k, v, b, t FROM unnest(%s::text[], %s::text[], %s::numeric[], %s::numeric[], %s::numeric[])
                                          AS x(m, k, v, b, t)""",
                                (eval_run_id, [r["metric"] for r in g.rows], [r["seriesKey"] for r in g.rows],
                                 [r["value"] for r in g.rows], [r["baselineValue"] for r in g.rows],
                                 [r["threshold"] for r in g.rows]))
                    if fair:
                        cur.execute("""INSERT INTO kavach.fairness_metric (eval_run_id, group_dimension, group_value, metric, value, support)
                                       SELECT %s, d, gv, m, v, s FROM unnest(%s::text[], %s::text[], %s::text[], %s::numeric[], %s::int[])
                                              AS x(d, gv, m, v, s)""",
                                    (eval_run_id, [f["groupDimension"] for f in fair], [f["groupValue"] for f in fair],
                                     [f["metric"] for f in fair], [f["value"] for f in fair], [f["support"] for f in fair]))
                    _before_complete(eval_run_id)
                    sb, sa, applied = _call_complete(cur, eval_run_id, g.passed, report)
                    if applied != trans or sb != status_before or sa != status_after:
                        raise TransitionMismatch("TRANSITION_MISMATCH")
        except psycopg.errors.RaiseException as e:
            if "CONFLICT" in str(e):
                log.warning("RUN_ALREADY_FINISHED", extra={"evalRunId": eval_run_id})
                raise RunCancelled() from None
            raise
    if not g.passed:
        for s in g.shortfall:
            log.error("MODEL_BELOW_THRESHOLD", extra={"evalRunId": eval_run_id, "modelName": mv["model_name"],
                                                       "metric": s["metric"], "seriesKey": s["seriesKey"],
                                                       "value": s["value"], "threshold": s["threshold"]})
    log.info("EVALUATION_RUN_COMPLETED", extra={"evalRunId": eval_run_id, "passed": g.passed, "transitions": trans})
    return {"status": "COMPLETED", "passed": g.passed, "transitions": trans, "shortfall": g.shortfall}


# ───────────── selection + CLI ─────────────

def select_versions(conn, models: list[str] | None) -> list[dict]:
    """--all: every CANDIDATE of the analytics families plus each name's serving APPROVED version (newest APPROVED by
    created_at), ordered by model_name, created_at. --model: newest CANDIDATE of the name, else its serving APPROVED."""
    names = list(ANALYTICS_MODELS) if models is None else models
    out = []
    with conn.cursor() as cur:
        for name in names:
            cur.execute("""SELECT model_version_id::text, model_name, version, status, created_at FROM kavach.model_version
                            WHERE model_name = %s AND status IN ('CANDIDATE', 'APPROVED')
                            ORDER BY created_at DESC, version DESC""", (name,))
            rows = [dict(zip(("model_version_id", "model_name", "version", "status", "created_at"), r)) for r in cur.fetchall()]
            cands = [r for r in rows if r["status"] == "CANDIDATE"]
            serving = next((r for r in rows if r["status"] == "APPROVED"), None)
            if models is None:
                chosen = cands + ([serving] if serving else [])
            else:
                chosen = cands[:1] if cands else ([serving] if serving else [])
            out += sorted(chosen, key=lambda r: (r["model_name"], r["created_at"]))
    return out


def _print_result(settings: Settings, r: dict) -> None:
    """Human-readable result lines on stderr (the CI log): every 'ALL' metric with value, baseline, threshold, verdict."""
    print(f"[evaluate] {r['modelName']} {r['version']}: {r['status']}"
          + (f" passed={r['passed']} transitions={r['transitions']}" if r["status"] == "COMPLETED" else
             f" ({r.get('reason', '')})"), file=sys.stderr)
    if r["status"] != "COMPLETED":
        return
    with connect(settings, autocommit=True) as c:
        rows = c.execute("""SELECT metric, value::float8, baseline_value::float8, threshold::float8 FROM kavach.evaluation_metric
                             WHERE eval_run_id = %s AND series_key = 'ALL' ORDER BY metric""", (r["evalRunId"],)).fetchall()
        rep = c.execute("SELECT uat_report FROM kavach.evaluation_run WHERE eval_run_id = %s", (r["evalRunId"],)).fetchone()[0]
    for m, v, b, t in rows:
        verdict = "report" if t is None else ("PASS" if row_passed(m, v, t) else "FAIL")
        print(f"[evaluate]   {m:<22} value {v:>9.5f}  baseline {b if b is None else f'{b:.5f}'}  threshold {t}  {verdict}",
              file=sys.stderr)
    fr = (rep or {}).get("forecastRule")
    if fr:
        print(f"[evaluate]   MASE share of series < 1.0 = {fr['shareBelow1']:.5f} (min {fr['shareMin']}); "
              f"{len(fr['seriesAtOrAbove1'])} of {fr['seriesEvaluated']} series >= 1.0", file=sys.stderr)


def evaluate_cli(settings: Settings, models: list[str] | None, eval_set: str | None, ci: bool, out=sys.stdout,
                 collect: dict | None = None, quiet: bool = False, check_serving: bool = True) -> int:
    triggered_by = "ci" if ci else "cli:" + getpass.getuser()
    with connect(settings) as conn:
        versions = select_versions(conn, models)
        if ci:
            have = {v["model_name"] for v in versions}
            missing = [m for m in (models or ANALYTICS_MODELS) if m not in have]
            if missing:
                for m in missing:
                    print(f"::error title=EVALUATION_FAILED::{m} has no evaluable version (CANDIDATE or APPROVED)", file=out)
                print(json.dumps({"runs": [], "exit": 3, "missing": missing}), file=out)
                return 3
        if not versions:
            print("ERROR: nothing to evaluate", file=sys.stderr)
            print(json.dumps({"runs": [], "exit": 3}), file=out)
            return 3
        plans = []
        for v in versions:
            fam = eval_sets.family_of(v["model_name"])
            if eval_set:
                st = eval_sets.get_set(conn, eval_set)
                if st is None or st["name"] != fam:
                    print(f"ERROR: evaluation set {eval_set} does not belong to family {fam}", file=sys.stderr)
                    return 3
            else:
                st = eval_sets.latest_set(conn, fam)
                if st is None:
                    print(f"ERROR: no evaluation set registered for {fam} (run --register-sets)", file=sys.stderr)
                    return 3
            plans.append((v, st))
    runs = []
    for v, st in plans:
        rid = str(uuid.uuid4())
        try:
            with connect(settings) as conn:
                start_run(conn, rid, v["model_version_id"], st["eval_set_id"], triggered_by)
        except StartError as e:
            status = "SKIPPED_IN_PROGRESS" if e.code == "EVALUATION_RUN_IN_PROGRESS" else "FAILED"
            runs.append({"evalRunId": None, "modelName": v["model_name"], "version": v["version"], "status": status,
                         "passed": None, "transitions": []})
            if ci:
                print(f"::error title=EVALUATION_FAILED::{v['model_name']} {v['version']} {status}", file=out)
            continue
        r = run_evaluation(settings, rid)
        runs.append(r)
        _print_result(settings, r)
        if ci and r["status"] == "COMPLETED" and not r["passed"]:
            for s in r.get("shortfall", []):
                key = "" if s["seriesKey"] == "ALL" else f"[{s['seriesKey']}]"
                print(f"::error title=MODEL_BELOW_THRESHOLD::{r['modelName']} {r['version']} {s['metric']}{key} "
                      f"{s['value']} vs {s['threshold']}", file=out)
        elif ci and r["status"] != "COMPLETED":
            print(f"::error title=EVALUATION_FAILED::{r['modelName']} {r['version']} {r['status']}", file=out)
    statuses = [r["status"] for r in runs]
    if any(s != "COMPLETED" for s in statuses):
        code = 2
    elif all(r["passed"] for r in runs):
        code = 0
    else:
        code = 1
    with connect(settings) as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT DISTINCT model_name FROM kavach.model_version WHERE status = 'APPROVED'")
            approved = {r[0] for r in cur.fetchall()}
    unserved = [" | ".join(g) for g in SERVING_GROUPS if not any(m in approved for m in g)
                and (models is None or any(m in models for m in g))] if check_serving else []
    if unserved:
        print(f"serving models without an APPROVED version: {', '.join(unserved)}", file=sys.stderr)
        if code == 0:
            code = 1
    summary = {"runs": [{k: r.get(k) for k in ("evalRunId", "modelName", "version", "status", "passed", "transitions")}
                        for r in runs], "unservedModels": unserved, "exit": code}
    if collect is not None:
        collect["runs"] = runs
        collect["verdicts"] = verdict_check(settings, runs)
        collect["approved"] = sorted(approved)
    if not quiet:
        print(json.dumps(summary, default=str), file=out, flush=True)
    return code


# ───────────── AM-013-2: --verdicts / --capabilities ─────────────

CAPABILITIES = {"hotspot": ("hotspot_dbscan", "hotspot_kmeans", "hotspot_kde"), "forecast": ("forecast_sarima",),
                "anomaly": ("anomaly_iforest", "anomaly_poisson"), "risk": ("risk_lr", "risk_rf")}


def verdict_check(settings: Settings, runs: list[dict]) -> list[dict]:
    """Per run: COMPLETED, and the recorded verdict (evaluation_run.passed, report verdict, model status) is the one the
    thresholds give for the STORED metric rows (re-graded from the DB with thresholds.json)."""
    thresholds = eval_sets.load_thresholds()
    out = []
    with connect(settings, autocommit=True) as c:
        for r in runs:
            item = {"modelName": r["modelName"], "version": r["version"], "status": r["status"], "ok": False}
            if r["status"] != "COMPLETED" or not r.get("evalRunId"):
                item["problem"] = f"run {r['status']}"
                out.append(item)
                continue
            row = c.execute("""SELECT er.passed, er.uat_report, mv.status FROM kavach.evaluation_run er
                                 JOIN kavach.model_version mv USING (model_version_id) WHERE er.eval_run_id = %s""",
                            (r["evalRunId"],)).fetchone()
            mrows = c.execute("""SELECT metric, series_key, value::float8, baseline_value::float8 FROM kavach.evaluation_metric
                                  WHERE eval_run_id = %s""", (r["evalRunId"],)).fetchall()
            res = ProtocolResult(metrics=[MetricRow(m, v, b, None, k) for m, k, v, b in mrows])
            regraded = grade(r["modelName"], res, thresholds).passed
            verdict = (row[1] or {}).get("verdict", {})
            expected_status = verdict.get("modelStatusAfter")
            item.update({"passed": row[0], "regraded": regraded, "modelStatus": row[2], "expectedStatus": expected_status})
            problems = []
            if row[0] is not regraded:
                problems.append("passed differs from the thresholds applied to the stored metrics")
            if verdict.get("passed") is not row[0]:
                problems.append("report verdict differs from the run")
            superseded = expected_status == "APPROVED" and row[2] == "RETIRED"  # a later approval retired it (T-MV-03)
            if expected_status not in ("APPROVED", "REJECTED", "RETIRED") or (row[2] != expected_status and not superseded):
                problems.append(f"model status {row[2]} vs recorded verdict {expected_status}")
            item["ok"] = not problems
            if problems:
                item["problem"] = "; ".join(problems)
            out.append(item)
    return out


def approved_models(settings: Settings) -> set[str]:
    with connect(settings, autocommit=True) as c:
        return {r[0] for r in c.execute("SELECT DISTINCT model_name FROM kavach.model_version WHERE status = 'APPROVED'").fetchall()}


def capabilities_report(approved: set[str]) -> tuple[int, dict]:
    cov = {cap: sorted(m for m in names if m in approved) for cap, names in CAPABILITIES.items()}
    return (0 if all(cov.values()) else 1), cov


def report_verdicts(checks: list[dict], out=sys.stdout) -> int:
    for v in checks:
        print(f"[verdicts] {v['modelName']} {v['version']}: " + ("ok" if v["ok"] else f"INCONSISTENT ({v.get('problem')})")
              + (f" passed={v.get('passed')} status={v.get('modelStatus')}" if v.get("status") == "COMPLETED" else ""),
              file=sys.stderr)
    code = 0 if checks and all(v["ok"] for v in checks) else (3 if not checks else 2)
    print(json.dumps({"verdicts": checks, "exit": code}, default=str), file=out, flush=True)
    return code


LOCAL_STACKS = (  # (devenv tag, hold-out seed, models evaluated on it) — LLD FR-010 AM-010-2: anomaly_poisson on seed 45 only
    ("eval", HOLDOUT_SEED, tuple(m for m in ANALYTICS_MODELS if m != "anomaly_poisson")),
    ("eval45", POISSON_HOLDOUT_SEED, ("anomaly_poisson",)),
)


def _combine(codes: list[int]) -> int:
    if 2 in codes:
        return 2
    if 3 in codes:
        return 3
    return 1 if 1 in codes else 0


def _local(args, mode: str) -> int:
    """Throwaway local gate: one stack per hold-out seed (a cctns_sim database holds one hold-out profile), each with the
    same train profile; models are trained on TRAIN only, the sets registered and every version evaluated once."""
    from . import devenv, train

    wanted = list(ANALYTICS_MODELS) if (args.all or args.capabilities or args.register_sets) else list(args.model)
    codes, runs, checks, approved = [], [], [], set()
    reports = []
    for tag, seed, names in LOCAL_STACKS:
        models = [m for m in names if m in wanted]
        if not models:
            continue
        print(f"[evaluate] throwaway local databases {tag}: train seed {TRAIN_SEED} / {args.firs} FIRs, hold-out seed "
              f"{seed} / {args.holdout_firs} FIRs; train {', '.join(models)}; register sets; evaluate", file=sys.stderr)
        with devenv.local_stack(tag, firs=args.firs, seed=TRAIN_SEED, station_scope=False,
                                holdout_firs=args.holdout_firs, holdout_seed=seed) as stack:
            local = Settings(database_url=stack.analytics_url, truth_database_url=stack.truth_url, service_token=None,
                             artifact_dir=stack.artifact_dir, port=8000, node_env=None)
            rc = train.run(local, models, date(2022, 1, 1), date(2024, 12, 31), out=sys.stderr)
            if rc != 0:
                print("ERROR: training failed for at least one model", file=sys.stderr)
            # AM-013-1: the analytics login registers sets (append-only INSERT)
            with connect(local) as conn, truth_connect(local) as truth:
                for s in eval_sets.register_sets(conn, truth):
                    print(f"[evaluate] {tag} set {s['name']} {s['version']} sha256 {s['sha256']}", file=sys.stderr)
            if args.register_sets:
                continue
            col: dict = {}
            codes.append(evaluate_cli(local, models, args.eval_set, args.ci, collect=col, quiet=mode != "gate",
                                      check_serving=False))
            runs += col["runs"]
            checks += col["verdicts"]
            approved |= set(col["approved"])
            if args.dump_reports:
                with connect(local) as conn:
                    reports += conn.execute("""SELECT eval_run_id::text, status, passed, uat_report FROM kavach.evaluation_run
                                                ORDER BY started_at""").fetchall()
    if args.register_sets:
        return 0
    if args.dump_reports:
        with open(args.dump_reports, "w", encoding="utf-8") as f:
            for rid, status, passed, rep in reports:
                f.write(json.dumps({"evalRunId": rid, "status": status, "passed": passed, "uatReport": rep}, default=str) + "\n")
    return _finish(mode, _combine(codes) if codes else 3, checks, approved)


def _finish(mode: str, gate_code: int, checks: list[dict], approved: set[str], out=sys.stdout) -> int:
    cap_code, cov = capabilities_report(approved)
    for cap, names in cov.items():
        print(f"[capabilities] {cap}: " + (", ".join(names) + " APPROVED" if names else "NO APPROVED VERSION"), file=sys.stderr)
    if mode == "verdicts":
        return report_verdicts(checks, out)
    if mode == "capabilities":
        print(json.dumps({"capabilities": cov, "exit": cap_code}), file=out, flush=True)
        return cap_code
    # gate (--ci): AC-013-3 — any non-pass fails; a capability without an APPROVED version fails too
    if gate_code == 0 and cap_code != 0:
        gate_code = 1
    print(json.dumps({"gateExit": gate_code, "capabilities": cov}), file=out, flush=True)
    return gate_code


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m kavach_analytics.evaluate")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--model", action="append")
    g.add_argument("--all", action="store_true")
    g.add_argument("--register-sets", action="store_true")
    g.add_argument("--capabilities", action="store_true",
                   help="AM-013-2: exit 0 iff >= 1 APPROVED version per capability (hotspot, forecast, anomaly, risk)")
    g.add_argument("--run-id", help=argparse.SUPPRESS)
    ap.add_argument("--verdicts", action="store_true",
                    help="AM-013-2: exit 0 iff every run COMPLETED and each recorded verdict matches the thresholds")
    ap.add_argument("--eval-set")
    ap.add_argument("--ci", action="store_true")
    ap.add_argument("--firs", type=int, default=DEFAULT_LOCAL_TRAIN_FIRS, help="local fallback only: train-profile FIRs")
    ap.add_argument("--holdout-firs", type=int, default=DEFAULT_LOCAL_HOLDOUT_FIRS, help="local fallback only: hold-out FIRs")
    ap.add_argument("--dump-reports", help="local fallback only: write every run's UAT report (JSON lines) to this file")
    a = ap.parse_args(argv)
    setup_logging()
    mode = "verdicts" if a.verdicts else ("capabilities" if a.capabilities else "gate")
    if a.verdicts and not (a.all or a.model):
        print("ERROR: --verdicts needs --all or --model", file=sys.stderr)
        return 3
    if a.model:
        for m in a.model:
            if m in LLM_MODELS:
                print(f"ERROR: {m} is evaluated by the kavach-api accuracy suites", file=sys.stderr)
                return 3
            if m not in ANALYTICS_MODELS:
                print(f"ERROR: unknown model {m}", file=sys.stderr)
                return 3
    try:
        settings = load_settings()
    except ConfigError as e:
        print(f"FATAL: {e}", file=sys.stderr)
        return 3
    if not (settings.database_url and settings.truth_database_url):
        if settings.database_url or settings.truth_database_url or settings.production or a.run_id:
            missing = "ANALYTICS_DATABASE_URL" if not settings.database_url else "CCTNS_TRUTH_DATABASE_URL"
            print(f"FATAL: {missing} is required", file=sys.stderr)
            return 3
        return _local(a, mode)
    try:
        if a.run_id:
            r = run_evaluation(settings, a.run_id)
            print(json.dumps({k: r.get(k) for k in ("evalRunId", "status", "passed", "transitions")}), flush=True)
            return 0 if r["status"] == "COMPLETED" and r["passed"] else (1 if r["status"] == "COMPLETED" else 2)
        if a.register_sets:
            with connect(settings) as conn, truth_connect(settings) as truth:
                for s in eval_sets.register_sets(conn, truth):
                    print(json.dumps(s), flush=True)
            return 0
        if a.capabilities:  # deployed databases: read the recorded verdicts, evaluate nothing
            return _finish("capabilities", 0, [], approved_models(settings))
        if mode == "verdicts":
            col: dict = {}
            evaluate_cli(settings, a.model, a.eval_set, a.ci, collect=col, quiet=True)
            return _finish("verdicts", 0, col["verdicts"], set(col["approved"]))
        return evaluate_cli(settings, a.model, a.eval_set, a.ci)
    except eval_sets.NoHoldoutRun:
        print("ERROR: no holdout generator run", file=sys.stderr)
        return 3
    except UsageError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main())
