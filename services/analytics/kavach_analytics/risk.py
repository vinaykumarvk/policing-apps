"""Repeat-offender risk scoring (LLD FR-010 §6.4, AC-010-4, CAV-001, BR-G7).

Unit: a person at an *index* accused FIR (no other accused FIR of the same person in the 365 days before it).
Features use only the index FIR and the person's accused FIRs strictly before it (no label leakage); the label (training
only) looks at (index, index + 365 d]. Gender and district are never features (BR-G7, D-8) — they are carried in the
unit frame only for fairness slicing (§7.4).
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

from .common import contributions as contrib
from .common.heads import TOP_HEADS
from .common.splits import assert_time_ordered, time_split

FEATURES: list[str] = [
    "age_18_30",
    "age_missing",
    "head_BOD",
    "head_PRP",
    "head_CAW",
    "head_ECO",
    "head_RTA",
    "head_OTH",
    "co_accused",
    "co_accused_count",
    "weapon",
    "night",
    "prior_366_1095",
    "prior_count_3y",
]
DAY = pd.Timedelta(days=1)
INDEX_GAP_DAYS = 365
PRIOR_MAX_DAYS = 1095
SERVING_RECENT_DAYS = 90
THRESHOLD_GRID = np.round(np.arange(0.05, 0.9501, 0.01), 2)
MIN_VALID_PRECISION = 0.85
VALIDATION_FRACTION = 0.2


def _person_rows(acc: pd.DataFrame) -> pd.DataFrame:
    """One row per (person, FIR) — a person listed twice on one FIR counts once; sorted by person, time, fir_id."""
    a = acc.drop_duplicates(subset=["person_ref", "fir_id"]).copy()
    return a.sort_values(["person_ref", "registered_at_ist", "fir_id"], kind="mergesort").reset_index(drop=True)


def mark_index(acc: pd.DataFrame) -> pd.DataFrame:
    """Adds `is_index`: no other accused FIR of the person in [t − 365 d, t)."""
    a = _person_rows(acc)
    gap_strict = (a["registered_at_ist"] - _latest_strictly_before(a)) / DAY
    a["is_index"] = gap_strict.isna() | (gap_strict > INDEX_GAP_DAYS)
    return a


def _latest_strictly_before(a: pd.DataFrame) -> pd.Series:
    """For each row of `a` (sorted by person, time): the latest registration time of the same person strictly before
    this row's time (NaT if none). FIRs at the same timestamp are not "before" each other."""
    n = len(a)
    if n == 0:
        return pd.Series([], dtype="datetime64[ns]")
    pos = np.arange(n)
    tie = a.groupby(["person_ref", "registered_at_ist"], sort=False).cumcount().to_numpy()
    first = pos - tie
    prev = first - 1
    persons = a["person_ref"].to_numpy()
    ts = a["registered_at_ist"].to_numpy()
    ok = prev >= 0
    ok[ok] = persons[prev[ok]] == persons[ok]
    out = np.full(n, np.datetime64("NaT"), dtype="datetime64[ns]")
    out[ok] = ts[prev[ok]]
    return pd.Series(out, index=a.index)


