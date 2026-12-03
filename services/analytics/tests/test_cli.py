"""lld/FR-013-tests.md TC-042 (CLI exit codes, --ci annotations), TC-043 (nothing skipped silently), TC-044 (thresholds
sync --check) and AN-006 / AN-007 (INT-ANALYTICS, §5.4)."""
from __future__ import annotations

import io
import json
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

import psycopg
import pytest
from fastapi.testclient import TestClient

from kavach_analytics import eval_sets, evaluate, evaluation_runs
from kavach_analytics.app import create_app

from .eval_helpers import (ALL_ANALYTICS, admin, analytics, migrator, anomaly_result, classifier_result, clean, forecast_result,
                           hotspot_result, latest_set_id, model_version, run_row, settings, start, stub)

REPO = Path(__file__).resolve().parents[3]
SCRIPT = REPO / "services" / "analytics" / "scripts" / "sync-thresholds.mjs"


def _stubs(monkeypatch, risk_recall=0.80, fail_family=None):
    stub(monkeypatch, "risk-holdout", classifier_result(0.85, risk_recall))
    stub(monkeypatch, "anomaly-holdout", anomaly_result())
    stub(monkeypatch, "forecast-holdout", forecast_result([0.7] * 156))
    hs = hotspot_result()

    def hot(mv, ef, art, should_stop):
        if mv["model_name"] == "hotspot_kde":
            return hotspot_result(kde=True), {}
        return hs, {}

    monkeypatch.setitem(evaluate.PROTOCOL_RUNNERS, "hotspot-holdout", hot)
    if fail_family:
        stub(monkeypatch, fail_family, RuntimeError("boom"))


def _cli(stack, *args):
    out = io.StringIO()
    code = evaluate.evaluate_cli(settings(stack), *args, out=out)
    return code, out.getvalue()


@pytest.fixture()
def fresh(eval_stack):
    with analytics(eval_stack) as conn, psycopg.connect(eval_stack.truth_url, autocommit=True) as truth:
        eval_sets.register_sets(conn, truth)
    clean(eval_stack)
    return eval_stack


@pytest.mark.evaldb
def test_tc042_all_pass_exit0(fresh, monkeypatch):
    _stubs(monkeypatch)
    for m in ALL_ANALYTICS:
        model_version(fresh, m)
    code, out = _cli(fresh, None, None, True)
    summary = json.loads(out.strip().splitlines()[-1])
    assert code == 0 and summary["exit"] == 0 and len(summary["runs"]) == len(ALL_ANALYTICS)
    assert all(r["status"] == "COMPLETED" and r["passed"] for r in summary["runs"])
    with admin(fresh) as c:
        assert c.execute("SELECT DISTINCT triggered_by FROM kavach.evaluation_run").fetchall() == [("ci",)]


@pytest.mark.evaldb
def test_tc042_one_below_exit1_with_annotation(fresh, monkeypatch):
    _stubs(monkeypatch, risk_recall=0.70)
    for m in ALL_ANALYTICS:
        model_version(fresh, m)
    code, out = _cli(fresh, None, None, True)
    assert code == 1
    assert "::error title=MODEL_BELOW_THRESHOLD::risk_lr " in out and " RECALL 0.7 vs 0.75" in out
    assert "::error title=MODEL_BELOW_THRESHOLD::risk_rf " in out


@pytest.mark.evaldb
def test_tc042_one_failed_exit2(fresh, monkeypatch):
    _stubs(monkeypatch, fail_family="anomaly-holdout")
    for m in ALL_ANALYTICS:
        model_version(fresh, m)
    code, out = _cli(fresh, None, None, True)
    assert code == 2 and "::error title=EVALUATION_FAILED::anomaly_iforest" in out


@pytest.mark.evaldb
def test_tc042_no_candidates_exit3(fresh, monkeypatch):
    _stubs(monkeypatch)
    code, out = _cli(fresh, None, None, True)
    assert code == 3 and json.loads(out.strip().splitlines()[-1])["exit"] == 3
    model_version(fresh, "risk_lr")
    code, _ = _cli(fresh, None, None, True)  # 6 analytics names without an evaluable version
    assert code == 3


def test_tc042_llm_name_exit3(capsys):
    assert evaluate.main(["--model", "NL_TO_SQL"]) == 3
    assert "is evaluated by the kavach-api accuracy suites" in capsys.readouterr().err


