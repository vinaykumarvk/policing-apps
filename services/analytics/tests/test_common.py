"""TC-001..TC-005, TC-012 (lld/FR-010-tests.md) + H3 res-8 partition equality (THR-MODEL-HOTSPOT v2 / AMB-15)."""
from __future__ import annotations

import json
import math
import re
from datetime import date, datetime
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from kavach_analytics.common import geo
from kavach_analytics.common.heads import top_head
from kavach_analytics.common.splits import assert_time_ordered, time_split
from kavach_analytics.common.weeks import fourier, week_start
from kavach_analytics.trends import weekly_counts

from .factories import fir_frame

PKG = Path(__file__).resolve().parents[1] / "kavach_analytics"


def test_tc001_top_head_mapping():
    assert top_head("PRP_THF") == "PRP"
    assert top_head("CAW_POC") == "CAW"
    assert top_head("OTH") == "OTH"
    with pytest.raises(ValueError):
        top_head("XYZ_ABC")


def test_tc002_ist_week_start():
    assert week_start(pd.Timestamp("2025-01-05T18:31:00Z")) == date(2025, 1, 6)  # Mon 00:01 IST
    assert week_start(pd.Timestamp("2025-01-05T18:29:00Z")) == date(2024, 12, 30)  # Sun 23:59 IST


def test_tc003_fourier_exog():
    t = np.arange(4)
    X = fourier(t, K=2, period=52)
    assert X.shape == (4, 4)
    for i in range(4):
        w = 2 * math.pi * i / 52
        expected = [math.sin(w), math.cos(w), math.sin(2 * w), math.cos(2 * w)]
        assert np.allclose(X[i], expected, atol=1e-12, rtol=0)


def test_tc004_time_split_guard():
    with pytest.raises(ValueError, match="TIME_SPLIT_VIOLATION"):
        assert_time_ordered(date(2025, 1, 6), date(2025, 1, 6))
    with pytest.raises(ValueError, match="TIME_SPLIT_VIOLATION"):
        assert_time_ordered(date(2025, 1, 7), date(2025, 1, 6))
    assert_time_ordered(date(2025, 1, 5), date(2025, 1, 6))


def test_time_split_never_shares_a_date_across_the_cut():
    df = pd.DataFrame({"d": pd.to_datetime(["2024-01-01"] * 5 + ["2024-02-01"] * 5), "x": range(10)})
    tr, va = time_split(df, "d", 0.4)  # the cut row (index 3) is 2024-01-01: every 2024-01-01 row stays in train
    assert tr["d"].max() < va["d"].min()
    assert len(tr) == 5 and len(va) == 5
    with pytest.raises(ValueError):
        time_split(df, "d", 0.7)  # the cut date is the last date: no validation rows → refused, never shuffled


def test_tc005_no_random_splits_in_code():
    pat = re.compile(r"train_test_split|ShuffleSplit|KFold\(")
    hits = [f"{p}:{i}" for p in PKG.rglob("*.py") for i, line in enumerate(p.read_text().splitlines(), 1) if pat.search(line)]
    assert hits == []


def test_tc012_weekly_counts_fill_gaps():
    f = fir_frame([(16.3, 80.4)], start=datetime(2025, 1, 6, 10))  # week 1
    f = pd.concat([f, fir_frame([(16.3, 80.4)], start=datetime(2025, 1, 20, 10), first_id=2)])  # week 3
    weeks, series = weekly_counts(f, date(2025, 1, 6), date(2025, 1, 20))
    (key,) = series.keys()
    assert weeks == [date(2025, 1, 6), date(2025, 1, 13), date(2025, 1, 20)]
    assert list(series[key]) == [1, 0, 1]


def test_h3_res8_partition_equals_reference_vectors():
    """600 AP points (incl. dense clusters) with their H3 res-8 index from the reference implementation (h3 4.1.2,
    Apache-2.0, generated once into tests/fixtures/h3_r8_reference.json): same reference cell ⇔ same local cell."""
    vec = json.loads((Path(__file__).parent / "fixtures" / "h3_r8_reference.json").read_text())
    by_ref: dict[str, str] = {}
    by_mine: dict[str, str] = {}
    for lat, lon, ref in vec:
        mine = geo.h3_cell(lat, lon)
        assert by_ref.setdefault(ref, mine) == mine
        assert by_mine.setdefault(mine, ref) == ref
    assert len(by_ref) > 100 and len(by_ref) < len(vec)  # clusters share cells


def test_h3_cell_centre_lies_in_its_own_cell():
    for lat, lon in [(16.3067, 80.4365), (13.6288, 79.4192), (18.1067, 83.3956)]:
        c = geo.h3_cell(lat, lon)
        cla, clo = geo.h3_cell_centre(c)
        assert geo.h3_cell(cla, clo) == c
        assert geo.haversine_m(lat, lon, cla, clo) <= geo.H3_R8_EDGE_KM * 1000 * 1.2