def _features_for(a: pd.DataFrame, rows: pd.DataFrame) -> pd.DataFrame:
    """Feature matrix for unit rows (subset of `a`), using `a` (the person's full history) for prior features."""
    by_person = {p: g["registered_at_ist"].to_numpy() for p, g in a.groupby("person_ref", sort=False)}
    p366 = np.zeros(len(rows))
    pcnt = np.zeros(len(rows))
    for n, (p, t) in enumerate(zip(rows["person_ref"], rows["registered_at_ist"].to_numpy())):
        ts = by_person[p]
        d = (t - ts) / np.timedelta64(1, "D")
        before = d > 0
        p366[n] = float(np.any(before & (d > INDEX_GAP_DAYS) & (d <= PRIOR_MAX_DAYS)))
        pcnt[n] = float(min(5, int(np.sum(before & (d <= PRIOR_MAX_DAYS)))))
    age = rows["age_yrs"].to_numpy(dtype=float)
    X = pd.DataFrame(index=rows.index)
    X["age_18_30"] = ((age >= 18) & (age <= 30)).astype(float)
    X["age_missing"] = np.isnan(age).astype(float)
    for h in TOP_HEADS:
        X[f"head_{h}"] = (rows["top_head"].to_numpy() == h).astype(float)
    cc = rows["co_accused_count"].to_numpy(dtype=float)
    X["co_accused"] = (cc >= 1).astype(float)
    X["co_accused_count"] = np.minimum(cc, 5.0)
    X["weapon"] = rows["weapon_flag"].to_numpy(dtype=bool).astype(float)
    X["night"] = rows["night_flag"].to_numpy(dtype=bool).astype(float)
    X["prior_366_1095"] = p366
    X["prior_count_3y"] = pcnt
    return X[FEATURES]


def _labels_for(a: pd.DataFrame, rows: pd.DataFrame) -> np.ndarray:
    by_person = {p: g["registered_at_ist"].to_numpy() for p, g in a.groupby("person_ref", sort=False)}
    y = np.zeros(len(rows), dtype=int)
    for n, (p, t) in enumerate(zip(rows["person_ref"], rows["registered_at_ist"].to_numpy())):
        d = (by_person[p] - t) / np.timedelta64(1, "D")
        y[n] = int(np.any((d > 0) & (d <= INDEX_GAP_DAYS)))
    return y


@dataclass
class Units:
    frame: pd.DataFrame  # person_ref, fir_id, index_at, node_path, district_path, gender_cd
    X: pd.DataFrame
    y: np.ndarray | None


def training_units(acc: pd.DataFrame, start, end, with_labels: bool = True) -> Units:
    """Each person's FIRST index FIR with start ≤ t < end. `acc` must also hold the 1095 days before `start` (prior
    features) and, for labels, the 365 days after the last unit (the caller's load window)."""
    a = mark_index(acc)
    s, e = pd.Timestamp(start), pd.Timestamp(end)
    idx = a[a["is_index"] & (a["registered_at_ist"] >= s) & (a["registered_at_ist"] < e)]
    first = idx.groupby("person_ref", sort=False).head(1)
    first = first.sort_values(["registered_at_ist", "person_ref"], kind="mergesort")
    X = _features_for(a, first)
    y = _labels_for(a, first) if with_labels else None
    fr = pd.DataFrame({
        "person_ref": first["person_ref"].to_numpy(), "fir_id": first["fir_id"].to_numpy(),
        "index_at": first["registered_at_ist"].to_numpy(), "node_path": first["node_path"].to_numpy(),
        "district_path": first["district_path"].to_numpy(), "gender_cd": first["gender_cd"].to_numpy(),
    })
    return Units(fr.reset_index(drop=True), X.reset_index(drop=True), y)


def serving_units(acc: pd.DataFrame, now, node_path: str | None = None) -> Units:
    """Persons whose most recent accused FIR is within the last 90 days of `now`, is an index FIR and lies under
    `node_path` (AN-004). `acc` must cover [now − 90 d − 1095 d, now]."""
    a = mark_index(acc)
    n = pd.Timestamp(now)
    a = a[a["registered_at_ist"] <= n]
    last = a.groupby("person_ref", sort=False).tail(1)
    last = last[last["is_index"] & (last["registered_at_ist"] > n - SERVING_RECENT_DAYS * DAY)]
    if node_path:
        last = last[last["node_path"].map(lambda p: p == node_path or p.startswith(node_path + "."))]
    last = last.sort_values(["person_ref"], kind="mergesort")
    X = _features_for(a, last)
    fr = pd.DataFrame({
        "person_ref": last["person_ref"].to_numpy(), "fir_id": last["fir_id"].to_numpy(),
        "index_at": last["registered_at_ist"].to_numpy(), "node_path": last["node_path"].to_numpy(),
        "district_path": last["district_path"].to_numpy(), "gender_cd": last["gender_cd"].to_numpy(),
    })
    return Units(fr.reset_index(drop=True), X.reset_index(drop=True), None)


