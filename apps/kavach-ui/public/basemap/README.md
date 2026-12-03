# kavach-ui offline basemap assets (LLD FR-011 §2 "UI static assets", amendment A-3; AC-011-5)

The crime map (SCR-005) draws its basemap only from files served by the KAVACH deployment itself — no third-party tile
service is contacted (AT-FR011-12). The binaries are **not committed** to the repository; the demo bundle build places
them:

| File (served path) | Source | Licence | Register entry |
|---|---|---|---|
| `/tiles/ap.pmtiles` (nginx `location = /tiles/ap.pmtiles`, see `apps/kavach-ui/nginx.conf`; override with the build-time `VITE_KAVACH_PMTILES_URL`, env-contract `KAVACH_PMTILES_URL`) | Protomaps basemap extract of Andhra Pradesh (OpenStreetMap data, Protomaps v4 tile schema), e.g. `pmtiles extract` of a Protomaps daily build with the AP bounding box 76.5,12.5,85.0,19.5 | Data © OpenStreetMap contributors, **ODbL-1.0** — the attribution "© OpenStreetMap contributors (ODbL)" is shown on the map at every width | DEP-DATA-PROTOMAPS-OSM, DEP-NPM-PMTILES |
| `/kavach/basemap/fonts/{fontstack}/{range}.pbf`, `/kavach/basemap/sprites/light*` (optional) | Protomaps basemaps-assets, pinned by commit (record the commit and the sha256 of each file here when bundled) | fonts **OFL-1.1** (incl. Noto Sans Telugu), sprites **CC0-1.0** | DEP-ASSET-PROTOMAPS-BASEMAPS |

The current map style (`src/components/map/mapStyle.ts`) uses only fill/line layers, so it requests neither glyphs nor
sprites; basemap labels can be added once the glyph files above are bundled.

District / unit boundaries are **not** in this folder: Martin serves them from `analytics.area_boundary` (proxied at
`/tiles/martin/area_boundary/{z}/{x}/{y}`). Which boundary dataset is loaded there, its licence, and the Survey of India
depiction check of India's boundaries are **operator items** (requirements AMB-28; LLD FR-011 O-1, CAV-B01) recorded in
`analytics.area_boundary.source` / `.licence` before AC-011-5 sign-off.
