# AP KAVACH P16 — operator items (non-blocking escalation record)

Date 2026-12-03. Branch `ap-kavach-p16`. Raised under the P16 envelope `escalate_when`:
"Operator before_exit input not available: AMB-28 manual Survey of India depiction check + district boundary dataset and
licence recorded in analytics.area_boundary before AC-011-5 sign-off (FR-011 O-1, CAV-B01)" and "Boundary dataset or
licence missing".

Per the conductor brief these are OPERATOR items and do not block the implementation; nothing below was decided or
recorded by the executor (the envelope forbids recording the depiction check or the licence).

| Item | State | What the operator must do |
|---|---|---|
| AMB-28 / AC-011-5 Survey of India depiction check | not available | Manual review of the rendered map (basemap + boundaries) against the Survey of India political map; record reviewer + date (FR-011 O-1). |
| District / sub-division boundary dataset | not loaded (no row in `analytics.area_boundary` outside test fixtures) | Choose an openly licensed dataset and load it with `source` and `licence` filled. Executor's suggestion (not a decision): OpenStreetMap administrative boundaries (admin_level 5/6 for AP) from the same OSM extract as the Protomaps basemap — licence ODbL-1.0, attribution "© OpenStreetMap contributors" (already shown by the map). The OSM depiction of India's external boundary may differ from the Survey of India map; if so, hide OSM admin boundaries in the basemap and show only `area_boundary` (FR-011 O-1). |
| Bundled basemap `ap.pmtiles` + glyphs/sprites | placed by the demo bundle build (DEP-ASSET-PROTOMAPS-BASEMAPS; P-bundle phase) | Build/pin the AP Protomaps extract (ODbL) and record its sha256. |
| Manual keyboard + screen-reader pass (AT-FR011-17) | release item | Operator release checklist. |

Behaviour until boundaries are loaded (implemented, scope-safe): hotspot/heat batches served for a smaller area are
rebuilt from in-scope FIRs only (convex hull + 150 m) instead of clipping; alert-rule polygons are refused with
422 ALERT_RULE_AREA_OUTSIDE_NODE (containment cannot be proven); map initial view uses the AP bounding box.
