"""DB fixture (TH-DB-READY): `pytest -m db` builds fresh throwaway databases through kavach_analytics.devenv
(p15-analytics-test-* on 127.0.0.1:57520/57521; kavach DB via the real migrate runner + station scope, cctns_sim via
bootstrap + migrate + generator seed 42 / 20 000 FIRs / train profile) and removes them afterwards. If they cannot be
built the DB tests FAIL (never skip).

FR-013 (P17): `evaldb` cases use their own throwaway pair p17-analytics-test-* (127.0.0.1:57720/57721) with the small
fixture of lld/FR-013-tests.md Setup — train seed 42 / 30 000 FIRs and holdout seed 43 / 10 000 FIRs. The default
`pytest -q` (TS-FR010-UNIT-01) stays database-free: evaldb cases are collected only when their file is named on the
command line (the P17 verification command) or `-m` names evaldb; they are never silently skipped once selected."""
from __future__ import annotations

from pathlib import Path

import pytest


def pytest_collection_modifyitems(config, items):
    mexpr = config.getoption("markexpr") or ""
    if "evaldb" in mexpr:
        return
    named = {Path(a.split("::")[0]).resolve() for a in config.args if a.split("::")[0].endswith(".py")}
    keep, drop = [], []
    for it in items:
        if it.get_closest_marker("evaldb") and Path(str(it.fspath)).resolve() not in named:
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
