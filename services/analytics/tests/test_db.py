"""DB cases of lld/FR-010-tests.md: TC-026, TC-027, TC-048 (registry), TC-028 (loader parity through FR-009),
TC-032..TC-036 (serving endpoints), TC-037/TC-038 (scheduler), and the SQL invariants of the test spec.

Runs as the real logins: kavach_analytics (ANALYTICS_DATABASE_URL, DML-only) for every service call; kavach_eval
(CCTNS_TRUTH_DATABASE_URL) only for the offline loaders/train. The superuser connection is used for test SETUP only:
inserting fixture FIR events, and moving a version to APPROVED in place of the FR-013 harness (T-MV-01), which FR-010
code never does."""
from __future__ import annotations

import json
import logging
import os
import secrets
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
import psycopg
import pytest
from fastapi.testclient import TestClient

from kavach_analytics import anomaly, risk
from kavach_analytics.app import create_app
from kavach_analytics.common import frames
from kavach_analytics.common.registry import register_candidate, sha256_frame, today_ist
from kavach_analytics.common.weeks import IST, last_complete_week
from kavach_analytics.config import Settings
from kavach_analytics.scheduler import Scheduler, job_refresh_weekly_mv

from .factories import offset, synthetic_risk_population

pytestmark = pytest.mark.db
SERVICE = Path(__file__).resolve().parents[1]
REPO = SERVICE.parents[1]
TOKEN = secrets.token_hex(24)
AUTH = {"Authorization": f"Bearer {TOKEN}"}
CTX = {"actingUserId": "system:test", "scopePaths": ["ap"]}
FIXTURE_FIR_BASE = 50_000_000


def settings(stack) -> Settings:
    return Settings(database_url=stack.analytics_url, truth_database_url=None, service_token=TOKEN,
                    artifact_dir=stack.artifact_dir, port=8000, node_env="test")


def admin(stack):
    return psycopg.connect(stack.kavach_admin, autocommit=True)


def analytics_conn(stack):
    return psycopg.connect(stack.analytics_url)


def approve(stack, mv_id: str) -> None:
    with admin(stack) as c:  # test setup in place of the FR-013 harness (T-MV-01)
        c.execute("UPDATE kavach.model_version SET status = 'APPROVED' WHERE model_version_id = %s", (mv_id,))


@pytest.fixture(scope="module")
def client(stack):
    return TestClient(create_app(settings(stack), start_scheduler=False))


@pytest.fixture(scope="module")
def stations(stack):
    with admin(stack) as c:
        rows = c.execute("""SELECT ss.ps_cd, ss.node_path::text, ss.district_path::text FROM kavach.station_scope ss
                             ORDER BY ss.district_path, ss.ps_cd""").fetchall()
    by_d: dict[str, list[tuple[str, str]]] = {}
    for ps, node, dist in rows:
        by_d.setdefault(dist, []).append((ps, node))
    return by_d


_next_id = [FIXTURE_FIR_BASE]


def insert_firs(stack, rows: list[dict]) -> list[int]:
    """rows: ps_cd, node_path, at (aware datetime), head, lat, lon, precision; optional accused [{person_ref, age, ...}]"""
    ids = []
    with admin(stack) as c:
        for r in rows:
            _next_id[0] += 1
            fid = _next_id[0]
            ids.append(fid)
            c.execute(
                """INSERT INTO analytics.fir_event (fir_id, record_version, registered_at_utc, occurred_at_utc, ps_cd, node_path,
                                                   crime_head_cd, geom, geo_precision)
                   VALUES (%s, 1, %s, %s, %s, %s::ltree, %s,
                           CASE WHEN %s::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint(%s::float8, %s::float8), 4326) END, %s)""",
                (fid, r["at"], r["at"], r["ps_cd"], r["node_path"], r.get("head", "PRP_THF"), r.get("lon"), r.get("lon"), r.get("lat"),
                 r.get("precision", "OCCURRENCE")),
            )
            for a in r.get("accused", []):
                c.execute(
                    """INSERT INTO analytics.fir_accused_event (fir_id, record_version, registered_at_utc, person_ref, age_yrs, gender_cd,
                                                              co_accused_count, weapon_flag, night_flag, crime_head_cd, ps_cd, node_path)
                       VALUES (%s, 1, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::ltree)""",
                    (fid, r["at"], a["person_ref"], a.get("age", 25), a.get("gender", "M"), a.get("co", 1), a.get("weapon", True),
                     a.get("night", True), r.get("head", "PRP_THF"), r["ps_cd"], r["node_path"]),
                )
    return ids


