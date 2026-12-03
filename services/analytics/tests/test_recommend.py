"""lld/FR-014-tests.md analytics part: TC-001..TC-010 (algorithm units, no database) and TC-011 (AN-005 contract through
FastAPI TestClient on a throwaway kavach database, marker `recodb`: p18-analytics-reco-* on 127.0.0.1:57810, built by
kavach_analytics.devenv — fails, never skips, when it cannot be built). Acceptance: AT-FR014-01 (ranked, deterministic),
AT-FR014-05 (Σ per station ≤ strength), AT-FR014-06 (zero strength → zero allocation), AT-FR014-09 (shift windows).
All data is synthetic."""
from __future__ import annotations

import secrets
from datetime import date, datetime, timedelta, timezone

import pandas as pd
import psycopg
import pytest
from fastapi.testclient import TestClient

from kavach_analytics import recommend as R

UTC = timezone.utc
IST = timedelta(hours=5, minutes=30)
AS_OF = datetime(2026, 12, 3, 8, 30, tzinfo=UTC)  # 2026-12-03 14:00 IST (EVENING start)


def ist(y, m, d, hh, mm=0) -> datetime:
    """aware UTC datetime of an IST wall-clock time"""
    return datetime(y, m, d, hh, mm, tzinfo=UTC) - IST


def firs(rows: list[dict]) -> pd.DataFrame:
    """rows: lat, lon, ps (default PS1), head, t (aware UTC; default AS_OF − 1 d at 15:00 IST), reg (default = t)"""
    out = []
    for n, r in enumerate(rows, start=1):
        t = r.get("t", ist(2026, 12, 2, 15))
        out.append({"fir_id": n, "ps_cd": r.get("ps", "PS1"), "crime_head_cd": r.get("head", "PRP_THF"),
                    "registered_at_utc": r.get("reg", t), "t": t, "lat": r["lat"], "lon": r["lon"]})
    return pd.DataFrame(out, columns=R.FIR_COLUMNS)


def cell_pts(i: int, j: int, n: int, **kw) -> list[dict]:
    """n points inside cell (i, j), spread a little around its centre"""
    lat, lon = R.cell_centre(i, j)
    return [{"lat": lat + (k % 3 - 1) * 0.001, "lon": lon + (k % 2) * 0.001, **kw} for k in range(n)]


STRONG = {"PS1": R.Strength(8, 2), "PS2": R.Strength(8, 2)}


# ───────────── TC-001..TC-004 ─────────────

def test_tc001_shift_windows_amb29():
    d = date(2026, 12, 3)
    assert R.shift_window_utc(d, "MORNING") == (datetime(2026, 12, 3, 0, 30, tzinfo=UTC), datetime(2026, 12, 3, 8, 30, tzinfo=UTC))
    assert R.shift_window_utc(d, "EVENING") == (datetime(2026, 12, 3, 8, 30, tzinfo=UTC), datetime(2026, 12, 3, 16, 30, tzinfo=UTC))
    assert R.shift_window_utc(d, "NIGHT") == (datetime(2026, 12, 3, 16, 30, tzinfo=UTC), datetime(2026, 12, 4, 0, 30, tzinfo=UTC))
    with pytest.raises(ValueError):
        R.shift_window_utc(d, "NOON")


def test_tc002_shift_hour_filter():
    times = {"05:59": ist(2026, 12, 3, 5, 59), "06:00": ist(2026, 12, 3, 6), "13:59": ist(2026, 12, 3, 13, 59),
             "14:00": ist(2026, 12, 3, 14), "21:59": ist(2026, 12, 3, 21, 59), "22:00": ist(2026, 12, 3, 22),
             "23:30": ist(2026, 12, 3, 23, 30)}
    got = {s: {k for k, t in times.items() if R.in_shift(t, s)} for s in R.SHIFTS}
    assert got == {"MORNING": {"06:00", "13:59"}, "EVENING": {"14:00", "21:59"}, "NIGHT": {"05:59", "22:00", "23:30"}}


def test_tc003_cell_assignment_and_ring():
    assert R.cell_of(16.30999999, 80.44) == (1630, 8044)
    assert R.cell_ring(1630, 8044) == [[80.44, 16.30], [80.45, 16.30], [80.45, 16.31], [80.44, 16.31], [80.44, 16.30]]


def test_tc004_time_decay_weight():
    assert [R.decay_weight(a) for a in (0, 14, 28)] == [1.0, 0.5, 0.25]


# ───────────── TC-005..TC-010 ─────────────

def _dense_and_sparse() -> pd.DataFrame:
    rows = cell_pts(1630, 8044, 12) + cell_pts(1630, 8046, 10) + cell_pts(1632, 8044, 9)
    for k in range(10):  # sparse cells, 1 FIR each, far apart
        lat, lon = R.cell_centre(1600 + 3 * k, 8000 + 3 * k)
        rows.append({"lat": lat, "lon": lon})
    return firs(rows)


