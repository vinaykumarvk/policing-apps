#!/usr/bin/env bash
# AM-P16-BOUNDARY step 2: pinned OSM snapshot (.work/raw.json from fetch-osm-boundaries.sh) -> ap-districts.osm.geojson
#
#   bash deploy/kavach-demo/boundaries/transform.sh
#
# Open-source pipeline only: node (osm-to-lines.mjs, finalize-geojson.mjs) + PostGIS in a THROWAWAY local kavach-db
# container (no published port, random password, removed with `docker rm -f -v` on exit). Steps:
#   1. way members -> LINESTRINGs (osm-to-lines.mjs)
#   2. per relation: ST_BuildArea(ST_UnaryUnion(lines)) (rings + holes), ST_MakeValid, polygons only, ST_Multi
#   3. districts simplified as one coverage (ST_CoverageSimplify, shared borders stay shared) when GEOS >= 3.12,
#      else ST_SimplifyPreserveTopology per feature; tolerance SIMPLIFY_DEG (default 0.001 deg ~ 110 m)
#   4. GeoJSON with 5 decimals (~1 m), mapped to the police hierarchy node paths (finalize-geojson.mjs)
# The output is a Derived Database under ODbL-1.0 (share-alike); see README.md.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
WORK="$HERE/.work"
IMAGE="${KV_BOUNDARY_IMAGE:-kavach-db:pg15}"
TOL="${SIMPLIFY_DEG:-0.001}"
case "$TOL" in *[!0-9.]*|"") echo "SIMPLIFY_DEG must be a number" >&2; exit 2;; esac
[ -s "$WORK/raw.json" ] || { echo "run fetch-osm-boundaries.sh first ($WORK/raw.json missing)" >&2; exit 1; }
case "${DOCKER_HOST:-}" in ""|unix://*) ;; *) echo "refusing: DOCKER_HOST is not a local engine" >&2; exit 1;; esac

node "$HERE/osm-to-lines.mjs" "$WORK/raw.json" "$WORK"

C="kv-osm-boundary-$$-$RANDOM"
PW="$(openssl rand -hex 16)"
cleanup(){ docker rm -f -v "$C" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --name "$C" -e POSTGRES_PASSWORD="$PW" "$IMAGE" >/dev/null
for _ in $(seq 1 60); do docker exec "$C" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
sleep 2
docker cp "$WORK/lines.tsv" "$C:/tmp/lines.tsv"
docker cp "$WORK/rels.tsv" "$C:/tmp/rels.tsv"
psql_c(){ docker exec -i "$C" psql -U postgres -X -q -v ON_ERROR_STOP=1 -At "$@"; }

psql_c <<SQL
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE TABLE rel (rel_id bigint PRIMARY KEY, admin_level text, name text, name_en text, name_te text, version int, ts text);
CREATE TABLE line (rel_id bigint, role text, wkt text);
COPY rel FROM '/tmp/rels.tsv' WITH (FORMAT text, NULL '');
COPY line FROM '/tmp/lines.tsv' WITH (FORMAT text);
CREATE TABLE area AS
  SELECT rel_id,
         ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_BuildArea(ST_UnaryUnion(ST_Collect(ST_GeomFromText(wkt, 4326))))), 3)) AS geom
    FROM line GROUP BY rel_id;
DO \$\$ DECLARE bad text; BEGIN
  SELECT string_agg(r.rel_id::text, ',') INTO bad FROM rel r LEFT JOIN area a USING (rel_id) WHERE a.geom IS NULL OR ST_IsEmpty(a.geom);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'relations without a polygon: %', bad; END IF;
END \$\$;
SQL

geos="$(psql_c -c "SELECT postgis_geos_version()" | cut -d- -f1)"
major="${geos%%.*}"; rest="${geos#*.}"; minor="${rest%%.*}"
if [ "$major" -gt 3 ] || { [ "$major" -eq 3 ] && [ "$minor" -ge 12 ]; }; then
  method="ST_CoverageSimplify (districts as one coverage) + ST_SimplifyPreserveTopology (state), tolerance $TOL deg"
  psql_c <<SQL
CREATE TABLE simp AS
  SELECT a.rel_id, ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_CoverageSimplify(a.geom, $TOL) OVER ()), 3)) AS geom
    FROM area a JOIN rel r USING (rel_id) WHERE r.admin_level = '5'
  UNION ALL
  SELECT a.rel_id, ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SimplifyPreserveTopology(a.geom, $TOL)), 3))
    FROM area a JOIN rel r USING (rel_id) WHERE r.admin_level <> '5';
SQL
else
  method="ST_SimplifyPreserveTopology per feature, tolerance $TOL deg (GEOS $geos < 3.12: no coverage simplify)"
  psql_c <<SQL
CREATE TABLE simp AS
  SELECT rel_id, ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SimplifyPreserveTopology(geom, $TOL)), 3)) AS geom FROM area;
SQL
fi
echo "[transform] GEOS $geos; $method" >&2

psql_c > "$WORK/features.json" <<'SQL'
SELECT json_build_object('type', 'FeatureCollection', 'features', json_agg(json_build_object(
         'type', 'Feature',
         'properties', json_build_object('osm_relation_id', r.rel_id, 'admin_level', r.admin_level, 'osm_name', r.name,
                                         'osm_name_en', r.name_en, 'osm_name_te', r.name_te, 'osm_version', r.version,
                                         'osm_timestamp', r.ts, 'valid', ST_IsValid(s.geom),
                                         'area_km2_unsimplified', round((ST_Area(a.geom::geography) / 1e6)::numeric, 1),
                                         'area_km2', round((ST_Area(s.geom::geography) / 1e6)::numeric, 1)),
         'geometry', ST_AsGeoJSON(s.geom, 5)::json) ORDER BY r.rel_id))
  FROM rel r JOIN simp s USING (rel_id) JOIN area a USING (rel_id);
SQL

node "$HERE/finalize-geojson.mjs" "$WORK/features.json" "$ROOT/apps/cctns-simulator/data/ap-hierarchy.json" \
  "$WORK/fetch.json" "$method" "$HERE/ap-districts.osm.geojson"
