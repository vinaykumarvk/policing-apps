# PostgreSQL 15 + PostGIS + pgvector (+ ltree, contrib) — stock PostgreSQL, no TimescaleDB (AM-CLOUDSQL-NOTSDB,
# 2026-12-08). Mirrors the deployment target, Google Cloud SQL for PostgreSQL 15 (extensions postgis, vector, ltree;
# no timescaledb; no shared_preload_libraries). Multi-arch (amd64/arm64): official postgres image + PGDG packages.
FROM postgres:15-bookworm
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends postgresql-15-postgis-3 postgresql-15-pgvector; \
    rm -rf /var/lib/apt/lists/*
CMD ["postgres"]
