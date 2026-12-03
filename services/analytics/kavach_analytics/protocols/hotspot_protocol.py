"""Hotspot evaluation protocol (THR-MODEL-HOTSPOT v2, requirements §9 AMB-15; LLD FR-010 §7.1).

Unit of evaluation: (district, head ∈ {PRP, BOD, CAW}, 4-week test window); the model is fitted on the 8 weeks before
the window (time-ordered). Cells are H3 resolution-8 cells (AMB-15); candidate cells = cells holding ≥ 1 OCCURRENCE FIR
of that head in the fit or test window. Cell score = max fir_count/area_km² of the predicted polygons containing the
cell centre (KDE: the heat-cell density), 0 elsewhere. Top set = the ceil(0.10·|candidate|) highest-scoring cells with
score > 0 (ties by cell id).

- PRECISION_TOP_DECILE = Σ top cells containing ≥ 1 held-out (test-window) FIR / Σ |top|  (micro over units)
- RECALL = planted (hotspot, window) pairs intersected by ≥ 1 top cell / all active pairs (a cell intersects the
  planted disc when its centre is within radius_m + the res-8 circumradius of the hotspot centre)
- PAI = (Σ test FIRs in top cells / Σ test FIRs in candidate cells) / (Σ |top| / Σ |candidate|)
Baseline (last-period hotspots): top decile of candidate cells by raw fit-window count; same metrics.
Thresholds: PRECISION_TOP_DECILE ≥ 0.80, RECALL ≥ 0.75, PAI ≥ 2.0 (hotspot_dbscan, hotspot_kmeans); hotspot_kde is
reported (PAI) without a threshold.

Interpretation recorded for the reviewer: LLD FR-010 §7.1 (0.01° cells, radius-based hits, PAI report-only) predates
THR-MODEL-HOTSPOT v2 / AMB-15; the contract definition is implemented (conductor brief for P15).
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Callable

import numpy as np
import pandas as pd
from shapely.geometry import Point
from shapely.prepared import prep

from ..common.geo import H3_R8_EDGE_KM, h3_cell, h3_cell_centre, haversine_m
from ..common.splits import assert_time_ordered
from . import MetricRow, ProtocolResult

HEADS = ("PRP", "BOD", "CAW")
FIT_WEEKS = 8
WINDOW_WEEKS = 4
THRESHOLDS = {"PRECISION_TOP_DECILE": 0.80, "RECALL": 0.75, "PAI": 2.0}


@dataclass
class HotspotUnit:
    key: str
    candidate: dict[str, tuple[float, float]]  # cell → centre (lat, lon)
    scores: dict[str, float]  # predicted score per cell (cells absent = 0)
    baseline_scores: dict[str, float]  # fit-window FIR count per cell
    test_counts: dict[str, int]  # held-out FIRs per cell
    planted: list[tuple[float, float, float]] = field(default_factory=list)  # (lat, lon, radius_m)


def top_set(candidate: dict[str, tuple[float, float]], scores: dict[str, float]) -> list[str]:
    size = math.ceil(0.10 * len(candidate))
    ranked = sorted((c for c in candidate if scores.get(c, 0.0) > 0), key=lambda c: (-scores[c], c))
    return ranked[:size]


def _unit_stats(u: HotspotUnit, scores: dict[str, float]) -> dict:
    top = top_set(u.candidate, scores)
    hits = sum(1 for c in top if u.test_counts.get(c, 0) > 0)
    reach_m = H3_R8_EDGE_KM * 1000.0
    planted_hit = 0
    for lat, lon, r in u.planted:
        if any(haversine_m(lat, lon, *u.candidate[c]) <= r + reach_m for c in top):
            planted_hit += 1
    return {
        "top": len(top), "hits": hits, "candidate": len(u.candidate), "planted": len(u.planted),
        "planted_hit": planted_hit, "test_in_top": sum(u.test_counts.get(c, 0) for c in top),
        "test_total": sum(u.test_counts.get(c, 0) for c in u.candidate),
    }


def _aggregate(stats: list[dict]) -> dict[str, float]:
    s = {k: sum(d[k] for d in stats) for k in ("top", "hits", "candidate", "planted", "planted_hit", "test_in_top", "test_total")}
    precision = s["hits"] / s["top"] if s["top"] else 0.0
    recall = s["planted_hit"] / s["planted"] if s["planted"] else 0.0
    if s["top"] and s["candidate"] and s["test_total"]:
        pai = (s["test_in_top"] / s["test_total"]) / (s["top"] / s["candidate"])
    else:
        pai = 0.0
    return {"PRECISION_TOP_DECILE": precision, "RECALL": recall, "PAI": pai, **{f"n_{k}": v for k, v in s.items()}}


def evaluate_units(units: list[HotspotUnit], model_name: str) -> ProtocolResult:
    pred = _aggregate([_unit_stats(u, u.scores) for u in units])
    base = _aggregate([_unit_stats(u, u.baseline_scores) for u in units])
    thresholded = model_name != "hotspot_kde"
    rows = []
    for m in ("PRECISION_TOP_DECILE", "RECALL", "PAI"):
        thr = THRESHOLDS[m] if thresholded else None
        if not thresholded and m != "PAI":
            continue
        rows.append(MetricRow(m, round(pred[m], 6), round(base[m], 6), thr, "ALL",
                              None if thr is None else bool(pred[m] >= thr)))
    passed = all(r.passed for r in rows if r.passed is not None) if thresholded else True
    return ProtocolResult(
        metrics=rows,
        failure_modes=[
            "hotspots that start inside a test window cannot be predicted from the 8-week fit window",
            "clusters split across district borders are evaluated per district",
        ],
        method=(f"{len(units)} units (district × head × 4-week window), H3 res-8 cells, fit = 8 weeks before each "
                f"window; candidate cells {pred['n_candidate']}, top cells {pred['n_top']}, planted pairs "
                f"{pred['n_planted']}; baseline = last-period top decile by fit-window count"),
        passed=passed,
    )


# ───────────── building units from frames ─────────────

def windows(first: date, count: int, weeks: int = WINDOW_WEEKS) -> list[tuple[date, date]]:
    return [(first + timedelta(weeks=weeks * i), first + timedelta(weeks=weeks * (i + 1))) for i in range(count)]


def nearest_district(lat: float, lon: float, stations: list[tuple[float, float, str]]) -> str | None:
    best, bd = None, float("inf")
    for a, b, d in stations:
        dist = (a - lat) ** 2 + ((b - lon) * math.cos(math.radians(lat))) ** 2
        if dist < bd:
            best, bd = d, dist
    return best


def build_units(
    firs: pd.DataFrame,
    planted: pd.DataFrame,
    win: list[tuple[date, date]],
    predictor: Callable[[pd.DataFrame], list],
    planted_district: Callable[[float, float], str | None],
    heads: tuple[str, ...] = HEADS,
) -> list[HotspotUnit]:
    """firs: FIR frame (§4); planted: crime_head_cd, centre_lat, centre_long, radius_m, active_from, active_to;
    predictor(points) → hotspot rows (geom, density) fitted on the fit-window points only."""
    occ = firs[(firs["geo_precision"] == "OCCURRENCE")].dropna(subset=["lat", "lon"]).copy()
    occ = occ[occ["top_head"].isin(heads)]
    occ["cell"] = [h3_cell(a, b) for a, b in zip(occ["lat"].to_numpy(float), occ["lon"].to_numpy(float))]
    pl = planted.copy()
    if len(pl):
        pl["head"] = pl["crime_head_cd"].astype(str).str.split("_").str[0]
        pl["district"] = [planted_district(float(a), float(b)) for a, b in zip(pl["centre_lat"], pl["centre_long"])]
        pl["active_from"] = pd.to_datetime(pl["active_from"]).dt.date
        pl["active_to"] = pd.to_datetime(pl["active_to"]).dt.date
    units: list[HotspotUnit] = []
    for ws, we in win:
        fs = ws - timedelta(weeks=FIT_WEEKS)
        t_fs, t_ws, t_we = pd.Timestamp(fs), pd.Timestamp(ws), pd.Timestamp(we)
        fit_all = occ[(occ["registered_at_ist"] >= t_fs) & (occ["registered_at_ist"] < t_ws)]
        test_all = occ[(occ["registered_at_ist"] >= t_ws) & (occ["registered_at_ist"] < t_we)]
        if len(fit_all) and len(test_all):
            assert_time_ordered(fit_all["registered_at_ist"].max(), test_all["registered_at_ist"].min())
        for (dist, head), _ in occ.groupby(["district_path", "top_head"]):
            fit = fit_all[(fit_all["district_path"] == dist) & (fit_all["top_head"] == head)]
            test = test_all[(test_all["district_path"] == dist) & (test_all["top_head"] == head)]
            cells = set(fit["cell"]) | set(test["cell"])
            if not cells:
                continue
            candidate = {c: h3_cell_centre(c) for c in sorted(cells)}
            scores: dict[str, float] = {}
            rows = predictor(fit.sort_values("fir_id", kind="mergesort")) if len(fit) else []
            if rows:
                preps = [(prep(r.geom), float(r.density)) for r in rows]
                for c, (la, lo) in candidate.items():
                    pt = Point(lo, la)
                    best = 0.0
                    for g, d in preps:
                        if d > best and g.contains(pt):
                            best = d
                    if best > 0:
                        scores[c] = best
            base = fit["cell"].value_counts().to_dict()
            tc = test["cell"].value_counts().to_dict()
            pp: list[tuple[float, float, float]] = []
            if len(pl):
                act = pl[(pl["head"] == head) & (pl["district"] == dist) & (pl["active_from"] <= we - timedelta(days=1))
                         & (pl["active_to"] >= ws)]
                pp = [(float(a), float(b), float(r)) for a, b, r in zip(act["centre_lat"], act["centre_long"], act["radius_m"])]
            units.append(HotspotUnit(f"{dist}|{head}|{ws.isoformat()}", candidate, scores,
                                     {k: float(v) for k, v in base.items()}, {k: int(v) for k, v in tc.items()}, pp))
    return units


def objective(result: ProtocolResult, model_name: str) -> float:
    """Training objective (§6.1): (precision_top_decile + recall)/2; KDE: PAI."""
    if model_name == "hotspot_kde":
        return result.metric("PAI").value
    return (result.metric("PRECISION_TOP_DECILE").value + result.metric("RECALL").value) / 2.0
