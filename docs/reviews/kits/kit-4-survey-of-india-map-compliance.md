# Kit 4 — Survey of India and map-display compliance

## 1. Purpose

The KAVACH crime map (screen SCR-005) and the patrol-plan map draw boundaries on a basemap. The requirement is
AC-011-5: "India's boundaries are depicted as per Survey of India", with OpenStreetMap attribution and licensed
boundary data. No software check can prove this (AMB-28), so a person must compare the rendered map with the
official Survey of India (SoI) map and record a verdict (acceptance case **AT-FR011-15**).

Since 2026-12-07 the map caption reads "© OpenStreetMap contributors (ODbL). Boundary depiction not yet verified against
Survey of India maps." (te: "… సరిహద్దుల చిత్రణను సర్వే ఆఫ్ ఇండియా మ్యాప్‌లతో ఇంకా సరిచూడలేదు."). It used to claim "Boundaries as per
Survey of India" before any check. **If this review passes**, change `map.attribution` in
`apps/kavach-ui/src/locales/en.ts` and `te.ts` back to the AC-011-5 wording ("Boundaries as per Survey of India.") and cite
the review file. Note that the basemap is cut to the AP box (`--bbox=76.5,12.5,85.0,19.5`), so India's external
boundary at zoom 4–8 (AT-FR011-15) is not drawn today; the reviewer must decide whether that can pass.

### What the repository says (summary of the search)

| Source | What it says |
|---|---|
| `docs/spec/ap-kavach/requirements.md` AC-011-5, AMB-28, CAV-006 | Basemap = bundled Protomaps PMTiles for AP, offline; OSM ODbL attribution shown; India's boundaries as per SoI; manual check with reviewer and date; boundary source licence verified before sign-off |
| `docs/spec/ap-kavach/acceptance/acceptance-cases.md` AT-FR011-15 | Reviewer compares national/state boundaries at **zoom 4–8** with the official SoI political map; verdict "conforms" with reviewer, date and **source map edition**; licence of boundary data verified and recorded |
| `docs/spec/ap-kavach/lld/FR-011.md` §15 O-1 | Manual check; dataset and licence recorded in `analytics.area_boundary.source/licence` (CAV-B01). If OSM depiction differs from SoI, the operator decides whether to **hide the OSM admin boundaries** (`boundaries` layer filter) and show only `area_boundary` |
| `deploy/kavach-demo/boundaries/README.md` + `LICENSE-ODbL.md` | 26 district polygons + state outline from OSM (snapshot 2026-02-01, ODbL-1.0, derived database, share-alike); depiction not checked against SoI; Polavaram and Markapuram (added to OSM 2026-02-10) not included |
| `deploy/kavach-demo/boundaries/ap-districts.osm.geojson` metadata | `"survey_of_india": "Depiction not checked against Survey of India maps (AMB-28, operator step)."` |
| `apps/kavach-ui/public/basemap/README.md`, `deploy/kavach-demo/scripts/fetch-basemap.sh`, `apps/kavach-ui/public/tiles/ap.pmtiles.sha256` | Basemap = Protomaps build **20261201**, `go-pmtiles 1.31.2 extract --bbox=76.5,12.5,85.0,19.5 --maxzoom=12`, sha256 `a3bc9b44…64f`; OSM data, ODbL-1.0; no third-party tile service is contacted |
| `apps/kavach-ui/src/components/map/mapStyle.ts` | Two boundary layers: `osm-boundaries` (all admin lines from the basemap, dashed) and `area-boundaries` (the loaded district polygons, from Martin at `/tiles/martin/area_boundary`, from zoom 5) |
| `apps/kavach-ui/src/locales/en.ts` / `te.ts` key `map.attribution` | EN "© OpenStreetMap contributors (ODbL). Boundaries as per Survey of India." / TE "© OpenStreetMap సహకారులు (ODbL). సరిహద్దులు సర్వే ఆఫ్ ఇండియా ప్రకారం." |
| `docs/spec/ap-kavach/contracts/dependency-register.yaml` | DEP-DATA-PROTOMAPS-OSM (ODbL-1.0), DEP-NPM-MAPLIBRE-GL (BSD-3-Clause), DEP-NPM-PMTILES (BSD-3-Clause), DEP-SVC-MARTIN v0.15.0 (Apache-2.0 OR MIT) |
| `docs/spec/ap-kavach/data-model/DATA_MODEL.md` (CAV-006) | Planned district polygons from Government of India open data (SoI / data.gov.in). **Superseded in practice:** OSM boundaries were loaded instead (AM-P16-BOUNDARY) |
| Release status | RB-P16 (manifest `release_blockers`); `RELEASE-CHECKLIST.md` B11 and §G step 11 |

