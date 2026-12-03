"""Shared fixtures for the FR-013 evaluation suites (lld/FR-013-tests.md Setup).

Every service call runs as the real logins: kavach_analytics (ANALYTICS_DATABASE_URL) and kavach_analytics as member of
kavach_eval on cctns_sim (CCTNS_TRUTH_DATABASE_URL). The superuser connection is used for TEST SETUP only (inserting
model versions in a given status, cleaning between cases, tampering a set hash). Protocols are replaced by STUBS returning
fixed ProtocolResults — the harness logic is tested without heavy models and without computing any real hold-out metric.
"""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone

import psycopg

from kavach_analytics import evaluate
from kavach_analytics.config import Settings
from kavach_analytics.protocols import FairnessRow, MetricRow, ProtocolResult

TRAIN_PERIOD = ["2022-01-01", "2024-12-31"]
ALL_ANALYTICS = ("hotspot_dbscan", "hotspot_kmeans", "hotspot_kde", "forecast_sarima", "anomaly_iforest", "anomaly_poisson",
                 "risk_lr", "risk_rf")
TYPES = {"hotspot_dbscan": "CLUSTERING", "hotspot_kmeans": "CLUSTERING", "hotspot_kde": "CLUSTERING",
         "forecast_sarima": "FORECAST", "anomaly_iforest": "ANOMALY", "anomaly_poisson": "ANOMALY", "risk_lr": "CLASSIFIER",
         "risk_rf": "CLASSIFIER"}


def settings(stack) -> Settings:
    return Settings(database_url=stack.analytics_url, truth_database_url=stack.truth_url, service_token="x" * 40,
                    artifact_dir=stack.artifact_dir, port=8000, node_env="test")


def admin(stack):
    return psycopg.connect(stack.kavach_admin, autocommit=True)


def analytics(stack, autocommit: bool = False):
    return psycopg.connect(stack.analytics_url, autocommit=autocommit)


def migrator(stack):
    """Owner login: kavach.evaluation_set INSERT is granted to no runtime role (schema-roles.sql), so set registration
    (--register-sets) runs as the kavach migrator — a CI / deploy step, like the migrations themselves."""
    return psycopg.connect(stack.migrator_url)


def clean(stack) -> None:
    with admin(stack) as c:
        c.execute("DELETE FROM kavach.evaluation_run")
        c.execute("DELETE FROM kavach.model_version WHERE model_type <> 'LLM_ROUTE'")


_tick = [0]


def model_version(stack, name: str, status: str = "CANDIDATE", version: str | None = None) -> str:
    """A registered version in a given status (test setup in place of earlier harness runs); created_at strictly
    increasing so 'newest' is well defined."""
    _tick[0] += 1
    created = datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(minutes=_tick[0])
    with admin(stack) as c:
        r = c.execute("""INSERT INTO kavach.model_version (model_name, version, model_type, status, training_data_sha256, params,
                                                           created_at)
                         VALUES (%s, %s, %s, %s, %s, %s::jsonb, %s) RETURNING model_version_id::text""",
                      (name, version or f"t{_tick[0]}", TYPES[name], status, "0" * 64,
                       json.dumps({"train_period": TRAIN_PERIOD}), created)).fetchone()
        if status != "CANDIDATE":  # AM-013-1: born CANDIDATE (insert trigger); setup moves it as earlier runs would have
            c.execute("UPDATE kavach.model_version SET status = %s WHERE model_version_id = %s", (status, r[0]))
    return r[0]


def status_of(stack, mv_id: str) -> str:
    with admin(stack) as c:
        return c.execute("SELECT status FROM kavach.model_version WHERE model_version_id = %s", (mv_id,)).fetchone()[0]


def run_row(stack, run_id: str) -> dict:
    with admin(stack) as c:
        cur = c.execute("""SELECT status, passed, finished_at, uat_report, uat_report_uri, triggered_by
                             FROM kavach.evaluation_run WHERE eval_run_id = %s""", (run_id,))
        r = cur.fetchone()
        return dict(zip([d.name for d in cur.description], r))


