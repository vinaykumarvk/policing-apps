"""lld/FR-013-tests.md TC-007..TC-014, TC-016, TC-017, TC-019..TC-022, TC-039 and the SQL invariants
(SM-EVALUATION-RUN T-ER-01..03, SM-MODEL-VERSION T-MV-01..05 and the forbidden transitions; D-2, D-3, D-9; BR-G7).

Forecast cases follow THR-MODEL-FORECAST v4 (operator decision recorded in contracts/nfr-thresholds.yaml): every MASE row
carries threshold 1.0, the ALL row stores the MEDIAN series MASE, and the run passes iff median < 1.0 AND >= 95 % of the
evaluable series have MASE < 1.0. TC-013's "ALL = max / one series at 1.02 fails" text predates that decision; both
the v4 pass with one series at 1.02 and a v4 failure (share < 0.95) are asserted."""
from __future__ import annotations

import logging
import threading
import uuid

import psycopg
import pytest

from kavach_analytics import evaluate
from kavach_analytics.protocols import FairnessRow

from .eval_helpers import (admin, analytics, migrator, anomaly_result, classifier_result, clean, fairness_rows, forecast_result,
                           hotspot_result, latest_set_id, metric_rows, model_version, run_row, settings, start, status_of,
                           stub)

pytestmark = pytest.mark.evaldb


@pytest.fixture(autouse=True)
def _clean(eval_stack):
    with analytics(eval_stack) as conn:  # sets exist (test_eval_sets registers them; idempotent here)
        from kavach_analytics import eval_sets
        with psycopg.connect(eval_stack.truth_url, autocommit=True) as truth:
            eval_sets.register_sets(conn, truth)
    clean(eval_stack)
    yield


def _run(stack, mv, family, triggered_by="test"):
    rid = start(stack, mv, family, triggered_by)
    return rid, evaluate.run_evaluation(settings(stack), rid)


def test_tc007_pass_candidate_approved_previous_retired(eval_stack, monkeypatch):
    stub(monkeypatch, "risk-holdout", classifier_result(0.85, 0.80))
    old = model_version(eval_stack, "risk_lr", "APPROVED")
    new = model_version(eval_stack, "risk_lr", "CANDIDATE")
    rid, r = _run(eval_stack, new, "risk-holdout")
    assert r["status"] == "COMPLETED" and r["passed"] is True
    assert status_of(eval_stack, new) == "APPROVED" and status_of(eval_stack, old) == "RETIRED"
    row = run_row(eval_stack, rid)
    assert row["status"] == "COMPLETED" and row["passed"] is True and row["finished_at"] is not None
    assert row["uat_report_uri"] == f"/api/v1/evaluation/runs/{rid}/report"
    rep = row["uat_report"]
    assert rep["verdict"]["transitions"] == ["T-MV-03", "T-MV-01"]
    assert rep["verdict"]["modelStatusBefore"] == "CANDIDATE" and rep["verdict"]["modelStatusAfter"] == "APPROVED"
    assert rep["label"] == "synthetic" and all(m["label"] == "synthetic" for m in rep["metrics"])
    assert all(m["baselineValue"] is not None and m["baselineName"] for m in rep["metrics"])  # AC-013-5
    assert rep["datasetProvenance"]["provenance"] == "synthetic" and "BR-G1" in rep["datasetProvenance"]["statement"]
    assert rep["split"]["testPeriod"][0] >= "2025-01-01" and rep["split"]["trainPeriod"][1] < "2025-01-01"  # AC-013-4
    assert rep["datasetProvenance"]["generator"]["profile"] == "holdout"


def test_tc008_fail_candidate_rejected(eval_stack, monkeypatch, caplog):
    stub(monkeypatch, "risk-holdout", classifier_result(0.85, 0.70))
    old = model_version(eval_stack, "risk_rf", "APPROVED")
    new = model_version(eval_stack, "risk_rf", "CANDIDATE")
    with caplog.at_level(logging.ERROR, logger="kavach_analytics.evaluate"):
        rid, r = _run(eval_stack, new, "risk-holdout")
    assert r["status"] == "COMPLETED" and r["passed"] is False
    assert status_of(eval_stack, new) == "REJECTED" and status_of(eval_stack, old) == "APPROVED"
    rep = run_row(eval_stack, rid)["uat_report"]
    assert rep["verdict"]["transitions"] == ["T-MV-02"]
    assert [s["metric"] for s in rep["verdict"]["shortfall"]] == ["RECALL"]
    assert any(rec.getMessage() == "MODEL_BELOW_THRESHOLD" for rec in caplog.records)


