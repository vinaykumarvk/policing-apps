"""Per-prediction feature contributions (LLD FR-010 §6.4; AC-010-4): {"baseline": b, "features": {name: c}} with
b + Σc = predicted probability (tolerance 1e-6).

- LR (StandardScaler + LogisticRegression): log-odds c_j = w_j·(z_j − mean_train(z_j)), baseline logit =
  intercept + Σ w_j·mean_train(z_j); mapped to probability space by distributing p − σ(baseline logit)
  proportionally to c_j (sign-preserving; zero contributions stay zero).
- RF: Saabas path decomposition, class-1 probability, averaged over trees.
"""
from __future__ import annotations

import numpy as np
from scipy import sparse
from scipy.special import expit


def lr_contributions(pipeline, X: np.ndarray, mean_z: np.ndarray, feature_names: list[str]) -> tuple[np.ndarray, np.ndarray]:
    """Returns (baseline[n], contributions[n, d]) in probability space."""
    scaler = pipeline.named_steps["scaler"]
    lr = pipeline.named_steps["clf"]
    z = scaler.transform(np.asarray(X, dtype=float))
    w = lr.coef_[0]
    c_logit = w * (z - mean_z)
    base_logit = float(lr.intercept_[0] + np.dot(w, mean_z))
    p = pipeline.predict_proba(np.asarray(X, dtype=float))[:, 1]
    b = expit(base_logit)
    total = c_logit.sum(axis=1)
    delta = p - b
    with np.errstate(divide="ignore", invalid="ignore"):
        share = np.where(np.abs(total)[:, None] > 0, c_logit / total[:, None], 0.0)
    contrib = share * delta[:, None]
    baseline = np.full(len(p), b)
    return baseline, contrib


def _tree_edge_matrix(tree, n_features: int) -> tuple[np.ndarray, float]:
    t = tree.tree_
    v = t.value[:, 0, :]
    sums = v.sum(axis=1)
    p1 = np.where(sums > 0, v[:, 1] / np.where(sums > 0, sums, 1.0), 0.0) if v.shape[1] > 1 else np.zeros(len(v))
    E = np.zeros((t.node_count, n_features))
    for node in range(t.node_count):
        f = t.feature[node]
        if f < 0:
            continue
        for child in (t.children_left[node], t.children_right[node]):
            E[child, f] += p1[child] - p1[node]
    return E, float(p1[0])


def rf_contributions(forest, X: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Returns (baseline[n], contributions[n, d]) for class 1, averaged over the trees."""
    X = np.asarray(X, dtype=np.float32)
    n, d = X.shape
    contrib = np.zeros((n, d))
    bias = 0.0
    for est in forest.estimators_:
        E, b = _tree_edge_matrix(est, d)
        ind = est.decision_path(X)
        contrib += sparse.csr_matrix(ind) @ E
        bias += b
    k = len(forest.estimators_)
    return np.full(n, bias / k), contrib / k


def as_dicts(baseline: np.ndarray, contrib: np.ndarray, feature_names: list[str]) -> list[dict]:
    return [
        {"baseline": float(baseline[i]), "features": {name: float(contrib[i, j]) for j, name in enumerate(feature_names)}}
        for i in range(len(baseline))
    ]
