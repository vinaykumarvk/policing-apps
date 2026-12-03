"""lld/FR-013-tests.md TC-015 (D-8 pass-rule direction), TC-018 (time-split guard on the real risk protocol path) and
the thresholds.json resolution (D-7). Unit — no database."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from kavach_analytics import eval_sets, evaluate
from kavach_analytics.common.splits import assert_time_ordered
from kavach_analytics.protocols import MetricRow, ProtocolResult

THR = json.loads((Path(evaluate.__file__).parent / "data" / "thresholds.json").read_text())


def test_tc015_pass_rule_direction():
    assert evaluate.row_passed("MASE", 1.0, 1.0) is False  # strict <
    assert evaluate.row_passed("MASE", 0.99999, 1.0) is True
    assert evaluate.row_passed("PRECISION", 0.80, 0.80) is True  # >=
    assert evaluate.row_passed("PRECISION", 0.79999, 0.80) is False
    assert evaluate.row_passed("FPR", 0.5, None) is None  # report-only


def test_tc015_grade_ignores_report_only_rows():
    res = ProtocolResult(metrics=[MetricRow("PRECISION", 0.80, 0.1, 0.8), MetricRow("RECALL", 0.75, 0.1, 0.75),
                                  MetricRow("AUC", 0.1, 0.5, None), MetricRow("FPR", 0.99, 0.0, None)])
    g = evaluate.grade("risk_lr", res, THR)
    assert g.passed is True and g.shortfall == []
    assert {r["metric"]: r["passed"] for r in g.rows} == {"PRECISION": True, "RECALL": True, "AUC": None, "FPR": None}


def test_thresholds_come_from_thresholds_json_not_the_protocol():
    # a protocol row carrying a different threshold is re-graded with the contract value (D-7)
    res = ProtocolResult(metrics=[MetricRow("PRECISION_TOP_DECILE", 0.5, 0.1, 0.1), MetricRow("RECALL", 0.9, 0.1, 0.1),
                                  MetricRow("PAI", 1.5, 1.0, 0.1)])
    g = evaluate.grade("hotspot_dbscan", res, THR)
    assert {r["metric"]: r["threshold"] for r in g.rows} == {"PRECISION_TOP_DECILE": 0.8, "RECALL": 0.75, "PAI": 2.0}
    assert g.passed is False and {s["metric"] for s in g.shortfall} == {"PRECISION_TOP_DECILE", "PAI"}


def test_kde_is_report_only():
    g = evaluate.grade("hotspot_kde", ProtocolResult(metrics=[MetricRow("PAI", 0.3, 1.0, None)]), THR)
    assert g.passed is True and g.rows[0]["threshold"] is None


def test_forecast_v4_median_and_share():
    def res(vals):
        rows = [MetricRow("MASE", v, 1.0, 1.0, f"PRP|{i:04d}") for i, v in enumerate(vals)]
        rows.append(MetricRow("MASE", float(np.median(vals)), 1.0, 1.0, "ALL"))
        return ProtocolResult(metrics=rows)

    assert evaluate.grade("forecast_sarima", res([0.5] * 95 + [1.5] * 5), THR).passed is True  # share 0.95 exactly
    g = evaluate.grade("forecast_sarima", res([0.5] * 94 + [1.5] * 6), THR)
    assert g.passed is False and g.shortfall[0]["seriesKey"] == "SHARE_BELOW_1"
    g = evaluate.grade("forecast_sarima", res([1.0] * 100), THR)  # median 1.0 is not < 1.0
    assert g.passed is False and {s["seriesKey"] for s in g.shortfall} == {"ALL", "SHARE_BELOW_1"}


def test_rounding_is_half_even_5dp_and_verdict_uses_stored_values():
    assert evaluate.round5(0.000025) == 0.00002 and evaluate.round5(0.000035) == 0.00004  # half-even on the decimal repr
    assert evaluate.round5(0.7999949) == 0.79999
    g = evaluate.grade("anomaly_iforest", ProtocolResult(metrics=[MetricRow("PRECISION", 0.7999951, 0.1, 0.8),
                                                                  MetricRow("RECALL", 0.9, 0.1, 0.75),
                                                                  MetricRow("FPR", 0.1, 0.1, None)]), THR)
    assert g.rows[0]["value"] == 0.8 and g.passed is True  # the stored 0.80000 meets >= 0.80 (SQL invariant agrees)


@pytest.mark.parametrize("passed,status,others,trans,after", [
    (True, "CANDIDATE", ["APPROVED"], ["T-MV-03", "T-MV-01"], "APPROVED"),
    (True, "CANDIDATE", [], ["T-MV-01"], "APPROVED"),
    (False, "CANDIDATE", ["APPROVED"], ["T-MV-02"], "REJECTED"),
    (False, "APPROVED", ["RETIRED"], ["T-MV-04", "T-MV-05"], "REJECTED"),
    (False, "APPROVED", [], ["T-MV-04"], "REJECTED"),
    (True, "APPROVED", ["RETIRED"], [], "APPROVED"),
    (False, "RETIRED", [], [], "RETIRED"),
    (True, "REJECTED", [], [], "REJECTED"),
])
def test_expected_transitions_table(passed, status, others, trans, after):
    assert evaluate.expected_transitions(passed, status, others) == (trans, after)


def test_tc018_time_split_guard_risk():
    mv = {"model_name": "risk_lr", "params": {"train_period": ["2022-01-01", "2025-03-31"]}}  # overlaps the test period
    with pytest.raises(ValueError, match="TIME_SPLIT_VIOLATION"):
        evaluate.run_risk(mv, None, "/nonexistent", lambda: False)
    with pytest.raises(ValueError, match="TIME_SPLIT_VIOLATION"):
        assert_time_ordered(pd.Timestamp("2025-02-01"), pd.Timestamp("2025-01-15"))


def test_families_match_thresholds_json():
    for m in eval_sets.ANALYTICS_MODELS + eval_sets.LLM_MODELS:
        assert eval_sets.family_of(m) in eval_sets.FAMILIES + eval_sets.LLM_FAMILIES
    assert set(eval_sets.SPLIT_RULES) == set(eval_sets.FAMILIES)


def test_version_without_train_period_is_refused():
    with pytest.raises(ValueError, match="TIME_SPLIT_VIOLATION"):
        evaluate._check_train_before_test({"model_name": "anomaly_iforest", "params": {}})


def test_forecast_version_params_must_match_the_evaluated_forecaster():
    from kavach_analytics import trends

    mv = {"model_name": "forecast_sarima", "params": {**trends.FORECAST_PARAMS, "order": [2, 0, 0],
                                                      "train_period": ["2022-01-01", "2024-12-31"]}}
    with pytest.raises(ValueError, match="FORECAST_PARAMS_MISMATCH"):
        evaluate.run_forecast(mv, None, "/nonexistent", lambda: False)


# ───────────── anomaly_poisson (LLD FR-010 AM-010-2) ─────────────

def test_poisson_expected_counts_use_only_earlier_weeks():
    from kavach_analytics import anomaly_poisson as ap

    rng = np.random.default_rng(0)
    cube = rng.poisson(3.0, size=(4, 160)).astype(float)
    cols = np.arange(ap.FIRST_COL, 160)
    base = ap.expected_counts(cube, cols)
    for c in (ap.FIRST_COL, 100, 159):
        changed = cube.copy()
        changed[:, c:] += 50  # the evaluated week and everything after it
        lam = ap.expected_counts(changed, np.array([c]))
        assert np.allclose(lam[:, 0], base[:, c - ap.FIRST_COL])


def test_poisson_flags_a_spike_and_not_the_baseline():
    from kavach_analytics import anomaly_poisson as ap

    cube = np.full((1, 120), 4.0)
    cube[0, 110] = 20.0
    lam = ap.expected_counts(cube, np.array([100, 110]))
    s = ap.tail_scores(cube[0, [100, 110]], lam[0])
    assert s[0] < ap.level(1e-3) <= s[1]


def test_poisson_alpha_selection_maximises_the_smaller_margin():
    from kavach_analytics import anomaly_poisson as ap

    scores = np.array([12.0, 10.0, 9.0, 8.0, 5.2, 4.2, 2.5, 1.0])
    labels = np.array([True, True, True, True, False, True, False, False])
    alpha, grid = ap.select_alpha(scores, labels)
    best = max(grid, key=lambda g: (g["margin"], g["alpha"]))
    assert alpha == best["alpha"] and len(grid) == len(ap.ALPHA_GRID)


def test_poisson_refuses_seeds_43_and_44():
    from types import SimpleNamespace

    mv = {"model_name": "anomaly_poisson", "params": {"train_period": ["2022-01-01", "2024-12-31"], "alpha": 1e-4}}
    for seed in (43, 44):
        with pytest.raises(ValueError, match="HOLDOUT_SEED_NOT_ALLOWED"):
            evaluate.run_anomaly_poisson(mv, SimpleNamespace(run=SimpleNamespace(seed=seed)), "/nonexistent", lambda: False)


def test_capabilities_report():
    code, cov = evaluate.capabilities_report({"hotspot_kde", "forecast_sarima", "risk_rf"})
    assert code == 1 and cov["anomaly"] == []
    code, cov = evaluate.capabilities_report({"hotspot_kde", "forecast_sarima", "risk_rf", "anomaly_poisson"})
    assert code == 0 and cov["anomaly"] == ["anomaly_poisson"]