def test_tc009_reevaluate_approved_fails_reinstate_newest_retired(eval_stack, monkeypatch):
    stub(monkeypatch, "anomaly-holdout", anomaly_result(0.85, 0.60))
    v0 = model_version(eval_stack, "anomaly_iforest", "RETIRED")
    v1 = model_version(eval_stack, "anomaly_iforest", "RETIRED")
    v2 = model_version(eval_stack, "anomaly_iforest", "APPROVED")
    with admin(eval_stack) as c:  # an older finished run of v2 must stay unchanged
        sid = latest_set_id(eval_stack, "anomaly-holdout")
        old_run = str(uuid.uuid4())
        c.execute("""INSERT INTO kavach.evaluation_run (eval_run_id, model_version_id, eval_set_id, dataset_provenance, status,
                                                         passed, triggered_by, finished_at, uat_report)
                     VALUES (%s, %s, %s, 'synthetic', 'COMPLETED', true, 'test', now(), '{}'::jsonb)""", (old_run, v2, sid))
    rid, r = _run(eval_stack, v2, "anomaly-holdout")
    assert r["passed"] is False and r["transitions"] == ["T-MV-04", "T-MV-05"]
    assert (status_of(eval_stack, v2), status_of(eval_stack, v1), status_of(eval_stack, v0)) == ("REJECTED", "APPROVED", "RETIRED")
    old = run_row(eval_stack, old_run)
    assert old["status"] == "COMPLETED" and old["passed"] is True


def test_tc010_reevaluate_approved_fails_no_retired(eval_stack, monkeypatch):
    stub(monkeypatch, "anomaly-holdout", anomaly_result(0.50, 0.90))
    v2 = model_version(eval_stack, "anomaly_iforest", "APPROVED")
    _rid, r = _run(eval_stack, v2, "anomaly-holdout")
    assert r["transitions"] == ["T-MV-04"] and status_of(eval_stack, v2) == "REJECTED"
    with admin(eval_stack) as c:
        assert c.execute("SELECT count(*) FROM kavach.model_version WHERE model_name='anomaly_iforest' AND status='APPROVED'").fetchone()[0] == 0


def test_tc011_reevaluate_approved_passes_no_change(eval_stack, monkeypatch):
    stub(monkeypatch, "anomaly-holdout", anomaly_result())
    v = model_version(eval_stack, "anomaly_iforest", "APPROVED")
    rid, r = _run(eval_stack, v, "anomaly-holdout")
    assert r["status"] == "COMPLETED" and r["passed"] is True and r["transitions"] == []
    assert status_of(eval_stack, v) == "APPROVED"


@pytest.mark.parametrize("status,passes", [("RETIRED", True), ("RETIRED", False), ("REJECTED", True)])
def test_tc012_retired_rejected_never_change(eval_stack, monkeypatch, status, passes):
    stub(monkeypatch, "hotspot-holdout", hotspot_result(recall=0.80 if passes else 0.10))
    v = model_version(eval_stack, "hotspot_dbscan", status)
    rid = str(uuid.uuid4())
    with analytics(eval_stack) as conn:  # explicit --eval-set path
        evaluate.start_run(conn, rid, v, latest_set_id(eval_stack, "hotspot-holdout"), "test")
    r = evaluate.run_evaluation(settings(eval_stack), rid)
    assert r["status"] == "COMPLETED" and r["passed"] is passes and r["transitions"] == []
    assert status_of(eval_stack, v) == status


def test_tc013_forecast_per_series_rows_v4(eval_stack, monkeypatch):
    # 156 series, one at 1.02: 157 MASE rows, every row threshold 1.0, ALL = median; v4: share 155/156 >= 0.95 → pass
    vals = [0.6 + 0.002 * i for i in range(155)] + [1.02]
    stub(monkeypatch, "forecast-holdout", forecast_result(vals))
    v = model_version(eval_stack, "forecast_sarima")
    rid, r = _run(eval_stack, v, "forecast-holdout")
    rows = metric_rows(eval_stack, rid)
    assert len(rows) == 157 and all(m == "MASE" and t == 1.0 for m, _k, _v, _b, t in rows)
    allrow = next(x for x in rows if x[1] == "ALL")
    import statistics
    assert abs(allrow[2] - round(statistics.median(vals), 5)) < 1e-9
    assert r["passed"] is True
    rep = run_row(eval_stack, rid)["uat_report"]
    assert rep["forecastRule"]["seriesAtOrAbove1"] and rep["forecastRule"]["shareBelow1"] == pytest.approx(155 / 156, abs=1e-5)
    assert any("MASE >= 1.0" in f for f in rep["failureModes"])


