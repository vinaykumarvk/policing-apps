"""Evaluation-set families and registration (LLD FR-013 §4.1, §4.2, D-5, D-6; AC-013-1).

A set version describes the *canonical evaluation frame* of a family: exactly the inputs its FR-010 §7 protocol reads,
taken from cctns_sim through the read-only evaluation role (kavach_eval; offline connection only):
  FIRs 2022-01-01 .. 2025-12-31 (fit windows reach back into the train period), for risk also the accused rows
  (index FIRs in the holdout period + the 1095 days of priors before it), plus the family's planted labels of the
  holdout generator run (cctns_truth.hotspot / anomaly_station_week / repeat_offender; run_id and surrogate ids excluded).

sha256 = sha256 over the FR-010 §6.5 frame digests (registry.sha256_frame: sorted, CSV, float %.6f) of the frames in the
order FIRs, accused, labels, joined by "\n". The same frames are re-read and re-hashed at every run (D-6); the protocols
evaluate exactly these frames.
"""
from __future__ import annotations

import hashlib
import json
import logging
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from pathlib import Path

import pandas as pd

from . import risk
from .common import frames
from .common.registry import sha256_frame

log = logging.getLogger("kavach_analytics.eval_sets")

THRESHOLDS_FILE = Path(__file__).resolve().parent / "data" / "thresholds.json"

FAMILIES = ("hotspot-holdout", "forecast-holdout", "anomaly-holdout", "risk-holdout")
LLM_FAMILIES = ("llm-sealed", "llm-mixed")
ANALYTICS_MODELS = ("hotspot_dbscan", "hotspot_kmeans", "hotspot_kde", "forecast_sarima", "anomaly_iforest", "anomaly_poisson",
                    "risk_lr", "risk_rf")
LLM_MODELS = ("NL_TO_SQL", "HYBRID_ROUTER")

FRAME_START = date(2022, 1, 1)
TEST_START = date(2025, 1, 1)  # holdout profile period (FR-010 §7 "Common")
TEST_END_EXCL = date(2026, 1, 1)

SPLIT_RULES = {  # LLD §4.2 step 4 — stored verbatim
    "hotspot-holdout": ("Train profile 2022-01-01..2024-12-31 IST; test = holdout profile 2025 in 13 four-week windows; "
                        "each window predicted from the 8 weeks before it; test strictly after fit data; no random split."),
    "forecast-holdout": ("Rolling origin every 4 weeks over holdout 2025 (13 origins, horizon 4); model fitted only on weeks "
                         "before each origin; MASE scaled by in-sample seasonal-naive (lag 52) MAE on 2022-2024."),
    "anomaly-holdout": ("Detector and threshold fitted on train profile 2022-2024; scored on every station x head x week of "
                        "holdout 2025."),
    "risk-holdout": ("Models and threshold fitted on persons whose first index FIR is in 2022-2024; tested on persons whose "
                     "first index FIR is in holdout 2025."),
}


def load_thresholds() -> dict:
    return json.loads(THRESHOLDS_FILE.read_text(encoding="utf-8"))


def family_of(model_name: str) -> str:
    m = load_thresholds()["models"].get(model_name)
    if m is None:
        raise KeyError(model_name)
    return m["family"]


class NoHoldoutRun(Exception):
    pass


@dataclass
class HoldoutRun:
    run_id: str
    seed: int
    params: dict


@dataclass
class EvalFrames:
    family: str
    run: HoldoutRun
    firs: pd.DataFrame
    accused: pd.DataFrame | None
    labels: pd.DataFrame
    digests: list[str] = field(default_factory=list)

    @property
    def sha256(self) -> str:
        return hashlib.sha256("\n".join(self.digests).encode("ascii")).hexdigest()


def _q(conn, sql: str, params=None) -> pd.DataFrame:
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return pd.DataFrame(cur.fetchall(), columns=[d.name for d in cur.description])


def holdout_run(truth, run_id: str | None = None) -> HoldoutRun:
    """The newest holdout generator run (LLD §4.2 step 1), or the given one (a registered set's generator_run_id)."""
    if run_id is None:
        df = _q(truth, """SELECT run_id::text AS run_id, seed, params FROM cctns_truth.generator_run
                           WHERE profile = 'holdout' ORDER BY created_at DESC LIMIT 1""")
    else:
        df = _q(truth, """SELECT run_id::text AS run_id, seed, params FROM cctns_truth.generator_run
                           WHERE profile = 'holdout' AND run_id = %s""", (run_id,))
    if len(df) == 0:
        raise NoHoldoutRun("no holdout generator run")
    r = df.iloc[0]
    return HoldoutRun(str(r["run_id"]), int(r["seed"]), r["params"] if isinstance(r["params"], dict) else {})


