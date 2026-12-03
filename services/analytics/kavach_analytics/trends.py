"""Weekly counts, STL trend components and the D-3 SARIMAX forecast (LLD FR-010 §6.2, AC-010-2, CAV-005)."""
from __future__ import annotations

import logging
import warnings
from dataclasses import dataclass
from datetime import date, timedelta

import numpy as np
import pandas as pd

from .common.heads import TOP_HEADS
from .common.weeks import SERIES_START, fourier, week_starts_series

log = logging.getLogger("kavach_analytics.trends")

FORECAST_PARAMS = {"order": [1, 0, 0], "trend": "c", "fourier_k": 2, "period": 52, "horizon": 4, "interval": 0.8}
STL_MIN_WEEKS = 104


def weekly_counts(firs: pd.DataFrame, first_week: date, last_week: date,
                  keys: list[tuple[str, str]] | None = None) -> tuple[list[date], dict[tuple[str, str], np.ndarray]]:
    """Counts per (district_path, top head) for every Monday first_week..last_week (missing weeks = 0). `keys`
    fixes the series set (all district × head pairs that must exist even with zero FIRs)."""
    weeks = []
    w = first_week
    while w <= last_week:
        weeks.append(w)
        w += timedelta(days=7)
    idx = {pd.Timestamp(x): i for i, x in enumerate(weeks)}
    out: dict[tuple[str, str], np.ndarray] = {}
    if keys:
        for k in keys:
            out[k] = np.zeros(len(weeks))
    if len(firs):
        ws = week_starts_series(firs["registered_at_ist"])
        g = pd.DataFrame({"d": firs["district_path"].to_numpy(), "h": firs["top_head"].to_numpy(), "w": ws.to_numpy()})
        g = g[(g["w"] >= pd.Timestamp(first_week)) & (g["w"] <= pd.Timestamp(last_week))]
        for (d, h, wk), n in g.groupby(["d", "h", "w"]).size().items():
            arr = out.setdefault((d, h), np.zeros(len(weeks)))
            arr[idx[pd.Timestamp(wk)]] = n
    return weeks, out


def state_series(series: dict[tuple[str, str], np.ndarray], n: int) -> dict[str, np.ndarray]:
    """State node `ap` = sum over districts, per head."""
    out = {h: np.zeros(n) for h in TOP_HEADS}
    for (_d, h), arr in series.items():
        out[h] = out[h] + arr
    return out


def stl_components(y: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray] | None:
    """STL(period=52, seasonal=53, robust=True) when the series has ≥ 104 weeks; else None (components NULL)."""
    from statsmodels.tsa.seasonal import STL

    y = np.asarray(y, dtype=float)
    if len(y) < STL_MIN_WEEKS:
        return None
    res = STL(y, period=52, seasonal=53, robust=True).fit()
    return np.asarray(res.trend), np.asarray(res.seasonal), np.asarray(res.resid)


@dataclass
class Forecast:
    predicted: np.ndarray
    lower_80: np.ndarray
    upper_80: np.ndarray
    order: tuple[int, int, int]
    fallback: bool


def _fit_predict(y: np.ndarray, order: tuple[int, int, int], horizon: int):
    from statsmodels.tools.sm_exceptions import ConvergenceWarning
    from statsmodels.tsa.statespace.sarimax import SARIMAX

    n = len(y)
    X = fourier(np.arange(n), K=2, period=52)
    Xf = fourier(np.arange(n, n + horizon), K=2, period=52)
    with warnings.catch_warnings():
        warnings.simplefilter("error", ConvergenceWarning)
        warnings.filterwarnings("ignore", category=UserWarning)
        warnings.filterwarnings("ignore", category=FutureWarning)
        res = SARIMAX(y, exog=X, order=order, trend="c").fit(disp=False)
        fc = res.get_forecast(steps=horizon, exog=Xf)
        mean = np.asarray(fc.predicted_mean, dtype=float)
        ci = np.asarray(fc.conf_int(alpha=0.2), dtype=float)
    if not (np.all(np.isfinite(mean)) and np.all(np.isfinite(ci))):
        raise np.linalg.LinAlgError("non-finite forecast")
    return mean, ci[:, 0], ci[:, 1]


def _constant_model(y: np.ndarray, horizon: int):
    """Last resort of the (0,0,0) fallback when the state-space fit itself cannot run (e.g. an all-zero series):
    the constant-mean model with a normal 80 % interval from the sample standard deviation."""
    mu = float(np.mean(y)) if len(y) else 0.0
    sd = float(np.std(y, ddof=1)) if len(y) > 1 else 0.0
    z = 1.2815515655446004
    return np.full(horizon, mu), np.full(horizon, mu - z * sd), np.full(horizon, mu + z * sd)


def forecast(y: np.ndarray, horizon: int = 4, series_key: str = "") -> Forecast:
    """D-3: SARIMAX(order=(1,0,0), trend='c', exog=fourier(t, K=2, 52)), 4 steps, 80 % interval, clipped at 0 and
    rounded to 2 dp. LinAlgError / ConvergenceWarning / non-finite output → order (0,0,0) fallback (logged with the
    series key)."""
    y = np.asarray(y, dtype=float)
    fallback = False
    order = (1, 0, 0)
    try:
        if len(y) < 8 or np.allclose(y, y[0]):
            raise np.linalg.LinAlgError("degenerate series")
        mean, lo, hi = _fit_predict(y, order, horizon)
    except Exception as e:  # noqa: BLE001 — every fit failure takes the documented fallback
        fallback = True
        order = (0, 0, 0)
        log.warning("forecast fallback", extra={"series_key": series_key, "reason": type(e).__name__,
                                                "metric": "analytics_forecast_fallback_total"})
        try:
            if np.allclose(y, y[0]) if len(y) else True:
                raise np.linalg.LinAlgError("constant series")
            mean, lo, hi = _fit_predict(y, order, horizon)
        except Exception:  # noqa: BLE001
            mean, lo, hi = _constant_model(y, horizon)
    mean = np.maximum(mean, 0.0)
    lo = np.minimum(np.maximum(lo, 0.0), mean)
    hi = np.maximum(np.maximum(hi, 0.0), mean)
    return Forecast(np.round(mean, 2), np.round(lo, 2), np.round(hi, 2), order, fallback)


