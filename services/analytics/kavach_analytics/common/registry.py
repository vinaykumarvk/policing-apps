"""Model registry (LLD FR-010 §6.5, D-6, D-10; AC-010-6; SM-MODEL-VERSION).

FR-010 only ever INSERTs `CANDIDATE` rows; every status change belongs to the FR-013 harness (T-MV-01..05).
"""
from __future__ import annotations

import hashlib
import json
import os
import uuid
from datetime import datetime
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import scipy
import sklearn
import statsmodels

from .weeks import IST

MODEL_TYPES = {
    "hotspot_dbscan": "CLUSTERING",
    "hotspot_kmeans": "CLUSTERING",
    "hotspot_kde": "CLUSTERING",
    "forecast_sarima": "FORECAST",
    "anomaly_iforest": "ANOMALY",
    "anomaly_poisson": "ANOMALY",  # LLD FR-010 AM-010-2
    "risk_lr": "CLASSIFIER",
    "risk_rf": "CLASSIFIER",
}


def library_versions() -> dict[str, str]:
    return {"sklearn": sklearn.__version__, "statsmodels": statsmodels.__version__, "numpy": np.__version__,
            "scipy": scipy.__version__, "pandas": pd.__version__}


def sha256_frame(frame: pd.DataFrame) -> str:
    """sha256 of frame.sort_values(all columns).to_csv(index=False, float_format='%.6f',
    date_format='%Y-%m-%dT%H:%M:%S') in UTF-8 (§6.5)."""
    cols = list(frame.columns)
    f = frame.sort_values(cols, kind="mergesort", na_position="last") if cols and len(frame) else frame
    text = f.to_csv(index=False, float_format="%.6f", date_format="%Y-%m-%dT%H:%M:%S")
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def today_ist() -> str:
    return datetime.now(IST).strftime("%Y%m%d")


def artifact_dir(base: str | os.PathLike) -> Path:
    p = Path(base).resolve()
    p.mkdir(parents=True, exist_ok=True)
    return p


def _json_default(o):
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating,)):
        return float(o)
    if isinstance(o, (pd.Timestamp, datetime)):
        return o.isoformat()
    if hasattr(o, "isoformat"):
        return o.isoformat()
    raise TypeError(f"not JSON serialisable: {type(o).__name__}")


def register_candidate(conn, model_name: str, model_type: str, params: dict, training_frame: pd.DataFrame,
                       artifact: object | None, artifact_base: str | os.PathLike) -> dict:
    """Insert one CANDIDATE kavach.model_version row; version `<yyyymmdd>.<n>` (IST date), n = 1 + existing versions
    of that model with the same date prefix, serialised by pg_advisory_xact_lock(hashtext('model_version:'||name)).
    The artefact (joblib, compress 3) is written before the INSERT; a failed INSERT removes it again."""
    if MODEL_TYPES.get(model_name) != model_type:
        raise ValueError(f"model {model_name!r} is not of type {model_type!r}")
    digest = sha256_frame(training_frame)
    full_params = dict(params)
    full_params.setdefault("library_versions", library_versions())
    path: Path | None = None
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(hashtext('model_version:' || %s))", (model_name,))
            prefix = today_ist()
            cur.execute(
                "SELECT count(*) FROM kavach.model_version WHERE model_name = %s AND version LIKE %s",
                (model_name, prefix + ".%"),
            )
            n = int(cur.fetchone()[0]) + 1
            version = f"{prefix}.{n}"
            uri = None
            if artifact is not None:
                d = artifact_dir(artifact_base) / model_name
                d.mkdir(parents=True, exist_ok=True)
                path = d / f"{version}.joblib"
                joblib.dump(artifact, path, compress=3)
                uri = "file://" + str(path)
            try:
                cur.execute(
                    """INSERT INTO kavach.model_version
                         (model_name, version, model_type, status, training_data_sha256, params, artifact_uri)
                       VALUES (%s, %s, %s, 'CANDIDATE', %s, %s::jsonb, %s)
                       RETURNING model_version_id""",
                    (model_name, version, model_type, digest, json.dumps(full_params, default=_json_default), uri),
                )
                mv = cur.fetchone()[0]
            except Exception:
                if path is not None and path.exists():
                    path.unlink()
                raise
    return {"model_name": model_name, "model_version_id": str(mv), "version": version, "training_data_sha256": digest}


class NoApprovedModel(Exception):
    """No APPROVED version for the computation → 503 ANALYTICS_UNAVAILABLE, reason NO_APPROVED_MODEL (D-6, A-5)."""

    def __init__(self, model_name: str):
        super().__init__(f"no APPROVED version of {model_name}")
        self.model_name = model_name


def require_serving(conn, model_name: str) -> dict:
    if model_name == "risk":
        mv = serving_risk_version(conn)
    elif model_name == "anomaly":
        mv = serving_anomaly_version(conn)
    else:
        mv = serving_version(conn, model_name)
    if mv is None:
        raise NoApprovedModel(model_name)
    return mv


def serving_version(conn, model_name: str) -> dict | None:
    """Newest APPROVED version of `model_name` by created_at (D-6), or None."""
    with conn.cursor() as cur:
        cur.execute(
            """SELECT model_version_id, model_name, version, params, artifact_uri
                 FROM kavach.model_version
                WHERE model_name = %s AND status = 'APPROVED'
                ORDER BY created_at DESC, version DESC LIMIT 1""",
            (model_name,),
        )
        r = cur.fetchone()
    if r is None:
        return None
    return {"model_version_id": str(r[0]), "model_name": r[1], "version": r[2], "params": r[3] or {}, "artifact_uri": r[4]}


def serving_anomaly_version(conn) -> dict | None:
    """anomaly_iforest when it has an APPROVED version, else anomaly_poisson (LLD FR-010 AM-010-2)."""
    return serving_version(conn, "anomaly_iforest") or serving_version(conn, "anomaly_poisson")


def serving_risk_version(conn) -> dict | None:
    """risk_rf when it has an APPROVED version, else risk_lr (D-6)."""
    return serving_version(conn, "risk_rf") or serving_version(conn, "risk_lr")


def load_artifact(uri: str | None, artifact_base: str | os.PathLike) -> object:
    """joblib-load a registered artefact. Only file:// URIs inside ANALYTICS_ARTIFACT_DIR are opened (joblib files
    execute code when loaded, so a path outside the artefact volume is refused)."""
    if not uri or not uri.startswith("file://"):
        raise ValueError("artifact_uri missing or not a file:// URI")
    p = Path(uri[len("file://"):]).resolve()
    base = Path(artifact_base).resolve()
    if base != p and base not in p.parents:
        raise ValueError("artifact_uri is outside ANALYTICS_ARTIFACT_DIR")
    return joblib.load(p)


def new_uuid() -> str:
    return str(uuid.uuid4())
