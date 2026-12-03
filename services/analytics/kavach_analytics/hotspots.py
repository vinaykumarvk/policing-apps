"""Hotspots: DBSCAN, K-means, KDE heat cells (LLD FR-010 §6.1, AC-010-1). Deterministic (D-7): inputs sorted by
fir_id, random_state=0, single-threaded estimators."""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
import pandas as pd
from sklearn.cluster import DBSCAN, KMeans
from sklearn.neighbors import KernelDensity

from .common.geo import (EARTH_RADIUS_M, LocalProjection, cluster_polygon, grid_cell, grid_cell_centre,
                         grid_cell_id, grid_cell_polygon)

METHODS = ("DBSCAN", "KMEANS", "KDE")
MODEL_FOR_METHOD = {"DBSCAN": "hotspot_dbscan", "KMEANS": "hotspot_kmeans", "KDE": "hotspot_kde"}
DEFAULT_PARAMS = {
    "DBSCAN": {"eps_m": 400, "min_pts": 8},
    "KMEANS": {"k_div": 40, "min_cluster": 5},
    "KDE": {"bandwidth_m": 500, "top_cells": 500},
}
PARAM_KEYS = {"DBSCAN": ("eps_m", "min_pts"), "KMEANS": ("k_div",), "KDE": ("bandwidth_m",)}
MIN_CLUSTER = 5
TOP_CELLS = 500


@dataclass
class HotspotRow:
    cluster_no: int
    geom: object  # shapely geometry, WGS84
    fir_count: int
    density: float  # FIRs per km² (cells: KDE density value)
    cell_id: str | None = None
    extra: dict = field(default_factory=dict)


def occurrence_points(firs: pd.DataFrame, head: str | None = None) -> pd.DataFrame:
    """OCCURRENCE-precision FIRs (optionally one top head), sorted by fir_id."""
    f = firs[firs["geo_precision"] == "OCCURRENCE"]
    if head is not None:
        f = f[f["top_head"] == head]
    f = f.dropna(subset=["lat", "lon"])
    return f.sort_values("fir_id", kind="mergesort").reset_index(drop=True)


def _rank(rows: list[HotspotRow]) -> list[HotspotRow]:
    rows.sort(key=lambda r: (-r.density, -r.fir_count, r.extra.get("order", 0)))
    for i, r in enumerate(rows, start=1):
        r.cluster_no = i
    return rows


def _polygons(lat: np.ndarray, lon: np.ndarray, labels: np.ndarray, min_size: int) -> list[HotspotRow]:
    if len(lat) == 0:
        return []
    proj = LocalProjection.around(lat, lon)
    xy = proj.forward(lat, lon)
    rows: list[HotspotRow] = []
    for lab in sorted(set(int(x) for x in labels if x >= 0)):
        idx = np.flatnonzero(labels == lab)
        if len(idx) < min_size:
            continue
        geom, area = cluster_polygon(xy[idx], proj)
        rows.append(HotspotRow(0, geom, int(len(idx)), len(idx) / area if area > 0 else float("inf"),
                               extra={"order": lab}))
    return _rank(rows)


def dbscan(points: pd.DataFrame, eps_m: float, min_pts: int) -> list[HotspotRow]:
    if len(points) == 0:
        return []
    lat = points["lat"].to_numpy(float)
    lon = points["lon"].to_numpy(float)
    X = np.radians(np.column_stack((lat, lon)))
    labels = DBSCAN(eps=eps_m / EARTH_RADIUS_M, min_samples=int(min_pts), metric="haversine",
                    algorithm="ball_tree", n_jobs=1).fit(X).labels_
    return _polygons(lat, lon, labels, 1)


def kmeans_k(n: int, k_div: float) -> int:
    return min(50, max(1, math.ceil(n / k_div)))


def kmeans(points: pd.DataFrame, k_div: float, min_cluster: int = MIN_CLUSTER) -> list[HotspotRow]:
    n = len(points)
    if n == 0:
        return []
    lat = points["lat"].to_numpy(float)
    lon = points["lon"].to_numpy(float)
    proj = LocalProjection.around(lat, lon)
    xy = proj.forward(lat, lon)
    k = min(kmeans_k(n, k_div), n)
    labels = KMeans(n_clusters=k, n_init=10, random_state=0).fit(xy).labels_
    return _polygons(lat, lon, labels, min_cluster)


