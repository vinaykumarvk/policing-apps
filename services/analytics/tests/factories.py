"""In-memory frames for the unit suite (lld/FR-010-tests.md Setup: seeded numpy default_rng(0), no DB)."""
from __future__ import annotations

import math
from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from kavach_analytics.common.frames import ACCUSED_COLUMNS, FIR_COLUMNS

GUNTUR = (16.3067, 80.4365)
DISTRICT = "ap.rng_gnt.dst_2807"


def rng(seed: int = 0) -> np.random.Generator:
    return np.random.default_rng(seed)


def offset(lat: float, lon: float, north_m: float, east_m: float) -> tuple[float, float]:
    return lat + north_m / 110_574.0, lon + east_m / (111_320.0 * math.cos(math.radians(lat)))


def fir_frame(points: list[tuple[float, float]], head: str = "PRP_THF", start: datetime = datetime(2025, 1, 6, 10),
              precision: str = "OCCURRENCE", district: str = DISTRICT, ps_cd: str = "280701", step_hours: float = 3.0,
              first_id: int = 1) -> pd.DataFrame:
    rows = []
    for i, (la, lo) in enumerate(points):
        rows.append({
            "fir_id": first_id + i, "registered_at_ist": start + timedelta(hours=step_hours * i), "ps_cd": ps_cd,
            "district_path": district, "node_path": f"{district}.ps_{ps_cd}", "crime_head_cd": head,
            "top_head": head.split("_")[0], "lat": la, "lon": lo, "geo_precision": precision,
        })
    df = pd.DataFrame(rows, columns=FIR_COLUMNS)
    df["registered_at_ist"] = df["registered_at_ist"].astype("datetime64[ns]")
    return df


def planted_cluster(r: np.random.Generator, centre=GUNTUR, n: int = 30, radius_m: float = 300.0) -> list[tuple[float, float]]:
    out = []
    while len(out) < n:
        dn, de = r.uniform(-radius_m, radius_m, 2)
        if dn * dn + de * de <= radius_m * radius_m:
            out.append(offset(centre[0], centre[1], dn, de))
    return out


def uniform_points(r: np.random.Generator, n: int, centre=GUNTUR, half_km: float = 10.0) -> list[tuple[float, float]]:
    return [offset(centre[0], centre[1], r.uniform(-half_km, half_km) * 1000, r.uniform(-half_km, half_km) * 1000) for _ in range(n)]


def accused_frame(rows: list[dict]) -> pd.DataFrame:
    """rows: person_ref, at (datetime), head (leaf code) + optional age, gender, co, weapon, night, fir_id."""
    out = []
    for i, r in enumerate(rows):
        head = r.get("head", "PRP_THF")
        out.append({
            "fir_id": r.get("fir_id", 1000 + i), "registered_at_ist": r["at"], "person_ref": str(r["person_ref"]),
            "age_yrs": float(r["age"]) if r.get("age") is not None else np.nan, "gender_cd": r.get("gender", "M"),
            "co_accused_count": int(r.get("co", 0)), "weapon_flag": bool(r.get("weapon", False)),
            "night_flag": bool(r.get("night", False)), "crime_head_cd": head, "top_head": head.split("_")[0],
            "ps_cd": r.get("ps_cd", "280701"), "district_path": r.get("district", DISTRICT),
            "node_path": r.get("node", f"{DISTRICT}.ps_280701"),
        })
    df = pd.DataFrame(out, columns=ACCUSED_COLUMNS)
    df["registered_at_ist"] = df["registered_at_ist"].astype("datetime64[ns]")
    return df


def synthetic_risk_population(n_persons: int = 600, seed: int = 0) -> pd.DataFrame:
    """Repeat offenders (R) vs one-off accused (N) with the generator's feature signal, index dates 2022–2024."""
    r = rng(seed)
    rows = []
    fid = 1
    base = datetime(2022, 1, 15)
    for p in range(n_persons):
        is_r = r.random() < 0.25
        t0 = base + timedelta(days=int(r.integers(0, 1000)))
        if (is_r and r.random() < 0.9) or (not is_r and r.random() < 0.05):
            rows.append({"person_ref": f"P{p}", "at": t0 - timedelta(days=int(r.integers(400, 1000))), "fir_id": fid})
            fid += 1
        rows.append({
            "person_ref": f"P{p}", "at": t0, "fir_id": fid,
            "head": "PRP_THF" if r.random() < (0.4 if is_r else 0.05) else "BOD_HRT",
            "age": int(r.integers(18, 31)) if r.random() < (0.85 if is_r else 0.35) else int(r.integers(31, 60)),
            "co": int(r.integers(1, 4)) if r.random() < (0.75 if is_r else 0.35) else 0,
            "weapon": bool(r.random() < (0.45 if is_r else 0.12)), "night": bool(r.random() < (0.65 if is_r else 0.3)),
            "gender": "M" if r.random() < 0.8 else "F", "district": ["ap.a.dst_2801", "ap.a.dst_2802"][p % 2],
        })
        fid += 1
        if is_r:
            rows.append({"person_ref": f"P{p}", "at": t0 + timedelta(days=int(r.integers(20, 360))), "fir_id": fid})
            fid += 1
    return accused_frame(rows)
