"""FIR / accused frame contracts and the two loader families (LLD FR-010 §4, D-4).

- *_analytics loaders read the analytics store written by FR-009 (serving endpoints, scheduler; analytics login);
- *_cctns loaders read cctns_sim through the kavach_eval role (offline train.py / evaluate.py only).
Both produce identical frames for the same data (TC-028): naive IST datetime64, sorted by fir_id (and person_ref).

Deviation recorded for the reviewer: ACCUSED_COLUMNS carries `node_path` in addition to the LLD list, because the
serving population of AN-004 is filtered by `node_path <@ nodePath` and risk_score stores it.
"""
from __future__ import annotations

import json
import math
from datetime import datetime
from functools import lru_cache
from pathlib import Path

import numpy as np
import pandas as pd

from .heads import top_head
from .weeks import IST

FIR_COLUMNS = ["fir_id", "registered_at_ist", "ps_cd", "district_path", "node_path", "crime_head_cd", "top_head",
               "lat", "lon", "geo_precision"]
ACCUSED_COLUMNS = ["fir_id", "registered_at_ist", "person_ref", "age_yrs", "gender_cd", "co_accused_count",
                   "weapon_flag", "night_flag", "crime_head_cd", "top_head", "ps_cd", "district_path", "node_path"]

# AP bounding box of FR-009 §5.2 (values outside are treated as absent)
AP_LAT = (12.5, 19.5)
AP_LON = (76.5, 85.0)
NIGHT_HOURS = (22, 23, 0, 1, 2, 3, 4, 5)

_PKG_DATA = Path(__file__).resolve().parent.parent / "data" / "ap-hierarchy.json"
# repository copy (source checkout only): in the image the package sits at /app/kavach_analytics, which has fewer than
# five ancestors — so this must not index parents[4] unguarded at import time (it crashed the container on Cloud Run)
_PARENTS = Path(__file__).resolve().parents
_REPO_DATA = (_PARENTS[4] / "apps" / "cctns-simulator" / "data" / "ap-hierarchy.json") if len(_PARENTS) > 4 else None


def hierarchy_file() -> Path:
    """kavach_analytics/data/ap-hierarchy.json in the image (copied at build), else the repository copy."""
    for p in (_PKG_DATA, _REPO_DATA):
        if p is not None and p.is_file():
            return p
    raise FileNotFoundError("ap-hierarchy.json not found (kavach_analytics/data/ or apps/cctns-simulator/data/)")


@lru_cache(maxsize=1)
def station_paths() -> dict[str, tuple[str, str]]:
    """ps_cd → (node_path, district_path); district = nearest ancestor with level DISTRICT (walk parent_code), the
    rule of apps/kavach-api/scripts/load-station-scope.ts (FR-009 §6.2)."""
    doc = json.loads(hierarchy_file().read_text(encoding="utf-8"))
    nodes = doc["nodes"]
    by_code = {n["code"]: n for n in nodes}
    out: dict[str, tuple[str, str]] = {}
    for n in nodes:
        if n.get("level") != "POLICE_STATION" or not n.get("cctns_ps_cd"):
            continue
        p = by_code.get(n.get("parent_code"))
        seen: set[str] = set()
        while p is not None and p.get("level") != "DISTRICT" and p["code"] not in seen:
            seen.add(p["code"])
            p = by_code.get(p.get("parent_code"))
        if p is None or p.get("level") != "DISTRICT":
            continue
        out[n["cctns_ps_cd"]] = (n["path"], p["path"])
    return out


@lru_cache(maxsize=1)
def station_coords() -> list[tuple[float, float, str]]:
    """(lat, lon, district_path) of every mapped station with coordinates (planted-hotspot → district assignment)."""
    doc = json.loads(hierarchy_file().read_text(encoding="utf-8"))
    paths = station_paths()
    out = []
    for n in doc["nodes"]:
        ps = n.get("cctns_ps_cd")
        if n.get("level") == "POLICE_STATION" and ps in paths and n.get("latitude") is not None and n.get("longitude") is not None:
            out.append((float(n["latitude"]), float(n["longitude"]), paths[ps][1]))
    return out


def district_code(district_path: str) -> str:
    """'ap.cpt_vjwd.dst_2813' → '2813' (series key part, §7.2)."""
    last = district_path.rsplit(".", 1)[-1]
    return last[4:] if last.startswith("dst_") else last


def _aware(ts) -> datetime:
    t = pd.Timestamp(ts)
    if t.tzinfo is None:
        t = t.tz_localize(IST)
    return t.to_pydatetime()


def _naive_ist(ts) -> datetime:
    t = pd.Timestamp(ts)
    if t.tzinfo is not None:
        t = t.tz_convert(IST).tz_localize(None)
    return t.to_pydatetime()


