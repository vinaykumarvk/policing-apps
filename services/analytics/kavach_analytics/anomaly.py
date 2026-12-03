"""Station × crime head × week anomalies (LLD FR-010 §6.3, AC-010-3): Poisson-surprise features + IsolationForest."""
from __future__ import annotations

from datetime import date, timedelta

import numpy as np
import pandas as pd
from scipy.stats import poisson
from sklearn.ensemble import IsolationForest

from .common.heads import TOP_HEADS
from .common.weeks import week_starts_series

TRAILING_WEEKS = 12
FEATURES = ["f1_z", "f2_poisson_surprise"]


def features(y: np.ndarray, lam: np.ndarray) -> np.ndarray:
    """f1 = max(0, (y − λ̂)/sqrt(λ̂ + 1)); f2 = min(50, −log10(max(P(Y ≥ y | λ̂ + 0.1), 1e−300)))."""
    y = np.asarray(y, dtype=float)
    lam = np.asarray(lam, dtype=float)
    f1 = np.maximum(0.0, (y - lam) / np.sqrt(lam + 1.0))
    sf = poisson.sf(y - 1.0, lam + 0.1)
    f2 = np.minimum(50.0, -np.log10(np.maximum(sf, 1e-300)))
    return np.column_stack((f1, f2))


def cell_counts(firs: pd.DataFrame, stations: list[str], first_week: date, last_week: date) -> tuple[list[date], list[tuple[str, str]], np.ndarray]:
    """Dense count cube: rows = (ps_cd, head) for every station × TOP_HEADS (sorted), columns = weeks."""
    weeks = []
    w = first_week
    while w <= last_week:
        weeks.append(w)
        w += timedelta(days=7)
    keys = [(s, h) for s in sorted(stations) for h in TOP_HEADS]
    kidx = {k: i for i, k in enumerate(keys)}
    widx = {pd.Timestamp(x): i for i, x in enumerate(weeks)}
    cube = np.zeros((len(keys), len(weeks)))
    if len(firs):
        ws = week_starts_series(firs["registered_at_ist"])
        g = pd.DataFrame({"s": firs["ps_cd"].to_numpy(), "h": firs["top_head"].to_numpy(), "w": ws.to_numpy()})
        g = g[(g["w"] >= pd.Timestamp(first_week)) & (g["w"] <= pd.Timestamp(last_week))]
        for (s, h, wk), n in g.groupby(["s", "h", "w"]).size().items():
            i = kidx.get((s, h))
            if i is not None:
                cube[i, widx[pd.Timestamp(wk)]] = n
    return weeks, keys, cube


def cells_frame(weeks: list[date], keys: list[tuple[str, str]], cube: np.ndarray, from_week: date | None = None) -> pd.DataFrame:
    """Every (station, head, week) with ≥ 12 previous weeks in the cube (week index ≥ 12, i.e. the 13th week on),
    optionally only weeks ≥ from_week; with the trailing 12-week mean λ̂ and the two features."""
    n_keys, n_weeks = cube.shape
    if n_weeks <= TRAILING_WEEKS:
        return pd.DataFrame(columns=["ps_cd", "head", "week_start", "y", "lam", *FEATURES])
    cs = np.concatenate([np.zeros((n_keys, 1)), np.cumsum(cube, axis=1)], axis=1)
    cols = np.arange(TRAILING_WEEKS, n_weeks)
    if from_week is not None:
        cols = cols[np.array([weeks[c] >= from_week for c in cols], dtype=bool)]
    lam = (cs[:, cols] - cs[:, cols - TRAILING_WEEKS]) / TRAILING_WEEKS
    y = cube[:, cols]
    F = features(y.ravel(), lam.ravel())
    ps = np.repeat([k[0] for k in keys], len(cols))
    hd = np.repeat([k[1] for k in keys], len(cols))
    wk = np.tile(np.array([weeks[c] for c in cols], dtype=object), n_keys)
    return pd.DataFrame({"ps_cd": ps, "head": hd, "week_start": wk, "y": y.ravel(), "lam": lam.ravel(),
                         FEATURES[0]: F[:, 0], FEATURES[1]: F[:, 1]})


def fit_iforest(X: np.ndarray, random_state: int = 0) -> IsolationForest:
    m = IsolationForest(n_estimators=200, max_samples=min(4096, len(X)), random_state=random_state, n_jobs=1)
    return m.fit(np.asarray(X, dtype=float))


def scores(model: IsolationForest, X: np.ndarray) -> np.ndarray:
    """s = −score_samples(X) (higher = more anomalous)."""
    return -model.score_samples(np.asarray(X, dtype=float))


