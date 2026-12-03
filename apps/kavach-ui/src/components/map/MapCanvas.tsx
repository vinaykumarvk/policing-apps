// CMP-014 MapCanvas (LLD FR-011 §10.1): MapLibre over the bundled PMTiles basemap + Martin boundaries + GeoJSON crime
// layers from kavach-api. MapLibre's own attribution control is off (the screen shows t('map.attribution') at every
// width); zoom buttons are 2.75rem with aria-labels; keyboard pan/zoom stays on (MapLibre keyboard handler). If WebGL
// is unavailable the controls, legend and list view still work (the canvas shows a text notice instead).
// Feature details are passed to React (FeatureSheet) — no HTML popup is ever built from feature properties (XSS).
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import maplibregl, { type GeoJSONSource, type Map as MlMap } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type { Feature } from "../../api/map";
import { AP_BBOX, STYLE_LAYERS, buildStyle, gridOpacityExpression, readColours, registerPmtiles } from "./mapStyle";

export interface MapData {
  incidents: Feature[];
  heat: Feature[];
  hotspots: Feature[];
  grid: Feature[];
}

export interface PickedFeature {
  kind: "incident" | "hotspot" | "heat" | "grid";
  properties: Record<string, unknown>;
}

interface Props {
  regionLabel: string;
  data: MapData;
  visible: ReadonlySet<string>;
  bbox: [number, number, number, number] | null;
  reducedMotion: boolean;
  onPick: (f: PickedFeature) => void;
  /** smaller, non-interactive thumbnail (dashboard) */
  compact?: boolean;
}

const KIND_OF: Record<string, PickedFeature["kind"]> = {
  "incidents-circle": "incident",
  "hotspots-fill": "hotspot",
  "heat-fill": "heat",
  "grid-fill": "grid",
};

export function MapCanvas({ regionLabel, data, visible, bbox, reducedMotion, onPick, compact }: Props): JSX.Element {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const pick = useRef(onPick);
  pick.current = onPick;

  useEffect(() => {
    if (!host.current) return undefined;
    let m: MlMap | null = null;
    try {
      registerPmtiles();
      m = new maplibregl.Map({
        container: host.current,
        style: buildStyle(readColours(), t("map.attribution")),
        bounds: (bbox ?? AP_BBOX) as [number, number, number, number],
        attributionControl: false,
        keyboard: !compact,
        interactive: !compact,
        fadeDuration: reducedMotion ? 0 : 300,
      });
    } catch {
      setFailed(true);
      return undefined;
    }
    map.current = m;
    m.on("error", () => undefined); // tile/source errors (e.g. no basemap file yet) never break the screen
    m.on("load", () => setReady(true));
    for (const layer of Object.keys(KIND_OF)) {
      m.on("click", layer, (e) => {
        const f = e.features?.[0];
        if (f) pick.current({ kind: KIND_OF[layer], properties: { ...(f.properties ?? {}) } });
      });
      m.on("mouseenter", layer, () => {
        if (m) m.getCanvas().style.cursor = "pointer";
      });
      m.on("mouseleave", layer, () => {
        if (m) m.getCanvas().style.cursor = "";
      });
    }
    // the focusable canvas is the map region (MapLibre gives it role=region); it carries the screen's label
    const canvas = m.getCanvas();
    canvas.setAttribute("role", "region");
    canvas.setAttribute("aria-label", regionLabel);
    return () => {
      m?.remove();
      map.current = null;
      setReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    map.current?.getCanvas().setAttribute("aria-label", regionLabel);
  }, [regionLabel]);

  // data → GeoJSON sources
  useEffect(() => {
    const m = map.current;
    if (!m || !ready) return;
    const set = (id: string, features: Feature[]) => (m.getSource(id) as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: features.filter((f) => f.geometry) } as GeoJSON.FeatureCollection);
    set("incidents", data.incidents);
    set("heat", data.heat);
    set("hotspots", data.hotspots);
    set("grid", data.grid);
    if (m.getLayer("grid-fill")) {
      m.setPaintProperty("grid-fill", "fill-opacity", gridOpacityExpression(data.grid.map((f) => Number(f.properties.count) || 0)) as never);
    }
  }, [data, ready]);

  // layer visibility
  useEffect(() => {
    const m = map.current;
    if (!m || !ready) return;
    const on = new Set<string>();
    for (const [toggle, ids] of Object.entries(STYLE_LAYERS)) if (visible.has(toggle)) ids.forEach((i) => on.add(i));
    for (const ids of Object.values(STYLE_LAYERS)) for (const id of ids) if (m.getLayer(id)) m.setLayoutProperty(id, "visibility", on.has(id) ? "visible" : "none");
  }, [visible, ready]);

  // area change → fit (jump when reduced motion)
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    try {
      m.fitBounds((bbox ?? AP_BBOX) as [number, number, number, number], { padding: 24, duration: reducedMotion ? 0 : 600 });
    } catch {
      /* not sized yet */
    }
  }, [bbox, reducedMotion]);

  const zoom = (d: 1 | -1) => {
    const m = map.current;
    if (!m) return;
    if (d > 0) m.zoomIn({ duration: reducedMotion ? 0 : 300 });
    else m.zoomOut({ duration: reducedMotion ? 0 : 300 });
  };

  return (
    <div className={`map-canvas${compact ? " map-canvas--compact" : ""}`} {...(failed ? { role: "region", "aria-label": regionLabel } : {})}>
      <div ref={host} className="map-canvas__gl" />
      {failed ? <p className="map-canvas__fallback">{t("map.no_webgl")}</p> : null}
      {!compact ? (
        <div className="map-zoom">
          <button type="button" className="map-zoom__btn" aria-label={t("map.zoom_in")} onClick={() => zoom(1)} disabled={failed}>
            <span aria-hidden="true">+</span>
          </button>
          <button type="button" className="map-zoom__btn" aria-label={t("map.zoom_out")} onClick={() => zoom(-1)} disabled={failed}>
            <span aria-hidden="true">−</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
