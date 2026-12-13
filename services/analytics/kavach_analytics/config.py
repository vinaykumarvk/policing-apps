"""Settings and JSON logging (LLD FR-010 §10, §12; env-contract).

Variables (all declared in contracts/env-contract.yaml for services/analytics):
  ANALYTICS_DATABASE_URL   kavach DB login kavach_analytics (DML-only; group kavach_analytics_runtime)
  CCTNS_TRUTH_DATABASE_URL kavach_eval role on cctns_sim — offline train.py / evaluate.py only, never app/scheduler
  ANALYTICS_SERVICE_TOKEN  bearer secret shared with kavach-api (≥ 32 chars)
  ANALYTICS_ARTIFACT_DIR   model artefact volume (default /var/lib/kavach/artifacts)
  PORT                     HTTP port (default 8000)
  NODE_ENV                 "production" refuses the local throwaway-database fallback of the offline CLIs
A missing required variable exits 1 naming the variable (never its value).
"""
from __future__ import annotations

import json
import logging
import os
import sys
from dataclasses import dataclass

from opentelemetry import trace as otel_trace


def log_fields() -> dict[str, str]:
    """ADR-006 D-P7-1: trace_id / span_id of the active span for log lines ({} outside a span)."""
    ctx = otel_trace.get_current_span().get_span_context()
    if not ctx.is_valid:
        return {}
    return {"trace_id": format(ctx.trace_id, "032x"), "span_id": format(ctx.span_id, "016x")}

DEFAULT_ARTIFACT_DIR = "/var/lib/kavach/artifacts"
MIN_TOKEN_LEN = 32


class ConfigError(Exception):
    def __init__(self, variable: str, problem: str = "is required"):
        super().__init__(f"{variable} {problem}")
        self.variable = variable


@dataclass(frozen=True)
class Settings:
    database_url: str | None
    truth_database_url: str | None
    service_token: str | None
    artifact_dir: str
    port: int
    node_env: str | None

    def require(self, *names: str) -> "Settings":
        for n in names:
            if n == "ANALYTICS_DATABASE_URL" and not self.database_url:
                raise ConfigError(n)
            if n == "CCTNS_TRUTH_DATABASE_URL" and not self.truth_database_url:
                raise ConfigError(n)
            if n == "ANALYTICS_SERVICE_TOKEN":
                if not self.service_token:
                    raise ConfigError(n)
                if len(self.service_token) < MIN_TOKEN_LEN:
                    raise ConfigError(n, f"must be at least {MIN_TOKEN_LEN} characters")
        return self

    @property
    def production(self) -> bool:
        return (self.node_env or "").lower() == "production"


def load_settings() -> Settings:
    port_raw = os.environ.get("PORT") or "8000"
    try:
        port = int(port_raw)
        if not 1 <= port <= 65535:
            raise ValueError
    except ValueError:
        raise ConfigError("PORT", "must be an integer 1..65535") from None
    return Settings(
        database_url=os.environ.get("ANALYTICS_DATABASE_URL") or None,
        truth_database_url=os.environ.get("CCTNS_TRUTH_DATABASE_URL") or None,
        service_token=os.environ.get("ANALYTICS_SERVICE_TOKEN") or None,
        artifact_dir=os.environ.get("ANALYTICS_ARTIFACT_DIR") or DEFAULT_ARTIFACT_DIR,
        port=port,
        node_env=os.environ.get("NODE_ENV") or None,
    )


def fatal(err: ConfigError) -> None:
    print(f"FATAL: {err}", file=sys.stderr)
    sys.exit(1)


# ───────────── logging (§12): JSON lines, stdlib only ─────────────

_STD = set(vars(logging.LogRecord("x", 0, "", 0, "", None, None))) | {"message", "asctime"}


class JsonFormatter(logging.Formatter):
    """One JSON object per line. Extra fields come from `extra=`; callers never pass person references, names,
    tokens or SQL rows (no PII in logs)."""

    def format(self, record: logging.LogRecord) -> str:
        out = {"level": record.levelname.lower(), "logger": record.name, "message": record.getMessage(),
               "time": self.formatTime(record, "%Y-%m-%dT%H:%M:%S")}
        out.update(log_fields())  # ADR-006 D-P7-1: trace_id / span_id of the active span
        for k, v in record.__dict__.items():
            if k not in _STD and not k.startswith("_"):
                out[k] = v
        if record.exc_info and record.levelno >= logging.ERROR:
            out["exception"] = record.exc_info[0].__name__ if record.exc_info[0] else None
        return json.dumps(out, default=str)


def setup_logging(level: int = logging.INFO) -> None:
    root = logging.getLogger("kavach_analytics")
    if any(isinstance(h.formatter, JsonFormatter) for h in root.handlers):
        return
    h = logging.StreamHandler(sys.stderr)
    h.setFormatter(JsonFormatter())
    root.addHandler(h)
    root.setLevel(level)
    root.propagate = True
