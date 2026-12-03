"""DB fixture (TH-DB-READY): `pytest -m db` builds fresh throwaway databases through kavach_analytics.devenv
(p15-analytics-test-* on 127.0.0.1:57520/57521; kavach DB via the real migrate runner + station scope, cctns_sim via
bootstrap + migrate + generator seed 42 / 20 000 FIRs / train profile) and removes them afterwards. If they cannot be
built the DB tests FAIL (never skip).

FR-013 (P17): `evaldb` cases use their own throwaway pair p17-analytics-test-* (127.0.0.1:57720/57721) with the small
fixture of lld/FR-013-tests.md Setup — train seed 42 / 30 000 FIRs and holdout seed 43 / 10 000 FIRs. The default
`pytest -q` (TS-FR010-UNIT-01) stays database-free: evaldb cases are collected only when their file is named on the
command line (the P17 verification command) or `-m` names evaldb; they are never silently skipped once selected.

FR-014 (P18): `recodb` cases (tests/test_recommend.py TC-011 AN-005 contract) use their own throwaway kavach DB
p18-analytics-reco-* (127.0.0.1:57810/57811; station scope loaded, no generated FIRs) with the same selection rule."""
from __future__ import annotations

from pathlib import Path

import pytest


# markers whose cases run only when their file is named on the command line or the -m expression names the marker
# (evaldb: FR-013 P17; recodb: FR-014 P18 AN-005 DB cases on p18-analytics-reco-*)
FILE_SELECTED_MARKERS = ("evaldb", "recodb")


def pytest_collection_modifyitems(config, items):
    mexpr = config.getoption("markexpr") or ""
    named = {Path(a.split("::")[0]).resolve() for a in config.args if a.split("::")[0].endswith(".py")}
    keep, drop = [], []
    for it in items:
        marker = next((m for m in FILE_SELECTED_MARKERS if it.get_closest_marker(m)), None)
        if marker and marker not in mexpr and Path(str(it.fspath)).resolve() not in named:
            drop.append(it)
        else:
            keep.append(it)
    if drop:
        config.hook.pytest_deselected(items=drop)
        items[:] = keep


@pytest.fixture(scope="session")
def stack():
    from kavach_analytics import devenv

    try:
        s = devenv.provision("test", firs=20000, station_scope=True)
    except Exception as e:  # noqa: BLE001
        pytest.fail(f"DB_READY=false: throwaway test databases could not be built ({type(e).__name__}: {e})", pytrace=False)
    try:
        yield s
    finally:
        devenv.teardown(s)


@pytest.fixture(scope="session")
def eval_stack():
    from kavach_analytics import devenv

    try:
        s = devenv.provision("evaltest", firs=30000, seed=42, station_scope=False, holdout_firs=10000, holdout_seed=43)
    except Exception as e:  # noqa: BLE001
        pytest.fail(f"DB_READY=false: throwaway evaluation databases could not be built ({type(e).__name__}: {e})",
                    pytrace=False)
    try:
        yield s
    finally:
        devenv.teardown(s)