def forecast_point(y: np.ndarray, horizon: int = 4) -> np.ndarray:
    """Unrounded point forecast (evaluation protocol §7.2)."""
    y = np.asarray(y, dtype=float)
    try:
        if len(y) < 8 or np.allclose(y, y[0]):
            raise np.linalg.LinAlgError("degenerate series")
        mean, _, _ = _fit_predict(y, (1, 0, 0), horizon)
    except Exception:  # noqa: BLE001
        try:
            if len(y) == 0 or np.allclose(y, y[0]):
                raise np.linalg.LinAlgError("constant series")
            mean, _, _ = _fit_predict(y, (0, 0, 0), horizon)
        except Exception:  # noqa: BLE001
            mean, _, _ = _constant_model(y, horizon)
    return np.maximum(mean, 0.0)


def first_series_week() -> date:
    return SERIES_START


# ───────────── AN-002 serving / daily-trends job (analytics store) ─────────────

def districts(conn) -> list[str]:
    with conn.cursor() as cur:
        cur.execute("SELECT DISTINCT district_path::text FROM kavach.station_scope ORDER BY 1")
        return [r[0] for r in cur.fetchall()]


def run_compute(conn, district_path: str | None, crime_head: str | None, now=None) -> dict:
    """Forecasts (UPSERT forecast_result, 4 weeks after the last complete week) for the selected district × head series
    and STL components (replace per model version + node + head in trend_component) for those districts and `ap`."""
    from .common.frames import load_firs_analytics
    from .common.registry import require_serving
    from .common.weeks import last_complete_week

    mv = require_serving(conn, "forecast_sarima")
    last = last_complete_week(now)
    all_districts = districts(conn)
    sel_d = [d for d in all_districts if district_path is None or d == district_path]
    if district_path is not None and district_path not in sel_d:
        sel_d = [district_path]
    heads = [crime_head] if crime_head else list(TOP_HEADS)
    firs = load_firs_analytics(conn, None, SERIES_START, last + timedelta(days=7))
    keys = [(d, h) for d in sorted(set(all_districts) | set(sel_d)) for h in TOP_HEADS]
    weeks, series = weekly_counts(firs, SERIES_START, last, keys)
    ap = state_series(series, len(weeks))
    fallbacks = 0
    n_series = 0
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SELECT now()")
            computed_at = cur.fetchone()[0]
            for d in sel_d:
                for h in heads:
                    fc = forecast(series[(d, h)], 4, f"{h}|{d}")
                    fallbacks += int(fc.fallback)
                    n_series += 1
                    target = [last + timedelta(days=7 * (i + 1)) for i in range(4)]
                    # upsert as DELETE + INSERT in this transaction: the analytics login holds INSERT, SELECT, DELETE on
                    # result tables (schema-roles.sql), not UPDATE
                    cur.execute(
                        """DELETE FROM analytics.forecast_result WHERE model_version_id = %s AND district_path = %s::ltree
                             AND crime_head_cd = %s AND week_start = ANY(%s)""",
                        (mv["model_version_id"], d, h, target),
                    )
                    cur.executemany(
                        """INSERT INTO analytics.forecast_result
                             (model_version_id, district_path, crime_head_cd, week_start, predicted, lower_80, upper_80,
                              computed_at)
                           VALUES (%s, %s::ltree, %s, %s, %s, %s, %s, %s)""",
                        [(mv["model_version_id"], d, h, target[i], float(fc.predicted[i]), float(fc.lower_80[i]),
                          float(fc.upper_80[i]), computed_at) for i in range(4)],
                    )
            nodes = [(d, series) for d in sel_d] + [("ap", None)]
            for node, _ in nodes:
                for h in heads:
                    y = ap[h] if node == "ap" else series[(node, h)]
                    comp = stl_components(y)
                    cur.execute(
                        "DELETE FROM analytics.trend_component WHERE model_version_id = %s AND node_path = %s::ltree AND crime_head_cd = %s",
                        (mv["model_version_id"], node, h),
                    )
                    rows = []
                    for i, wk in enumerate(weeks):
                        t = s = r = None
                        if comp is not None:
                            t, s, r = (round(float(comp[0][i]), 3), round(float(comp[1][i]), 3), round(float(comp[2][i]), 3))
                        rows.append((mv["model_version_id"], node, h, wk, int(y[i]), t, s, r, computed_at))
                    cur.executemany(
                        """INSERT INTO analytics.trend_component
                             (model_version_id, node_path, crime_head_cd, week_start, fir_count, trend, seasonal, resid,
                              computed_at)
                           VALUES (%s, %s::ltree, %s, %s, %s, %s, %s, %s, %s)""",
                        rows,
                    )
    if fallbacks:
        log.info("METRIC", extra={"metric": "analytics_forecast_fallback_total", "value": fallbacks,
                                  "model_version_id": mv["model_version_id"]})
    return {"modelVersionId": mv["model_version_id"], "series": n_series, "computedAt": computed_at.isoformat(),
            "fallbacks": fallbacks}
