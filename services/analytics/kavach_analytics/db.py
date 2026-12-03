"""Database access (LLD FR-010 §2, D-4).

- `connect(settings)`: the analytics store (ANALYTICS_DATABASE_URL, login kavach_analytics, DML-only). Used by the HTTP
  app, the scheduler and train.py's registration step.
- `truth_connect(settings)`: cctns_sim through the kavach_eval role (CCTNS_TRUTH_DATABASE_URL). Offline jobs only
  (train.py, FR-013 evaluate.py); app.py and scheduler.py never reference it (TC-029 scans their AST).

Connections are opened per unit of work (the service is internal and low-volume; psycopg_pool is not a registered
dependency).
"""
from __future__ import annotations

import psycopg

from .config import ConfigError, Settings

APPLICATION_NAME = "kavach-analytics"


def _open(url: str, autocommit: bool = False, app_name: str = APPLICATION_NAME) -> psycopg.Connection:
    return psycopg.connect(url, autocommit=autocommit, application_name=app_name, connect_timeout=10)


def connect(settings: Settings, autocommit: bool = False) -> psycopg.Connection:
    if not settings.database_url:
        raise ConfigError("ANALYTICS_DATABASE_URL")
    return _open(settings.database_url, autocommit)


def truth_connect(settings: Settings) -> psycopg.Connection:
    """Read-only role kavach_eval on cctns_sim; the session is additionally set READ ONLY."""
    if not settings.truth_database_url:
        raise ConfigError("CCTNS_TRUTH_DATABASE_URL")
    conn = _open(settings.truth_database_url, autocommit=True, app_name=APPLICATION_NAME + "-offline")
    conn.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
    return conn
