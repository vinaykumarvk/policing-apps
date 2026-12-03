"""Offline training CLI (LLD FR-010 §6, §6.5; AC-010-6, AC-013-4).

    python -m kavach_analytics.train --model <name> | --all [--train-start 2022-01-01 --train-end 2024-12-31]

Reads the TRAIN profile from cctns_sim through the kavach_eval role (CCTNS_TRUTH_DATABASE_URL; D-4, amendment A-1)
and registers one CANDIDATE kavach.model_version per model through the analytics login (ANALYTICS_DATABASE_URL).
Prints one JSON line per model {model_name, model_version_id, version, training_data_sha256}; exit 1 when any model
failed (nothing is registered for a failing model). Never reads a holdout run's labels; when a holdout run is loaded in
the same database its prior FIRs (registration serial ≥ 90001, GENERATOR_CARD.md) are excluded from training.

Every model also records a time-ordered VALIDATION report (params.validation) computed inside the train period only:
hotspots — the last 24 weeks (6 × 4-week windows, fit = 8 weeks before each); forecast — the last 52 training weeks
(rolling origin); anomaly — model + threshold fitted on weeks before the last 52, scored on the last 52; risk — the
last 20 % of units by index date (the threshold-selection split). No holdout data is touched.

Without ANALYTICS_DATABASE_URL / CCTNS_TRUTH_DATABASE_URL (and NODE_ENV ≠ production) the CLI provisions throwaway
local databases (devenv.py: seed 42, 20 000 FIRs, train profile) and removes them afterwards.
"""
from __future__ import annotations

import argparse
import json
import logging
import sys
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta

import numpy as np
import pandas as pd

from . import anomaly, hotspots, risk, trends
from .common import frames
from .common.heads import TOP_HEADS
from .common.registry import MODEL_TYPES, register_candidate
from .common.splits import assert_time_ordered
from .common.weeks import SERIES_START, week_start
from .config import ConfigError, Settings, load_settings, setup_logging
from .db import connect, truth_connect
from .protocols import anomaly_protocol, forecast_protocol, hotspot_protocol, risk_protocol

log = logging.getLogger("kavach_analytics.train")

ALL_MODELS = ["hotspot_dbscan", "hotspot_kmeans", "hotspot_kde", "forecast_sarima", "anomaly_iforest", "anomaly_poisson", "risk_lr",
              "risk_rf"]
HOLDOUT_PRIOR_SERIAL_FROM = 90001
HOLDOUT_PERIOD_START = date(2025, 1, 1)
VALIDATION_WEEKS = 52
HOTSPOT_VALIDATION_WINDOWS = 6


@dataclass
class TrainData:
    start: date
    end: date  # inclusive
    run_id: str | None
    exclude_serial_from: int | None
    firs: pd.DataFrame
    accused: pd.DataFrame
    planted_hotspots: pd.DataFrame
    planted_anomalies: pd.DataFrame

    @property
    def end_exclusive(self) -> datetime:
        return datetime.combine(self.end + timedelta(days=1), datetime.min.time())

    @property
    def last_week(self) -> date:
        return week_start(self.end_exclusive) - timedelta(days=7)

    def base_params(self) -> dict:
        return {"train_period": [self.start.isoformat(), self.end.isoformat()], "generator_run_id": self.run_id,
                "holdout_prior_serial_excluded_from": self.exclude_serial_from}


def _q(conn, sql: str, params=None) -> pd.DataFrame:
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return pd.DataFrame(cur.fetchall(), columns=[d.name for d in cur.description])