def test_tc005_ranking_and_determinism_at_fr014_01():
    f = _dense_and_sparse()
    a1, s1 = R.plan(f, "EVENING", AS_OF, 500, 5, STRONG)
    a2, s2 = R.plan(f.sample(frac=1, random_state=7), "EVENING", AS_OF, 500, 5, STRONG)
    assert (a1, s1) == (a2, s2), "same inputs (any row order) → identical output"
    assert [a["rankNo"] for a in a1] == [1, 2, 3, 4, 5]
    risks = [a["predictedRisk"] for a in a1]
    assert risks[0] == 1.0 and risks == sorted(risks, reverse=True)
    cells = [R.cell_of(a["cellGeom"]["coordinates"][0][0][1] + 0.005, a["cellGeom"]["coordinates"][0][0][0] + 0.005) for a in a1]
    for k in range(len(a1) - 1):  # ties broken by (i, j) ascending
        if risks[k] == risks[k + 1]:
            assert cells[k] < cells[k + 1]
    assert set(cells[:3]) == {(1630, 8044), (1630, 8046), (1632, 8044)}
    for a in a1:
        assert 0.0 <= a["predictedRisk"] <= 1.0 and a["reasons"], "every area has ≥ 1 reason"


def test_tc006_station_of_a_cell_ties_to_smallest():
    f = firs(cell_pts(1630, 8044, 3, ps="PS2") + cell_pts(1630, 8044, 3, ps="PS1"))
    areas, _ = R.plan(f, "EVENING", AS_OF, 500, 10, STRONG)
    assert len(areas) == 1 and areas[0]["psCd"] == "PS1"
    f = firs(cell_pts(1630, 8044, 4, ps="PS2") + cell_pts(1630, 8044, 3, ps="PS1"))
    assert R.plan(f, "EVENING", AS_OF, 500, 10, STRONG)[0][0]["psCd"] == "PS2"


def test_tc007_dhondt_with_caps_ac_014_3():
    assert R.dhondt([1.0, 0.5, 0.25], 8, 4) == [4, 3, 1]
    assert R.dhondt([1.0, 0.5, 0.25], 20, 4) == [4, 4, 4]
    assert R.dhondt([0.0, 0.0, 0.0], 8, 4) == [0, 0, 0]
    assert R.dhondt([1.0, 0.5], 0, 4) == [0, 0]


def test_tc008_strength_bound_at_fr014_05():
    f = firs(cell_pts(1630, 8044, 9) + cell_pts(1630, 8046, 7) + cell_pts(1632, 8044, 5) + cell_pts(1634, 8048, 3))
    areas, stations = R.plan(f, "EVENING", AS_OF, 500, 10, {"PS1": R.Strength(8, 2)})
    assert len(areas) == 4 and all(a["psCd"] == "PS1" for a in areas)
    assert sum(a["beatOfficers"] for a in areas) <= 8 and sum(a["vehicles"] for a in areas) <= 2
    assert all(isinstance(a["beatOfficers"], int) and a["beatOfficers"] >= 0 and a["vehicles"] >= 0 for a in areas)
    for a in areas:
        codes = [r["code"] for r in a["reasons"]]
        assert "STATION_STRENGTH" in codes
        st = next(r for r in a["reasons"] if r["code"] == "STATION_STRENGTH")
        assert st == {"code": "STATION_STRENGTH", "psCd": "PS1", "availableOfficers": 8, "availableVehicles": 2}
    assert stations == [{"psCd": "PS1", "beatOfficers": 8, "vehicles": 2, "isSynthetic": True}]
    # a generous strength still never exceeds the per-cell caps (4 officers, 2 vehicles)
    big, _ = R.plan(f, "EVENING", AS_OF, 500, 10, {"PS1": R.Strength(50, 20)})
    assert all(a["beatOfficers"] <= R.MAX_OFFICERS_PER_CELL and a["vehicles"] <= R.MAX_VEHICLES_PER_CELL for a in big)


def test_tc009_zero_and_missing_strength_at_fr014_06():
    f = firs(cell_pts(1630, 8044, 9, ps="PS1") + cell_pts(1640, 8050, 6, ps="PS2"))
    areas, stations = R.plan(f, "EVENING", AS_OF, 500, 10, {"PS1": R.Strength(0, 0)})
    by = {a["psCd"]: a for a in areas}
    assert by["PS1"]["beatOfficers"] == 0 and by["PS1"]["vehicles"] == 0
    assert by["PS2"]["beatOfficers"] == 0 and by["PS2"]["vehicles"] == 0
    assert {"code": "NO_STRENGTH_DATA", "psCd": "PS2"} in by["PS2"]["reasons"]
    assert [s["psCd"] for s in stations] == ["PS1"]


