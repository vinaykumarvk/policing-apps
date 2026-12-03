// SCR-005 list-view alternative (CMP-024 EntityTable; AT-FR011-E04): incidents and hotspots of the loaded layers as a
// table ≥ 48rem and cards < 48rem (every cell carries data-label). Rows open the same FeatureSheet (button, Enter).
import { useTranslation } from "react-i18next";
import type { Feature } from "../../api/map";
import { formatTime } from "../fr011/common";
import type { PickedFeature } from "./MapCanvas";

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export function MapListView({
  heading,
  incidents,
  hotspots,
  headName,
  onOpen,
}: {
  heading: string;
  incidents: Feature[];
  hotspots: Feature[];
  headName: (code: string) => string;
  onOpen: (f: PickedFeature) => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  return (
    <section className="map-list" aria-labelledby="map-list-h">
      <h2 id="map-list-h" className="map-list__title">
        {heading}
      </h2>
      <h3 className="map-list__sub">{t("map.layer_incidents")}</h3>
      {incidents.length === 0 ? (
        <p className="fr-muted">{t("map.no_incidents")}</p>
      ) : (
        <table className="fr-table">
          <thead>
            <tr>
              <th scope="col">{t("map.col_crime_head")}</th>
              <th scope="col">{t("map.col_station")}</th>
              <th scope="col">{t("map.col_registered")}</th>
              <th scope="col">{t("map.col_precision")}</th>
              <th scope="col">{t("map.col_details")}</th>
            </tr>
          </thead>
          <tbody>
            {incidents.map((f) => {
              const p = f.properties;
              const station = str(p.geo_precision) === "STATION";
              return (
                <tr key={str(p.fir_id)} className="map-list__row">
                  <td data-label={t("map.col_crime_head")}>{headName(str(p.crime_head_cd))}</td>
                  <td data-label={t("map.col_station")}>{str(p.ps_cd)}</td>
                  <td data-label={t("map.col_registered")}>{formatTime(str(p.registered_at), i18n.language)}</td>
                  <td data-label={t("map.col_precision")}>
                    <span className={`map-swatch map-swatch--${station ? "ring" : "dot"}`} aria-hidden="true" /> {t(station ? "map.precision_station" : "map.precision_occurrence")}
                  </td>
                  <td data-label={t("map.col_details")}>
                    <button type="button" className="fr-link-btn" onClick={() => onOpen({ kind: "incident", properties: p })}>
                      {t("map.open_details")}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <h3 className="map-list__sub">{t("map.list_hotspots")}</h3>
      {hotspots.length === 0 ? (
        <p className="fr-muted">{t("map.no_hotspots")}</p>
      ) : (
        <table className="fr-table">
          <thead>
            <tr>
              <th scope="col">{t("map.col_cluster")}</th>
              <th scope="col">{t("map.col_fir_count")}</th>
              <th scope="col">{t("map.col_method")}</th>
              <th scope="col">{t("map.col_computed")}</th>
              <th scope="col">{t("map.col_details")}</th>
            </tr>
          </thead>
          <tbody>
            {hotspots.map((f, i) => {
              const p = f.properties;
              return (
                <tr key={`${str(p.method)}-${str(p.cluster_no)}-${i}`} className="map-list__row">
                  <td data-label={t("map.col_cluster")}>{str(p.cluster_no)}</td>
                  <td data-label={t("map.col_fir_count")}>{str(p.fir_count)}</td>
                  <td data-label={t("map.col_method")}>{str(p.method)}</td>
                  <td data-label={t("map.col_computed")}>{formatTime(str(p.computed_at), i18n.language)}</td>
                  <td data-label={t("map.col_details")}>
                    <button type="button" className="fr-link-btn" onClick={() => onOpen({ kind: "hotspot", properties: p })}>
                      {t("map.open_details")}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
