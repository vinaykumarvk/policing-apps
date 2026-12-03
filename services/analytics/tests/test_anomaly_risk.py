"""TC-017..TC-025 (lld/FR-010-tests.md; LLD §6.3, §6.4; AC-010-3, AC-010-4, BR-G7, AC-013-4)."""
from __future__ import annotations

import math
import re
from datetime import datetime
from unittest import mock

import numpy as np
import pandas as pd
import pytest
from scipy.stats import poisson

from kavach_analytics import anomaly, risk
from kavach_analytics.common import contributions

from .factories import accused_frame, synthetic_risk_population

LLD_FEATURES = ["age_18_30", "age_missing", "head_BOD", "head_PRP", "head_CAW", "head_ECO", "head_RTA", "head_OTH",
                "co_accused", "co_accused_count", "weapon", "night", "prior_366_1095", "prior_count_3y"]


def test_tc017_anomaly_features():
    F = anomaly.features(np.array([9.0]), np.array([0.5]))
    assert F[0, 0] == pytest.approx((9 - 0.5) / math.sqrt(1.5), abs=1e-12)
    assert F[0, 1] == pytest.approx(min(50.0, -math.log10(poisson.sf(8, 0.6))), abs=1e-12)
    # y ≤ λ̂ → f1 = 0; extreme y → f2 capped at 50
    F2 = anomaly.features(np.array([0.0, 200.0]), np.array([2.0, 0.0]))
    assert F2[0, 0] == 0.0 and F2[1, 1] == 50.0


def test_trailing_mean_uses_previous_12_weeks_only():
    from datetime import date, timedelta

    weeks = [date(2024, 1, 1) + timedelta(weeks=i) for i in range(14)]
    cube = np.array([[1.0] * 12 + [9.0, 0.0]])
    cells = anomaly.cells_frame(weeks, [("280701", "PRP")], cube)
    assert list(cells["week_start"]) == [weeks[12], weeks[13]]
    assert cells["lam"].iloc[0] == pytest.approx(1.0)  # the scored week itself is excluded
    assert cells["lam"].iloc[1] == pytest.approx((11 + 9) / 12)


def test_tc018_anomaly_threshold_selection():
    s = np.array([0.95, 0.90, 0.85, 0.80, 0.75, 0.71, 0.70, 0.60, 0.50, 0.40])
    y = np.array([1, 1, 1, 1, 1, 1, 0, 0, 1, 0], dtype=bool)
    # precision of s ≥ t: t = 0.71 → 6/6; 0.70 → 6/7 = 0.857; 0.60 → 6/8; 0.50 → 7/9 — the lowest t with ≥ 0.90 is 0.71
    assert anomaly.select_threshold(s, y, 0.90) == pytest.approx(0.71)
    s2 = np.array([0.9, 0.8, 0.7, 0.6])
    y2 = np.array([0, 1, 0, 1], dtype=bool)  # max precision 0.5 at 0.8 and 0.6 → lowest = 0.6
    assert anomaly.select_threshold(s2, y2, 0.90) == pytest.approx(0.6)


def test_tc019_risk_features_exact_list_br_g7():
    assert risk.FEATURES == LLD_FEATURES
    banned = re.compile(r"caste|religion|community|name|surname|house|gender|district|dist_cd", re.I)
    assert [f for f in risk.FEATURES if banned.search(f)] == []


def test_tc020_index_fir_rule():
    acc = accused_frame([
        {"person_ref": "A", "at": datetime(2023, 1, 10)},
        {"person_ref": "A", "at": datetime(2023, 6, 1)},
        {"person_ref": "A", "at": datetime(2025, 3, 1)},
    ])
    a = risk.mark_index(acc)
    idx = list(a.loc[a["is_index"], "registered_at_ist"].dt.date.astype(str))
    assert idx == ["2023-01-10", "2025-03-01"]
    u = risk.training_units(acc, datetime(2023, 1, 1), datetime(2026, 1, 1))
    assert len(u.frame) == 1 and str(u.frame["index_at"].iloc[0].date()) == "2023-01-10" and u.y[0] == 1


def test_tc021_prior_features():
    acc = accused_frame([
        {"person_ref": "B", "at": datetime(2022, 2, 1)},
        {"person_ref": "B", "at": datetime(2023, 6, 1)},
    ])
    u = risk.training_units(acc, datetime(2023, 1, 1), datetime(2024, 1, 1))
    assert len(u.frame) == 1
    assert u.X["prior_366_1095"].iloc[0] == 1 and u.X["prior_count_3y"].iloc[0] == 1


