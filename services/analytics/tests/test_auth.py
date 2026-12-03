"""TC-030 + TS-AN-AUTH-01 (analytics part): every analytics* operation without / with a wrong ANALYTICS_SERVICE_TOKEN
→ 401 AUTHENTICATION_REQUIRED (before any body parsing or DB access); /health public; the right token reaches the
route. TC-031 validation (400 VALIDATION_ERROR) and the SR-SERVICE-SCOPE consistency check live here too."""
from __future__ import annotations

import secrets

import pytest
from fastapi.testclient import TestClient

from kavach_analytics import app as app_module
from kavach_analytics.config import Settings

TOKEN = secrets.token_hex(24)  # per-run test secret (48 chars)
ROUTES = ["/v1/hotspots/compute", "/v1/trends/compute", "/v1/anomalies/compute", "/v1/risk/score", "/v1/recommendations/compute"]
CTX = {"actingUserId": "u-test", "scopePaths": ["ap"]}
VALID = {
    "/v1/hotspots/compute": {"areaPath": "ap.rng_gnt", "windowFrom": "2025-01-01T00:00:00Z", "windowTo": "2025-02-01T00:00:00Z",
                             "method": "DBSCAN", **CTX},
    "/v1/trends/compute": {**CTX},
    "/v1/anomalies/compute": {**CTX},
    "/v1/risk/score": {"nodePath": "ap", **CTX},
    # FR-014 (P18): AN-005 (TS-AN-AUTH-01 FR-014 part)
    "/v1/recommendations/compute": {"districtPath": "ap.rng_gnt.dst_2807", "shiftDate": "2026-12-03", "shift": "EVENING", **CTX},
}


@pytest.fixture()
def client(monkeypatch):
    calls = []

    def fake_connect(*_a, **_k):
        raise AssertionError("database must not be opened in these tests")

    for name in ("run_compute",):
        monkeypatch.setattr(app_module.hotspots, name, lambda *a, **k: calls.append("AN-001") or
                            {"modelVersionId": "m", "resultIds": [], "computedAt": "t", "rows": 0})
        monkeypatch.setattr(app_module.trends, name, lambda *a, **k: calls.append("AN-002") or
                            {"modelVersionId": "m", "series": 0, "computedAt": "t"})
        monkeypatch.setattr(app_module.anomaly, name, lambda *a, **k: calls.append("AN-003") or
                            {"modelVersionId": "m", "flagged": 0})
    monkeypatch.setattr(app_module.risk, "run_score", lambda *a, **k: calls.append("AN-004") or
                        {"modelVersionId": "m", "modelName": "risk_rf", "version": "v", "threshold": 0.5, "scores": []})
    monkeypatch.setattr(app_module.recommend, "run_compute", lambda *a, **k: calls.append("AN-005") or
                        {"modelVersionId": "m", "version": "v", "bandwidthM": 500.0, "areas": [], "stations": []})

    class _Conn:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(app_module, "connect", lambda *a, **k: _Conn())
    s = Settings(database_url="postgresql://unused@127.0.0.1:1/x", truth_database_url=None, service_token=TOKEN,
                 artifact_dir="/nonexistent", port=8000, node_env="test")
    c = TestClient(app_module.create_app(s, start_scheduler=False))
    c.calls = calls
    return c


def _err(r, status, code):
    assert r.status_code == status, r.text
    body = r.json()
    assert body["error"] == code and body["statusCode"] == status and isinstance(body["message"], str)


@pytest.mark.parametrize("route", ROUTES)
def test_tc030_no_token_wrong_token_right_token(client, route):
    _err(client.post(route, json=VALID[route]), 401, "AUTHENTICATION_REQUIRED")
    _err(client.post(route, json=VALID[route], headers={"Authorization": "Bearer " + TOKEN[:-1] + "x"}), 401, "AUTHENTICATION_REQUIRED")
    _err(client.post(route, json=VALID[route], headers={"Authorization": TOKEN}), 401, "AUTHENTICATION_REQUIRED")
    r = client.post(route, json=VALID[route], headers={"Authorization": f"Bearer {TOKEN}"})
    assert r.status_code == 200, r.text
    assert client.calls, "the right token reaches the route"


@pytest.mark.parametrize("route", ROUTES)
def test_auth_precedes_body_parsing(client, route):
    _err(client.post(route, content=b"{not json", headers={"content-type": "application/json"}), 401, "AUTHENTICATION_REQUIRED")
    assert client.calls == []


def test_unknown_route_also_requires_the_token(client):
    _err(client.get("/v1/evaluations/x"), 401, "AUTHENTICATION_REQUIRED")
    _err(client.get("/docs"), 401, "AUTHENTICATION_REQUIRED")


def test_health_is_public(client):
    r = client.get("/health")
    assert r.status_code == 200 and r.json() == {"status": "ok"}