def load_train_data(truth, start: date, end: date) -> TrainData:
    runs = _q(truth, "SELECT run_id::text AS run_id, profile, seed, created_at FROM cctns_truth.generator_run ORDER BY created_at DESC")
    train_runs = runs[runs["profile"] == "train"]
    run_id = str(train_runs["run_id"].iloc[0]) if len(train_runs) else None
    has_holdout = bool((runs["profile"] == "holdout").any())
    if has_holdout and end >= HOLDOUT_PERIOD_START:
        # the holdout profile covers 2025 (LLD §7 "Common"): training may never reach into it
        raise ValueError(f"train period ends {end} but a holdout run is loaded: --train-end must be before {HOLDOUT_PERIOD_START}")
    if len(train_runs) > 1:
        log.warning("several train runs loaded; planted labels come from the newest", extra={"train_runs": int(len(train_runs))})
    excl = HOLDOUT_PRIOR_SERIAL_FROM if has_holdout else None
    s = datetime.combine(start, datetime.min.time())
    e = datetime.combine(end + timedelta(days=1), datetime.min.time())
    firs = frames.load_firs_cctns(truth, s, e, excl)
    accused = frames.load_accused_cctns(truth, s - timedelta(days=risk.PRIOR_MAX_DAYS), e, excl)
    if run_id is not None:
        hs = _q(truth, """SELECT crime_head_cd, centre_lat::float8 AS centre_lat, centre_long::float8 AS centre_long, radius_m,
                                 active_from, active_to FROM cctns_truth.hotspot WHERE run_id = %s ORDER BY hotspot_id""", (run_id,))
        an = _q(truth, """SELECT ps_cd, crime_head_cd, week_start FROM cctns_truth.anomaly_station_week
                          WHERE run_id = %s ORDER BY ps_cd, crime_head_cd, week_start""", (run_id,))
    else:
        hs = pd.DataFrame(columns=["crime_head_cd", "centre_lat", "centre_long", "radius_m", "active_from", "active_to"])
        an = pd.DataFrame(columns=["ps_cd", "crime_head_cd", "week_start"])
    return TrainData(start, end, run_id, excl, firs, accused, hs, an)


# ───────────── hotspots ─────────────

METHOD_OF = {"hotspot_dbscan": "DBSCAN", "hotspot_kmeans": "KMEANS", "hotspot_kde": "KDE"}


def train_hotspot(name: str, d: TrainData) -> tuple[dict, pd.DataFrame, object | None]:
    method = METHOD_OF[name]
    v_end = week_start(d.end_exclusive)
    first = v_end - timedelta(weeks=hotspot_protocol.WINDOW_WEEKS * HOTSPOT_VALIDATION_WINDOWS)
    win = hotspot_protocol.windows(first, HOTSPOT_VALIDATION_WINDOWS)
    stations = frames.station_coords()

    def planted_district(lat: float, lon: float):
        return hotspot_protocol.nearest_district(lat, lon, stations)

    selection = []
    best = None
    for cand in hotspots.GRIDS[name]:
        params = hotspots.effective_params(method, None, cand)
        res = hotspot_protocol.evaluate_units(
            hotspot_protocol.build_units(d.firs, d.planted_hotspots, win, lambda pts, p=params: hotspots.compute(method, pts, p),
                                         planted_district), name)
        obj = hotspot_protocol.objective(res, name)
        selection.append({"params": cand, "objective": round(obj, 6)})
        if best is None or obj > best[0]:  # ties keep the earlier (smaller) grid value
            best = (obj, cand, res)
    obj, cand, res = best
    if method == "DBSCAN":
        reg = {"eps_m": cand["eps_m"], "min_pts": cand["min_pts"], "window_weeks": 8, "grid_deg": 0.01}
    elif method == "KMEANS":
        reg = {"k_div": cand["k_div"], "min_cluster": hotspots.MIN_CLUSTER, "window_weeks": 8}
    else:
        reg = {"bandwidth_m": cand["bandwidth_m"], "top_cells": hotspots.TOP_CELLS}
    reg.update(d.base_params())
    reg["validation"] = {"objective": round(obj, 6), "windows": [w[0].isoformat() for w in win], "eval_cell": "H3 res 8",
                         "note": "selection metric: the grid was chosen on these windows (optimistic; the gate is FR-013 on the holdout)",
                         **res.as_dict()}
    reg["selection"] = selection
    occ = hotspots.occurrence_points(d.firs)[["fir_id", "registered_at_ist", "ps_cd", "top_head", "lat", "lon"]]
    return reg, occ, None


