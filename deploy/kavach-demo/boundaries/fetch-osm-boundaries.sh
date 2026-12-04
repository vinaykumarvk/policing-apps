#!/usr/bin/env bash
# AM-P16-BOUNDARY — fetch the PINNED OpenStreetMap snapshot of the Andhra Pradesh state + 26 district boundaries.
#
#   bash deploy/kavach-demo/boundaries/fetch-osm-boundaries.sh            # writes .work/raw.json (gitignored)
#   bash deploy/kavach-demo/boundaries/transform.sh                        # -> ap-districts.osm.geojson
#
# Source   : OpenStreetMap, via the Overpass API (open-source server, AGPL-3.0 software; the DATA is ODbL-1.0).
# Snapshot : attic query [date:"2026-02-01T00:00:00Z"] — the last OSM state before the 2026-02-10 edits that added
#            the Polavaram (r20181344) and Markapuram (r20182419) districts. The police hierarchy
#            (apps/cctns-simulator/data/ap-hierarchy.json) follows the 26-district structure, so the snapshot is pinned
#            to the date whose admin_level=5 set equals those 26 districts (no geometry is merged or guessed).
# Relations: pinned by id (state r2022095 + 26 districts). The id list was discovered with
#            rel(2022095);map_to_area;relation[boundary=administrative][admin_level=5](area) at 2026-11-01 minus the two
#            2026 districts; area queries in attic mode time out on public instances, id queries do not.
# Licence  : ODbL-1.0, attribution "© OpenStreetMap contributors". Derived data stays under ODbL (share-alike).
# Privacy  : a generic User-Agent; nothing about the operator is sent.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$HERE/.work"
SNAPSHOT="${OSM_SNAPSHOT:-2026-02-01T00:00:00Z}"
# Public Overpass instances, tried in order (overpass-api.de is often at capacity; attic queries need a full-history db).
ENDPOINTS="${OVERPASS_ENDPOINTS:-https://maps.mail.ru/osm/tools/overpass/api/interpreter https://overpass-api.de/api/interpreter}"
STATE_ID=2022095
DISTRICT_IDS="2022096,2022097,2022111,2022126,2022127,2022135,2022220,2022277,2022278,2022290,2022291,2022303,2022304,13997802,13997864,13997968,13998258,13998425,13999189,13999461,13999603,13999862,13999884,14000280,14000341,14000417"

mkdir -p "$WORK"
QUERY="[out:json][timeout:600][date:\"$SNAPSHOT\"];rel(id:$STATE_ID,$DISTRICT_IDS);out meta geom;"
printf '%s\n' "$QUERY" > "$WORK/query.overpassql"

ok=0
for ep in $ENDPOINTS; do
 for attempt in 1 2 3; do   # public instances answer 502/504 when busy: exponential backoff
  echo "[fetch] $ep attempt $attempt (snapshot $SNAPSHOT)" >&2
  if curl -sS -f -m 700 -A "kavach-boundary-pipeline/1.0" --data-urlencode "data=$QUERY" "$ep" -o "$WORK/raw.json.part" \
     && node -e '
       const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
       const n = (d.elements || []).filter((e) => e.type === "relation").length;
       if (n !== 27) { console.error(`[fetch] expected 27 relations, got ${n}`); process.exit(1); }
     ' "$WORK/raw.json.part"; then
    mv "$WORK/raw.json.part" "$WORK/raw.json"
    printf '{"endpoint":"%s","snapshot":"%s","fetched_at":"%s"}\n' "$ep" "$SNAPSHOT" "$(date -u +%FT%TZ)" > "$WORK/fetch.json"
    ok=1; break 2
  fi
  echo "[fetch] failed at $ep (attempt $attempt)" >&2
  sleep $((15 * attempt * attempt))
 done
done
rm -f "$WORK/raw.json.part"
[ "$ok" = 1 ] || { echo "[fetch] ERROR: no Overpass endpoint returned the pinned snapshot" >&2; exit 1; }
echo "[fetch] wrote $WORK/raw.json ($(wc -c < "$WORK/raw.json") bytes)" >&2
