"""Top-level crime heads (LLD FR-010 D-1; FR-002 D-4): head = split_part(crime_head_cd, '_', 1)."""
from __future__ import annotations

TOP_HEADS: tuple[str, ...] = ("BOD", "PRP", "CAW", "ECO", "RTA", "OTH")


def top_head(code: str) -> str:
    """`PRP_THF` → `PRP`; `OTH` → `OTH`; an unknown prefix raises ValueError."""
    if not isinstance(code, str) or code == "":
        raise ValueError(f"crime head code must be a non-empty string, got {code!r}")
    prefix = code.split("_", 1)[0]
    if prefix not in TOP_HEADS:
        raise ValueError(f"unknown crime head prefix in {code!r}")
    return prefix