# ───────────── registry ─────────────

def test_tc026_registration(stack):
    frame = pd.DataFrame({"a": [3, 1, 2], "b": [0.5, 0.25, 0.125]})
    art = {"model": "stub", "threshold": 0.4, "features": list(risk.FEATURES)}
    params = {"features": list(risk.FEATURES), "threshold": 0.4}
    with analytics_conn(stack) as c:
        k = c.execute("SELECT count(*) FROM kavach.model_version WHERE model_name = 'risk_lr' AND version LIKE %s",
                      (today_ist() + ".%",)).fetchone()[0]
        r1 = register_candidate(c, "risk_lr", "CLASSIFIER", params, frame, art, stack.artifact_dir)
        r2 = register_candidate(c, "risk_lr", "CLASSIFIER", params, frame.sample(frac=1, random_state=3), art, stack.artifact_dir)
        assert r1["version"] == f"{today_ist()}.{k + 1}" and r2["version"] == f"{today_ist()}.{k + 2}"
        rows = c.execute("""SELECT status, training_data_sha256, params, artifact_uri FROM kavach.model_version
                             WHERE model_version_id = ANY(%s)""", ([r1["model_version_id"], r2["model_version_id"]],)).fetchall()
    assert len(rows) == 2
    for status, sha, p, uri in rows:
        assert status == "CANDIDATE"
        assert sha == sha256_frame(frame)  # recomputed hash = stored hash; row order does not matter
        assert p["features"] == risk.FEATURES and p["threshold"] == 0.4 and "library_versions" in p
        assert uri.startswith("file://") and Path(uri[7:]).is_file()


