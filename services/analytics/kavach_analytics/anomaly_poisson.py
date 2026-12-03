"""Seasonal-Poisson anomaly detector `anomaly_poisson` (LLD FR-010 AM-010-2; THR-MODEL-ANOMALY).

Per station × top crime head × week (the same cells as anomaly_iforest, §6.3):
  seasonal(w)  = mean over every prior year k (w − 52k inside the series) of the mean count in the ±2-week window
                 around the same week-of-year;
  trend(w)     = (mean of the 12 weeks before w + 0.5) / (seasonal mean of those same 12 weeks in the prior years + 0.5),
                 clipped to [0.67, 1.5];
  λ(w)         = max(0.1, seasonal(w) · trend(w));
  score(w)     = −log10 P(Y ≥ y | λ) (Poisson upper tail, capped at 300); flagged iff score ≥ −log10(α).
Only data strictly before w enters λ(w). The significance level α is the one free parameter: it is chosen on the TRAIN
profile only, on the first 80 % of the eligible train weeks (time-ordered), as the level with the largest smaller margin
above the contract bounds (precision 0.80, recall 0.75), and reported on the last 20 % (params.validation). Cells need one
full prior year plus the window (week index ≥ 64), so train cells start in 2023.
"""
from __future__ import annotations

from datetime import date

import numpy as np
from scipy.stats import poisson

from .protocols import anomaly_protocol

WINDOW = 2
TRAILING = 12
SEASON = 52
TREND_CLIP = (0.67, 1.5)
LAMBDA_FLOOR = 0.1
SCORE_CAP = 300.0
FIRST_COL = SEASON + TRAILING  # 64: one prior year with the trailing window available
ALPHA_GRID = (1e-2, 3e-3, 1e-3, 3e-4, 1e-4, 3e-5, 1e-5, 3e-6, 1e-6, 3e-7, 1e-7, 1e-8)
VALIDATION_FRACTION = 0.2


def _window_mean(cs: np.ndarray, lo: np.ndarray, hi: np.ndarray) -> np.ndarray:
    """Mean of cube columns [lo, hi) per row, from the cumulative sum cs (n_keys, n_weeks + 1)."""
    with np.errstate(invalid="ignore", divide="ignore"):  # empty windows only occur in masked-out columns
        return (cs[:, hi] - cs[:, lo]) / (hi - lo)


def expected_counts(cube: np.ndarray, cols: np.ndarray) -> np.ndarray:
    """λ for every row of `cube` at the given week columns (each column ≥ FIRST_COL), using only earlier columns."""
    cols = np.asarray(cols, dtype=int)
    if len(cols) and cols.min() < FIRST_COL:
        raise ValueError("expected_counts needs one prior year plus the trailing window")
    cs = np.concatenate([np.zeros((cube.shape[0], 1)), np.cumsum(cube, axis=1)], axis=1)
    seas = np.zeros((cube.shape[0], len(cols)))
    seas_tr = np.zeros_like(seas)
    years = np.zeros(len(cols))
    for k in range(1, 10):
        past = cols - SEASON * k
        ok = past - TRAILING >= 0
        if not ok.any():
            break
        lo = np.clip(past - WINDOW, 0, None)
        hi = np.minimum(past + WINDOW + 1, cols)  # never reaches the evaluated week or later
        sw = _window_mean(cs, lo, hi)
        st = _window_mean(cs, np.clip(past - TRAILING, 0, None), np.clip(past, 1, None))
        seas[:, ok] += sw[:, ok]
        seas_tr[:, ok] += st[:, ok]
        years[ok] += 1
    seas /= years
    seas_tr /= years
    trailing = _window_mean(cs, cols - TRAILING, cols)
    trend = np.clip((trailing + 0.5) / (seas_tr + 0.5), *TREND_CLIP)
    return np.maximum(LAMBDA_FLOOR, seas * trend)


def tail_scores(y: np.ndarray, lam: np.ndarray) -> np.ndarray:
    sf = poisson.sf(np.asarray(y, dtype=float) - 1.0, np.asarray(lam, dtype=float))
    return np.minimum(SCORE_CAP, -np.log10(np.maximum(sf, 1e-300)))


def cells(cube: np.ndarray, keys: list[tuple[str, str]], weeks: list[date], from_col: int, to_col: int | None = None):
    """(ps_cd, head, week_start, y, score) arrays for columns [from_col, to_col) (row-major: key, then week)."""
    to_col = cube.shape[1] if to_col is None else to_col
    cols = np.arange(max(from_col, FIRST_COL), to_col)
    lam = expected_counts(cube, cols)
    y = cube[:, cols]
    s = tail_scores(y.ravel(), lam.ravel())
    ps = np.repeat([k[0] for k in keys], len(cols))
    hd = np.repeat([k[1] for k in keys], len(cols))
    wk = np.tile(np.array([weeks[c] for c in cols], dtype=object), len(keys))
    return ps, hd, wk, y.ravel(), s, lam.ravel()


def level(alpha: float) -> float:
    return float(-np.log10(alpha))


def select_alpha(scores: np.ndarray, labels: np.ndarray) -> tuple[float, list[dict]]:
    """The α whose smaller margin above the THR-MODEL-ANOMALY bounds — min(precision − 0.80, recall − 0.75) — is
    largest on the given TRAIN cells (ties: the larger α). The bounds are the contract's, not data."""
    grid = []
    for a in ALPHA_GRID:
        c = anomaly_protocol.confusion(labels, scores >= level(a))
        margin = min(c["PRECISION"] - anomaly_protocol.THRESHOLDS["PRECISION"], c["RECALL"] - anomaly_protocol.THRESHOLDS["RECALL"])
        grid.append({"alpha": a, "precision": round(c["PRECISION"], 6), "recall": round(c["RECALL"], 6),
                     "flagged": c["tp"] + c["fp"], "margin": round(margin, 6)})
    best = max(grid, key=lambda g: (g["margin"], g["alpha"]))
    return float(best["alpha"]), grid
