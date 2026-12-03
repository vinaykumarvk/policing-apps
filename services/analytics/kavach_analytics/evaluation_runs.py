"""Serving-side evaluation runs (INT-ANALYTICS AN-006 / AN-007; LLD FR-013 §5.2, §5.4, D-1, D-2).

AN-006 creates the RUNNING row synchronously (start) and hands the run to a single worker thread (max_workers=1, so a
second run queues behind the first; the kavach-api watchdog counts from started_at). The worker executes the run in a
child process — `python -m kavach_analytics.evaluate --run-id <id>` — so the serving process itself never opens the
evaluation (truth) database (FR-010 TC-029); the child inherits this process's environment.
"""
from __future__ import annotations

import logging
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import psycopg

from . import eval_sets
from .eval_sets import ANALYTICS_MODELS

log = logging.getLogger("kavach_analytics.evaluation_runs")
SERVICE_DIR = Path(__file__).resolve().parents[1]
_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="eval")


class StartError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def start(conn, eval_run_id: str, model_version_id: str, eval_set_id: str, triggered_by: str) -> dict:
    """LLD §5.2 — the RUNNING row (T-ER start, actor evaluate.py). StartError 404 / 400 / 409."""
    with conn.cursor() as cur:
        cur.execute("SELECT model_name, model_type, version FROM kavach.model_version WHERE model_version_id = %s",
                    (model_version_id,))
        mv = cur.fetchone()
    if mv is None:
        raise StartError(404, "NOT_FOUND", "model version not found")
    name, mtype, version = mv
    if mtype == "LLM_ROUTE" or name not in ANALYTICS_MODELS:
        raise StartError(400, "VALIDATION_ERROR", "LLM routes are evaluated by the accuracy suites")
    st = eval_sets.get_set(conn, eval_set_id)
    if st is None:
        raise StartError(404, "NOT_FOUND", "evaluation set not found")
    if st["name"] != eval_sets.family_of(name):
        raise StartError(400, "VALIDATION_ERROR", "evaluation set belongs to another model family")
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute("""INSERT INTO kavach.evaluation_run (eval_run_id, model_version_id, eval_set_id, dataset_provenance,
                                                                  status, triggered_by)
                               SELECT %s, %s, s.eval_set_id, s.provenance, 'RUNNING', %s FROM kavach.evaluation_set s
                                WHERE s.eval_set_id = %s
                               RETURNING eval_run_id::text, started_at""",
                            (eval_run_id, model_version_id, triggered_by, eval_set_id))
                r = cur.fetchone()
    except psycopg.errors.UniqueViolation:
        raise StartError(409, "EVALUATION_RUN_IN_PROGRESS", "an evaluation run is already RUNNING for this version and set") from None
    except psycopg.errors.ForeignKeyViolation:
        raise StartError(404, "NOT_FOUND", "model version or set not found") from None
    if r is None:
        raise StartError(404, "NOT_FOUND", "evaluation set not found")
    log.info("EVALUATION_RUN_STARTED", extra={"evalRunId": eval_run_id, "modelName": name, "version": version,
                                              "evalSetVersion": st["version"], "triggeredBy": triggered_by})
    return {"evalRunId": r[0], "startedAt": r[1].isoformat()}


def _execute(eval_run_id: str) -> int:
    try:
        r = subprocess.run([sys.executable, "-m", "kavach_analytics.evaluate", "--run-id", eval_run_id], cwd=SERVICE_DIR,
                           capture_output=True, text=True)
    except Exception as e:  # noqa: BLE001 — the run stays RUNNING; the kavach-api watchdog aborts it (§5.4)
        log.error("EVALUATION_RUN_FAILED", extra={"evalRunId": eval_run_id, "reason": type(e).__name__})
        return -1
    if r.returncode not in (0, 1):
        # the child's JSON log lines carry reason codes / error types only (never connection strings or row values)
        tail = [ln for ln in (r.stderr or "").splitlines() if "EVALUATION_RUN_FAILED" in ln or "EVAL_SET_HASH_MISMATCH" in ln][-2:]
        log.error("EVALUATION_RUN_FAILED", extra={"evalRunId": eval_run_id, "reason": f"exit {r.returncode}",
                                                  "child_log": tail})
    return r.returncode


def submit(eval_run_id: str):
    return _executor.submit(_execute, eval_run_id)


def read(conn, eval_run_id: str) -> dict | None:
    """AN-007 → {status, passed, metrics[], fairness[], uatReportUri} from the DB."""
    r = conn.execute("SELECT status, passed, uat_report_uri FROM kavach.evaluation_run WHERE eval_run_id = %s",
                     (eval_run_id,)).fetchone()
    if r is None:
        return None
    metrics = conn.execute("""SELECT metric, series_key, value::float8, baseline_value::float8, threshold::float8
                                FROM kavach.evaluation_metric WHERE eval_run_id = %s ORDER BY metric, series_key""",
                           (eval_run_id,)).fetchall()
    fairness = conn.execute("""SELECT group_dimension, group_value, metric, value::float8, support FROM kavach.fairness_metric
                                WHERE eval_run_id = %s ORDER BY group_dimension, group_value, metric""",
                            (eval_run_id,)).fetchall()
    return {
        "status": r[0], "passed": r[1], "uatReportUri": r[2],
        "metrics": [{"metric": m, "seriesKey": k, "value": v, "baselineValue": b, "threshold": t, "label": "synthetic"}
                    for m, k, v, b, t in metrics],
        "fairness": [{"groupDimension": d, "groupValue": g, "metric": m, "value": v, "support": s, "label": "synthetic"}
                     for d, g, m, v, s in fairness],
    }