def _finish_firs(df: pd.DataFrame) -> pd.DataFrame:
    if len(df) == 0:
        return pd.DataFrame({c: pd.Series(dtype=t) for c, t in _FIR_DTYPES.items()})[FIR_COLUMNS]
    df = df.copy()
    df["top_head"] = df["crime_head_cd"].map(top_head)
    df["registered_at_ist"] = pd.to_datetime(df["registered_at_ist"]).astype("datetime64[ns]")
    for c, t in _FIR_DTYPES.items():
        if c != "registered_at_ist":
            df[c] = df[c].astype(t)
    return df[FIR_COLUMNS].sort_values("fir_id", kind="mergesort").reset_index(drop=True)


def _finish_accused(df: pd.DataFrame) -> pd.DataFrame:
    if len(df) == 0:
        return pd.DataFrame({c: pd.Series(dtype=t) for c, t in _ACC_DTYPES.items()})[ACCUSED_COLUMNS]
    df = df.copy()
    df["top_head"] = df["crime_head_cd"].map(top_head)
    df["registered_at_ist"] = pd.to_datetime(df["registered_at_ist"]).astype("datetime64[ns]")
    for c, t in _ACC_DTYPES.items():
        if c != "registered_at_ist":
            df[c] = df[c].astype(t)
    return df[ACCUSED_COLUMNS].sort_values(["fir_id", "person_ref"], kind="mergesort").reset_index(drop=True)


_FIR_DTYPES = {"fir_id": "int64", "registered_at_ist": "datetime64[ns]", "ps_cd": "object", "district_path": "object",
               "node_path": "object", "crime_head_cd": "object", "top_head": "object", "lat": "float64",
               "lon": "float64", "geo_precision": "object"}
_ACC_DTYPES = {"fir_id": "int64", "registered_at_ist": "datetime64[ns]", "person_ref": "object", "age_yrs": "float64",
               "gender_cd": "object", "co_accused_count": "int64", "weapon_flag": "bool", "night_flag": "bool",
               "crime_head_cd": "object", "top_head": "object", "ps_cd": "object", "district_path": "object",
               "node_path": "object"}


def _fetch(conn, sql: str, params) -> pd.DataFrame:
    with conn.cursor() as cur:
        cur.execute(sql, params)
        cols = [d.name for d in cur.description]
        return pd.DataFrame(cur.fetchall(), columns=cols)


# ───────────── analytics store (serving) ─────────────

def load_firs_analytics(conn, area_path: str | None, start, end) -> pd.DataFrame:
    sql = """
      SELECT fc.fir_id, (fc.registered_at_utc AT TIME ZONE 'Asia/Kolkata') AS registered_at_ist, fc.ps_cd,
             ss.district_path::text AS district_path, fc.node_path::text AS node_path, fc.crime_head_cd,
             ST_Y(fc.geom) AS lat, ST_X(fc.geom) AS lon, fc.geo_precision
        FROM analytics.fir_current fc
        JOIN kavach.station_scope ss ON ss.ps_cd = fc.ps_cd
       WHERE fc.registered_at_utc >= %(start)s AND fc.registered_at_utc < %(end)s
         AND (%(area)s::ltree IS NULL OR fc.node_path <@ %(area)s::ltree)
       ORDER BY fc.fir_id"""
    df = _fetch(conn, sql, {"start": _aware(start), "end": _aware(end), "area": area_path})
    for c in ("lat", "lon"):
        if c in df:
            df[c] = pd.to_numeric(df[c], errors="coerce")
    return _finish_firs(df)


def load_accused_analytics(conn, area_path: str | None, start, end) -> pd.DataFrame:
    sql = """
      SELECT a.fir_id, (a.registered_at_utc AT TIME ZONE 'Asia/Kolkata') AS registered_at_ist, a.person_ref,
             a.age_yrs, a.gender_cd, a.co_accused_count, a.weapon_flag, a.night_flag, a.crime_head_cd, a.ps_cd,
             ss.district_path::text AS district_path, a.node_path::text AS node_path
        FROM analytics.fir_accused_current a
        JOIN kavach.station_scope ss ON ss.ps_cd = a.ps_cd
       WHERE a.registered_at_utc >= %(start)s AND a.registered_at_utc < %(end)s
         AND (%(area)s::ltree IS NULL OR a.node_path <@ %(area)s::ltree)
       ORDER BY a.fir_id, a.person_ref"""
    df = _fetch(conn, sql, {"start": _aware(start), "end": _aware(end), "area": area_path})
    if len(df):
        df["age_yrs"] = pd.to_numeric(df["age_yrs"], errors="coerce").astype("float64")
    return _finish_accused(df)


# ───────────── CCTNS source through kavach_eval (offline) ─────────────

def _serial_filter(exclude_serial_from: int | None) -> str:
    # holdout-profile prior FIRs are dated inside the train period with registration serials >= 90001
    # (apps/cctns-simulator/GENERATOR_CARD.md "Known unrealism"); train.py excludes them when a holdout run is loaded
    if exclude_serial_from is None:
        return ""
    return (" AND (CASE WHEN split_part(f.fir_reg_num, '/', 3) ~ '^[0-9]{1,9}$'"
            " THEN split_part(f.fir_reg_num, '/', 3)::int ELSE 0 END) < %(serial_from)s")