@pytest.mark.evaldb
def test_tc043_running_row_is_skipped_in_progress_exit2(fresh, monkeypatch):
    _stubs(monkeypatch)
    ids = {m: model_version(fresh, m) for m in ALL_ANALYTICS}
    start(fresh, ids["hotspot_kde"], "hotspot-holdout")  # someone else's RUNNING run
    code, out = _cli(fresh, None, None, True)
    summary = json.loads(out.strip().splitlines()[-1])
    assert code == 2
    assert [r["status"] for r in summary["runs"] if r["modelName"] == "hotspot_kde"] == ["SKIPPED_IN_PROGRESS"]


@pytest.mark.evaldb
def test_all_selects_candidates_and_serving_approved(fresh, monkeypatch):
    _stubs(monkeypatch)
    for m in ALL_ANALYTICS:
        model_version(fresh, m)
    old = model_version(fresh, "anomaly_iforest", "APPROVED")
    model_version(fresh, "anomaly_iforest", "REJECTED")
    with analytics(fresh) as conn:
        sel = evaluate.select_versions(conn, None)
    names = [s["model_name"] for s in sel]
    assert names.count("anomaly_iforest") == 2 and old in [s["model_version_id"] for s in sel]
    with analytics(fresh) as conn:
        one = evaluate.select_versions(conn, ["anomaly_iforest"])
    assert len(one) == 1 and one[0]["status"] == "CANDIDATE"


def test_tc044_thresholds_in_sync():
    assert subprocess.run(["node", str(SCRIPT), "--check"], cwd=REPO).returncode == 0


def test_tc044_altered_yaml_copy_fails_check():
    src = (REPO / "docs/spec/ap-kavach/contracts/nfr-thresholds.yaml").read_text()
    altered = src.replace("metrics: {PRECISION: {min: 0.80}, RECALL: {min: 0.75}, AUC: {report: true}, FPR: {report: true}}",
                          "metrics: {PRECISION: {min: 0.70}, RECALL: {min: 0.75}, AUC: {report: true}, FPR: {report: true}}")
    assert altered != src
    d = Path(tempfile.mkdtemp(prefix="p17-thr-"))
    try:
        (d / "nfr.yaml").write_text(altered)
        r = subprocess.run(["node", str(SCRIPT), "--check", "--yaml", str(d / "nfr.yaml")], cwd=REPO, capture_output=True)
        assert r.returncode == 1
    finally:
        shutil.rmtree(d, ignore_errors=True)


# ───────────── AN-006 / AN-007 ─────────────

TOKEN = "t" * 40
AUTH = {"Authorization": f"Bearer {TOKEN}"}


@pytest.mark.evaldb
def test_an006_an007(fresh, monkeypatch):
    s = settings(fresh)
    from kavach_analytics.config import Settings
    s = Settings(database_url=s.database_url, truth_database_url=None, service_token=TOKEN, artifact_dir=s.artifact_dir,
                 port=8000, node_env="test")
    submitted = []
    monkeypatch.setattr(evaluation_runs, "submit", lambda rid: submitted.append(rid))
    client = TestClient(create_app(s, start_scheduler=False))
    mv = model_version(fresh, "anomaly_iforest")
    sid = latest_set_id(fresh, "anomaly-holdout")
    rid = str(uuid.uuid4())
    body = {"evalRunId": rid, "modelVersionId": mv, "evalSetId": sid, "triggeredBy": "user-1"}
    assert client.post("/v1/evaluations", json=body).status_code == 401  # service bearer required
    r = client.post("/v1/evaluations", json=body, headers=AUTH)
    assert r.status_code == 202 and r.json() == {"evalRunId": rid} and submitted == [rid]
    assert run_row(fresh, rid)["status"] == "RUNNING" and run_row(fresh, rid)["triggered_by"] == "user-1"
    r2 = client.post("/v1/evaluations", json={**body, "evalRunId": str(uuid.uuid4())}, headers=AUTH)
    assert r2.status_code == 409 and r2.json()["error"] == "EVALUATION_RUN_IN_PROGRESS"
    wrong = latest_set_id(fresh, "risk-holdout")
    r3 = client.post("/v1/evaluations", json={**body, "evalRunId": str(uuid.uuid4()), "evalSetId": wrong}, headers=AUTH)
    assert r3.status_code == 400 and r3.json()["error"] == "VALIDATION_ERROR"
    r4 = client.post("/v1/evaluations", json={**body, "evalRunId": str(uuid.uuid4()), "modelVersionId": str(uuid.uuid4())},
                     headers=AUTH)
    assert r4.status_code == 404 and r4.json()["error"] == "NOT_FOUND"
    r5 = client.post("/v1/evaluations", json={**body, "extra": 1}, headers=AUTH)
    assert r5.status_code == 400
    g = client.get(f"/v1/evaluations/{rid}", headers=AUTH)
    assert g.status_code == 200 and g.json()["status"] == "RUNNING" and g.json()["metrics"] == []
    assert client.get(f"/v1/evaluations/{uuid.uuid4()}", headers=AUTH).status_code == 404