def make_estimator(model_name: str):
    if model_name == "risk_lr":
        return Pipeline([("scaler", StandardScaler()),
                         ("clf", LogisticRegression(C=1.0, max_iter=1000, solver="lbfgs", random_state=0))])
    if model_name == "risk_rf":
        return RandomForestClassifier(n_estimators=300, min_samples_leaf=20, random_state=0, n_jobs=1)
    raise ValueError(f"unknown risk model {model_name}")


def predict_proba(model, X) -> np.ndarray:
    Xa = np.asarray(X, dtype=float)
    return model.predict_proba(Xa)[:, 1]


def precision_recall(y: np.ndarray, pred: np.ndarray) -> tuple[float, float]:
    y = np.asarray(y, dtype=bool)
    pred = np.asarray(pred, dtype=bool)
    tp = int(np.sum(y & pred))
    fp = int(np.sum(~y & pred))
    fn = int(np.sum(y & ~pred))
    prec = tp / (tp + fp) if tp + fp else 0.0
    rec = tp / (tp + fn) if tp + fn else 0.0
    return prec, rec


def choose_threshold(y: np.ndarray, p: np.ndarray, min_precision: float = MIN_VALID_PRECISION) -> tuple[float, dict]:
    """Among thresholds 0.05..0.95 with validation precision ≥ min_precision: maximum recall, lowest threshold on
    ties. None → the maximum-precision threshold (lowest on ties)."""
    rows = []
    for t in THRESHOLD_GRID:
        pr, rc = precision_recall(y, p >= t)
        rows.append((float(t), pr, rc))
    ok = [r for r in rows if r[1] >= min_precision]
    if ok:
        best = max(ok, key=lambda r: (r[2], -r[0]))
        rule = "max-recall-at-precision"
    else:
        best = max(rows, key=lambda r: (r[1], -r[0]))
        rule = "max-precision"
    return best[0], {"threshold": best[0], "valid_precision": best[1], "valid_recall": best[2], "rule": rule}


@dataclass
class TrainedRisk:
    model: object
    threshold: float
    validation: dict
    mean_z: np.ndarray | None
    valid_rows: pd.DataFrame | None = None  # validation units (features, _y, _t) of the time-ordered split
    valid_proba: np.ndarray | None = None  # probabilities of the model fitted on the earlier 80 %


def train(model_name: str, units: Units) -> TrainedRisk:
    """Time-ordered validation (last 20 % by index date) to pick the threshold, then refit on 100 %."""
    if units.y is None:
        raise ValueError("training units need labels")
    df = units.X.copy()
    df["_y"] = units.y
    df["_t"] = units.frame["index_at"].to_numpy()
    df["_district"] = units.frame["district_path"].to_numpy()
    df["_gender"] = units.frame["gender_cd"].to_numpy()
    fit_part, valid_part = time_split(df, "_t", 1.0 - VALIDATION_FRACTION)
    assert_time_ordered(fit_part["_t"].max(), valid_part["_t"].min())
    m = make_estimator(model_name).fit(fit_part[FEATURES].to_numpy(float), fit_part["_y"].to_numpy())
    pv = predict_proba(m, valid_part[FEATURES])
    threshold, info = choose_threshold(valid_part["_y"].to_numpy(), pv)
    info.update({"fit_units": int(len(fit_part)), "valid_units": int(len(valid_part)),
                 "fit_index_max": str(fit_part["_t"].max()), "valid_index_min": str(valid_part["_t"].min()),
                 "valid_auc": _auc(valid_part["_y"].to_numpy(), pv)})
    final = make_estimator(model_name).fit(df[FEATURES].to_numpy(float), df["_y"].to_numpy())
    mean_z = None
    if model_name == "risk_lr":
        mean_z = final.named_steps["scaler"].transform(df[FEATURES].to_numpy(float)).mean(axis=0)
    return TrainedRisk(final, threshold, info, mean_z, valid_part, pv)