Important facts for the reviewer:
- The basemap covers **only the AP bounding box** (longitude 76.5–85.0 E, latitude 12.5–19.5 N). At zoom 4–8, most of
  India is blank, so **India's external boundary is not drawn at all**. The box contains AP's state boundaries with
  Telangana, Karnataka, Tamil Nadu and Odisha, and the coast.
- The `osm-boundaries` layer draws every admin boundary in the basemap tiles, with no filter.

## 2. Who should do it

| | |
|---|---|
| Role | Map compliance certifier named by the operator: a GIS officer of AP Police / APSAC / the State IT department, or a Survey of India liaison |
| Qualification | Knows the SoI political and state maps and the current rules for publishing maps of India (for example the DST Guidelines for geospatial data, 2021, and the National Geospatial Policy, 2022; the certifier confirms which rules apply). Can read open-data licences (ODbL) or has access to someone who can. |
| Support | An operator who can open the KAVACH map on the demo VM or a test instance, at fixed widths and zoom levels |

## 3. Time estimate

About half a day: 1 hour to prepare the reference maps, 2 hours comparing, 1 hour on licences and the write-up.

## 4. Inputs (exact paths)

| Input | Path / source |
|---|---|
| The running map | KAVACH → Crime map (SCR-005) and Patrol plans map, on the demo VM (`https://<demo-host>/kavach/`) or a test instance with the bundle's basemap and boundaries loaded |
| Basemap file and pin | `apps/kavach-ui/public/tiles/ap.pmtiles` (not committed; placed by `deploy/kavach-demo/scripts/fetch-basemap.sh`), pin `apps/kavach-ui/public/tiles/ap.pmtiles.sha256` |
| District and state polygons | `deploy/kavach-demo/boundaries/ap-districts.osm.geojson` (open in QGIS or geojson.io for a side-by-side view) |
| Boundary licence | `deploy/kavach-demo/boundaries/LICENSE-ODbL.md`, `deploy/kavach-demo/boundaries/README.md` |
| Map style (which layers are drawn) | `apps/kavach-ui/src/components/map/mapStyle.ts` |
| Caption text | `apps/kavach-ui/src/locales/en.ts` and `te.ts`, key `map.attribution` |
| Official references (certifier provides) | The latest SoI **Political Map of India** and the SoI / AP Government state map of Andhra Pradesh with district boundaries; record the edition and date of each |

## 5. Step-by-step

1. **Record the build under review.** Note the KAVACH release tag or commit, the basemap pin (sha256 first 12
   characters from `ap.pmtiles.sha256`) and the boundary snapshot date (2026-02-01).
2. **Screenshots.** The operator opens the crime map and takes screenshots:
   - at zoom 4, 5, 6, 7 and 8 (AT-FR011-15), centred on AP, with both boundary layers on;
   - at zoom 8 and 10 along each inter-state boundary (AP–Telangana, AP–Karnataka, AP–Tamil Nadu, AP–Odisha) and
     along the coast;
   - at widths 360 px and 1280 px, showing the caption (AT-FR011-14: the attribution must be visible and not hidden by
     controls).
3. **India's external boundary.** Confirm and record that the map shows no international boundary of India, because
   the basemap is cut to the AP box. Decide whether this is acceptable or whether the map must show India's outline
   as per SoI (which would need a new data source, since OSM is not SoI).
4. **State boundary of AP.** Compare the drawn AP outline (`area-boundaries`, solid line) and the basemap admin lines
   (`osm-boundaries`, dashed) with the SoI / official state map. Look closely at:
   - the AP–Telangana boundary, including the mandals transferred to AP in 2014 (Polavaram project area);
   - the AP–Odisha boundary (for example the Kotia group of villages);
   - the AP–Karnataka boundary (for example the Ballari / Anantapuramu forest-mining area);
   - the AP–Tamil Nadu boundary and the coastline.
   Record every place where the lines differ visibly from the reference.
5. **District boundaries.** Compare the 26 districts with the official AP district map. Note that AP may have
   notified new districts since (OSM added Polavaram and Markapuram on 2026-02-10). Record whether the 26-district
   depiction matches the official position on the review date.
6. **Caption and disclaimers.** Read the caption in English and Telugu. Decide:
   - can "Boundaries as per Survey of India" stay (only if steps 3–5 conform)?
   - is a further disclaimer needed (for example that district boundaries are indicative and from OpenStreetMap)?
   - is "© OpenStreetMap contributors (ODbL)" visible at every width?
7. **Licences.** Fill section 6.3: for each map data source and map software, confirm the licence and that its
   conditions are met (attribution shown; ODbL share-alike: the derived boundary file and its scripts ship with the
   bundle). Check the Protomaps build's own attribution page for any non-OSM sources in that build (for example
   low-zoom data) and record them.
