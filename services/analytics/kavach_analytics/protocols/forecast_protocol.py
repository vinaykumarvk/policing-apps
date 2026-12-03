"""Forecast evaluation protocol (THR-MODEL-FORECAST v4, CAV-005; LLD FR-010 §7.2).

Per series `<TOP>|<dist_cd>`: rolling origins every 4 weeks over the test period; at each origin the D-3 model is fitted
on all weeks before it and forecasts 4 weeks (truncated at the last test week). MASE_s = mean |y − ŷ| over all test
forecasts / mean |y_t − y_{t−52}| over training weeks 52…end; baseline = MASE of the seasonal-naive forecast
ŷ_t = y_{t−52} over the same test points. A constant training series (denominator 0) is "not evaluable": its row is
written with value 0 / baseline 0 and it is listed under failure modes; it takes no part in the pass rule.

Rows: one MASE row per series (threshold 1.0, passed iff < 1.0) plus series_key 'ALL' = the MEDIAN series MASE
(baseline: median baseline MASE). PASS iff median < 1.0 AND ≥ 95 % of the evaluable series have MASE < 1.0 (operator
decision recorded in nfr-thresholds THR-MODEL-FORECAST v4; it supersedes the "every series" rule of LLD §7.2 / TC-044).
"""
from __future__ import annotations

from typing import Callable

import numpy as np

from ..common.splits import assert_time_ordered
from ..trends import forecast_point
from . import MetricRow, ProtocolResult

SEASON = 52
HORIZON = 4
STEP = 4
MEDIAN_MAX_EXCLUSIVE = 1.0
SHARE_BELOW_MIN = 0.95


def series_mase(y_train: np.ndarray, y_test: np.ndarray,
                forecaster: Callable[[np.ndarray, int], np.ndarray] = forecast_point) -> tuple[float, float, bool]:
    """(MASE, seasonal-naive MASE, evaluable)."""
    y_train = np.asarray(y_train, dtype=float)
    y_test = np.asarray(y_test, dtype=float)
    if len(y_train) <= SEASON:
        raise ValueError("training series must be longer than one season (52 weeks)")
    denom = float(np.mean(np.abs(y_train[SEASON:] - y_train[:-SEASON])))
    full = np.concatenate([y_train, y_test])
    n = len(y_train)
    errs, naive = [], []
    for o in range(0, len(y_test), STEP):
        h = min(HORIZON, len(y_test) - o)
        fc = np.asarray(forecaster(full[: n + o], h), dtype=float)[:h]
        actual = y_test[o:o + h]
        errs.extend(np.abs(actual - fc))
        naive.extend(np.abs(actual - full[n + o - SEASON: n + o - SEASON + h]))
    if denom == 0.0:
        return 0.0, 0.0, False
    return float(np.mean(errs) / denom), float(np.mean(naive) / denom), True


def evaluate_series(series: dict[str, tuple[np.ndarray, np.ndarray]], train_last_week, test_first_week,
                    forecaster: Callable[[np.ndarray, int], np.ndarray] = forecast_point) -> ProtocolResult:
    assert_time_ordered(train_last_week, test_first_week)
    rows: list[MetricRow] = []
    failure: list[str] = []
    evaluable: list[tuple[float, float]] = []
    for key in sorted(series):
        y_tr, y_te = series[key]
        m, b, ok = series_mase(y_tr, y_te, forecaster)
        if not ok:
            failure.append(f"{key}: not evaluable (constant series)")
            rows.append(MetricRow("MASE", 0.0, 0.0, 1.0, key, None))
            continue
        evaluable.append((m, b))
        rows.append(MetricRow("MASE", round(m, 6), round(b, 6), 1.0, key, bool(m < 1.0)))
        if m >= 1.0:
            failure.append(f"{key}: MASE {m:.3f} >= 1.0 (seasonal-naive {b:.3f})")
    if evaluable:
        vals = np.array([e[0] for e in evaluable])
        med = float(np.median(vals))
        med_b = float(np.median([e[1] for e in evaluable]))
        share = float(np.mean(vals < 1.0))
    else:
        med, med_b, share = 0.0, 0.0, 0.0
    passed = bool(evaluable) and med < MEDIAN_MAX_EXCLUSIVE and share >= SHARE_BELOW_MIN
    rows.append(MetricRow("MASE", round(med, 6), round(med_b, 6), MEDIAN_MAX_EXCLUSIVE, "ALL", passed))
    return ProtocolResult(
        metrics=rows,
        failure_modes=failure,
        method=(f"{len(series)} series, rolling origin every {STEP} weeks, horizon {HORIZON}; ALL = median MASE "
                f"{med:.3f}; share of evaluable series below 1.0 = {share:.3f} (rule: median < 1.0 and share ≥ 0.95)"),
        passed=passed,
    )


def share_below(result: ProtocolResult) -> float:
    vals = [m.value for m in result.metrics if m.series_key != "ALL" and m.passed is not None]
    return float(np.mean(np.array(vals) < 1.0)) if vals else 0.0
