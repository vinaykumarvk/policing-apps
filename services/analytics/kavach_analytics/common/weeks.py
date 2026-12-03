"""IST Monday weeks and Fourier exogenous terms (LLD FR-010 D-2, D-3).

week_start = date_trunc('week', registered_at_utc AT TIME ZONE 'Asia/Kolkata')::date. A timezone-aware input is
converted to IST first; a naive input is taken as IST already (the frames of §4 carry naive IST times).
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

IST = ZoneInfo("Asia/Kolkata")
SERIES_START = date(2022, 1, 3)  # first Monday of the data period (§6.2)


def to_ist_naive(ts) -> datetime:
    t = pd.Timestamp(ts)
    if t.tzinfo is not None:
        t = t.tz_convert(IST).tz_localize(None)
    return t.to_pydatetime()


def week_start(ts) -> date:
    d = to_ist_naive(ts).date()
    return d - timedelta(days=d.weekday())


def week_range(a, b) -> list[date]:
    """Mondays from week_start(a) to week_start(b), inclusive."""
    s, e = week_start(a), week_start(b)
    out = []
    while s <= e:
        out.append(s)
        s += timedelta(days=7)
    return out


def last_complete_week(now=None) -> date:
    """Monday of the last IST week that has fully ended before `now`."""
    n = to_ist_naive(now if now is not None else pd.Timestamp.now(tz=IST))
    return week_start(n) - timedelta(days=7)


def week_starts_series(ts: pd.Series) -> pd.Series:
    """Vectorised week_start for a naive-IST datetime64 series → datetime64 (Monday 00:00)."""
    d = pd.to_datetime(ts).dt.normalize()
    return d - pd.to_timedelta(d.dt.weekday, unit="D")


def fourier(t, K: int = 2, period: float = 52.0) -> np.ndarray:
    """Columns sin(2πkt/P), cos(2πkt/P) for k = 1..K, in the order sin1, cos1, sin2, cos2, …"""
    t = np.asarray(t, dtype=float)
    cols = []
    for k in range(1, K + 1):
        w = 2.0 * np.pi * k * t / period
        cols.append(np.sin(w))
        cols.append(np.cos(w))
    return np.column_stack(cols) if cols else np.empty((len(t), 0))
