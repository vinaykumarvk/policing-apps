"""In-process scheduler (LLD FR-010 §9). Times in Asia/Kolkata; one run at a time per job name across instances via
pg_try_advisory_lock(hashtext('analytics.job.' || name)) held on a dedicated session (not acquired → skip, logged).
No serving version for a job's model → the job logs NO_APPROVED_MODEL and does nothing. Never opens the truth DB.

| job               | when                 | action                                                          |
| refresh-weekly-mv | every 15 min         | analytics.refresh_weekly_counts() (non-concurrent first, then CONCURRENTLY) |
| daily-trends      | 01:00                | AN-002 logic for all series                                     |
| daily-anomalies   | 01:00 (after trends) | AN-003 for the last complete week + any of the 12 before without rows |
| daily-hotspots    | 01:30                | §6.1 precompute: every district × {all, PRP, BOD, CAW}, last 28 days, 3 methods |
Risk scoring (02:00) runs in the kavach-api worker (LLD §8).
"""
from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta
from typing import Callable

from . import anomaly, hotspots, trends
from .common.registry import NoApprovedModel, serving_anomaly_version, serving_version
from .common.weeks import IST, last_complete_week
from .config import Settings
from .db import connect

log = logging.getLogger("kavach_analytics.scheduler")

MV_INTERVAL = timedelta(minutes=15)
DAILY = {"daily-trends": (1, 0), "daily-anomalies": (1, 0), "daily-hotspots": (1, 30)}
ORDER = ["refresh-weekly-mv", "daily-trends", "daily-anomalies", "daily-hotspots"]


def job_refresh_weekly_mv(conn, settings: Settings, now: datetime) -> dict:
    with conn.cursor() as cur:
        cur.execute("SELECT ispopulated FROM pg_matviews WHERE schemaname = 'analytics' AND matviewname = 'mv_weekly_counts'")
        r = cur.fetchone()
        populated = bool(r and r[0])
        cur.execute("SELECT analytics.refresh_weekly_counts()")
    mode = "CONCURRENTLY" if populated else "REFRESH"
    return {"mode": mode}


def job_daily_trends(conn, settings: Settings, now: datetime) -> dict:
    return trends.run_compute(conn, None, None, now)


def job_daily_anomalies(conn, settings: Settings, now: datetime) -> dict:
    mv = serving_anomaly_version(conn)  # anomaly_iforest, else anomaly_poisson (AM-010-2)
    if mv is None:
        raise NoApprovedModel("anomaly")
    last = last_complete_week(now)
    weeks = [last - timedelta(weeks=i) for i in range(12, 0, -1)]
    with conn.cursor() as cur:
        cur.execute("SELECT DISTINCT week_start FROM analytics.anomaly_result WHERE model_version_id = %s AND week_start = ANY(%s)",
                    (mv["model_version_id"], weeks))
        have = {r[0] for r in cur.fetchall()}
    todo = [w for w in weeks if w not in have] + [last]
    flagged = 0
    for w in todo:
        flagged += anomaly.run_compute(conn, w, settings.artifact_dir, now)["flagged"]
    return {"weeks": len(todo), "flagged": flagged}


def job_daily_hotspots(conn, settings: Settings, now: datetime) -> dict:
    """Idempotent per IST day: an (area, method, head) already precomputed since today's 01:30 for the serving version is
    skipped, so a second instance (after the lock is released) or a restart never duplicates the day's rows."""
    window_to = now
    window_from = now - timedelta(days=28)
    since = now.replace(hour=DAILY["daily-hotspots"][0], minute=DAILY["daily-hotspots"][1], second=0, microsecond=0)
    rows = 0
    skipped = []
    for method in hotspots.METHODS:
        mv = serving_version(conn, hotspots.MODEL_FOR_METHOD[method])
        if mv is None:
            skipped.append(method)
            continue
        for d in trends.districts(conn):
            for head in (None, "PRP", "BOD", "CAW"):
                done = conn.execute(
                    """SELECT 1 FROM analytics.hotspot_result WHERE model_version_id = %s AND area_path = %s::ltree
                         AND method = %s AND crime_head_cd IS NOT DISTINCT FROM %s AND computed_at >= %s LIMIT 1""",
                    (mv["model_version_id"], d, method, head, since)).fetchone()
                if done:
                    continue
                rows += hotspots.run_compute(conn, d, window_from, window_to, method, head, None)["rows"]
    if skipped and len(skipped) == len(hotspots.METHODS):
        raise NoApprovedModel("hotspot_*")
    return {"rows_written": rows, "methods_without_approved_model": skipped}


