"""One-URL local stack IQW seed (ADR-006 P6-09, D-P6-9). Throwaway data for the local journey only.

Run by one-url-up.sh inside the iqw container once /ready answers, through IQW's own ORM and database configuration
(the same route as IQW's seed_conformance.py):

    docker compose exec -T -e PYTHONPATH=/app iqw python /opt/one-url/one-url-seed-iqw.py

Police stations at real nodes of the platform hierarchy (apps/cctns-simulator/data/ap-hierarchy.json) and cases there:

  ou-ps-ntr01   NTR PS 01 (the station officer's posting)          cases ou-case-ntr01-a, ou-case-ntr01-b
  ou-ps-ntr05   NTR PS 05 (another station of the same district)   case  ou-case-ntr05
  ou-ps-nlr01   Nellore PS 01 (a station of another district)      case  ou-case-nlr01
  ou-ps-hq      no node: the tenant root ap (state level only)     case  ou-case-hq
  kit-ps-s011   the station named by platform-conformance.yaml's audit action (POST /api/v1/cases/), placed in the
                other district so the action's case never falls inside the station officer's scope

The station officer (ap...ps_28130001) sees the two NTR PS 01 cases; the state officer (ap) sees every case.
Idempotent; refuses to run unless APP_ENV is development or test.
"""

from __future__ import annotations

import asyncio
import os
import sys

NTR01 = "ap.cpt_vjwd.dst_2813.sdv_281301.cir_28130101.ps_28130001"
NTR05 = "ap.cpt_vjwd.dst_2813.sdv_281301.cir_28130102.ps_28130005"
NLR01 = "ap.rng_guntur.dst_2818.sdv_281801.cir_28180101.ps_28180001"

STATIONS = (
    {"id": "ou-ps-ntr01", "station_code": "OU-NTR01", "name": "NTR PS 01", "district": "NTR", "node_path": NTR01},
    {"id": "ou-ps-ntr05", "station_code": "OU-NTR05", "name": "NTR PS 05", "district": "NTR", "node_path": NTR05},
    {"id": "ou-ps-nlr01", "station_code": "OU-NLR01", "name": "Nellore PS 01", "district": "Nellore", "node_path": NLR01},
    {"id": "ou-ps-hq", "station_code": "OU-HQ", "name": "State HQ", "district": None, "node_path": "ap"},
    {"id": "kit-ps-s011", "station_code": "OU-KIT-S011", "name": "Audit probe station", "district": "Nellore", "node_path": NLR01},
)
CASES = (
    {"id": "ou-case-ntr01-a", "petition_no": "OU/PET/0001", "police_station_id": "ou-ps-ntr01"},
    {"id": "ou-case-ntr01-b", "petition_no": "OU/PET/0002", "police_station_id": "ou-ps-ntr01"},
    {"id": "ou-case-ntr05", "petition_no": "OU/PET/0003", "police_station_id": "ou-ps-ntr05"},
    {"id": "ou-case-nlr01", "petition_no": "OU/PET/0004", "police_station_id": "ou-ps-nlr01"},
    {"id": "ou-case-hq", "petition_no": "OU/PET/0005", "police_station_id": "ou-ps-hq"},
)


async def seed() -> int:
    from database import get_session_factory, initialize_all_tables
    from models import Case, CaseStatus, CaseType, PoliceStation

    await initialize_all_tables()
    factory = await get_session_factory()
    async with factory() as session:
        for station in STATIONS:
            existing = await session.get(PoliceStation, station["id"])
            if existing is None:
                session.add(PoliceStation(**station, state="AP", is_active=True))
            elif existing.node_path != station["node_path"]:
                existing.node_path = station["node_path"]
        await session.flush()
        for case in CASES:
            if await session.get(Case, case["id"]) is None:
                session.add(
                    Case(
                        **case,
                        case_type=CaseType.Petition,
                        status=CaseStatus.Complaint_Received,
                        brief_facts="One-URL local stack fixture record.",
                    )
                )
        await session.commit()
    return len(CASES)


def main() -> int:
    env = (os.getenv("APP_ENV") or os.getenv("ENVIRONMENT") or "").strip().lower()
    if env not in {"development", "test"}:
        print("one-url-seed-iqw: refusing to seed outside APP_ENV=development/test", file=sys.stderr)
        return 2
    count = asyncio.run(seed())
    print(f"one-url-seed-iqw: {len(STATIONS)} stations, {count} cases present")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
