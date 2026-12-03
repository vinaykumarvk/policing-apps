"""Patrol and resource recommendations — AN-005 (LLD FR-014 §1 D-1..D-7, §4; CAV-003; AC-014-1, AC-014-3).

For a district and an IST shift (AMB-29) the service ranks 0.01° grid cells by shift-specific, time-decayed kernel
density of recent OCCURRENCE FIRs, using the SERVING `hotspot_kde` model version (newest APPROVED, FR-010 D-6) and its
`params.bandwidth_m` — `hotspot_dbscan` / `hotspot_kmeans` are never used for the risk (they are not the approved
spatial model). Officers and vehicles are apportioned per station by the capped D'Hondt rule, bounded by the station's
(synthetic, labelled) strength in `kavach.station_strength`. Person-level risk scores are never read here (CAV-B09).

Pure functions (`shift_window_utc`, `cell_of`, `cell_ring`, `decay_weight`, `dhondt`, `plan`) carry the algorithm and
are unit-tested without a database; `run_compute` adds the three reads (FIRs, strengths, the latest DBSCAN batch for
the IN_HOTSPOT reason). Determinism: the same inputs and `now` give the same output.
"""
from __future__ import annotations

import math
from collections import Counter
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from typing import Callable, Iterable

import numpy as np
import pandas as pd
from sklearn.neighbors import KernelDensity

from .common.geo import EARTH_RADIUS_M

DEFAULT_TOP_N = 10
MAX_TOP_N = 50
MAX_OFFICERS_PER_CELL = 4
MAX_VEHICLES_PER_CELL = 2
LOOKBACK_DAYS = 56
HALF_LIFE_DAYS = 14
CELL_DEG = 0.01
PLAN_HORIZON_HOURS = 24
KDE_MODEL = "hotspot_kde"
HOTSPOT_WINDOW_DAYS = 30
HOTSPOT_MAX_AGE_DAYS = 7

SHIFTS = ("MORNING", "EVENING", "NIGHT")
SHIFT_HOURS = {"MORNING": set(range(6, 14)), "EVENING": set(range(14, 22)), "NIGHT": {22, 23, 0, 1, 2, 3, 4, 5}}
_SHIFT_START = {"MORNING": time(6, 0), "EVENING": time(14, 0), "NIGHT": time(22, 0)}
IST_OFFSET = timedelta(hours=5, minutes=30)


class UnknownDistrict(ValueError):
    """districtPath is not a district of kavach.station_scope → 400 VALIDATION_ERROR."""


# ───────────── time (D-7, AMB-29) ─────────────

def shift_window_utc(shift_date: date, shift: str) -> tuple[datetime, datetime]:
    """IST shift [start, end) as aware UTC datetimes: MORNING 06–14, EVENING 14–22, NIGHT 22 → 06 next day."""
    if shift not in _SHIFT_START:
        raise ValueError(f"unknown shift {shift!r}")
    start_ist = datetime.combine(shift_date, _SHIFT_START[shift])
    start = (start_ist - IST_OFFSET).replace(tzinfo=timezone.utc)
    return start, start + timedelta(hours=8)


def ist_hour(t: datetime | pd.Timestamp) -> int:
    ts = pd.Timestamp(t)
    if ts.tzinfo is None:
        ts = ts.tz_localize("UTC")
    return int((ts.tz_convert("UTC") + IST_OFFSET).hour)


def in_shift(t, shift: str) -> bool:
    return ist_hour(t) in SHIFT_HOURS[shift]


# ───────────── grid (D-1) ─────────────

def cell_of(lat: float, lon: float) -> tuple[int, int]:
    """(i, j) = (floor(lat·100 + 1e-9), floor(lon·100 + 1e-9))."""
    return int(math.floor(lat * 100 + 1e-9)), int(math.floor(lon * 100 + 1e-9))


def cell_ring(i: int, j: int) -> list[list[float]]:
    """GeoJSON ring of the cell square [j/100, (j+1)/100] × [i/100, (i+1)/100] (lon, lat), closed."""
    x0, x1, y0, y1 = round(j / 100, 2), round((j + 1) / 100, 2), round(i / 100, 2), round((i + 1) / 100, 2)
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]


