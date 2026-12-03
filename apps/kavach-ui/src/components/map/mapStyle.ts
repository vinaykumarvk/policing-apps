// SCR-005 map style (LLD FR-011 §10.1 mapStyle.ts; AC-011-5; INT-TILES). Exactly two tile sources, both same-origin:
//   - `protomaps`: the bundled AP PMTiles basemap (OSM-derived, ODbL), read through the pmtiles:// protocol — offline;
//   - `boundaries`: Martin vector tiles of analytics.area_boundary behind the /tiles/martin/ proxy (no crime data, ADR-K11).
// Every crime layer is a GeoJSON source filled from kavach-api (scoped per user). No third-party host, no glyphs or
// sprites are requested: the style has no text/symbol layers (hotspot numbers are in the feature sheet and list view;
// basemap labels need the operator-bundled glyphs, DEP-ASSET-PROTOMAPS-BASEMAPS). @protomaps/basemaps is not used
// (dependency-register status "proposed"): the fill/line layers below follow the Protomaps v4 tile schema.
import maplibregl, { type StyleSpecification } from "maplibre-gl";
import { Protocol } from "pmtiles";

let registered = false;

/** maplibregl.addProtocol('pmtiles', …) once per page. */
export function registerPmtiles(): void {
  if (registered) return;
  const protocol = new Protocol();
  maplibregl.addProtocol("pmtiles", protocol.tile);
  registered = true;
}

export const PMTILES_URL: string = (import.meta.env.VITE_KAVACH_PMTILES_URL as string | undefined) || "/tiles/ap.pmtiles";

export function boundaryTilesUrl(): string {
  return `${window.location.origin}/tiles/martin/area_boundary/{z}/{x}/{y}`;
}

export interface MapColours {
  land: string;
  water: string;
  road: string;
  park: string;
  boundary: string;
  heat: string;
  hotspot: string;
  incident: string;
  incidentStroke: string;
  grid: string;
}

/** Colours from the design tokens (handoff design_system.map_colour_mapping), read with getComputedStyle. */
export function readColours(): MapColours {
  const s = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => s.getPropertyValue(name).trim() || fallback;
  return {
    land: v("--map-land", "#f2efe9"),
    water: v("--map-water", "#a8c8e8"),
    road: v("--map-road", "#ffffff"),
    park: v("--map-park", "#dcebd2"),
    boundary: v("--map-boundary", "#5b3a8c"),
    heat: v("--map-heat", "#d9480f"),
    hotspot: v("--map-hotspot", "#b42318"),
    incident: v("--map-incident", "#0b5fff"),
    incidentStroke: v("--map-incident-stroke", "#ffffff"),
    grid: v("--map-grid", "#0f766e"),
  };
}

const empty = (): GeoJSON.FeatureCollection => ({ type: "FeatureCollection", features: [] });

export function buildStyle(c: MapColours, attribution: string): StyleSpecification {
  return {
    version: 8,
    sources: {
      protomaps: { type: "vector", url: `pmtiles://${PMTILES_URL}`, attribution },
      boundaries: { type: "vector", tiles: [boundaryTilesUrl()], minzoom: 5, maxzoom: 14 },
      heat: { type: "geojson", data: empty() },
      grid: { type: "geojson", data: empty() },
      hotspots: { type: "geojson", data: empty() },
      incidents: { type: "geojson", data: empty() },
    },
    layers: [
      { id: "background", type: "background", paint: { "background-color": c.water } },
      { id: "earth", type: "fill", source: "protomaps", "source-layer": "earth", paint: { "fill-color": c.land } },
      { id: "landuse", type: "fill", source: "protomaps", "source-layer": "landuse", paint: { "fill-color": c.park, "fill-opacity": 0.6 } },
      { id: "water", type: "fill", source: "protomaps", "source-layer": "water", paint: { "fill-color": c.water } },
      { id: "roads", type: "line", source: "protomaps", "source-layer": "roads", paint: { "line-color": c.road, "line-width": ["interpolate", ["linear"], ["zoom"], 6, 0.5, 14, 3] } },
      { id: "osm-boundaries", type: "line", source: "protomaps", "source-layer": "boundaries", paint: { "line-color": c.boundary, "line-opacity": 0.4, "line-dasharray": [2, 2] } },
      { id: "area-boundaries", type: "line", source: "boundaries", "source-layer": "area_boundary", layout: { visibility: "visible" }, paint: { "line-color": c.boundary, "line-width": 1.5 } },
      { id: "heat-fill", type: "fill", source: "heat", layout: { visibility: "none" }, paint: { "fill-color": c.heat, "fill-opacity": ["+", 0.15, ["*", 0.12, ["to-number", ["get", "heat_level"], 1]]] } },
      { id: "grid-fill", type: "fill", source: "grid", layout: { visibility: "none" }, paint: { "fill-color": c.grid, "fill-opacity": 0.3 } },
      { id: "grid-line", type: "line", source: "grid", layout: { visibility: "none" }, paint: { "line-color": c.grid, "line-width": 1 } },
      { id: "hotspots-fill", type: "fill", source: "hotspots", layout: { visibility: "none" }, paint: { "fill-color": c.hotspot, "fill-opacity": 0.25 } },
      { id: "hotspots-line", type: "line", source: "hotspots", layout: { visibility: "none" }, paint: { "line-color": c.hotspot, "line-width": 2 } },
      // OCCURRENCE: filled dot; STATION (approximate): hollow ring — shape differs, not colour only (AT-FR011-E04)
      {
        id: "incidents-circle",
        type: "circle",
        source: "incidents",
        layout: { visibility: "none" },
        paint: {
          "circle-radius": 6,
          "circle-color": ["case", ["==", ["get", "geo_precision"], "STATION"], "rgba(0,0,0,0)", c.incident],
          "circle-stroke-width": 2,
          "circle-stroke-color": ["case", ["==", ["get", "geo_precision"], "STATION"], c.incident, c.incidentStroke],
        },
      },
    ],
  };
}

/** 5-step fill opacity by count quantiles of the loaded grid cells. */
export function gridOpacityExpression(counts: number[]): unknown {
  const sorted = [...counts].sort((a, b) => a - b);
  if (sorted.length === 0) return 0.3;
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const stops = [q(0.2), q(0.4), q(0.6), q(0.8)];
  const expr: unknown[] = ["step", ["to-number", ["get", "count"], 0], 0.15];
  let last = -Infinity;
  stops.forEach((s, i) => {
    if (s > last) {
      expr.push(s, 0.15 + 0.13 * (i + 1));
      last = s;
    }
  });
  return expr;
}

/** Map layer ids per UI layer toggle. */
export const STYLE_LAYERS: Record<string, string[]> = {
  incidents: ["incidents-circle"],
  heatmap: ["heat-fill"],
  hotspots_dbscan: ["hotspots-fill", "hotspots-line"],
  hotspots_kmeans: ["hotspots-fill", "hotspots-line"],
  grid: ["grid-fill", "grid-line"],
  boundaries: ["area-boundaries", "osm-boundaries"],
};

/** AP box (FR-009 §5.2) used when an area has no boundary bbox. */
export const AP_BBOX: [number, number, number, number] = [76.5, 12.5, 85.0, 19.5];