def test_tc013b_forecast_share_below_95_fails(eval_stack, monkeypatch):
    vals = [0.7] * 147 + [1.2] * 9  # median 0.7 < 1.0 but share 147/156 = 0.942 < 0.95
    stub(monkeypatch, "forecast-holdout", forecast_result(vals))
    v = model_version(eval_stack, "forecast_sarima")
    rid, r = _run(eval_stack, v, "forecast-holdout")
    assert r["passed"] is False and status_of(eval_stack, v) == "REJECTED"
    sf = run_row(eval_stack, rid)["uat_report"]["verdict"]["shortfall"]
    assert [s["seriesKey"] for s in sf] == ["SHARE_BELOW_1"]


def test_tc014_forecast_all_below_one_passes(eval_stack, monkeypatch):
    stub(monkeypatch, "forecast-holdout", forecast_result([0.5 + 0.003 * i for i in range(156)], not_evaluable=2))
    v = model_version(eval_stack, "forecast_sarima")
    rid, r = _run(eval_stack, v, "forecast-holdout")
    assert r["passed"] is True and status_of(eval_stack, v) == "APPROVED"
    assert len(run_row(eval_stack, rid)["uat_report"]["forecastRule"]["seriesNotEvaluable"]) == 2


def test_tc016_fairness_rows_risk_only(eval_stack, monkeypatch):
    fair = [FairnessRow("DISTRICT", f"28{i:02d}", m, 0.8, 100) for i in range(26) for m in ("PRECISION", "RECALL", "FPR", "SELECTION_RATE")]
    fair += [FairnessRow("GENDER", g, m, 0.8 if g != "F" else 0.6, 50) for g in ("M", "F", "T") for m in ("PRECISION", "RECALL", "FPR", "SELECTION_RATE")]
    stub(monkeypatch, "risk-holdout", classifier_result(0.85, 0.80, fairness=fair))
    stub(monkeypatch, "anomaly-holdout", anomaly_result())
    v = model_version(eval_stack, "risk_lr")
    rid, _ = _run(eval_stack, v, "risk-holdout")
    rows = fairness_rows(eval_stack, rid)
    assert len(rows) == 29 * 4 and {r[0] for r in rows} == {"DISTRICT", "GENDER"}
    rep = run_row(eval_stack, rid)["uat_report"]
    assert any("disparity to review: GENDER=F RECALL" in f for f in rep["failureModes"])
    a = model_version(eval_stack, "anomaly_iforest")
    rid2, _ = _run(eval_stack, a, "anomaly-holdout")
    assert fairness_rows(eval_stack, rid2) == []


def test_tc017_exception_fails_run(eval_stack, monkeypatch):
    stub(monkeypatch, "risk-holdout", ValueError("TIME_SPLIT_VIOLATION"))
    v = model_version(eval_stack, "risk_lr")
    rid, r = _run(eval_stack, v, "risk-holdout")
    assert r["status"] == "FAILED" and r["reason"] == "TIME_SPLIT_VIOLATION"
    row = run_row(eval_stack, rid)
    assert row["status"] == "FAILED" and row["passed"] is None and row["finished_at"] is not None
    assert metric_rows(eval_stack, rid) == [] and status_of(eval_stack, v) == "CANDIDATE"


def test_tc019_cancel_mid_run(eval_stack, monkeypatch):
    called = []
    monkeypatch.setattr(evaluate, "_call_complete", lambda *a, **k: called.append(1))
    v = model_version(eval_stack, "risk_lr")
    rid = start(eval_stack, v, "risk-holdout")

    def cancel_then_check(should_stop):
        with admin(eval_stack) as c:  # the API cancel (T-ER-03) — same statement as kavach-api §6.2-c
            c.execute("UPDATE kavach.evaluation_run SET (status, finished_at) = ROW('ABORTED', now()) "
                      "WHERE eval_run_id = %s AND status = 'RUNNING'", (rid,))
        if should_stop():
            raise evaluate.RunCancelled()

    stub(monkeypatch, "risk-holdout", classifier_result(), hook=cancel_then_check)
    r = evaluate.run_evaluation(settings(eval_stack), rid)
    assert r["status"] == "ABORTED" and called == []
    row = run_row(eval_stack, rid)
    assert row["status"] == "ABORTED" and row["passed"] is None and metric_rows(eval_stack, rid) == []
    assert status_of(eval_stack, v) == "CANDIDATE"


