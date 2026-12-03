"""lld/FR-013-tests.md TC-001..TC-004, TC-006 (AC-013-1, D-5, D-6) — evaluation-set families, versions and hashes.

TC-003 changes the cctns_sim data (5 FIRs dated 2025-06), so it is the LAST case of this module; later modules use the
then-latest set versions (whose hash matches the changed data)."""
from __future__ import annotations

import logging
import re

import psycopg
import pytest

from kavach_analytics import eval_sets, evaluate

from .eval_helpers import (admin, analytics, migrator, classifier_result, clean, metric_rows, model_version, run_row, settings,
                           start, status_of, stub)

pytestmark = pytest.mark.evaldb


def _sets(stack):
    with admin(stack) as c:
        return c.execute("""SELECT name, version, sha256, provenance, generator_run_id::text, split_rule
                              FROM kavach.evaluation_set WHERE name LIKE '%%-holdout' ORDER BY name, version""").fetchall()


def _holdout_run_id(stack) -> str:
    with psycopg.connect(stack.cctns_admin) as c:
        return c.execute("SELECT run_id::text FROM cctns_truth.generator_run WHERE profile = 'holdout'").fetchone()[0]


def _register(stack):
    with analytics(stack) as conn, psycopg.connect(stack.truth_url, autocommit=True) as truth:
        return eval_sets.register_sets(conn, truth)


def test_tc001_register_analytics_sets(eval_stack):
    out = _register(eval_stack)
    assert {o["name"] for o in out} == set(eval_sets.FAMILIES)
    rows = _sets(eval_stack)
    assert [(r[0], r[1]) for r in rows] == [("anomaly-holdout", "v1"), ("forecast-holdout", "v1"),
                                            ("hotspot-holdout", "v1"), ("risk-holdout", "v1")]
    hold = _holdout_run_id(eval_stack)
    for name, _v, sha, prov, gen, rule in rows:
        assert re.fullmatch(r"[0-9a-f]{64}", sha)
        assert prov == "synthetic" and gen == hold
        assert rule == eval_sets.SPLIT_RULES[name]
    assert len({r[2] for r in rows}) == 4  # every family hashes a different frame


def test_tc002_reregister_unchanged_adds_nothing(eval_stack):
    before = _sets(eval_stack)
    out = _register(eval_stack)
    assert all(not o["created"] for o in out)
    assert _sets(eval_stack) == before


def test_tc004_sha_deterministic(eval_stack):
    with psycopg.connect(eval_stack.truth_url, autocommit=True) as truth:
        run = eval_sets.holdout_run(truth)
        a = eval_sets.build_frames(truth, "risk-holdout", run)
        b = eval_sets.build_frames(truth, "risk-holdout", run)
    assert a.sha256 == b.sha256 and len(a.digests) == 3


def test_tc006_set_hash_mismatch_fails_run(eval_stack, monkeypatch, caplog):
    clean(eval_stack)
    calls = stub(monkeypatch, "risk-holdout", classifier_result())
    mv = model_version(eval_stack, "risk_lr")
    with admin(eval_stack) as c:  # tamper: the registered hash no longer describes the data
        orig = c.execute("SELECT sha256 FROM kavach.evaluation_set WHERE name = 'risk-holdout' AND version = 'v1'").fetchone()[0]
        c.execute("UPDATE kavach.evaluation_set SET sha256 = %s WHERE name = 'risk-holdout' AND version = 'v1'", ("f" * 64,))
    try:
        rid = start(eval_stack, mv, "risk-holdout")
        with caplog.at_level(logging.ERROR, logger="kavach_analytics.evaluate"):
            r = evaluate.run_evaluation(settings(eval_stack), rid)
        assert r["status"] == "FAILED" and r["reason"] == "EVAL_SET_HASH_MISMATCH"
        row = run_row(eval_stack, rid)
        assert row["status"] == "FAILED" and row["finished_at"] is not None and row["passed"] is None
        assert metric_rows(eval_stack, rid) == []
        assert status_of(eval_stack, mv) == "CANDIDATE"
        assert calls == []  # the protocol never ran on unverified data
        assert any(rec.getMessage() == "EVAL_SET_HASH_MISMATCH" for rec in caplog.records)
    finally:
        with admin(eval_stack) as c:
            c.execute("UPDATE kavach.evaluation_set SET sha256 = %s WHERE name = 'risk-holdout' AND version = 'v1'", (orig,))


def test_tc003_reregister_after_data_change(eval_stack):
    before = {r[0]: r for r in _sets(eval_stack)}
    # fixture in place of FR-002 inject.ts with a date override: 5 FIRs copied from existing ones, re-dated 2025-06
    with psycopg.connect(eval_stack.cctns_admin, autocommit=True) as c:
        c.execute("""
          DO $$
          DECLARE f record; n int := 0; new_id bigint;
          BEGIN
            FOR f IN SELECT r.*, d.crime_head_cd AS head FROM cctns.t_fir_registration r
                       JOIN cctns.t_crime_details d USING (fir_id)
                      WHERE r.fir_reg_dt >= '2025-01-01' ORDER BY r.fir_id LIMIT 5 LOOP
              n := n + 1;
              INSERT INTO cctns.t_fir_registration (fir_reg_num, ps_cd, fir_reg_dt, occ_lat, occ_long, occ_geo_prec_cd)
              VALUES (f.ps_cd || '/2025/' || (99900 + n), f.ps_cd, timestamp '2025-06-10 10:00' + n * interval '1 hour',
                      f.occ_lat, f.occ_long, f.occ_geo_prec_cd)
              RETURNING fir_id INTO new_id;
              INSERT INTO cctns.t_crime_details (fir_id, crime_head_cd) VALUES (new_id, f.head);
            END LOOP;
          END $$""")
    out = _register(eval_stack)
    assert all(o["created"] and o["version"] == "v2" for o in out)
    rows = _sets(eval_stack)
    after_v1 = {r[0]: r for r in rows if r[1] == "v1"}
    assert after_v1 == before  # v1 unchanged
    for r in rows:
        if r[1] == "v2":
            assert r[2] != before[r[0]][2]