def test_service_without_token_configured_refuses_everyone():
    s = Settings(database_url=None, truth_database_url=None, service_token=None, artifact_dir="/x", port=8000, node_env="test")
    c = TestClient(app_module.create_app(s, start_scheduler=False))
    _err(c.post("/v1/risk/score", json=VALID["/v1/risk/score"], headers={"Authorization": "Bearer "}), 401, "AUTHENTICATION_REQUIRED")


AUTH = {"Authorization": f"Bearer {TOKEN}"}


@pytest.mark.parametrize("patch", [
    {"windowFrom": "2025-02-01T00:00:00Z", "windowTo": "2025-01-01T00:00:00Z"},  # windowTo < windowFrom
    {"windowFrom": "2024-01-01T00:00:00Z", "windowTo": "2025-02-04T00:00:00Z"},  # 400 days
    {"params": {"eps_m": 50}},
    {"method": "FOO"},
    {"crimeHead": "XYZ"},
    {"windowFrom": "2025-01-01T00:00:00"},  # naive timestamp
    {"areaPath": "AP.GNT"},
    {"unknownField": 1},
])
def test_tc031_validation(client, patch):
    body = {**VALID["/v1/hotspots/compute"], **patch}
    _err(client.post("/v1/hotspots/compute", json=body, headers=AUTH), 400, "VALIDATION_ERROR")
    assert client.calls == []


def test_tc031_other_routes_validation(client):
    _err(client.post("/v1/anomalies/compute", json={**CTX, "weekStart": "2025-01-07"}, headers=AUTH), 400, "VALIDATION_ERROR")
    _err(client.post("/v1/trends/compute", json={**CTX, "crimeHead": "PRP_THF"}, headers=AUTH), 400, "VALIDATION_ERROR")
    _err(client.post("/v1/risk/score", json={"nodePath": "ap"}, headers=AUTH), 400, "VALIDATION_ERROR")  # no audit context
    reco = VALID["/v1/recommendations/compute"]
    for patch in ({"topN": 0}, {"topN": 51}, {"shift": "NOON"}, {"shiftDate": "2026-13-01"}, {"districtPath": "AP.GNT"},
                  {"actor": {"userId": "x", "scopePaths": ["ap"]}}):
        _err(client.post("/v1/recommendations/compute", json={**reco, **patch}, headers=AUTH), 400, "VALIDATION_ERROR")
    _err(client.post("/v1/recommendations/compute", json={**reco, "scopePaths": ["ap.rng_krs"]}, headers=AUTH), 400, "VALIDATION_ERROR")
    assert client.calls == []


def test_sr_service_scope_path_must_be_inside_stated_scope(client):
    body = {**VALID["/v1/risk/score"], "nodePath": "ap.rng_krs", "scopePaths": ["ap.rng_gnt"]}
    _err(client.post("/v1/risk/score", json=body, headers=AUTH), 400, "VALIDATION_ERROR")
    body = {**VALID["/v1/hotspots/compute"], "areaPath": "ap.rng_gntx", "scopePaths": ["ap.rng_gnt"]}
    _err(client.post("/v1/hotspots/compute", json=body, headers=AUTH), 400, "VALIDATION_ERROR")
    # state-level calls (anomalies; trends without districtPath) need `ap` in scopePaths
    _err(client.post("/v1/anomalies/compute", json={**CTX, "scopePaths": ["ap.rng_gnt"]}, headers=AUTH), 400, "VALIDATION_ERROR")
    _err(client.post("/v1/trends/compute", json={**CTX, "scopePaths": ["ap.rng_gnt"]}, headers=AUTH), 400, "VALIDATION_ERROR")
    assert client.calls == []
    assert client.post("/v1/trends/compute", json={**CTX, "scopePaths": ["ap.rng_gnt"], "districtPath": "ap.rng_gnt.dst_2807"},
                       headers=AUTH).status_code == 200
    ok = {**VALID["/v1/risk/score"], "nodePath": "ap.rng_gnt.dst_2807", "scopePaths": ["ap.rng_gnt"]}
    assert client.post("/v1/risk/score", json=ok, headers=AUTH).status_code == 200


def test_unhandled_error_is_500_without_detail(client, monkeypatch):
    monkeypatch.setattr(app_module.risk, "run_score", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("secret detail postgres://x")))
    quiet = TestClient(client.app, raise_server_exceptions=False)
    r = quiet.post("/v1/risk/score", json=VALID["/v1/risk/score"], headers=AUTH)
    _err(r, 500, "INTERNAL_ERROR")
    assert "secret" not in r.text and "postgres" not in r.text


def test_no_approved_model_is_503_with_reason(client, monkeypatch):
    from kavach_analytics.common.registry import NoApprovedModel

    def boom(*a, **k):
        raise NoApprovedModel("hotspot_dbscan")

    monkeypatch.setattr(app_module.hotspots, "run_compute", boom)
    r = client.post("/v1/hotspots/compute", json=VALID["/v1/hotspots/compute"], headers=AUTH)
    _err(r, 503, "ANALYTICS_UNAVAILABLE")
    assert r.json()["reason"] == "NO_APPROVED_MODEL"