def test_tc020_late_completion_refused(eval_stack, monkeypatch):
    stub(monkeypatch, "risk-holdout", classifier_result())
    v = model_version(eval_stack, "risk_lr")
    rid = start(eval_stack, v, "risk-holdout")

    def abort(run_id):
        with admin(eval_stack) as c:
            c.execute("UPDATE kavach.evaluation_run SET (status, finished_at) = ROW('ABORTED', now()) WHERE eval_run_id = %s",
                      (run_id,))

    monkeypatch.setattr(evaluate, "_before_complete", abort)
    r = evaluate.run_evaluation(settings(eval_stack), rid)
    assert r["status"] == "ABORTED"
    assert run_row(eval_stack, rid)["status"] == "ABORTED" and metric_rows(eval_stack, rid) == []
    assert status_of(eval_stack, v) == "CANDIDATE"


def test_tc021_completed_needs_verdict(eval_stack):
    v = model_version(eval_stack, "risk_lr")
    rid = start(eval_stack, v, "risk-holdout")
    with analytics(eval_stack) as conn:
        with pytest.raises(psycopg.errors.RaiseException, match="CONFLICT"):
            conn.execute("SELECT * FROM kavach.complete_evaluation_run(%s, NULL, '{}'::jsonb, 'x')", (rid,))
    assert run_row(eval_stack, rid)["status"] == "RUNNING"


def test_tc022_single_running_per_version_and_set(eval_stack):
    v = model_version(eval_stack, "hotspot_kde")
    start(eval_stack, v, "hotspot-holdout")
    with pytest.raises(evaluate.StartError) as e:
        start(eval_stack, v, "hotspot-holdout")
    assert e.value.status == 409 and e.value.code == "EVALUATION_RUN_IN_PROGRESS"
    with admin(eval_stack) as c:  # the index itself (23505 ux_eval_run_running); a different set is allowed
        sid = latest_set_id(eval_stack, "hotspot-holdout")
        with pytest.raises(psycopg.errors.UniqueViolation, match="ux_eval_run_running"):
            c.execute("""INSERT INTO kavach.evaluation_run (model_version_id, eval_set_id, dataset_provenance, triggered_by)
                         VALUES (%s, %s, 'synthetic', 'x')""", (v, sid))
        other = c.execute("SELECT eval_set_id FROM kavach.evaluation_set WHERE name='forecast-holdout' LIMIT 1").fetchone()[0]
        c.execute("""INSERT INTO kavach.evaluation_run (model_version_id, eval_set_id, dataset_provenance, triggered_by)
                     VALUES (%s, %s, 'synthetic', 'x')""", (v, other))


