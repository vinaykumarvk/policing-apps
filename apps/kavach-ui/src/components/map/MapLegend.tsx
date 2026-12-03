// CMP-018 MapLegend (SCR-005): collapsible card (open by default ≥ 48rem); one entry per active layer with a swatch whose
// SHAPE also differs (filled dot vs hollow ring, hatched polygon) and text; stored layers carry 'Computed {{time}}'.
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LayerId } from "../../api/map";

export function MapLegend({ active, computed, defaultOpen = true }: { active: ReadonlySet<string>; computed: Partial<Record<LayerId, string>>; defaultOpen?: boolean }): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  const entries: Array<{ key: string; swatch: string; text: string; at?: string }> = [];
  if (active.has("incidents")) {
    entries.push({ key: "exact", swatch: "dot", text: t("map.legend_incident_exact") });
    entries.push({ key: "station", swatch: "ring", text: t("map.legend_incident_station") });
  }
  if (active.has("heatmap")) entries.push({ key: "heat", swatch: "heat", text: t("map.legend_heat"), at: computed.heatmap });
  if (active.has("hotspots_dbscan") || active.has("hotspots_kmeans"))
    entries.push({ key: "hotspot", swatch: "hotspot", text: t("map.legend_hotspot"), at: computed.hotspots_dbscan ?? computed.hotspots_kmeans });
  if (active.has("grid")) entries.push({ key: "grid", swatch: "grid", text: t("map.legend_grid"), at: computed.grid });
  if (active.has("boundaries")) entries.push({ key: "boundary", swatch: "boundary", text: t("map.layer_boundaries") });
  return (
    <section className="map-legend" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`} className="map-legend__title">
        <button type="button" className="map-legend__toggle" aria-expanded={open} aria-controls={`${id}-b`} onClick={() => setOpen((o) => !o)}>
          {t("map.legend")}
          <span aria-hidden="true">{open ? " ▴" : " ▾"}</span>
        </button>
      </h2>
      <ul id={`${id}-b`} className="map-legend__list" hidden={!open}>
        {entries.length === 0 ? <li className="fr-muted">{t("map.legend_empty")}</li> : null}
        {entries.map((e) => (
          <li key={e.key} className="map-legend__entry">
            <span className={`map-swatch map-swatch--${e.swatch}`} aria-hidden="true" />
            <span>
              {e.text}
              {e.at ? <span className="map-legend__at">{t("map.legend_computed", { time: e.at })}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