@pytest.mark.evaldb
def test_an006_worker_process_completes_the_run(fresh, tmp_path):
    """The AN-006 worker runs `python -m kavach_analytics.evaluate --run-id` in a child process with the service's
    environment; here with a stub-free CANDIDATE that has no artefact → the run must end FAILED (T-ER-02), never stay
    RUNNING, and the model status is unchanged."""
    import os

    mv = model_version(fresh, "anomaly_iforest")
    rid = start(fresh, mv, "anomaly-holdout")
    env = {**os.environ, "ANALYTICS_DATABASE_URL": fresh.analytics_url, "CCTNS_TRUTH_DATABASE_URL": fresh.truth_url,
           "ANALYTICS_ARTIFACT_DIR": fresh.artifact_dir}
    r = subprocess.run([evaluation_runs.sys.executable, "-m", "kavach_analytics.evaluate", "--run-id", rid],
                       cwd=evaluation_runs.SERVICE_DIR, env=env, capture_output=True, text=True, timeout=600)
    assert r.returncode == 2, r.stderr[-2000:]
    assert run_row(fresh, rid)["status"] == "FAILED"
    with admin(fresh) as c:
        assert c.execute("SELECT status FROM kavach.model_version WHERE model_version_id=%s", (mv,)).fetchone()[0] == "CANDIDATE"


# ───────────── AM-013-1 (status only via kavach.complete_evaluation_run) ─────────────

@pytest.mark.evaldb
def test_am0131_runtime_cannot_set_status_and_versions_are_born_candidate(fresh):
    with analytics(fresh, autocommit=True) as c:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            c.execute("UPDATE kavach.model_version SET status = 'APPROVED'")
        r = c.execute("""INSERT INTO kavach.model_version (model_name, version, model_type, status)
                         VALUES ('anomaly_poisson', 'am0131', 'ANOMALY', 'APPROVED') RETURNING model_version_id::text, status""").fetchone()
        assert r[1] == "CANDIDATE"
        c.execute("UPDATE kavach.model_version SET params = '{}'::jsonb WHERE model_version_id = %s", (r[0],))  # allowed columns
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            c.execute("DELETE FROM kavach.evaluation_set")  # append-only
    with admin(fresh) as c:
        sdef = c.execute("""SELECT p.prosecdef, pg_get_userbyid(p.proowner) FROM pg_proc p
                             WHERE p.proname = 'complete_evaluation_run'""").fetchone()
    assert sdef[0] is True and sdef[1] == "kavach_migrator"


# ───────────── AM-013-2 (--verdicts / --capabilities) ─────────────

@pytest.mark.evaldb
def test_am0132_verdicts_consistent_then_tampered(fresh, monkeypatch):
    _stubs(monkeypatch, risk_recall=0.70)
    ids = {m: model_version(fresh, m) for m in ("risk_lr", "anomaly_iforest")}
    col: dict = {}
    code = evaluate.evaluate_cli(settings(fresh), ["risk_lr", "anomaly_iforest"], None, False, out=io.StringIO(), collect=col)
    assert code == 1  # risk_lr below threshold: a model result
    assert [v["ok"] for v in col["verdicts"]] == [True, True]
    out = io.StringIO()
    assert evaluate.report_verdicts(col["verdicts"], out) == 0
    rid = next(r["evalRunId"] for r in col["runs"] if r["modelName"] == "risk_lr")
    with admin(fresh) as c:  # a verdict that no longer matches its metrics must be caught
        c.execute("UPDATE kavach.evaluation_run SET passed = true WHERE eval_run_id = %s", (rid,))
    checks = evaluate.verdict_check(settings(fresh), col["runs"])
    assert [v["ok"] for v in checks if v["modelName"] == "risk_lr"] == [False]
    assert evaluate.report_verdicts(checks, io.StringIO()) == 2
    assert evaluate.verdict_check(settings(fresh), [{"modelName": "x", "version": "v", "status": "FAILED", "evalRunId": None}])[0]["ok"] is False
    approved = evaluate.approved_models(settings(fresh))
    assert "anomaly_iforest" in approved and "risk_lr" not in approved and ids