def test_tc022b_concurrent_starts_exactly_one(eval_stack):
    v = model_version(eval_stack, "hotspot_kmeans")
    sid = latest_set_id(eval_stack, "hotspot-holdout")
    results = []

    def go():
        try:
            with analytics(eval_stack) as conn:
                evaluate.start_run(conn, str(uuid.uuid4()), v, sid, "race")
            results.append("ok")
        except evaluate.StartError as e:
            results.append(e.code)

    ts = [threading.Thread(target=go) for _ in range(5)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert sorted(results) == ["EVALUATION_RUN_IN_PROGRESS"] * 4 + ["ok"]


def test_tc039_report_verdict_self_check(eval_stack, monkeypatch):
    stub(monkeypatch, "risk-holdout", classifier_result())
    real = evaluate._call_complete

    def wrong(cur, run_id, passed, report):
        sb, sa, t = real(cur, run_id, passed, report)
        return sb, sa, t + ["T-MV-99"]  # test double: the function "applied" something else

    monkeypatch.setattr(evaluate, "_call_complete", wrong)
    v = model_version(eval_stack, "risk_lr")
    rid, r = _run(eval_stack, v, "risk-holdout")
    assert r["status"] == "FAILED" and r["reason"] == "TRANSITION_MISMATCH"
    assert run_row(eval_stack, rid)["status"] == "FAILED" and metric_rows(eval_stack, rid) == []
    assert status_of(eval_stack, v) == "CANDIDATE"  # rolled back


def test_sql_invariants_return_zero(eval_stack, monkeypatch):
    # populate a mix of runs, then every invariant of the test spec must return no row
    stub(monkeypatch, "risk-holdout", classifier_result(0.85, 0.60, fairness=[FairnessRow("GENDER", "M", "RECALL", 0.6, 10)]))
    stub(monkeypatch, "anomaly-holdout", anomaly_result())
    stub(monkeypatch, "forecast-holdout", forecast_result([0.7] * 150 + [1.1] * 6))
    _run(eval_stack, model_version(eval_stack, "risk_lr"), "risk-holdout")
    _run(eval_stack, model_version(eval_stack, "anomaly_iforest", "APPROVED"), "anomaly-holdout")
    _run(eval_stack, model_version(eval_stack, "anomaly_iforest"), "anomaly-holdout")
    _run(eval_stack, model_version(eval_stack, "forecast_sarima"), "forecast-holdout")
    start(eval_stack, model_version(eval_stack, "hotspot_kde"), "hotspot-holdout")  # one RUNNING
    inv = {
        "state consistency": """SELECT eval_run_id FROM kavach.evaluation_run
             WHERE (status = 'RUNNING' AND (passed IS NOT NULL OR finished_at IS NOT NULL))
                OR (status = 'COMPLETED' AND (passed IS NULL OR finished_at IS NULL OR uat_report IS NULL))
                OR (status IN ('FAILED','ABORTED') AND (passed IS NOT NULL OR finished_at IS NULL))""",
        "metrics only on completed": """SELECT m.eval_run_id FROM kavach.evaluation_metric m JOIN kavach.evaluation_run r USING (eval_run_id)
             WHERE r.status <> 'COMPLETED'""",
        "provenance copied": """SELECT r.eval_run_id FROM kavach.evaluation_run r JOIN kavach.evaluation_set s USING (eval_set_id)
             WHERE r.dataset_provenance <> s.provenance""",
        # non-forecast runs: passed agrees with the thresholded rows (D-8)
        "passed agrees (non-forecast)": """SELECT r.eval_run_id FROM kavach.evaluation_run r
             JOIN kavach.model_version mv USING (model_version_id)
             WHERE r.status = 'COMPLETED' AND mv.model_name <> 'forecast_sarima' AND r.passed <> NOT EXISTS (
               SELECT 1 FROM kavach.evaluation_metric m WHERE m.eval_run_id = r.eval_run_id AND m.threshold IS NOT NULL
                 AND ((m.metric = 'MASE' AND m.value >= m.threshold) OR (m.metric <> 'MASE' AND m.value < m.threshold)))""",
        # forecast runs (THR-MODEL-FORECAST v4): ALL = median of the series rows; passed = median < 1 AND share >= 0.95
        "forecast v4 rule": """SELECT r.eval_run_id FROM kavach.evaluation_run r
             JOIN kavach.model_version mv USING (model_version_id)
             JOIN LATERAL (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY value) AS med,
                                  avg((value < 1.0)::int) AS share
                             FROM kavach.evaluation_metric s WHERE s.eval_run_id = r.eval_run_id AND s.metric = 'MASE'
                              AND s.series_key <> 'ALL' AND NOT (s.value = 0 AND s.baseline_value = 0)) x ON true
             JOIN kavach.evaluation_metric a ON a.eval_run_id = r.eval_run_id AND a.metric = 'MASE' AND a.series_key = 'ALL'
             WHERE r.status = 'COMPLETED' AND mv.model_name = 'forecast_sarima'
               AND (abs(a.value - round(x.med::numeric, 5)) > 0.00001 OR r.passed <> (a.value < 1.0 AND x.share >= 0.95))""",
        "one approved per name": """SELECT model_name FROM kavach.model_version WHERE status = 'APPROVED' GROUP BY model_name HAVING count(*) > 1""",
        "one running per pair": """SELECT model_version_id, eval_set_id FROM kavach.evaluation_run WHERE status = 'RUNNING'
             GROUP BY 1,2 HAVING count(*) > 1""",
        "fairness only risk": """SELECT f.eval_run_id FROM kavach.fairness_metric f JOIN kavach.evaluation_run r USING (eval_run_id)
             JOIN kavach.model_version mv USING (model_version_id) WHERE mv.model_name NOT IN ('risk_lr','risk_rf')""",
    }
    with admin(eval_stack) as c:
        for name, sql in inv.items():
            assert c.execute(sql).fetchall() == [], name
