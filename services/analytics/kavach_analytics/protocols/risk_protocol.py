"""Risk evaluation protocol (THR-MODEL-RISK, BR-G7; LLD FR-010 §7.4).

Metrics PRECISION (≥ 0.80), RECALL (≥ 0.75), AUC (report), FPR (report) at the stored threshold. `baseline_value` =
the better, per metric, of the majority-class classifier (all negative: precision 0, recall 0, AUC 0.5, FPR 0) and the
rule `prior_366_1095 = 1 ∨ prior_count_3y ≥ 1` (lower is better for FPR). Fairness (Fairlearn MetricFrame): one row
per group × {PRECISION, RECALL, FPR, SELECTION_RATE} for DISTRICT and GENDER, with support (groups with support < 30
are still written). Gender and district are slicing attributes only — never model features (D-8).
"""
from __future__ import annotations

import numpy as np
from fairlearn.metrics import MetricFrame, false_positive_rate, selection_rate
from sklearn.metrics import precision_score, recall_score, roc_auc_score

from . import FairnessRow, MetricRow, ProtocolResult

THRESHOLDS = {"PRECISION": 0.80, "RECALL": 0.75}
FAIRNESS_METRICS = ("PRECISION", "RECALL", "FPR", "SELECTION_RATE")


def _metrics(y: np.ndarray, pred: np.ndarray, score: np.ndarray | None) -> dict[str, float]:
    y = np.asarray(y, dtype=int)
    pred = np.asarray(pred, dtype=int)
    out = {
        "PRECISION": float(precision_score(y, pred, zero_division=0)),
        "RECALL": float(recall_score(y, pred, zero_division=0)),
        "FPR": float(false_positive_rate(y, pred)) if np.any(y == 0) else 0.0,
    }
    if score is None or len(np.unique(y)) < 2:
        out["AUC"] = 0.5
    else:
        out["AUC"] = float(roc_auc_score(y, score))
    return out


def rule_predictions(prior_366_1095: np.ndarray, prior_count_3y: np.ndarray) -> np.ndarray:
    return (np.asarray(prior_366_1095) == 1) | (np.asarray(prior_count_3y) >= 1)


def evaluate(y: np.ndarray, proba: np.ndarray, threshold: float, rule_pred: np.ndarray,
             district: np.ndarray, gender: np.ndarray) -> ProtocolResult:
    y = np.asarray(y, dtype=int)
    pred = (np.asarray(proba) >= threshold).astype(int)
    model = _metrics(y, pred, np.asarray(proba, dtype=float))
    majority = {"PRECISION": 0.0, "RECALL": 0.0, "AUC": 0.5, "FPR": 0.0}
    rule = _metrics(y, np.asarray(rule_pred, dtype=int), np.asarray(rule_pred, dtype=float))
    rows = []
    for m in ("PRECISION", "RECALL", "AUC", "FPR"):
        better = min(majority[m], rule[m]) if m == "FPR" else max(majority[m], rule[m])
        thr = THRESHOLDS.get(m)
        rows.append(MetricRow(m, round(model[m], 6), round(better, 6), thr, "ALL", None if thr is None else bool(model[m] >= thr)))
    fairness: list[FairnessRow] = []
    for dim, values in (("DISTRICT", district), ("GENDER", gender)):
        values = np.asarray(values).astype(str)
        mf = MetricFrame(
            metrics={
                "PRECISION": lambda yt, yp: precision_score(yt, yp, zero_division=0),
                "RECALL": lambda yt, yp: recall_score(yt, yp, zero_division=0),
                "FPR": lambda yt, yp: false_positive_rate(yt, yp) if np.any(np.asarray(yt) == 0) else 0.0,
                "SELECTION_RATE": selection_rate,
            },
            y_true=y, y_pred=pred, sensitive_features=values,
        )
        by = mf.by_group
        for g in sorted(by.index.astype(str)):
            support = int(np.sum(values == g))
            for m in FAIRNESS_METRICS:
                fairness.append(FairnessRow(dim, g, m, round(float(by.loc[g, m]), 6), support))
    return ProtocolResult(
        metrics=rows, fairness=fairness,
        failure_modes=[
            f"baselines: majority class (precision 0, recall 0, AUC 0.5, FPR 0) and prior-FIR rule (precision "
            f"{rule['PRECISION']:.3f}, recall {rule['RECALL']:.3f}, AUC {rule['AUC']:.3f}, FPR {rule['FPR']:.3f}); "
            "baseline_value carries the better of the two per metric",
        ],
        method=f"{len(y)} persons at their first index FIR; threshold {threshold:.2f}; positives {int(y.sum())}",
        passed=all(r.passed for r in rows if r.passed is not None),
    )