def cell_centre(i: int, j: int) -> tuple[float, float]:
    return (i + 0.5) / 100, (j + 0.5) / 100


# ───────────── weights and apportionment (D-3, D-5) ─────────────

def decay_weight(age_days: float) -> float:
    return 0.5 ** (age_days / HALF_LIFE_DAYS)


def dhondt(weights: list[float], total: int, cap: int) -> list[int]:
    """One unit at a time to the cell with the highest w / (alloc + 1); ties keep the lower index (rank); cells at the
    cap or with weight ≤ 0 take nothing; units left when every cell is capped stay unallocated (Σ ≤ total)."""
    alloc = [0] * len(weights)
    for _ in range(max(0, int(total))):
        best: tuple[float, int] | None = None
        for k, wk in enumerate(weights):
            if alloc[k] >= cap or wk <= 0:
                continue
            q = wk / (alloc[k] + 1)
            if best is None or q > best[0]:  # strict '>' keeps the lower rank on ties
                best = (q, k)
        if best is None:
            break
        alloc[best[1]] += 1
    return alloc


@dataclass(frozen=True)
class Strength:
    beat_officers: int
    vehicles: int
    is_synthetic: bool = True


# ───────────── the plan (pure) ─────────────

FIR_COLUMNS = ["fir_id", "ps_cd", "crime_head_cd", "registered_at_utc", "t", "lat", "lon"]


def _r2(x: float) -> float:
    return float(round(x, 2))