def precision_curve(s: np.ndarray, labels: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """For every distinct score t (descending): precision and recall of `s ≥ t`."""
    s = np.asarray(s, dtype=float)
    lab = np.asarray(labels, dtype=bool)
    order = np.argsort(-s, kind="mergesort")
    ss, ll = s[order], lab[order]
    tp = np.cumsum(ll)
    k = np.arange(1, len(ss) + 1)
    last = np.r_[ss[1:] != ss[:-1], True]  # last index of each distinct score
    t = ss[last]
    prec = tp[last] / k[last]
    pos = max(1, int(lab.sum()))
    rec = tp[last] / pos
    return t, prec, rec


def select_threshold(s: np.ndarray, labels: np.ndarray, min_precision: float = 0.90) -> float:
    """The lowest threshold whose precision ≥ min_precision; if none, the threshold of maximum precision (lowest
    such threshold on ties)."""
    t, prec, _ = precision_curve(s, labels)
    if len(t) == 0:
        return float("inf")
    ok = np.flatnonzero(prec >= min_precision)
    if len(ok):
        return float(t[ok].min())
    best = prec.max()
    return float(t[prec == best].min())


def score_cells(model: IsolationForest, X: np.ndarray) -> np.ndarray:
    """Scores for many cells: identical feature rows get identical scores, so only the distinct rows are scored."""
    X = np.asarray(X, dtype=float)
    if len(X) == 0:
        return np.zeros(0)
    uniq, inv = np.unique(X, axis=0, return_inverse=True)
    return scores(model, uniq)[inv.ravel()]


def stations(conn) -> list[str]:
    with conn.cursor() as cur:
        cur.execute("SELECT ps_cd FROM kavach.station_scope ORDER BY ps_cd")
        return [r[0] for r in cur.fetchall()]


def run_compute(conn, week: date | None, artifact_base: str, now=None) -> dict:
    """AN-003 / daily-anomalies: score every station × head of one week with the serving anomaly_iforest version;
    replaces that version's rows of the week (anomaly_result)."""
    from .common.frames import load_firs_analytics
    from .common.registry import load_artifact, require_serving
    from .common.weeks import last_complete_week

    mv = require_serving(conn, "anomaly")  # anomaly_iforest, else anomaly_poisson (AM-010-2)
    art = load_artifact(mv["artifact_uri"], artifact_base)
    wk = week or last_complete_week(now)
    if mv["model_name"] == "anomaly_poisson":
        from . import anomaly_poisson as ap

        first = wk - timedelta(weeks=3 * 52 + ap.TRAILING)  # up to three prior years for the seasonal baseline
        firs = load_firs_analytics(conn, None, first, wk + timedelta(days=7))
        weeks, keys, cube = cell_counts(firs, stations(conn), first, wk)
        ps, hd, _wk, _y, s, _lam = ap.cells(cube, keys, weeks, len(weeks) - 1)
        cells = pd.DataFrame({"ps_cd": ps, "head": hd})
        thr = ap.level(float(art["alpha"]))
    else:
        first = wk - timedelta(weeks=TRAILING_WEEKS)
        firs = load_firs_analytics(conn, None, first, wk + timedelta(days=7))
        weeks, keys, cube = cell_counts(firs, stations(conn), first, wk)
        cells = cells_frame(weeks, keys, cube, from_week=wk)
        s = score_cells(art["model"], cells[FEATURES].to_numpy(float)) if len(cells) else np.zeros(0)
        thr = float(art["threshold"])
    flags = s >= thr
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SELECT now()")
            computed_at = cur.fetchone()[0]
            cur.execute("DELETE FROM analytics.anomaly_result WHERE model_version_id = %s AND week_start = %s",
                        (mv["model_version_id"], wk))
            cur.executemany(
                """INSERT INTO analytics.anomaly_result
                     (model_version_id, ps_cd, crime_head_cd, week_start, score, is_anomaly, computed_at)
                   VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                [(mv["model_version_id"], p, h, wk, round(float(v), 5), bool(f), computed_at)
                 for p, h, v, f in zip(cells["ps_cd"], cells["head"], s, flags)],
            )
    return {"modelVersionId": mv["model_version_id"], "flagged": int(flags.sum()), "weekStart": wk.isoformat(),
            "cells": int(len(cells)), "computedAt": computed_at.isoformat()}


def label_cells(cells: pd.DataFrame, planted: pd.DataFrame) -> np.ndarray:
    """planted: columns ps_cd, crime_head_cd (top head or leaf), week_start (date)."""
    if len(planted) == 0 or len(cells) == 0:
        return np.zeros(len(cells), dtype=bool)
    p = planted.copy()
    p["head"] = p["crime_head_cd"].astype(str).str.split("_").str[0]
    p["week_start"] = pd.to_datetime(p["week_start"]).dt.date
    keys = set(zip(p["ps_cd"], p["head"], p["week_start"]))
    return np.array([(a, b, c) in keys for a, b, c in zip(cells["ps_cd"], cells["head"], cells["week_start"])], dtype=bool)