# ───────────── forecast ─────────────

def train_forecast(d: TrainData) -> tuple[dict, pd.DataFrame, object | None]:
    last = d.last_week
    districts = sorted({p[1] for p in frames.station_paths().values()})
    keys = [(dp, h) for dp in districts for h in TOP_HEADS]
    weeks, series = trends.weekly_counts(d.firs, SERIES_START, last, keys)
    n = len(weeks)
    cut = n - VALIDATION_WEEKS
    assert_time_ordered(weeks[cut - 1], weeks[cut])
    split = {f"{h}|{frames.district_code(dp)}": (series[(dp, h)][:cut], series[(dp, h)][cut:]) for dp, h in keys}
    res = forecast_protocol.evaluate_series(split, weeks[cut - 1], weeks[cut])
    allrow = res.metric("MASE", "ALL")
    params = dict(trends.FORECAST_PARAMS)
    params.update(d.base_params())
    params["validation"] = {
        "test_weeks": [weeks[cut].isoformat(), weeks[-1].isoformat()], "median_mase": allrow.value,
        "median_seasonal_naive_mase": allrow.baseline_value, "share_below_1": forecast_protocol.share_below(res),
        "series": len(split), "passed": res.passed, "worst": sorted(
            [{"series_key": m.series_key, "mase": m.value} for m in res.metrics if m.series_key != "ALL"],
            key=lambda r: -r["mase"])[:10],
        "not_evaluable": [f for f in res.failure_modes if "not evaluable" in f],
    }
    long = pd.DataFrame([(dp, h, w, int(series[(dp, h)][i])) for dp, h in keys for i, w in enumerate(weeks)],
                        columns=["district_path", "head", "week_start", "fir_count"])
    return params, long, None


# ───────────── anomaly ─────────────

def train_anomaly(d: TrainData) -> tuple[dict, pd.DataFrame, object]:
    stations = sorted(frames.station_paths())
    weeks, keys, cube = anomaly.cell_counts(d.firs, stations, SERIES_START, d.last_week)
    cells = anomaly.cells_frame(weeks, keys, cube)
    labels = anomaly.label_cells(cells, d.planted_anomalies)
    X = cells[anomaly.FEATURES].to_numpy(float)
    # time-ordered validation: model + threshold from weeks before the last 52, evaluated on the last 52
    v_start = weeks[len(weeks) - VALIDATION_WEEKS]
    wk = pd.to_datetime(cells["week_start"]).dt.date.to_numpy()
    fit_mask = wk < v_start
    assert_time_ordered(max(wk[fit_mask]), min(wk[~fit_mask]))
    m_v = anomaly.fit_iforest(X[fit_mask])
    s_fit = anomaly.score_cells(m_v, X[fit_mask])
    thr_v = anomaly.select_threshold(s_fit, labels[fit_mask])
    s_val = anomaly.score_cells(m_v, X[~fit_mask])
    val = anomaly_protocol.evaluate(labels[~fit_mask], s_val, thr_v, X[~fit_mask][:, 0])
    # final model: all train cells; threshold on all train cells with the train-run planted labels (§6.3)
    model = anomaly.fit_iforest(X)
    s_all = anomaly.score_cells(model, X)
    thr = anomaly.select_threshold(s_all, labels)
    params = {"threshold": round(float(thr), 6), "n_estimators": 200, "max_samples": min(4096, len(X)),
              "trailing_weeks": anomaly.TRAILING_WEEKS, "features": anomaly.FEATURES,
              "label_cells": int(labels.sum()), "cells": int(len(cells))}
    params.update(d.base_params())
    params["validation"] = {"valid_weeks": [v_start.isoformat(), weeks[-1].isoformat()], "threshold": round(float(thr_v), 6),
                            **val.as_dict()}
    art = {"model": model, "threshold": float(thr), "features": anomaly.FEATURES}
    frame = cells[["ps_cd", "head", "week_start", "y"]].copy()
    return params, frame, art