def plan(firs: pd.DataFrame, shift: str, as_of: datetime, bandwidth_m: float, top_n: int,
         strength: dict[str, Strength], hotspot_of: Callable[[list[tuple[float, float]]], list[int | None]] | None = None
         ) -> tuple[list[dict], list[dict]]:
    """`firs`: the district's OCCURRENCE FIRs registered in [as_of − 56 d, as_of) (all hours; columns FIR_COLUMNS,
    aware UTC datetimes). Returns (areas, stations) as the AN-005 body parts (LLD §4)."""
    if shift not in SHIFT_HOURS:
        raise ValueError(f"unknown shift {shift!r}")
    if firs is None or len(firs) == 0:
        return [], []
    f = firs.loc[:, FIR_COLUMNS].copy()
    f = f[f["lat"].notna() & f["lon"].notna()]
    if f.empty:
        return [], []
    f["registered_at_utc"] = pd.to_datetime(f["registered_at_utc"], utc=True)
    f["t"] = pd.to_datetime(f["t"], utc=True)
    f["i"] = [cell_of(a, b)[0] for a, b in zip(f["lat"], f["lon"])]
    f["j"] = [cell_of(a, b)[1] for a, b in zip(f["lat"], f["lon"])]
    f["hour_ist"] = (f["t"] + IST_OFFSET).dt.hour
    f = f.sort_values("fir_id", kind="mergesort").reset_index(drop=True)
    s = f[f["hour_ist"].isin(SHIFT_HOURS[shift])]
    if s.empty:
        return [], []
    as_of_ts = pd.Timestamp(as_of).tz_convert("UTC") if pd.Timestamp(as_of).tzinfo else pd.Timestamp(as_of, tz="UTC")
    age_days = (as_of_ts - s["registered_at_utc"]).dt.total_seconds().to_numpy(float) / 86400.0
    w = np.array([decay_weight(max(0.0, a)) for a in age_days])
    kde = KernelDensity(bandwidth=float(bandwidth_m) / EARTH_RADIUS_M, metric="haversine", kernel="gaussian")
    kde.fit(np.radians(s[["lat", "lon"]].to_numpy(float)), sample_weight=w)
    cells = sorted({(int(a), int(b)) for a, b in zip(s["i"], s["j"])})
    centres = np.radians(np.array([cell_centre(i, j) for i, j in cells]))
    dens = np.exp(kde.score_samples(centres))
    dmax = float(dens.max()) if len(dens) else 0.0
    risk = [round(float(d) / dmax, 5) if dmax > 0 else 0.0 for d in dens]
    order = sorted(range(len(cells)), key=lambda k: (-risk[k], cells[k][0], cells[k][1]))[: max(1, int(top_n))]
    top = [(cells[k], risk[k]) for k in order]

    # station of a cell: most frequent ps_cd of its shift FIRs, ties → smallest ps_cd (D-4)
    groups_s = {key: g for key, g in s.groupby(["i", "j"], sort=True)}
    groups_all = {key: g for key, g in f.groupby(["i", "j"], sort=True)}
    ps_of: list[str] = []
    for (i, j), _r in top:
        counts = Counter(str(p) for p in groups_s[(i, j)]["ps_cd"])
        best = max(counts.values())
        ps_of.append(min(p for p, c in counts.items() if c == best))

    # allocation per station (D-5): D'Hondt over the station's priority cells in rank order
    officers = [0] * len(top)
    vehicles = [0] * len(top)
    for ps in sorted(set(ps_of)):
        idx = [k for k, p in enumerate(ps_of) if p == ps]
        st = strength.get(ps)
        if st is None:
            continue
        ws = [top[k][1] for k in idx]
        for k, a in zip(idx, dhondt(ws, st.beat_officers, MAX_OFFICERS_PER_CELL)):
            officers[k] = a
        for k, a in zip(idx, dhondt(ws, st.vehicles, MAX_VEHICLES_PER_CELL)):
            vehicles[k] = a

    hot = hotspot_of([cell_centre(i, j) for (i, j), _r in top]) if hotspot_of else [None] * len(top)
    areas: list[dict] = []
    for rank, (((i, j), r), ps) in enumerate(zip(top, ps_of), start=1):
        gs, ga = groups_s[(i, j)], groups_all[(i, j)]
        heads = Counter(str(h) for h in gs["crime_head_cd"] if h is not None and str(h) != "")
        top_heads = sorted(heads.items(), key=lambda x: (-x[1], x[0]))[:3]
        reasons: list[dict] = [
            {"code": "RECENT_FIRS", "count": int(len(gs)), "lookbackDays": LOOKBACK_DAYS, "shift": shift},
            {"code": "TOP_CRIME_HEADS", "heads": [{"code": c, "count": int(n)} for c, n in top_heads]},
            {"code": "SHIFT_SHARE", "share": _r2(len(gs) / len(ga)) if len(ga) else 0.0},
        ]
        if hot[rank - 1] is not None:
            reasons.append({"code": "IN_HOTSPOT", "clusterNo": int(hot[rank - 1])})
        st = strength.get(ps)
        if st is None:
            reasons.append({"code": "NO_STRENGTH_DATA", "psCd": ps})
        else:
            reasons.append({"code": "STATION_STRENGTH", "psCd": ps, "availableOfficers": int(st.beat_officers),
                            "availableVehicles": int(st.vehicles)})
        areas.append({
            "rankNo": rank,
            "psCd": ps,
            "cellGeom": {"type": "Polygon", "coordinates": [cell_ring(i, j)]},
            "predictedRisk": float(r),
            "beatOfficers": int(officers[rank - 1]),
            "vehicles": int(vehicles[rank - 1]),
            "reasons": reasons,
        })
    stations = [{"psCd": ps, "beatOfficers": int(strength[ps].beat_officers), "vehicles": int(strength[ps].vehicles),
                 "isSynthetic": bool(strength[ps].is_synthetic)} for ps in sorted(set(ps_of)) if ps in strength]
    return areas, stations


# ───────────── AN-005 serving (analytics store) ─────────────

def _district_exists(conn, district_path: str) -> bool:
    with conn.cursor() as cur:
        cur.execute("SELECT 1 FROM kavach.station_scope WHERE district_path = %s::ltree LIMIT 1", (district_path,))
        return cur.fetchone() is not None