def _auc(y: np.ndarray, p: np.ndarray) -> float | None:
    from sklearn.metrics import roc_auc_score

    y = np.asarray(y)
    if len(np.unique(y)) < 2:
        return None
    return float(roc_auc_score(y, p))


def run_score(conn, node_path: str, artifact_base: str, now=None) -> dict:
    """AN-004: score the serving population under `node_path` with the serving risk version (risk_rf, else risk_lr);
    UPSERT analytics.risk_score (never touches output_id — the kavach-api worker links outputs, CAV-B09)."""
    import json

    from .common.frames import load_accused_analytics
    from .common.registry import load_artifact, require_serving
    from .common.weeks import IST

    mv = require_serving(conn, "risk")
    art = load_artifact(mv["artifact_uri"], artifact_base)
    n = pd.Timestamp(now) if now is not None else pd.Timestamp.now(tz=IST)
    if n.tzinfo is not None:
        n = n.tz_convert(IST).tz_localize(None)
    start = n - (SERVING_RECENT_DAYS + PRIOR_MAX_DAYS) * DAY
    acc = load_accused_analytics(conn, None, start, n + pd.Timedelta(seconds=1))
    units = serving_units(acc, n, node_path)
    if len(units.frame):
        p, expl = explain(mv["model_name"], art, units.X)
    else:
        p, expl = np.zeros(0), []
    out = []
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SELECT now()")
            computed_at = cur.fetchone()[0]
            for i, row in units.frame.iterrows():
                score = round(float(p[i]), 5)
                # AM-010-1: a row linked to a RISK_FLAG output (pending or signed) is frozen — never re-scored
                cur.execute(
                    """INSERT INTO analytics.risk_score (model_version_id, person_ref, node_path, score, contributions, computed_at)
                       VALUES (%s, %s, %s::ltree, %s, %s::jsonb, %s)
                       ON CONFLICT (model_version_id, person_ref)
                       DO UPDATE SET score = EXCLUDED.score, contributions = EXCLUDED.contributions,
                                     node_path = EXCLUDED.node_path, computed_at = EXCLUDED.computed_at
                       WHERE analytics.risk_score.output_id IS NULL
                       RETURNING person_ref""",
                    (mv["model_version_id"], row["person_ref"], row["node_path"], score, json.dumps(expl[i]), computed_at),
                )
                if cur.fetchone() is None:
                    # frozen: report the stored (linked) row, never the fresh score
                    cur.execute("""SELECT node_path::text, score::float8, contributions FROM analytics.risk_score
                                    WHERE model_version_id = %s AND person_ref = %s""", (mv["model_version_id"], row["person_ref"]))
                    node, stored, contrib_stored = cur.fetchone()
                    out.append({"personRef": row["person_ref"], "nodePath": node, "score": stored, "contributions": contrib_stored})
                    continue
                out.append({"personRef": row["person_ref"], "nodePath": row["node_path"], "score": score,
                            "contributions": expl[i]})
    return {"modelVersionId": mv["model_version_id"], "modelName": mv["model_name"], "version": mv["version"],
            "threshold": float(art["threshold"]), "scores": out, "computedAt": computed_at.isoformat()}


def explain(model_name: str, artifact: dict, X: pd.DataFrame) -> tuple[np.ndarray, list[dict]]:
    """Probabilities and per-prediction contributions for an artefact {model, threshold, features, mean_z}."""
    model = artifact["model"]
    Xa = X[FEATURES].to_numpy(float)
    p = predict_proba(model, Xa)
    if model_name == "risk_lr":
        b, c = contrib.lr_contributions(model, Xa, np.asarray(artifact["mean_z"]), FEATURES)
    else:
        b, c = contrib.rf_contributions(model, Xa)
    return p, contrib.as_dicts(b, c, FEATURES)