def _in_box(lat: pd.Series, lon: pd.Series) -> pd.Series:
    return lat.between(*AP_LAT) & lon.between(*AP_LON) & lat.notna() & lon.notna()


def load_firs_cctns(conn, start, end, exclude_serial_from: int | None = None) -> pd.DataFrame:
    sql = f"""
      SELECT f.fir_id, f.fir_reg_dt AS registered_at_ist, f.ps_cd, cd.crime_head_cd, f.occ_geo_prec_cd,
             f.occ_lat::float8 AS occ_lat, f.occ_long::float8 AS occ_long,
             ps.ps_lat::float8 AS ps_lat, ps.ps_long::float8 AS ps_long
        FROM cctns.t_fir_registration f
        JOIN cctns.t_crime_details cd ON cd.fir_id = f.fir_id
        JOIN cctns.m_police_station ps ON ps.ps_cd = f.ps_cd
       WHERE f.fir_reg_dt >= %(start)s AND f.fir_reg_dt < %(end)s{_serial_filter(exclude_serial_from)}
       ORDER BY f.fir_id"""
    df = _fetch(conn, sql, {"start": _naive_ist(start), "end": _naive_ist(end), "serial_from": exclude_serial_from})
    if len(df) == 0:
        return _finish_firs(pd.DataFrame(columns=FIR_COLUMNS))
    paths = station_paths()
    df = df[df["ps_cd"].isin(paths.keys())].copy()  # FR-009 dead-letters unmapped stations (STATION_NOT_MAPPED)
    df["node_path"] = df["ps_cd"].map(lambda p: paths[p][0])
    df["district_path"] = df["ps_cd"].map(lambda p: paths[p][1])
    for c in ("occ_lat", "occ_long", "ps_lat", "ps_long"):
        df[c] = pd.to_numeric(df[c], errors="coerce")
    occ = (df["occ_geo_prec_cd"] == "O") & _in_box(df["occ_lat"], df["occ_long"])
    sta = ~occ & _in_box(df["ps_lat"], df["ps_long"])
    df["lat"] = np.where(occ, df["occ_lat"], np.where(sta, df["ps_lat"], np.nan))
    df["lon"] = np.where(occ, df["occ_long"], np.where(sta, df["ps_long"], np.nan))
    df["geo_precision"] = np.where(occ, "OCCURRENCE", np.where(sta, "STATION", "NONE"))
    return _finish_firs(df)


def load_accused_cctns(conn, start, end, exclude_serial_from: int | None = None) -> pd.DataFrame:
    sql = f"""
      WITH acc AS (SELECT fir_id, person_id FROM cctns.t_fir_person WHERE role_cd = 'ACC'),
           n AS (SELECT fir_id, count(*)::int AS c FROM acc GROUP BY fir_id)
      SELECT f.fir_id, f.fir_reg_dt AS registered_at_ist, acc.person_id::text AS person_ref, p.age_yrs, p.gender_cd,
             n.c - 1 AS co_accused_count, coalesce(btrim(cd.weapon_used), '') <> '' AS weapon_flag,
             extract(hour FROM coalesce(f.occ_from_dt, f.fir_reg_dt))::int AS occ_hour, cd.crime_head_cd, f.ps_cd
        FROM acc
        JOIN n ON n.fir_id = acc.fir_id
        JOIN cctns.t_fir_registration f ON f.fir_id = acc.fir_id
        JOIN cctns.t_crime_details cd ON cd.fir_id = acc.fir_id
        JOIN cctns.t_person p ON p.person_id = acc.person_id
       WHERE f.fir_reg_dt >= %(start)s AND f.fir_reg_dt < %(end)s{_serial_filter(exclude_serial_from)}
       ORDER BY f.fir_id, acc.person_id::text"""
    df = _fetch(conn, sql, {"start": _naive_ist(start), "end": _naive_ist(end), "serial_from": exclude_serial_from})
    if len(df) == 0:
        return _finish_accused(pd.DataFrame(columns=ACCUSED_COLUMNS))
    paths = station_paths()
    df = df[df["ps_cd"].isin(paths.keys())].copy()
    df["node_path"] = df["ps_cd"].map(lambda p: paths[p][0])
    df["district_path"] = df["ps_cd"].map(lambda p: paths[p][1])
    df["night_flag"] = df["occ_hour"].isin(NIGHT_HOURS)
    df["age_yrs"] = pd.to_numeric(df["age_yrs"], errors="coerce").astype("float64")
    df["gender_cd"] = df["gender_cd"].where(df["gender_cd"].isin(["M", "F", "T"]), "U")
    return _finish_accused(df.drop(columns=["occ_hour"]))


def frame_window(frame: pd.DataFrame, start, end, col: str = "registered_at_ist") -> pd.DataFrame:
    s, e = pd.Timestamp(_naive_ist(start)), pd.Timestamp(_naive_ist(end))
    return frame[(frame[col] >= s) & (frame[col] < e)]


def is_finite(x) -> bool:
    return x is not None and not (isinstance(x, float) and math.isnan(x))
