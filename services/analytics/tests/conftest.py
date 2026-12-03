"""DB fixture (TH-DB-READY): `pytest -m db` builds fresh throwaway databases through kavach_analytics.devenv
(p15-analytics-test-* on 127.0.0.1:57520/57521; kavach DB via the real migrate runner + station scope, cctns_sim via
bootstrap + migrate + generator seed 42 / 20 000 FIRs / train profile) and removes them afterwards. If they cannot be
built the DB tests FAIL (never skip)."""
from __future__ import annotations

import pytest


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