# ───────────── risk ─────────────

def train_risk(name: str, d: TrainData) -> tuple[dict, pd.DataFrame, object]:
    units = risk.training_units(d.accused, pd.Timestamp(d.start), pd.Timestamp(d.end_exclusive))
    tr = risk.train(name, units)
    vr = tr.valid_rows
    rule = risk_protocol.rule_predictions(vr["prior_366_1095"].to_numpy(), vr["prior_count_3y"].to_numpy())
    val = risk_protocol.evaluate(vr["_y"].to_numpy(), tr.valid_proba, tr.threshold, rule,
                                 np.array([frames.district_code(x) for x in vr["_district"]]), vr["_gender"].to_numpy())
    params = {"features": list(risk.FEATURES), "threshold": tr.threshold, "units": int(len(units.frame)),
              "positives": int(np.sum(units.y)), "estimator": type(tr.model).__name__}
    params.update(d.base_params())
    params["validation"] = {**tr.validation, "note": "threshold chosen on this validation split (LLD §6.4)", **val.as_dict()}
    art = {"model": tr.model, "threshold": tr.threshold, "features": list(risk.FEATURES),
           "mean_z": None if tr.mean_z is None else tr.mean_z.tolist()}
    frame = units.X.copy()
    frame.insert(0, "person_ref", units.frame["person_ref"].to_numpy())
    frame.insert(1, "index_at", units.frame["index_at"].to_numpy())
    frame["label"] = units.y
    return params, frame, art


def train_anomaly_poisson(d: TrainData) -> tuple[dict, pd.DataFrame, object]:
    """LLD FR-010 AM-010-2: α chosen on the first 80 % of the eligible TRAIN weeks (time-ordered), reported on the last
    20 %; nothing outside the train period is read."""
    from . import anomaly_poisson as ap

    stations = sorted(frames.station_paths())
    weeks, keys, cube = anomaly.cell_counts(d.firs, stations, SERIES_START, d.last_week)
    eligible = np.arange(ap.FIRST_COL, len(weeks))
    if len(eligible) < 20:
        raise ValueError("train period too short for the seasonal baseline")
    cut = int(eligible[0] + round(len(eligible) * (1 - ap.VALIDATION_FRACTION)))
    assert_time_ordered(weeks[cut - 1], weeks[cut])

    def part(lo: int, hi: int):
        ps, hd, wk, y, s, _lam = ap.cells(cube, keys, weeks, lo, hi)
        lab = anomaly.label_cells(pd.DataFrame({"ps_cd": ps, "head": hd, "week_start": wk}), d.planted_anomalies)
        return s, lab, y

    s_sel, l_sel, _ = part(ap.FIRST_COL, cut)
    alpha, grid = ap.select_alpha(s_sel, l_sel)
    s_val, l_val, _ = part(cut, len(weeks))
    val = anomaly_protocol.evaluate(l_val, s_val, ap.level(alpha), np.zeros(len(s_val)))
    params = {"alpha": alpha, "level": round(ap.level(alpha), 6), "window_weeks": ap.WINDOW, "trailing_weeks": ap.TRAILING,
              "trend_clip": list(ap.TREND_CLIP), "lambda_floor": ap.LAMBDA_FLOOR, "selection_grid": grid,
              "selection_weeks": [weeks[ap.FIRST_COL].isoformat(), weeks[cut - 1].isoformat()]}
    params.update(d.base_params())
    params["validation"] = {"valid_weeks": [weeks[cut].isoformat(), weeks[-1].isoformat()],
                            "note": "alpha selected on the selection weeks only (train profile)",
                            **val.as_dict()}
    art = {"alpha": alpha, "kind": "seasonal_poisson"}
    frame = pd.DataFrame({"ps_cd": [k[0] for k in keys for _ in weeks], "head": [k[1] for k in keys for _ in weeks],
                          "week_start": [w for _ in keys for w in weeks], "y": cube.ravel()})
    return params, frame, art


