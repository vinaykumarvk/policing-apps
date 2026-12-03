"""Anomaly evaluation protocol (THR-MODEL-ANOMALY; LLD FR-010 §7.3): predictions `s ≥ stored threshold` against the
planted anomalous station-weeks; PRECISION ≥ 0.80, RECALL ≥ 0.75, FPR reported; baseline = z-score rule f1 > 3."""
from __future__ import annotations

import numpy as np

from . import MetricRow, ProtocolResult

THRESHOLDS = {"PRECISION": 0.80, "RECALL": 0.75}
Z_BASELINE = 3.0


def confusion(labels: np.ndarray, pred: np.ndarray) -> dict[str, float]:
    y = np.asarray(labels, dtype=bool)
    p = np.asarray(pred, dtype=bool)
    tp = int(np.sum(y & p))
    fp = int(np.sum(~y & p))
    fn = int(np.sum(y & ~p))
    tn = int(np.sum(~y & ~p))
    return {
        "PRECISION": tp / (tp + fp) if tp + fp else 0.0,
        "RECALL": tp / (tp + fn) if tp + fn else 0.0,
        "FPR": fp / (fp + tn) if fp + tn else 0.0,
        "tp": tp, "fp": fp, "fn": fn, "tn": tn,
    }


def evaluate(labels: np.ndarray, scores: np.ndarray, threshold: float, f1: np.ndarray) -> ProtocolResult:
    model = confusion(labels, np.asarray(scores) >= threshold)
    base = confusion(labels, np.asarray(f1) > Z_BASELINE)
    rows = [
        MetricRow("PRECISION", round(model["PRECISION"], 6), round(base["PRECISION"], 6), THRESHOLDS["PRECISION"], "ALL",
                  bool(model["PRECISION"] >= THRESHOLDS["PRECISION"])),
        MetricRow("RECALL", round(model["RECALL"], 6), round(base["RECALL"], 6), THRESHOLDS["RECALL"], "ALL",
                  bool(model["RECALL"] >= THRESHOLDS["RECALL"])),
        MetricRow("FPR", round(model["FPR"], 6), round(base["FPR"], 6), None, "ALL", None),
    ]
    failure = []
    if model["fn"]:
        failure.append(f"{model['fn']} planted station-weeks missed (small spikes at high-volume stations)")
    if model["fp"]:
        failure.append(f"{model['fp']} unplanted station-weeks flagged (Poisson tail at low-volume stations)")
    return ProtocolResult(
        metrics=rows, failure_modes=failure,
        method=(f"{len(labels)} station × head × week cells; threshold {threshold:.5f}; baseline z-score f1 > 3 "
                f"(precision {base['PRECISION']:.3f}, recall {base['RECALL']:.3f})"),
        passed=all(r.passed for r in rows if r.passed is not None),
    )
