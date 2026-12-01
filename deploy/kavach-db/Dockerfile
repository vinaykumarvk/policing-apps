# PostgreSQL 16 + PostGIS + pgvector + TimescaleDB (Apache-2 "OSS" build only — no TSL features, BR-G3).
# Multi-arch (amd64/arm64): official postgres image + PGDG packages + Timescale's apt repo.
FROM postgres:16-bookworm
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg \
      postgresql-16-postgis-3 postgresql-16-pgvector; \
    curl -fsSL https://packagecloud.io/timescale/timescaledb/gpgkey | gpg --dearmor -o /usr/share/keyrings/timescaledb.gpg; \
    echo "deb [signed-by=/usr/share/keyrings/timescaledb.gpg] https://packagecloud.io/timescale/timescaledb/debian/ bookworm main" > /etc/apt/sources.list.d/timescaledb.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends timescaledb-2-oss-postgresql-16; \
    apt-get purge -y curl gnupg; apt-get autoremove -y; rm -rf /var/lib/apt/lists/*
# Apache-2 edition only: refuse to load TSL code.
CMD ["postgres", "-c", "shared_preload_libraries=timescaledb", "-c", "timescaledb.license=apache"]