def train_one(name: str, d: TrainData) -> tuple[dict, pd.DataFrame, object | None]:
    if name in METHOD_OF:
        return train_hotspot(name, d)
    if name == "forecast_sarima":
        return train_forecast(d)
    if name == "anomaly_iforest":
        return train_anomaly(d)
    if name == "anomaly_poisson":
        return train_anomaly_poisson(d)
    if name in ("risk_lr", "risk_rf"):
        return train_risk(name, d)
    raise ValueError(f"unknown model {name}")


def run(settings: Settings, models: list[str], start: date, end: date, out=sys.stdout, report: str | None = None) -> int:
    rc = 0
    reports: dict[str, dict] = {}
    with truth_connect(settings) as truth:
        t0 = time.monotonic()
        data = load_train_data(truth, start, end)
        log.info("train data loaded", extra={"firs": len(data.firs), "accused_rows": len(data.accused),
                                             "duration_ms": int((time.monotonic() - t0) * 1000)})
    for name in models:
        t1 = time.monotonic()
        try:
            params, frame, art = train_one(name, data)
            with connect(settings) as conn:
                reg = register_candidate(conn, name, MODEL_TYPES[name], params, frame, art, settings.artifact_dir)
            print(json.dumps(reg), file=out, flush=True)
            log.info("model registered", extra={"model_name": name, "model_version_id": reg["model_version_id"],
                                                "duration_ms": int((time.monotonic() - t1) * 1000)})
            reports[name] = {**reg, "params": {k: v for k, v in params.items() if k != "library_versions"}}
        except Exception as e:  # noqa: BLE001 — one failing model never registers; others continue
            rc = 1
            log.error("training failed", extra={"model_name": name, "error_type": type(e).__name__})  # no message: may carry row values
    if report:
        with open(report, "w", encoding="utf-8") as f:
            json.dump(reports, f, indent=1, default=str)
    return rc


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m kavach_analytics.train")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--model", choices=ALL_MODELS)
    g.add_argument("--all", action="store_true")
    ap.add_argument("--train-start", default="2022-01-01")
    ap.add_argument("--train-end", default="2024-12-31")
    ap.add_argument("--report", help="write each registered model's params (incl. the validation report) to this JSON file")
    ap.add_argument("--firs", type=int, default=20000, help="local fallback only: FIRs generated for the train profile")
    a = ap.parse_args(argv)
    setup_logging()
    models = ALL_MODELS if a.all else [a.model]
    start, end = date.fromisoformat(a.train_start), date.fromisoformat(a.train_end)
    if not start < end:
        print("FATAL: --train-start must be before --train-end", file=sys.stderr)
        return 1
    try:
        settings = load_settings()
    except ConfigError as e:
        print(f"FATAL: {e}", file=sys.stderr)
        return 1
    if settings.database_url and settings.truth_database_url:
        return run(settings, models, start, end, report=a.report)
    if settings.database_url or settings.truth_database_url or settings.production:
        # half-configured (or production): never fall back to throwaway databases silently
        missing = "ANALYTICS_DATABASE_URL" if not settings.database_url else "CCTNS_TRUTH_DATABASE_URL"
        print(f"FATAL: {missing} is required", file=sys.stderr)
        return 1
    from . import devenv

    print("[train] ANALYTICS_DATABASE_URL / CCTNS_TRUTH_DATABASE_URL not set: training on throwaway local databases "
          f"(seed 42, {a.firs} FIRs, train profile)", file=sys.stderr)
    with devenv.local_stack("train", firs=a.firs, station_scope=False) as stack:
        local = Settings(database_url=stack.analytics_url, truth_database_url=stack.truth_url,
                         service_token=None, artifact_dir=stack.artifact_dir, port=settings.port, node_env=settings.node_env)
        return run(local, models, start, end, report=a.report)


if __name__ == "__main__":
    sys.exit(main())