def test_features_never_look_after_the_index():
    acc = accused_frame([
        {"person_ref": "C", "at": datetime(2023, 1, 1)},
        {"person_ref": "C", "at": datetime(2023, 3, 1)},  # after the index: label only
        {"person_ref": "C", "at": datetime(2023, 9, 1)},
    ])
    u = risk.training_units(acc, datetime(2022, 6, 1), datetime(2024, 1, 1))
    assert u.X["prior_count_3y"].iloc[0] == 0 and u.X["prior_366_1095"].iloc[0] == 0 and u.y[0] == 1


def _units(n=600, seed=0):
    acc = synthetic_risk_population(n, seed)
    return risk.training_units(acc, datetime(2022, 1, 1), datetime(2025, 1, 1))


def test_tc022_lr_contributions_sum():
    u = _units()
    tr = risk.train("risk_lr", u)
    X = u.X.iloc[:50].to_numpy(float)
    p = tr.model.predict_proba(X)[:, 1]
    b, c = contributions.lr_contributions(tr.model, X, tr.mean_z, risk.FEATURES)
    assert np.allclose(b + c.sum(axis=1), p, atol=1e-6)
    # zero feature deviation → zero contribution
    scaler = tr.model.named_steps["scaler"]
    x_mean = scaler.inverse_transform(tr.mean_z.reshape(1, -1))
    x0 = X[:1].copy()
    x0[0, 0] = x_mean[0, 0]
    _, c0 = contributions.lr_contributions(tr.model, x0, tr.mean_z, risk.FEATURES)
    assert abs(c0[0, 0]) < 1e-12


def test_tc023_rf_contributions_sum():
    u = _units()
    m = risk.make_estimator("risk_rf")
    m.set_params(n_estimators=20)
    m.fit(u.X.to_numpy(float), u.y)
    X = u.X.iloc[:50].to_numpy(float)
    b, c = contributions.rf_contributions(m, X)
    assert np.allclose(b + c.sum(axis=1), m.predict_proba(X)[:, 1], atol=1e-6)


def test_tc024_threshold_uses_time_ordered_validation():
    u = _units()
    with mock.patch.object(risk, "assert_time_ordered", wraps=risk.assert_time_ordered) as spy:
        tr = risk.train("risk_lr", u)
    assert spy.called
    v = tr.validation
    assert v["valid_units"] == pytest.approx(0.2 * len(u.frame), abs=len(u.frame) * 0.05)
    assert pd.Timestamp(v["fit_index_max"]) < pd.Timestamp(v["valid_index_min"])
    assert tr.threshold in set(np.round(risk.THRESHOLD_GRID, 2))
    if v["rule"] == "max-recall-at-precision":
        assert v["valid_precision"] >= 0.85
    # recomputed on the validation split
    pr, rc = risk.precision_recall(tr.valid_rows["_y"].to_numpy(), tr.valid_proba >= tr.threshold)
    assert pr == pytest.approx(v["valid_precision"]) and rc == pytest.approx(v["valid_recall"])


def test_choose_threshold_rules():
    y = np.array([1, 1, 0, 0, 1, 0, 0, 0])
    p = np.array([0.9, 0.8, 0.7, 0.2, 0.6, 0.1, 0.1, 0.05])
    t, info = risk.choose_threshold(y, p, 0.85)
    assert info["rule"] == "max-recall-at-precision" and t == pytest.approx(0.71)  # 0.71..0.8 → precision 1, recall 2/3
    t2, info2 = risk.choose_threshold(np.array([1, 0, 1, 0]), np.array([0.3, 0.9, 0.3, 0.9]), 0.85)
    assert info2["rule"] == "max-precision"


def test_tc025_estimator_determinism():
    u = _units()
    a = risk.train("risk_rf", u)
    b = risk.train("risk_rf", u)
    X = u.X.to_numpy(float)
    assert np.array_equal(a.model.predict_proba(X), b.model.predict_proba(X))
    r = np.random.default_rng(0)
    Xa = np.column_stack((r.exponential(1, 5000), r.exponential(1, 5000)))
    m1, m2 = anomaly.fit_iforest(Xa), anomaly.fit_iforest(Xa)
    assert np.array_equal(anomaly.scores(m1, Xa), anomaly.scores(m2, Xa))
    assert np.array_equal(anomaly.score_cells(m1, Xa), anomaly.scores(m1, Xa))