8. **Database record.** The operator runs (read-only):
   `SELECT DISTINCT source, licence FROM analytics.area_boundary;` on the demo VM. Expected: source
   "OpenStreetMap via Overpass API, snapshot 2026-02-01T00:00:00Z, relation <id>", licence "ODbL-1.0". Attach the
   output.
9. **Verdict.** Choose one: CONFORMS / CONFORMS WITH CONDITIONS / DOES NOT CONFORM (section 6.4).

## 6. Results forms

### 6.1 Build and references

| Item | Value |
|---|---|
| KAVACH release tag / commit | |
| Basemap pin (sha256, first 12) | |
| Boundary file snapshot | 2026-02-01 |
| SoI Political Map of India: edition / date | |
| AP state / district map used: issuer, edition, date | |
| Applicable map-publication rules confirmed by the certifier | |

### 6.2 Boundary comparison

| # | Boundary / area | Zoom levels checked | Conforms? (Yes / No / Minor) | Difference observed (place, size, screenshot ref) |
|---|---|---|---|---|
| 1 | India's external boundary (zoom 4–8) | 4–8 | | (expected: not depicted, see step 3) |
| 2 | AP–Telangana | | | |
| 3 | AP–Odisha | | | |
| 4 | AP–Karnataka | | | |
| 5 | AP–Tamil Nadu | | | |
| 6 | AP coastline | | | |
| 7 | 26 district boundaries (official count on review date: ___) | | | |
| 8 | Basemap dashed admin lines (`osm-boundaries`) vs solid `area-boundaries` | | | |

### 6.3 Licences and attribution

| Source / component | Licence (expected) | Confirmed? | Conditions met? (attribution, share-alike, notice) |
|---|---|---|---|
| Protomaps basemap build 20261201 (OSM data) | ODbL-1.0; check build attribution for other sources | | |
| District / state polygons `ap-districts.osm.geojson` (derived database) | ODbL-1.0, share-alike; scripts shipped | | |
| MapLibre GL JS | BSD-3-Clause | | |
| pmtiles (JS) / go-pmtiles (build tool) | BSD-3-Clause | | |
| Martin tile server v0.15.0 | Apache-2.0 OR MIT | | |
| Caption "© OpenStreetMap contributors (ODbL)" visible at 360 px and 1280 px | | | |
| `analytics.area_boundary` `source` / `licence` filled (step 8) | | | |

### 6.4 Verdict

| Question | Answer |
|---|---|
| Verdict | CONFORMS / CONFORMS WITH CONDITIONS / DOES NOT CONFORM |
| May the caption say "Boundaries as per Survey of India"? | Yes / No: replacement wording: |
| Hide the OSM admin boundaries (`osm-boundaries` layer) and show only `area_boundary` (FR-011 O-1)? | Yes / No |
| Other conditions (disclaimer text, new data source, district update) | |

Certifier: ____  Designation / organisation: ____  Date: ____

## 7. Pass criteria

- Verdict **CONFORMS**, or **CONFORMS WITH CONDITIONS** where every condition is something the operator accepts and a
  developer can apply before release (for example hiding the OSM admin layer or changing the caption).
- Reviewer name, date and **source map edition** recorded (AT-FR011-15).
- Every licence row in 6.3 confirmed, with conditions met.
- If the verdict is DOES NOT CONFORM, or the caption must change, the caption "Boundaries as per Survey of India" must
  be removed or replaced before release. A developer changes `map.attribution` in `en.ts` and `te.ts`, and the Telugu
  wording goes back through kit 3.

## 8. How the result closes the item

| | |
|---|---|
| File | `docs/reviews/kavach-soi-map-review-<YYYY-MM-DD>.md`, with sections 6.1–6.4 and the screenshots (commit the screenshots beside it as `docs/reviews/kavach-soi-map-review-<YYYY-MM-DD>-<n>.png`) |
| Check | **No machine check reads this file.** `p16.sh` and `p19.sh` only print the human note "AMB-28 Survey of India depiction check; boundary dataset + licence in analytics.area_boundary". |
| Items closed | **RB-P16**, Survey of India part (the keyboard and screen-reader pass, AT-FR011-17, is the other half of RB-P16 and is not in this kit); AMB-28; AT-FR011-15; FR-011 O-1; CAV-B01; `RELEASE-CHECKLIST.md` B11 and §G step 11 |
| Who records closure | The operator, at the P16 / release gate, citing the file |

## 9. What to send back

1. Sections 6.1–6.4, signed.
2. Screenshots, labelled with zoom level and area.
3. The `analytics.area_boundary` query output (step 8).
4. Any required change in plain words: caption text, layers to hide, new data source needed.
