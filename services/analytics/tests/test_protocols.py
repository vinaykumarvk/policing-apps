"""TC-043..TC-046 (lld/FR-010-tests.md; LLD §7; THR-MODEL-* in contracts/nfr-thresholds.yaml).

Contract versions implemented (recorded in docs/reviews/ap-kavach-P15-evidence.md):
- hotspots: THR-MODEL-HOTSPOT v2 / AMB-15 — H3 res-8 cells, precision = top cells holding ≥ 1 held-out FIR, PAI ≥ 2.0;
- forecast: THR-MODEL-FORECAST v4 — ALL row = MEDIAN series MASE; pass iff median < 1.0 and ≥ 95 % of series < 1.0.
"""
from __future__ import annotations

import math

import numpy as np
import pytest

from kavach_analytics.protocols import anomaly_protocol, forecast_protocol, hotspot_protocol, risk_protocol
from kavach_analytics.protocols.hotspot_protocol import HotspotUnit


def _hand_unit() -> HotspotUnit:
    # 20 candidate cells on a line ~1 km apart; planted hotspots at cells c03 and c15 (radius 300 m);
    # predicted polygons cover c03 only (scores on c03 and its neighbour c04)
    cand = {f"c{i:02d}": (16.0 + 0.009 * i, 80.0) for i in range(20)}
    scores = {"c03": 50.0, "c04": 10.0}
    baseline = {"c03": 3.0, "c07": 5.0, "c11": 1.0}
    test = {"c03": 6, "c04": 0, "c07": 1, "c15": 4, "c18": 1}
    planted = [(cand["c03"][0], 80.0, 300.0), (cand["c15"][0], 80.0, 300.0)]
    return HotspotUnit("d|PRP|2025-01-06", cand, scores, baseline, test, planted)


def test_tc043_hotspot_protocol_metrics():
    u = _hand_unit()
    top = hotspot_protocol.top_set(u.candidate, u.scores)
    assert len(top) == math.ceil(0.1 * 20) == 2 and top == ["c03", "c04"]
    res = hotspot_protocol.evaluate_units([u], "hotspot_dbscan")
    # precision: top cells holding ≥ 1 held-out FIR = {c03} → 1/2; recall: planted c03 intersected, c15 not → 1/2
    # PAI = (test in top 6 / test in candidates 12) / (2 / 20) = 5.0
    assert res.metric("PRECISION_TOP_DECILE").value == pytest.approx(0.5)
    assert res.metric("RECALL").value == pytest.approx(0.5)
    assert res.metric("PAI").value == pytest.approx(5.0)
    # baseline: top-2 by fit count = c07 (5), c03 (3): precision 2/2, recall 1/2, PAI (1+6)/12 / 0.1
    assert res.metric("PRECISION_TOP_DECILE").baseline_value == pytest.approx(1.0)
    assert res.metric("RECALL").baseline_value == pytest.approx(0.5)
    assert res.metric("PAI").baseline_value == pytest.approx((7 / 12) / 0.1, rel=1e-5)
    assert res.metric("PAI").threshold == 2.0 and res.metric("PRECISION_TOP_DECILE").threshold == 0.80
    assert res.passed is False  # precision and recall below threshold
    kde = hotspot_protocol.evaluate_units([u], "hotspot_kde")
    assert [m.metric for m in kde.metrics] == ["PAI"] and kde.metrics[0].threshold is None and kde.passed is True


def test_hotspot_precision_exactly_at_threshold_passes():
    cand = {f"c{i:02d}": (16.0 + 0.009 * i, 80.0) for i in range(50)}
    scores = {f"c{i:02d}": 100.0 - i for i in range(5)}  # top 5
    test = {f"c{i:02d}": 1 for i in range(4)}  # 4 of 5 top cells hit → precision 0.80 exactly
    planted = [(cand["c00"][0], 80.0, 300.0)]
    res = hotspot_protocol.evaluate_units([HotspotUnit("u", cand, scores, {}, test, planted)], "hotspot_dbscan")
    assert res.metric("PRECISION_TOP_DECILE").value == pytest.approx(0.80)
    assert res.metric("PRECISION_TOP_DECILE").passed is True


def _naive_forecaster(hist, h):
    return np.full(h, float(np.mean(hist[-52:])))


def test_tc044_forecast_protocol_rows():
    r = np.random.default_rng(0)
    t = np.arange(208)
    s1 = r.poisson(6 * (1 + 0.15 * np.sin(2 * np.pi * t / 52))).astype(float)
    s2 = r.poisson(4.0, 208).astype(float)
    s3 = np.full(208, 2.0)  # constant → not evaluable
    series = {"PRP|2801": (s1[:156], s1[156:]), "BOD|2801": (s2[:156], s2[156:]), "OTH|2801": (s3[:156], s3[156:])}
    res = forecast_protocol.evaluate_series(series, "2024-12-23", "2024-12-30", forecaster=_naive_forecaster)
    keys = [m.series_key for m in res.metrics]
    assert sorted(keys) == sorted(["PRP|2801", "BOD|2801", "OTH|2801", "ALL"])
    const = res.metric("MASE", "OTH|2801")
    assert const.value == 0 and const.baseline_value == 0
    assert any("OTH|2801" in f and "not evaluable" in f for f in res.failure_modes)
    evaluable = [res.metric("MASE", k).value for k in ("PRP|2801", "BOD|2801")]
    allrow = res.metric("MASE", "ALL")
    assert allrow.value == pytest.approx(float(np.median(evaluable)), abs=1e-6)
    share = float(np.mean(np.array(evaluable) < 1.0))
    assert res.passed == (allrow.value < 1.0 and share >= 0.95)
    for k in ("PRP|2801", "BOD|2801"):
        m = res.metric("MASE", k)
        assert m.passed == (m.value < 1.0) and m.threshold == 1.0