RUNNERS: dict[str, Callable] = {
    "refresh-weekly-mv": job_refresh_weekly_mv,
    "daily-trends": job_daily_trends,
    "daily-anomalies": job_daily_anomalies,
    "daily-hotspots": job_daily_hotspots,
}


class Scheduler:
    def __init__(self, settings: Settings, clock: Callable[[], datetime] | None = None,
                 runners: dict[str, Callable] | None = None, tick_seconds: float = 30.0):
        self.settings = settings
        self.clock = clock or (lambda: datetime.now(IST))
        self.runners = dict(RUNNERS if runners is None else runners)
        self.tick_seconds = tick_seconds
        self.last_run: dict[str, datetime] = {}
        self._task: asyncio.Task | None = None
        self._stop = asyncio.Event()

    # ── one job, guarded by a session advisory lock ──
    def run_job(self, name: str) -> str:
        """RAN | SKIPPED (another instance holds the lock) | NO_APPROVED_MODEL | FAILED."""
        runner = self.runners[name]
        now = self.clock()
        t0 = time.monotonic()
        with connect(self.settings, autocommit=True) as lock_conn:
            got = lock_conn.execute("SELECT pg_try_advisory_lock(hashtext('analytics.job.' || %s))", (name,)).fetchone()[0]
            if not got:
                log.info("job skipped: lock held by another instance", extra={"job": name})
                return "SKIPPED"
            try:
                with connect(self.settings) as conn:
                    out = runner(conn, self.settings, now)
                self.last_run[name] = now
                log.info("job done", extra={"job": name, "duration_ms": int((time.monotonic() - t0) * 1000),
                                            **{k: v for k, v in (out or {}).items() if k in ("mode", "series", "flagged", "rows_written", "weeks")}})
                return "RAN"
            except NoApprovedModel as e:
                self.last_run[name] = now
                log.info("NO_APPROVED_MODEL", extra={"job": name, "model_name": e.model_name})
                return "NO_APPROVED_MODEL"
            except Exception as e:  # noqa: BLE001 — a failing job never stops the scheduler
                log.error("job failed", extra={"job": name, "error_type": type(e).__name__,
                                               "metric": "analytics_job_failures_total"})
                return "FAILED"
            finally:
                lock_conn.execute("SELECT pg_advisory_unlock(hashtext('analytics.job.' || %s))", (name,))

    def due(self, now: datetime) -> list[str]:
        out = []
        for name in ORDER:
            if name not in self.runners:
                continue
            last = self.last_run.get(name)
            if name == "refresh-weekly-mv":
                if last is None or now - last >= MV_INTERVAL:
                    out.append(name)
                continue
            hh, mm = DAILY[name]
            at = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
            if now >= at and (last is None or last < at):
                out.append(name)
        return out

    async def _loop(self) -> None:
        while not self._stop.is_set():
            for name in self.due(self.clock()):
                await asyncio.to_thread(self.run_job, name)
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.tick_seconds)
            except asyncio.TimeoutError:
                pass

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.get_event_loop().create_task(self._loop())

    async def stop(self) -> None:
        self._stop.set()
        if self._task is not None:
            await self._task
            self._task = None