def test_tc010_reasons_content():
    shift_t = ist(2026, 12, 2, 16)  # EVENING
    other_t = ist(2026, 12, 2, 9)  # MORNING
    rows = (cell_pts(1630, 8044, 3, head="PRP_THF", t=shift_t) + cell_pts(1630, 8044, 2, head="BOD_HRT", t=shift_t)
            + cell_pts(1630, 8044, 1, head="PRP_BUR", t=shift_t) + cell_pts(1630, 8044, 4, head="PRP_THF", t=other_t))
    areas, _ = R.plan(firs(rows), "EVENING", AS_OF, 500, 10, STRONG, hotspot_of=lambda cs: [2] * len(cs))
    assert len(areas) == 1
    reasons = areas[0]["reasons"]
    assert [r["code"] for r in reasons] == ["RECENT_FIRS", "TOP_CRIME_HEADS", "SHIFT_SHARE", "IN_HOTSPOT", "STATION_STRENGTH"]
    assert reasons[0] == {"code": "RECENT_FIRS", "count": 6, "lookbackDays": 56, "shift": "EVENING"}
    assert reasons[1]["heads"] == [{"code": "PRP_THF", "count": 3}, {"code": "BOD_HRT", "count": 2}, {"code": "PRP_BUR", "count": 1}]
    assert reasons[2] == {"code": "SHIFT_SHARE", "share": 0.6}
    assert reasons[3] == {"code": "IN_HOTSPOT", "clusterNo": 2}
    # no hotspot → no IN_HOTSPOT reason; no shift FIRs → no areas
    assert "IN_HOTSPOT" not in [r["code"] for r in R.plan(firs(rows), "EVENING", AS_OF, 500, 10, STRONG)[0][0]["reasons"]]
    assert R.plan(firs(cell_pts(1630, 8044, 4, t=other_t)), "EVENING", AS_OF, 500, 10, STRONG) == ([], [])


def test_time_decay_ranks_recent_cells_higher():
    """same FIR count, one cell recent, one 28 days old → the recent cell ranks first (weights 1.0 vs 0.25)"""
    old = ist(2026, 11, 5, 15)
    f = firs(cell_pts(1630, 8044, 5) + cell_pts(1650, 8070, 5, t=old, reg=old))
    areas, _ = R.plan(f, "EVENING", AS_OF, 500, 10, STRONG)
    assert areas[0]["cellGeom"]["coordinates"][0][0] == [80.44, 16.30]
    assert areas[1]["predictedRisk"] < 0.5


# ───────────── TC-011 AN-005 contract (FastAPI TestClient + throwaway kavach DB) ─────────────

TOKEN = secrets.token_hex(24)
AUTH = {"Authorization": f"Bearer {TOKEN}"}


@pytest.fixture(scope="module")
def reco_stack():
    from kavach_analytics import devenv

    try:
        s = devenv.provision("reco", firs=0, station_scope=True)
    except Exception as e:  # noqa: BLE001
        pytest.fail(f"DB_READY=false: throwaway kavach database could not be built ({type(e).__name__}: {e})", pytrace=False)
    try:
        yield s
    finally:
        devenv.teardown(s)


@pytest.fixture(scope="module")
def reco_client(reco_stack):
    from kavach_analytics.app import create_app
    from kavach_analytics.config import Settings

    st = Settings(database_url=reco_stack.analytics_url, truth_database_url=None, service_token=TOKEN,
                  artifact_dir=reco_stack.artifact_dir, port=8000, node_env="test")
    return TestClient(create_app(st, start_scheduler=False))


def _admin(stack):
    return psycopg.connect(stack.kavach_admin, autocommit=True)


def _model(stack, name: str, approve: bool, params: str = '{"bandwidth_m": 500}') -> str:
    with _admin(stack) as c:  # test setup in place of the FR-013 harness (T-MV-01)
        mv = c.execute("""INSERT INTO kavach.model_version (model_name, version, model_type, status, training_data_sha256, params)
                          VALUES (%s, %s, 'CLUSTERING', 'CANDIDATE', %s, %s::jsonb) RETURNING model_version_id""",
                       (name, f"p18.{secrets.token_hex(3)}", "0" * 64, params)).fetchone()[0]
        if approve:
            c.execute("UPDATE kavach.model_version SET status = 'APPROVED' WHERE model_version_id = %s", (mv,))
    return str(mv)