def _load_firs(conn, district_path: str, start: datetime, end: datetime) -> pd.DataFrame:
    with conn.cursor() as cur:
        cur.execute(
            """SELECT fir_id, ps_cd, crime_head_cd, registered_at_utc, coalesce(occurred_at_utc, registered_at_utc) AS t,
                      ST_Y(geom) AS lat, ST_X(geom) AS lon
                 FROM analytics.fir_current
                WHERE node_path <@ %s::ltree AND geo_precision = 'OCCURRENCE' AND geom IS NOT NULL
                  AND registered_at_utc >= %s AND registered_at_utc < %s
                ORDER BY fir_id""",
            (district_path, start, end),
        )
        rows = cur.fetchall()
    return pd.DataFrame(rows, columns=FIR_COLUMNS)


def _load_strength(conn, shift: str, stations: Iterable[str]) -> dict[str, Strength]:
    ps = sorted(set(stations))
    if not ps:
        return {}
    with conn.cursor() as cur:
        cur.execute("""SELECT ps_cd, beat_officers, vehicles, is_synthetic FROM kavach.station_strength
                        WHERE shift = %s AND ps_cd = ANY(%s)""", (shift, ps))
        return {str(r[0]): Strength(int(r[1]), int(r[2]), bool(r[3])) for r in cur.fetchall()}


def _hotspot_lookup(conn, district_path: str, now_utc: datetime) -> Callable[[list[tuple[float, float]]], list[int | None]]:
    """IN_HOTSPOT: the cell centre lies inside a polygon of the latest DBSCAN batch for the district (all heads, 30-day
    window, computed within 7 days); the smallest cluster_no when several contain it."""

    def lookup(centres: list[tuple[float, float]]) -> list[int | None]:
        if not centres:
            return []
        with conn.cursor() as cur:
            cur.execute(
                """WITH batch AS (
                     SELECT max(computed_at) AS at FROM analytics.hotspot_result
                      WHERE method = 'DBSCAN' AND area_path = %s::ltree AND crime_head_cd IS NULL
                        AND window_to - window_from = make_interval(days => %s) AND computed_at >= %s)
                   SELECT c.k, min(h.cluster_no)
                     FROM unnest(%s::float8[], %s::float8[]) WITH ORDINALITY AS c(lat, lon, k)
                     JOIN analytics.hotspot_result h ON h.method = 'DBSCAN' AND h.area_path = %s::ltree
                      AND h.crime_head_cd IS NULL AND h.computed_at = (SELECT at FROM batch)
                      AND ST_Contains(h.geom, ST_SetSRID(ST_MakePoint(c.lon, c.lat), 4326))
                    GROUP BY c.k""",
                (district_path, HOTSPOT_WINDOW_DAYS, now_utc - timedelta(days=HOTSPOT_MAX_AGE_DAYS),
                 [c[0] for c in centres], [c[1] for c in centres], district_path),
            )
            found = {int(k): int(n) for k, n in cur.fetchall()}
        return [found.get(k + 1) for k in range(len(centres))]

    return lookup


def run_compute(conn, district_path: str, shift_date: date, shift: str, top_n: int = DEFAULT_TOP_N,
                now_utc: datetime | None = None) -> dict:
    """AN-005 body {modelVersionId, areas, stations} (+ bandwidthM, version for kavach-api's explanation/modelRef).
    Raises UnknownDistrict (400) and NoApprovedModel (503 NO_APPROVED_MODEL)."""
    from .common.registry import require_serving

    now = now_utc or datetime.now(timezone.utc)
    if not _district_exists(conn, district_path):
        raise UnknownDistrict(district_path)
    mv = require_serving(conn, KDE_MODEL)  # newest APPROVED hotspot_kde only (FR-010 D-6)
    bw = float((mv.get("params") or {}).get("bandwidth_m") or 500)
    start, _end = shift_window_utc(shift_date, shift)
    as_of = min(now, start)
    firs = _load_firs(conn, district_path, as_of - timedelta(days=LOOKBACK_DAYS), as_of)
    stations = set(str(p) for p in firs["ps_cd"]) if len(firs) else set()
    strength = _load_strength(conn, shift, stations)
    areas, st = plan(firs, shift, as_of, bw, top_n, strength, _hotspot_lookup(conn, district_path, now))
    return {"modelVersionId": mv["model_version_id"], "version": mv["version"], "bandwidthM": bw, "areas": areas,
            "stations": st}
