"""TC-013..TC-016 (lld/FR-010-tests.md; LLD §6.2, D-3, AC-010-2, CAV-005)."""
from __future__ import annotations

import logging

import numpy as np
import pytest

from kavach_analytics import trends
from kavach_analytics.protocols import forecast_protocol

from .factories import rng


def test_tc013_stl_only_with_104_weeks():
    r = rng(0)
    assert trends.stl_components(r.poisson(5, 103).astype(float)) is None
    y = r.poisson(5 * (1 + 0.15 * np.sin(2 * np.pi * np.arange(156) / 52))).astype(float)
    t, s, e = trends.stl_components(y)
    assert np.all(np.isfinite(t)) and np.all(np.isfinite(s)) and np.all(np.isfinite(e))
    assert np.allclose(t + s + e, y, atol=1e-6)


def test_tc014_forecast_shape_and_clipping():
    y = rng(0).poisson(0.4, 156).astype(float)
    fc = trends.forecast(y, 4, "PRP|2807")
    assert fc.predicted.shape == (4,)
    assert np.all(0 <= fc.lower_80) and np.all(fc.lower_80 <= fc.predicted) and np.all(fc.predicted <= fc.upper_80)
    for arr in (fc.predicted, fc.lower_80, fc.upper_80):
        assert np.allclose(arr, np.round(arr, 2))


def test_tc015_forecast_fallback(caplog):
    with caplog.at_level(logging.WARNING, logger="kavach_analytics.trends"):
        fc = trends.forecast(np.zeros(156), 4, "ECO|2801")
    assert fc.fallback is True and fc.order == (0, 0, 0)
    assert np.all(fc.predicted == 0) and np.all(fc.lower_80 <= fc.predicted) and np.all(fc.predicted <= fc.upper_80)
    assert any(getattr(rec, "series_key", None) == "ECO|2801" for rec in caplog.records)


@pytest.mark.slow
def test_tc016_forecast_accuracy_on_simulated_series():
    """D-3 evidence: 30 Poisson series, mean 5/week, 15 % yearly seasonality, seed 0; protocol §7.2 on synthetic arrays
    (156 training weeks, 52 test weeks) → mean MASE < 0.85."""
    r = rng(0)
    vals = []
    for _ in range(30):
        t = np.arange(208)
        lam = 5 * (1 + 0.15 * np.sin(2 * np.pi * (t + r.uniform(0, 52)) / 52))
        y = r.poisson(lam).astype(float)
        m, b, ok = forecast_protocol.series_mase(y[:156], y[156:])
        assert ok
        vals.append(m)
    assert float(np.mean(vals)) < 0.85