@pytest.mark.recodb
def test_tc011_an005_contract(reco_stack, reco_client):
    with _admin(reco_stack) as c:
        rows = c.execute("""SELECT district_path::text, ps_cd, node_path::text FROM kavach.station_scope
                             ORDER BY district_path, ps_cd""").fetchall()
    by_d: dict[str, list[tuple[str, str]]] = {}
    for d, ps, node in rows:
        by_d.setdefault(d, []).append((ps, node))
    district = next(d for d, v in by_d.items() if len(v) >= 2)
    (ps1, node1), (ps2, node2) = by_d[district][:2]
    today = datetime.now(UTC).date()
    body = {"districtPath": district, "shiftDate": today.isoformat(), "shift": "EVENING", "topN": 5,
            "actingUserId": "system:test", "scopePaths": ["ap"]}

    r = reco_client.post("/v1/recommendations/compute", json=body)
    assert (r.status_code, r.json()["error"]) == (401, "AUTHENTICATION_REQUIRED")
    r = reco_client.post("/v1/recommendations/compute", json={**body, "topN": 51}, headers=AUTH)
    assert (r.status_code, r.json()["error"]) == (400, "VALIDATION_ERROR")
    r = reco_client.post("/v1/recommendations/compute", json={**body, "districtPath": "ap.rng_none.dst_0000"}, headers=AUTH)
    assert (r.status_code, r.json()["error"]) == (400, "VALIDATION_ERROR")
    r = reco_client.post("/v1/recommendations/compute", json={**body, "actor": {"userId": "x"}}, headers=AUTH)
    assert r.status_code == 400  # extra keys forbidden
    # no APPROVED hotspot_kde (an APPROVED DBSCAN / KMEANS version does not count: only the approved KDE model serves)
    _model(reco_stack, "hotspot_dbscan", True, '{"eps_m": 400, "min_pts": 5}')
    _model(reco_stack, "hotspot_kde", False)
    r = reco_client.post("/v1/recommendations/compute", json=body, headers=AUTH)
    assert r.status_code == 503 and r.json()["error"] == "ANALYTICS_UNAVAILABLE" and r.json()["reason"] == "NO_APPROVED_MODEL"
    kde = _model(reco_stack, "hotspot_kde", True)
    # approved model, no FIRs in the lookback → 200 with no areas
    r = reco_client.post("/v1/recommendations/compute", json=body, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json() == {"modelVersionId": kde, "areas": [], "stations": []}

    # located FIRs in two stations (EVENING hours, last week) + strengths (PS1 3/1, PS2 none)
    start, _ = R.shift_window_utc(today, "EVENING")
    as_of = min(datetime.now(UTC), start)
    with _admin(reco_stack) as c:
        c.execute("INSERT INTO kavach.station_strength (ps_cd, shift, beat_officers, vehicles, is_synthetic) VALUES (%s, 'EVENING', 3, 1, true) "
                  "ON CONFLICT (ps_cd, shift) DO UPDATE SET beat_officers = 3, vehicles = 1", (ps1,))
        c.execute("DELETE FROM kavach.station_strength WHERE ps_cd = %s", (ps2,))
        fid = 70_000_000
        for k in range(12):
            for ps, node, (la, lo) in ((ps1, node1, (16.305, 80.445)), (ps2, node2, (16.405, 80.545))):
                if ps == ps2 and k >= 4:
                    continue
                fid += 1
                t = (as_of - timedelta(days=1 + k % 5)).replace(hour=11, minute=0)  # 16:30 IST
                c.execute("""INSERT INTO analytics.fir_event (fir_id, record_version, registered_at_utc, occurred_at_utc, ps_cd,
                                                              node_path, crime_head_cd, geom, geo_precision)
                             VALUES (%s, 1, %s, %s, %s, %s::ltree, 'PRP_THF', ST_SetSRID(ST_MakePoint(%s, %s), 4326), 'OCCURRENCE')""",
                          (fid, t, t, ps, node, lo + (k % 3) * 0.001, la))
    r1 = reco_client.post("/v1/recommendations/compute", json=body, headers=AUTH)
    r2 = reco_client.post("/v1/recommendations/compute", json=body, headers=AUTH)
    assert r1.status_code == 200, r1.text
    out = r1.json()
    assert out == r2.json(), "deterministic for the same inputs"
    assert out["modelVersionId"] == kde and 1 <= len(out["areas"]) <= 5
    assert [a["rankNo"] for a in out["areas"]] == list(range(1, len(out["areas"]) + 1))
    assert out["areas"][0]["predictedRisk"] == 1.0
    assert {a["psCd"] for a in out["areas"]} <= {ps1, ps2}
    assert out["stations"] == [{"psCd": ps1, "beatOfficers": 3, "vehicles": 1, "isSynthetic": True}]
    assert sum(a["beatOfficers"] for a in out["areas"] if a["psCd"] == ps1) <= 3
    for a in out["areas"]:
        assert a["cellGeom"]["type"] == "Polygon" and len(a["cellGeom"]["coordinates"][0]) == 5
        if a["psCd"] == ps2:
            assert (a["beatOfficers"], a["vehicles"]) == (0, 0)
            assert {"code": "NO_STRENGTH_DATA", "psCd": ps2} in a["reasons"]