def test_tc027_concurrent_registration(stack):
    out, errs = [], []

    def worker():
        try:
            with analytics_conn(stack) as c:
                out.append(register_candidate(c, "hotspot_kde", "CLUSTERING", {"bandwidth_m": 500}, pd.DataFrame({"x": [1]}), None,
                                              stack.artifact_dir)["version"])
        except Exception as e:  # noqa: BLE001
            errs.append(e)

    ts = [threading.Thread(target=worker) for _ in range(2)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert errs == [] and len(set(out)) == 2


def test_tc048_registry_completeness_after_train_all(stack):
    with admin(stack) as c:
        started = c.execute("SELECT now()").fetchone()[0]
    env = dict(os.environ)
    env.update({"ANALYTICS_DATABASE_URL": stack.analytics_url, "CCTNS_TRUTH_DATABASE_URL": stack.truth_url,
                "ANALYTICS_ARTIFACT_DIR": stack.artifact_dir})
    r = subprocess.run([sys.executable, "-m", "kavach_analytics.train", "--all"], cwd=SERVICE, env=env, capture_output=True,
                       text=True, timeout=1800)
    assert r.returncode == 0, r.stderr[-3000:]
    lines = [json.loads(x) for x in r.stdout.splitlines() if x.startswith("{")]
    names = ["hotspot_dbscan", "hotspot_kmeans", "hotspot_kde", "forecast_sarima", "anomaly_iforest", "anomaly_poisson",  # + AM-010-2
             "risk_lr", "risk_rf"]
    assert [x["model_name"] for x in lines] == names
    with admin(stack) as c:
        rows = c.execute("""SELECT model_name, status, training_data_sha256, params FROM kavach.model_version
                             WHERE created_at >= %s ORDER BY created_at""", (started,)).fetchall()
        # SQL invariant: FR-010 never creates non-CANDIDATE versions
        bad = c.execute("""SELECT 1 FROM kavach.model_version WHERE status <> 'CANDIDATE' AND model_type <> 'LLM_ROUTE'
                            AND created_at > %s AND NOT EXISTS (SELECT 1 FROM kavach.evaluation_run e
                            WHERE e.model_version_id = model_version.model_version_id)""", (started,)).fetchall()
    assert sorted(r[0] for r in rows) == sorted(names)
    assert all(r[1] == "CANDIDATE" and r[2] and len(r[2]) == 64 for r in rows)
    assert bad == []
    p = {r[0]: r[3] for r in rows}
    assert p["risk_rf"]["features"] == risk.FEATURES and 0.05 <= p["risk_rf"]["threshold"] <= 0.95
    assert "threshold" in p["anomaly_iforest"] and p["hotspot_dbscan"]["eps_m"] in (250, 400, 600)
    assert p["risk_lr"]["validation"]["fit_index_max"] < p["risk_lr"]["validation"]["valid_index_min"]
    assert {x["training_data_sha256"] for x in lines} == {r[2] for r in rows}


# ───────────── loader parity through FR-009 ─────────────

def test_tc028_loader_parity(stack):
    env = dict(os.environ)
    env.update({"CCTNS_SIM_DATABASE_URL": stack.cctns_api_url, "KAVACH_WORKER_DATABASE_URL": stack.worker_url,
                "DATABASE_SSL": "false", "NODE_ENV": "test"})
    r = subprocess.run(["npx", "tsx", "services/analytics/tests/helpers/fr009_ingest.ts", "2000"], cwd=REPO, env=env,
                       capture_output=True, text=True, timeout=1800)
    assert r.returncode == 0, r.stderr[-2000:]
    res = json.loads(r.stdout.strip().splitlines()[-1])
    ids = set(res["firIds"])
    assert res["stored"] >= 1900 and len(ids) == res["stored"]  # unmapped stations are dead-lettered by FR-009
    lo, hi = datetime(2015, 1, 1), datetime(2030, 1, 1)
    with analytics_conn(stack) as a, psycopg.connect(stack.truth_url) as t:
        fa = frames.load_firs_analytics(a, None, lo, hi)
        fc = frames.load_firs_cctns(t, lo, hi)
        aa = frames.load_accused_analytics(a, None, lo, hi)
        ac = frames.load_accused_cctns(t, lo, hi)
    fa = fa[fa["fir_id"].isin(ids)].reset_index(drop=True)
    fc = fc[fc["fir_id"].isin(ids)].reset_index(drop=True)
    aa = aa[aa["fir_id"].isin(ids)].reset_index(drop=True)
    ac = ac[ac["fir_id"].isin(ids)].reset_index(drop=True)
    assert len(fa) == len(ids) and len(aa) > 0
    pd.testing.assert_frame_equal(fa, fc, check_exact=True)
    pd.testing.assert_frame_equal(aa, ac, check_exact=True)
    assert set(fa["geo_precision"]) >= {"OCCURRENCE", "STATION"}


# ───────────── serving endpoints ─────────────

def _post(client, path, body):
    return client.post(path, json={**CTX, **body}, headers=AUTH)


def test_tc032_no_approved_model(stack, client, stations):
    with admin(stack) as c:
        n0 = c.execute("SELECT count(*) FROM analytics.hotspot_result").fetchone()[0]
        approved = c.execute("SELECT count(*) FROM kavach.model_version WHERE model_name = 'hotspot_kmeans' AND status = 'APPROVED'").fetchone()[0]
        assert approved == 0
        assert c.execute("SELECT count(*) FROM kavach.model_version WHERE model_name = 'hotspot_kmeans'").fetchone()[0] >= 1
    now = datetime.now(IST)
    r = _post(client, "/v1/hotspots/compute", {"areaPath": "ap", "windowFrom": (now - timedelta(days=28)).isoformat(),
                                               "windowTo": now.isoformat(), "method": "KMEANS"})
    assert r.status_code == 503 and r.json()["error"] == "ANALYTICS_UNAVAILABLE" and r.json()["reason"] == "NO_APPROVED_MODEL"
    with admin(stack) as c:
        assert c.execute("SELECT count(*) FROM analytics.hotspot_result").fetchone()[0] == n0


def _approved(stack, name: str) -> str:
    with admin(stack) as c:
        mv = c.execute("""SELECT model_version_id::text FROM kavach.model_version WHERE model_name = %s
                           ORDER BY created_at DESC LIMIT 1""", (name,)).fetchone()[0]
    approve(stack, mv)
    return mv


def test_tc033_hotspots_written_with_params(stack, client, stations):
    mv = _approved(stack, "hotspot_dbscan")
    dist = sorted(stations)[0]
    ps, node = stations[dist][0]
    centre = (16.30, 80.44)
    now = datetime.now(IST)
    rows = []
    for i in range(12):
        la, lo = offset(centre[0], centre[1], (i % 4) * 40.0, (i // 4) * 40.0)
        rows.append({"ps_cd": ps, "node_path": node, "at": now - timedelta(days=2, hours=i), "lat": la, "lon": lo})
    rows.append({"ps_cd": ps, "node_path": node, "at": now - timedelta(days=3), "lat": centre[0], "lon": centre[1], "precision": "STATION"})
    insert_firs(stack, rows)
    r = _post(client, "/v1/hotspots/compute", {"areaPath": dist, "windowFrom": (now - timedelta(days=28)).isoformat(),
                                               "windowTo": now.isoformat(), "method": "DBSCAN", "params": {"eps_m": 600, "min_pts": 5}})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["modelVersionId"] == mv and len(body["resultIds"]) == 1
    with admin(stack) as c:
        res = c.execute("""SELECT model_version_id::text, area_path::text, params, fir_count, method, ST_IsValid(geom)
                            FROM analytics.hotspot_result WHERE result_id = ANY(%s::uuid[])""", (body["resultIds"],)).fetchall()
    (mvid, area, params, count, method, valid), = res
    assert mvid == mv and area == dist and method == "DBSCAN" and valid
    assert params["eps_m"] == 600 and params["min_pts"] == 5
    assert count == 12  # the STATION-precision FIR at the cluster centre is not counted


def test_tc034_trends_and_forecasts(stack, client, stations):
    mv = _approved(stack, "forecast_sarima")
    d1, d2 = sorted(stations)[1], sorted(stations)[2]
    last = last_complete_week()
    rng = np.random.default_rng(0)
    rows = []
    for d in (d1, d2):
        ps, node = stations[d][0]
        for w in range(160):
            wk = datetime.combine(last - timedelta(weeks=w), datetime.min.time()).replace(tzinfo=IST) + timedelta(hours=12)
            for head in ("PRP_THF", "BOD_HRT"):
                for _ in range(int(rng.poisson(3))):
                    rows.append({"ps_cd": ps, "node_path": node, "at": wk, "head": head, "lat": 16.3, "lon": 80.4})
    insert_firs(stack, rows)

    def counts():
        with admin(stack) as c:
            f = c.execute("""SELECT district_path::text, crime_head_cd, count(*) FROM analytics.forecast_result WHERE model_version_id = %s
                              AND district_path = ANY(%s::ltree[]) GROUP BY 1, 2""", (mv, [d1, d2])).fetchall()
            t = c.execute("""SELECT node_path::text, count(*), count(trend) FROM analytics.trend_component WHERE model_version_id = %s
                              AND node_path = ANY(%s::ltree[]) GROUP BY 1""", (mv, [d1, d2, "ap"])).fetchall()
        return f, t

    r = _post(client, "/v1/trends/compute", {})
    assert r.status_code == 200, r.text
    assert r.json()["modelVersionId"] == mv and r.json()["series"] == len(stations) * 6
    f1, t1 = counts()
    assert len(f1) == 12 and all(n == 4 for _, _, n in f1)
    nweeks = len(pd.date_range(pd.Timestamp("2022-01-03"), pd.Timestamp(last), freq="7D"))
    assert {n for n, _, _ in t1} == {d1, d2, "ap"} and all(cnt == 6 * nweeks and tr == 6 * nweeks for _, cnt, tr in t1)
    r2 = _post(client, "/v1/trends/compute", {})
    assert r2.status_code == 200
    f2, t2 = counts()
    assert sorted(f1) == sorted(f2) and sorted(t1) == sorted(t2)  # re-run replaces, no duplicates
    with admin(stack) as c:
        ordered = c.execute("""SELECT count(*) FROM analytics.forecast_result
                                WHERE NOT (lower_80 <= predicted AND predicted <= upper_80 AND lower_80 >= 0)""").fetchone()[0]
        prp = c.execute("""SELECT predicted FROM analytics.forecast_result WHERE model_version_id = %s AND district_path = %s::ltree
                            AND crime_head_cd = 'PRP' ORDER BY week_start""", (mv, d1)).fetchall()
    assert ordered == 0 and all(1.0 <= float(p[0]) <= 6.0 for p in prp)


def test_tc035_anomaly_rows(stack, client, stations):
    lam = np.random.default_rng(0).poisson(0.2, (4000, 13)).astype(float)
    X = anomaly.features(lam[:, 12], lam[:, :12].mean(axis=1))
    model = anomaly.fit_iforest(X)
    spike = anomaly.features(np.array([10.0]), np.array([0.0]))
    thr = float(anomaly.scores(model, spike)[0]) - 1e-9
    with analytics_conn(stack) as c:
        reg = register_candidate(c, "anomaly_iforest", "ANOMALY", {"threshold": thr}, pd.DataFrame({"x": [1]}),
                                 {"model": model, "threshold": thr, "features": anomaly.FEATURES}, stack.artifact_dir)
    approve(stack, reg["model_version_id"])
    wk = last_complete_week()
    d = sorted(stations)[3]
    ps, node = stations[d][0]
    at = datetime.combine(wk, datetime.min.time()).replace(tzinfo=IST) + timedelta(days=2)
    insert_firs(stack, [{"ps_cd": ps, "node_path": node, "at": at + timedelta(minutes=i), "head": "CAW_CRU", "lat": 16.1, "lon": 80.1}
                        for i in range(10)])
    r = _post(client, "/v1/anomalies/compute", {"weekStart": wk.isoformat()})
    assert r.status_code == 200, r.text
    with admin(stack) as c:
        n_st = c.execute("SELECT count(*) FROM kavach.station_scope").fetchone()[0]
        rows = c.execute("""SELECT count(*), count(*) FILTER (WHERE is_anomaly),
                                   bool_or(is_anomaly AND ps_cd = %s AND crime_head_cd = 'CAW')
                              FROM analytics.anomaly_result WHERE model_version_id = %s AND week_start = %s""",
                         (ps, reg["model_version_id"], wk)).fetchone()
    assert rows[0] == n_st * 6 and r.json()["flagged"] == rows[1] and rows[2] is True
    r2 = _post(client, "/v1/anomalies/compute", {"weekStart": wk.isoformat()})
    assert r2.status_code == 200 and r2.json()["flagged"] == rows[1]


def test_tc036_risk_population_and_upsert_keeps_output_link(stack, client, stations):
    units = risk.training_units(synthetic_risk_population(600, 0), datetime(2022, 1, 1), datetime(2025, 1, 1))
    tr = risk.train("risk_lr", units)
    art = {"model": tr.model, "threshold": tr.threshold, "features": list(risk.FEATURES), "mean_z": tr.mean_z.tolist()}
    with analytics_conn(stack) as c:
        reg = register_candidate(c, "risk_lr", "CLASSIFIER", {"features": list(risk.FEATURES), "threshold": tr.threshold},
                                 units.X, art, stack.artifact_dir)
    approve(stack, reg["model_version_id"])
    d = sorted(stations)[4]
    ps, node = stations[d][0]
    now = datetime.now(IST)
    insert_firs(stack, [
        {"ps_cd": ps, "node_path": node, "at": now - timedelta(days=10), "lat": 16.2, "lon": 80.2,
         "accused": [{"person_ref": "p15-test-recent"}]},
        {"ps_cd": ps, "node_path": node, "at": now - timedelta(days=12), "lat": 16.2, "lon": 80.2,
         "accused": [{"person_ref": "p15-test-unlinked", "weapon": False, "night": False, "co": 0, "age": 45}]},
        {"ps_cd": ps, "node_path": node, "at": now - timedelta(days=120), "lat": 16.2, "lon": 80.2,
         "accused": [{"person_ref": "p15-test-old"}]},
    ])
    r = _post(client, "/v1/risk/score", {"nodePath": d})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["modelVersionId"] == reg["model_version_id"] and body["threshold"] == tr.threshold
    assert [s["personRef"] for s in body["scores"]] == ["p15-test-recent", "p15-test-unlinked"]
    s0, s_unl = body["scores"][0], body["scores"][1]
    assert s0["nodePath"] == node and abs(s0["contributions"]["baseline"] + sum(s0["contributions"]["features"].values()) - s0["score"]) < 1e-5
    with admin(stack) as c:
        out_id = c.execute(
            """INSERT INTO ai_output (app, output_type, subject_ref, node_path, payload, explanation, sources, model_ref, requested_by)
               VALUES ('kavach', 'RISK_FLAG', %s, %s::ltree, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'risk_lr@t', 'system:risk-scoring')
               RETURNING output_id::text""", (f"risk_score:{reg['model_version_id']}:p15-test-recent", node)).fetchone()[0]
        c.execute("UPDATE analytics.risk_score SET output_id = %s, score = 0.12345 WHERE model_version_id = %s AND person_ref = %s",
                  (out_id, reg["model_version_id"], "p15-test-recent"))
        c.execute("UPDATE analytics.risk_score SET score = 0.54321 WHERE model_version_id = %s AND person_ref = %s",
                  (reg["model_version_id"], "p15-test-unlinked"))
    r2 = _post(client, "/v1/risk/score", {"nodePath": d})
    assert r2.status_code == 200

    def stored(person):
        with admin(stack) as c:
            return c.execute("SELECT score::float8, output_id::text FROM analytics.risk_score WHERE model_version_id = %s AND person_ref = %s",
                             (reg["model_version_id"], person)).fetchone()

    # AM-010-1 (amended TC-036): the linked row is frozen — score AND output_id unchanged; the response reports it
    assert stored("p15-test-recent") == (0.12345, out_id)
    assert {s["personRef"]: s["score"] for s in r2.json()["scores"]}["p15-test-recent"] == pytest.approx(0.12345)
    # an unlinked row is re-scored
    assert stored("p15-test-unlinked") == (pytest.approx(s_unl["score"]), None) and s_unl["score"] != 0.54321
    # CAV-B09: the unsigned output keeps the score out of the usable view
    with admin(stack) as c:
        assert c.execute("SELECT count(*) FROM analytics.v_risk_score_usable WHERE person_ref = 'p15-test-recent'").fetchone()[0] == 0
    # a SIGNED (CONCUR) score never changes on re-score
    with admin(stack) as c:
        c.execute("""INSERT INTO ai_signoff (output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation,
                                             signer_node_path, decision, basis)
                     VALUES (%s, 'sp_p15', 'SP', 4, 'Superintendent of Police', %s::ltree, 'CONCUR',
                             'Checked against last week''s theft FIRs; allocation is proportionate.')""", (out_id, d))
        assert c.execute("SELECT count(*) FROM analytics.v_risk_score_usable WHERE person_ref = 'p15-test-recent'").fetchone()[0] == 1
    for _ in range(2):
        assert _post(client, "/v1/risk/score", {"nodePath": d}).status_code == 200
    assert stored("p15-test-recent") == (0.12345, out_id)
    with admin(stack) as c:
        assert float(c.execute("SELECT score FROM analytics.v_risk_score_usable WHERE person_ref = 'p15-test-recent'").fetchone()[0]) == 0.12345


def test_analytics_login_cannot_link_outputs_or_change_status(stack):
    with analytics_conn(stack) as c:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            c.execute("UPDATE analytics.risk_score SET output_id = NULL")
    with analytics_conn(stack) as c:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            c.execute("CREATE TABLE analytics.p15_probe (x int)")
    with psycopg.connect(stack.truth_url) as t:
        with pytest.raises(psycopg.errors.Error):
            t.execute("INSERT INTO cctns_truth.repeat_offender (run_id, person_id) VALUES (gen_random_uuid(), 1)")


# ───────────── scheduler ─────────────

def test_tc037_scheduler_lock(stack, caplog):
    def slow(conn, s, now):
        time.sleep(2.0)
        return {}

    a = Scheduler(settings(stack), runners={"daily-trends": slow})
    b = Scheduler(settings(stack), runners={"daily-trends": slow})
    res = {}
    with caplog.at_level(logging.INFO, logger="kavach_analytics.scheduler"):
        ta = threading.Thread(target=lambda: res.__setitem__("a", a.run_job("daily-trends")))
        ta.start()
        time.sleep(0.5)
        res["b"] = b.run_job("daily-trends")
        ta.join()
    assert sorted(res.values()) == ["RAN", "SKIPPED"]
    assert any(getattr(rec, "job", None) == "daily-trends" and "skipped" in rec.getMessage() for rec in caplog.records)
    assert a.run_job("daily-trends") == "RAN"  # the lock is released after the run


def test_daily_hotspots_precompute_is_idempotent_per_day(stack):
    from kavach_analytics.scheduler import job_daily_hotspots

    now = datetime.now(IST).replace(hour=2, minute=0, second=0, microsecond=0)
    with analytics_conn(stack) as c:
        first = job_daily_hotspots(c, settings(stack), now)
    with admin(stack) as c:
        n1 = c.execute("SELECT count(*) FROM analytics.hotspot_result").fetchone()[0]
    with analytics_conn(stack) as c:
        second = job_daily_hotspots(c, settings(stack), now + timedelta(minutes=5))
    with admin(stack) as c:
        n2 = c.execute("SELECT count(*) FROM analytics.hotspot_result").fetchone()[0]
    assert first["rows_written"] >= 1 and second["rows_written"] == 0 and n1 == n2


def test_scheduler_due_rules():
    s = Scheduler(Settings(None, None, None, "/x", 8000, "test"), runners={"daily-trends": lambda *a: {}, "refresh-weekly-mv": lambda *a: {}})
    t0 = datetime(2026, 12, 3, 0, 30, tzinfo=IST)
    assert s.due(t0) == ["refresh-weekly-mv"]
    t1 = datetime(2026, 12, 3, 1, 5, tzinfo=IST)
    s.last_run["refresh-weekly-mv"] = t0
    assert s.due(t1) == ["refresh-weekly-mv", "daily-trends"]
    s.last_run["daily-trends"] = t1
    s.last_run["refresh-weekly-mv"] = t1
    assert s.due(t1 + timedelta(minutes=10)) == []


def test_tc038_mv_refresh_job(stack):
    with admin(stack) as c:
        populated = c.execute("SELECT ispopulated FROM pg_matviews WHERE schemaname='analytics' AND matviewname='mv_weekly_counts'").fetchone()[0]
    assert populated is False
    s = Scheduler(settings(stack), runners={"refresh-weekly-mv": job_refresh_weekly_mv})
    with analytics_conn(stack) as c:
        assert job_refresh_weekly_mv(c, settings(stack), datetime.now(IST)) == {"mode": "REFRESH"}
    assert s.run_job("refresh-weekly-mv") == "RAN"
    with analytics_conn(stack) as c:
        assert job_refresh_weekly_mv(c, settings(stack), datetime.now(IST)) == {"mode": "CONCURRENTLY"}
    with admin(stack) as c:
        mv_n, mv_sum = c.execute("SELECT count(*), sum(fir_count) FROM analytics.mv_weekly_counts").fetchone()
        agg_n, agg_sum = c.execute("""SELECT count(*), sum(n) FROM (SELECT date_bin('7 days', registered_at_utc, TIMESTAMPTZ '2000-01-03 00:00:00+00'), subpath(node_path, 0, LEAST(3, nlevel(node_path))),
                                             crime_head_cd, count(*) AS n FROM analytics.fir_current GROUP BY 1, 2, 3) x""").fetchone()
    assert (mv_n, mv_sum) == (agg_n, agg_sum) and mv_n > 0


# ───────────── SQL invariants (test spec) ─────────────

def test_sql_invariants(stack):
    q = [
        "SELECT result_id FROM analytics.hotspot_result WHERE params = '{}'::jsonb",
        "SELECT 1 FROM analytics.forecast_result WHERE NOT (lower_80 <= predicted AND predicted <= upper_80 AND lower_80 >= 0)",
        "SELECT 1 FROM analytics.forecast_result WHERE crime_head_cd NOT IN ('BOD','PRP','CAW','ECO','RTA','OTH')",
        "SELECT 1 FROM analytics.anomaly_result  WHERE crime_head_cd NOT IN ('BOD','PRP','CAW','ECO','RTA','OTH')",
        """SELECT 1 FROM analytics.risk_score r JOIN ai_output o ON o.output_id = r.output_id
            WHERE o.output_type <> 'RISK_FLAG' OR o.subject_ref <> 'risk_score:' || r.model_version_id || ':' || r.person_ref""",
    ]
    with admin(stack) as c:
        for sql in q:
            assert c.execute(sql).fetchall() == [], sql
        assert c.execute("SELECT count(*) FROM analytics.hotspot_result").fetchone()[0] > 0
