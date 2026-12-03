"""Time-ordered splits only (AC-013-4; LLD FR-010 §7 "Common"). Random splits are never used anywhere in
kavach_analytics (tests grep the package for the scikit-learn random splitters)."""
from __future__ import annotations

import pandas as pd

TIME_SPLIT_VIOLATION = "TIME_SPLIT_VIOLATION"


def assert_time_ordered(train_max, test_min) -> None:
    """Every training input must be strictly before the test window: train_max < test_min, else
    ValueError("TIME_SPLIT_VIOLATION")."""
    a, b = pd.Timestamp(train_max), pd.Timestamp(test_min)
    if a.tzinfo is not None and b.tzinfo is None:
        b = b.tz_localize(a.tzinfo)
    elif b.tzinfo is not None and a.tzinfo is None:
        a = a.tz_localize(b.tzinfo)
    if not a < b:
        raise ValueError(TIME_SPLIT_VIOLATION)


def time_split(frame: pd.DataFrame, date_col: str, train_fraction: float = 0.8) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Sort by `date_col` and cut at the first date change at or after `train_fraction` of the rows, so no date
    appears on both sides; returns (train, validation) and asserts the time order."""
    if not 0.0 < train_fraction < 1.0:
        raise ValueError("train_fraction must be in (0, 1)")
    f = frame.sort_values([date_col], kind="mergesort").reset_index(drop=True)
    n = len(f)
    if n < 2:
        raise ValueError("time_split needs at least 2 rows")
    cut = max(1, int(n * train_fraction))
    cut_date = f[date_col].iloc[cut - 1]
    train = f[f[date_col] <= cut_date]
    valid = f[f[date_col] > cut_date]
    if len(valid) == 0:
        raise ValueError("time_split: no rows after the cut date")
    assert_time_ordered(train[date_col].max(), valid[date_col].min())
    return train.reset_index(drop=True), valid.reset_index(drop=True)