def test_forecast_median_rule_tolerates_a_minority_of_bad_series_only_below_5_percent():
    good = [(0.7, 1.0)] * 39
    rows = {f"S{i}": None for i in range(40)}
    # 39 good + 1 bad = 97.5 % below 1.0 → pass; 37 good + 3 bad = 92.5 % → fail
    def fake(series_vals):
        it = iter(series_vals)
        return lambda y_tr, y_te, f=None: next(it)

    import kavach_analytics.protocols.forecast_protocol as fp

    orig = fp.series_mase
    try:
        fp.series_mase = fake([(v, b, True) for v, b in good] + [(1.4, 1.0, True)])
        assert fp.evaluate_series({k: (None, None) for k in rows}, "2024-01-01", "2024-01-08").passed is True
        fp.series_mase = fake([(0.7, 1.0, True)] * 37 + [(1.4, 1.0, True)] * 3)
        assert fp.evaluate_series({k: (None, None) for k in rows}, "2024-01-01", "2024-01-08").passed is False
    finally:
        fp.series_mase = orig


def test_forecast_protocol_refuses_time_overlap():
    with pytest.raises(ValueError, match="TIME_SPLIT_VIOLATION"):
        forecast_protocol.evaluate_series({}, "2025-01-06", "2025-01-06")


def test_series_with_zero_seasonal_denominator_is_not_evaluable():
    y = np.tile(np.arange(52, dtype=float), 4)  # perfectly seasonal → seasonal-naive error 0, denominator 0
    m, b, ok = forecast_protocol.series_mase(y[:156], y[156:], _naive_forecaster)
    assert ok is False and m == 0 and b == 0


def test_tc045_anomaly_protocol():
    labels = np.array([1, 1, 1, 1, 0, 0, 0, 0, 0, 0], dtype=bool)
    scores = np.array([0.9, 0.8, 0.4, 0.7, 0.75, 0.3, 0.2, 0.1, 0.1, 0.1])
    f1 = np.array([4.0, 2.0, 5.0, 3.5, 3.2, 0.0, 0.0, 0.0, 0.0, 0.0])
    res = anomaly_protocol.evaluate(labels, scores, 0.7, f1)
    # model: flagged {0,1,3,4} → TP 3, FP 1, FN 1, TN 5
    assert res.metric("PRECISION").value == pytest.approx(3 / 4)
    assert res.metric("RECALL").value == pytest.approx(3 / 4)
    assert res.metric("FPR").value == pytest.approx(1 / 6, rel=1e-5)
    # baseline z > 3: flagged {0,2,3,4} → TP 3, FP 1
    assert res.metric("PRECISION").baseline_value == pytest.approx(3 / 4)
    assert res.metric("RECALL").baseline_value == pytest.approx(3 / 4)
    assert res.metric("FPR").baseline_value == pytest.approx(1 / 6, rel=1e-5)
    assert res.metric("PRECISION").passed is False and res.metric("RECALL").passed is True


def test_tc046_risk_protocol_and_fairness():
    y = np.array([1, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0])
    p = np.array([0.9, 0.8, 0.7, 0.1, 0.6, 0.2, 0.3, 0.1, 0.05, 0.95, 0.4, 0.2])
    rule = np.array([1, 0, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0], dtype=bool)
    district = np.array(["2801", "2802"] * 6)
    gender = np.array(["M", "M", "F", "F"] * 3)
    res = risk_protocol.evaluate(y, p, 0.5, rule, district, gender)
    pred = p >= 0.5  # TP: 0,1,4,9 = 4; FP: 2 → 1; FN: 6 → 1
    assert res.metric("PRECISION").value == pytest.approx(4 / 5)
    assert res.metric("RECALL").value == pytest.approx(4 / 5)
    assert res.metric("FPR").value == pytest.approx(1 / 7, rel=1e-5)
    assert 0.5 < res.metric("AUC").value <= 1.0
    # rule: TP 0,4,6,9 = 4, FP 7 = 1 → precision 0.8, recall 0.8, FPR 1/7; majority: 0, 0, AUC 0.5, FPR 0
    assert res.metric("PRECISION").baseline_value == pytest.approx(0.8)
    assert res.metric("RECALL").baseline_value == pytest.approx(0.8)
    assert res.metric("FPR").baseline_value == 0.0  # majority class is better (lower) on FPR
    assert res.metric("AUC").baseline_value >= 0.5
    assert res.metric("PRECISION").passed is True and res.metric("RECALL").passed is True  # exactly-at-threshold passes
    groups = {(f.group_dimension, f.group_value) for f in res.fairness}
    assert groups == {("DISTRICT", "2801"), ("DISTRICT", "2802"), ("GENDER", "M"), ("GENDER", "F")}
    for g in groups:
        ms = {f.metric for f in res.fairness if (f.group_dimension, f.group_value) == g}
        assert ms == {"PRECISION", "RECALL", "FPR", "SELECTION_RATE"}
    sup = {(f.group_dimension, f.group_value): f.support for f in res.fairness}
    assert sup[("DISTRICT", "2801")] == 6 and sup[("GENDER", "M")] == 6
    sel_m = [f.value for f in res.fairness if f.group_value == "M" and f.metric == "SELECTION_RATE"][0]
    assert sel_m == pytest.approx(float(np.mean(pred[gender == "M"])))
