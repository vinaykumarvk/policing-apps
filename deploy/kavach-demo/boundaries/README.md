# AP boundaries from OpenStreetMap (AM-P16-BOUNDARY)

`ap-districts.osm.geojson` holds the Andhra Pradesh state outline and the 26 district polygons of the police hierarchy
(`apps/cctns-simulator/data/ap-hierarchy.json`). The demo bundle loads it into `analytics.area_boundary`. FR-011 then
clips hotspots to these polygons and checks that alert-rule polygons lie inside them.

| Item | Value |
|---|---|
| Source | OpenStreetMap, administrative boundary relations (state `r2022095`, 26 districts pinned by relation id in `fetch-osm-boundaries.sh`) |
| Retrieval | Overpass API (open-source server software), attic query `[date:"2026-02-01T00:00:00Z"]`, `out meta geom`; endpoint used: `https://maps.mail.ru/osm/tools/overpass/api/interpreter` (recorded in the file's `metadata.source`) |
| Snapshot date | 2026-02-01T00:00:00Z: the last OSM state before the 2026-02-10 edits that added the Polavaram and Markapuram districts (see "Not included" below) |
| Licence | Open Database License 1.0 (**ODbL-1.0**), https://opendatacommons.org/licenses/odbl/1-0/ |
| Attribution | **© OpenStreetMap contributors**, shown on every KAVACH map (`t("map.attribution")`, `apps/kavach-ui/src/views/CrimeMap.tsx`, `components/recommendations/RecoMap.tsx`) |
| Derived data | This file is a Derived Database: polygons built with PostGIS, simplified as one coverage (0.001°, about 110 m), 5 decimal places, and mapped to hierarchy node paths. It stays under **ODbL-1.0 (share-alike)**. Anyone who receives the bundle may have this file and these scripts under the same licence. |
| Size | about 0.7 MB (27 features) |
| Database rows | `source` = `OpenStreetMap via Overpass API, snapshot 2026-02-01T00:00:00Z, relation <id>`, `licence` = `ODbL-1.0`, `is_synthetic` = false |

## Reproduce

```bash
bash deploy/kavach-demo/boundaries/fetch-osm-boundaries.sh   # Overpass, pinned date -> .work/raw.json (gitignored, ~6 MB)
bash deploy/kavach-demo/boundaries/transform.sh              # throwaway kavach-db:pg15 container -> ap-districts.osm.geojson
```

- `transform.sh` uses only node and PostGIS in a throwaway local container. The container has no published port and a random password, and it is removed with `docker rm -f -v`.
  - `osm-to-lines.mjs` turns way members into linestrings.
  - `ST_BuildArea(ST_UnaryUnion(...))` builds the polygons, holes included, and `ST_MakeValid` repairs them.
  - `ST_CoverageSimplify` simplifies the districts so shared borders stay shared. This needs GEOS 3.12 or later; on older GEOS the script falls back to `ST_SimplifyPreserveTopology`.
  - `finalize-geojson.mjs` maps OSM relation ids to hierarchy codes. It cross-checks every name and **fails** if any district is missing, extra or mismatched.
- Name differences between OSM (at the snapshot) and the hierarchy:
  - `Anantapur` maps to `Anantapuramu` through an explicit alias.
  - `Sri Potti Sri Ramulu Nellore`, `Dr. B. R. Ambedkar Konaseema` and `YSR  Kadapa` match once punctuation and spaces are normalised.
  - The relation-id table is authoritative.
- Telugu names come from OSM `name:te` when present, otherwise from the hierarchy. They are draft until the Telugu native review is signed.

## Load

```bash
# developer
KAVACH_DATABASE_URL=<migrator url> npx tsx apps/kavach-api/scripts/load-area-boundaries.ts --file deploy/kavach-demo/boundaries/ap-districts.osm.geojson
# bundle (after load-hierarchy-ref): node apps/kavach-api/dist/scripts/load-area-boundaries.js --file <mounted path>
```

The loader runs in one transaction and fails closed in three cases:
- a licence or attribution field is missing from the file;
- a node path is not in `kavach.hierarchy_node_ref`;
- a stored polygon is invalid.

`--dry-run` only validates the file.

## Not included

- **Mandals** are not loaded. The police hierarchy has no mandal level (its sub-divisions and circles are synthetic), so mandal polygons would have no node path. No node paths are invented.
- **Polavaram (r20181344) and Markapuram (r20182419):** OSM added these districts on 2026-02-10. They are not in the 26-district police hierarchy. The snapshot is pinned before they appear, so the 26 polygons still tile the state. The district areas sum to the state area within 0.1 %; `apps/kavach-api/src/__tests__/area-boundaries.test.ts` asserts this. If the hierarchy adopts the new districts, update the id table and the snapshot date.

## Operator steps (not automated)

- **Survey of India depiction check (AMB-28, AT-FR011-15, RB-P16):** OSM's depiction of India's external boundary may differ from the Survey of India political map, and so may the state outline near disputed or coastal areas.
  - Before AC-011-5 sign-off, a reviewer compares the rendered map with the SoI map and records the result, reviewer and date in `docs/reviews/`.
  - Until that review is done, the UI copy "Boundaries as per Survey of India" is an unverified claim.
  - If the depiction differs, hide the OSM admin boundaries in the basemap and show only `area_boundary`, as FR-011 O-1 provides.
- Keep the attribution on every map and ship this file and these scripts with the bundle (ODbL share-alike).