def metric_rows(stack, run_id: str) -> list[tuple]:
    with admin(stack) as c:
        return c.execute("""SELECT metric, series_key, value::float8, baseline_value::float8, threshold::float8
                              FROM kavach.evaluation_metric WHERE eval_run_id = %s ORDER BY metric, series_key""",
                         (run_id,)).fetchall()


def fairness_rows(stack, run_id: str) -> list[tuple]:
    with admin(stack) as c:
        return c.execute("SELECT group_dimension, group_value, metric, value::float8, support FROM kavach.fairness_metric "
                         "WHERE eval_run_id = %s", (run_id,)).fetchall()


def latest_set_id(stack, family: str) -> str:
    with admin(stack) as c:
        return c.execute("""SELECT eval_set_id::text FROM kavach.evaluation_set WHERE name = %s
                             ORDER BY substring(version from 2)::int DESC LIMIT 1""", (family,)).fetchone()[0]


def start(stack, mv_id: str, family: str, triggered_by: str = "test") -> str:
    rid = str(uuid.uuid4())
    with analytics(stack) as conn:
        evaluate.start_run(conn, rid, mv_id, latest_set_id(stack, family), triggered_by)
    return rid


# ───────────── stub protocols ─────────────

def classifier_result(precision: float = 0.85, recall: float = 0.80, fairness: list[FairnessRow] | None = None,
                      failure_modes: list[str] | None = None) -> ProtocolResult:
    return ProtocolResult(
        metrics=[MetricRow("PRECISION", precision, 0.40, 0.80), MetricRow("RECALL", recall, 0.30, 0.75),
                 MetricRow("AUC", 0.9, 0.5, None), MetricRow("FPR", 0.01, 0.0, None)],
        fairness=fairness or [], failure_modes=failure_modes or ["stub failure mode"], method="stub protocol")


def anomaly_result(precision: float = 0.85, recall: float = 0.80) -> ProtocolResult:
    return ProtocolResult(metrics=[MetricRow("PRECISION", precision, 0.5, 0.80), MetricRow("RECALL", recall, 0.4, 0.75),
                                   MetricRow("FPR", 0.001, 0.002, None)], failure_modes=["stub"], method="stub protocol")


def hotspot_result(precision: float = 0.85, recall: float = 0.80, pai: float = 3.0, kde: bool = False) -> ProtocolResult:
    if kde:
        return ProtocolResult(metrics=[MetricRow("PAI", pai, 1.0, None)], method="stub protocol")
    return ProtocolResult(metrics=[MetricRow("PRECISION_TOP_DECILE", precision, 0.1, 0.80), MetricRow("RECALL", recall, 0.5, 0.75),
                                   MetricRow("PAI", pai, 1.0, 2.0)], method="stub protocol")


def forecast_result(values: list[float], not_evaluable: int = 0) -> ProtocolResult:
    import numpy as np

    rows = []
    for i, v in enumerate(values):
        rows.append(MetricRow("MASE", v, 1.1, 1.0, f"PRP|{2800 + i:04d}{i % 7}", bool(v < 1.0)))
    for j in range(not_evaluable):
        rows.append(MetricRow("MASE", 0.0, 0.0, 1.0, f"RTA|99{j:02d}", None))
    rows.append(MetricRow("MASE", float(np.median(values)), 1.1, 1.0, "ALL", None))
    return ProtocolResult(metrics=rows, method="stub protocol")


def stub(monkeypatch, family: str, result: ProtocolResult | Exception, hook=None) -> list:
    calls = []

    def runner(mv, ef, artifact_base, should_stop):
        calls.append(mv["model_version_id"])
        if hook is not None:
            hook(should_stop)
        if isinstance(result, Exception):
            raise result
        return result, {"trainPeriod": TRAIN_PERIOD, "testPeriod": ["2025-01-01", "2025-12-31"], "stub": True}

    monkeypatch.setitem(evaluate.PROTOCOL_RUNNERS, family, runner)
    if family == "anomaly-holdout":  # anomaly_poisson has its own runner (AM-010-2); the stub replaces both
        monkeypatch.setitem(evaluate.MODEL_RUNNERS, "anomaly_poisson", runner)
    return calls