def _dt(d: date) -> datetime:
    return datetime.combine(d, datetime.min.time())


def load_labels(truth, family: str, run_id: str) -> pd.DataFrame:
    if family == "hotspot-holdout":
        return _q(truth, """SELECT crime_head_cd, centre_lat::float8 AS centre_lat, centre_long::float8 AS centre_long,
                                   radius_m, active_from, active_to
                              FROM cctns_truth.hotspot WHERE run_id = %s
                             ORDER BY crime_head_cd, centre_lat, centre_long, active_from""", (run_id,))
    if family == "anomaly-holdout":
        return _q(truth, """SELECT ps_cd, crime_head_cd, week_start FROM cctns_truth.anomaly_station_week
                             WHERE run_id = %s ORDER BY ps_cd, crime_head_cd, week_start""", (run_id,))
    if family == "risk-holdout":
        return _q(truth, """SELECT person_id::text AS person_ref FROM cctns_truth.repeat_offender
                             WHERE run_id = %s ORDER BY person_id""", (run_id,))
    if family == "forecast-holdout":
        return pd.DataFrame(columns=["none"])
    raise KeyError(family)


class FrameCache:
    """Shares the (large) FIR frame between families inside ONE registration or run call; never across calls."""

    def __init__(self, truth):
        self.truth = truth
        self._firs: pd.DataFrame | None = None

    def firs(self) -> pd.DataFrame:
        if self._firs is None:
            self._firs = frames.load_firs_cctns(self.truth, _dt(FRAME_START), _dt(TEST_END_EXCL))
        return self._firs


def build_frames(truth, family: str, run: HoldoutRun, cache: FrameCache | None = None) -> EvalFrames:
    cache = cache or FrameCache(truth)
    firs = cache.firs()
    accused = None
    if family == "risk-holdout":
        accused = frames.load_accused_cctns(truth, _dt(TEST_START) - timedelta(days=risk.PRIOR_MAX_DAYS), _dt(TEST_END_EXCL))
    labels = load_labels(truth, family, run.run_id)
    digests = [sha256_frame(firs)]
    if accused is not None:
        digests.append(sha256_frame(accused))
    digests.append(sha256_frame(labels))
    return EvalFrames(family, run, firs, accused, labels, digests)


def latest_set(conn, family: str) -> dict | None:
    with conn.cursor() as cur:
        cur.execute("""SELECT eval_set_id::text, name, version, sha256, provenance, generator_run_id::text, split_rule
                         FROM kavach.evaluation_set WHERE name = %s
                        ORDER BY substring(version from 2)::int DESC LIMIT 1""", (family,))
        r = cur.fetchone()
    if r is None:
        return None
    return dict(zip(("eval_set_id", "name", "version", "sha256", "provenance", "generator_run_id", "split_rule"), r))


def get_set(conn, eval_set_id: str) -> dict | None:
    with conn.cursor() as cur:
        cur.execute("""SELECT eval_set_id::text, name, version, sha256, provenance, generator_run_id::text, split_rule
                         FROM kavach.evaluation_set WHERE eval_set_id = %s""", (eval_set_id,))
        r = cur.fetchone()
    if r is None:
        return None
    return dict(zip(("eval_set_id", "name", "version", "sha256", "provenance", "generator_run_id", "split_rule"), r))


def register_sets(conn, truth, families: tuple[str, ...] = FAMILIES) -> list[dict]:
    """LLD §4.2: one new version per family whose canonical frame hash differs from the latest version's."""
    run = holdout_run(truth)
    cache = FrameCache(truth)
    out = []
    for fam in families:
        ef = build_frames(truth, fam, run, cache)
        sha = ef.sha256
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute("SELECT pg_advisory_xact_lock(hashtext('evaluation_set:' || %s))", (fam,))
                cur_latest = latest_set(conn, fam)
                if cur_latest is not None and cur_latest["sha256"] == sha:
                    out.append({"name": fam, "version": cur_latest["version"], "sha256": sha, "created": False,
                                "evalSetId": cur_latest["eval_set_id"]})
                    continue
                n = 0 if cur_latest is None else int(cur_latest["version"][1:])
                version = f"v{n + 1}"
                cur.execute("""INSERT INTO kavach.evaluation_set (name, version, sha256, provenance, generator_run_id, split_rule)
                               VALUES (%s, %s, %s, 'synthetic', %s, %s) RETURNING eval_set_id::text""",
                            (fam, version, sha, run.run_id, SPLIT_RULES[fam]))
                set_id = cur.fetchone()[0]
        log.info("evaluation set registered", extra={"set_name": fam, "version": version, "generator_run_id": run.run_id})
        out.append({"name": fam, "version": version, "sha256": sha, "created": True, "evalSetId": set_id})
    return out