def kde_cells(points: pd.DataFrame, bandwidth_m: float, top_cells: int = TOP_CELLS) -> list[HotspotRow]:
    """Gaussian haversine KDE evaluated at the centres of every 0.01° cell holding ≥ 1 input point; the top
    `top_cells` cells by density (cluster_no 1 = densest; ties by cell id)."""
    if len(points) == 0:
        return []
    lat = points["lat"].to_numpy(float)
    lon = points["lon"].to_numpy(float)
    cells: dict[tuple[int, int], int] = {}
    for a, b in zip(lat, lon):
        c = grid_cell(a, b)
        cells[c] = cells.get(c, 0) + 1
    keys = sorted(cells)
    centres = np.radians(np.array([grid_cell_centre(c) for c in keys]))
    kde = KernelDensity(bandwidth=bandwidth_m / EARTH_RADIUS_M, metric="haversine", kernel="gaussian")
    kde.fit(np.radians(np.column_stack((lat, lon))))
    dens = np.exp(kde.score_samples(centres))
    order = sorted(range(len(keys)), key=lambda i: (-dens[i], grid_cell_id(keys[i])))[:top_cells]
    rows = []
    for rank, i in enumerate(order, start=1):
        rows.append(HotspotRow(rank, grid_cell_polygon(keys[i]), int(cells[keys[i]]), float(dens[i]),
                               cell_id=grid_cell_id(keys[i])))
    return rows


def compute(method: str, points: pd.DataFrame, params: dict) -> list[HotspotRow]:
    if method == "DBSCAN":
        return dbscan(points, float(params["eps_m"]), int(params["min_pts"]))
    if method == "KMEANS":
        return kmeans(points, float(params["k_div"]), int(params.get("min_cluster", MIN_CLUSTER)))
    if method == "KDE":
        return kde_cells(points, float(params["bandwidth_m"]), int(params.get("top_cells", TOP_CELLS)))
    raise ValueError(f"unknown method {method}")


def effective_params(method: str, registered: dict | None, override: dict | None) -> dict:
    """Serving version params overridden by the request's (bounded) params for this method (D-11)."""
    out = dict(DEFAULT_PARAMS[method])
    for k in list(out) + list(PARAM_KEYS[method]):
        if registered and k in registered:
            out[k] = registered[k]
    for k in PARAM_KEYS[method]:
        if override and override.get(k) is not None:
            out[k] = override[k]
    return out


GRIDS = {
    "hotspot_dbscan": [{"eps_m": e, "min_pts": m} for e in (250, 400, 600) for m in (5, 8, 12)],
    "hotspot_kmeans": [{"k_div": k} for k in (20, 40, 80)],
    "hotspot_kde": [{"bandwidth_m": b} for b in (300, 500, 800)],
}


# ───────────── AN-001 serving (analytics store; LLD §5) ─────────────

def run_compute(conn, area_path: str, window_from, window_to, method: str, crime_head: str | None,
                override: dict | None) -> dict:
    """Serving version's params overridden by the request (D-11); OCCURRENCE FIRs of the area/window/head; INSERT one
    hotspot_result row per cluster / heat cell with the params used. Deletes nothing."""
    import json

    from .common.frames import load_firs_analytics
    from .common.geo import geom_wkt
    from .common.registry import require_serving

    mv = require_serving(conn, MODEL_FOR_METHOD[method])
    params = effective_params(method, mv["params"], override)
    firs = load_firs_analytics(conn, area_path, window_from, window_to)
    rows = compute(method, occurrence_points(firs, crime_head), params)
    ids: list[str] = []
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SELECT now()")
            computed_at = cur.fetchone()[0]
            for r in rows:
                cur.execute(
                    """INSERT INTO analytics.hotspot_result
                         (model_version_id, method, area_path, window_from, window_to, crime_head_cd, cluster_no, geom,
                          fir_count, computed_at, params)
                       VALUES (%s, %s, %s::ltree, %s, %s, %s, %s, ST_GeomFromText(%s, 4326), %s, %s, %s::jsonb)
                       RETURNING result_id""",
                    (mv["model_version_id"], method, area_path, window_from, window_to, crime_head, r.cluster_no,
                     geom_wkt(r.geom), r.fir_count, computed_at, json.dumps(params)),
                )
                ids.append(str(cur.fetchone()[0]))
    return {"modelVersionId": mv["model_version_id"], "resultIds": ids, "computedAt": computed_at.isoformat(),
            "rows": len(ids), "params": params}
