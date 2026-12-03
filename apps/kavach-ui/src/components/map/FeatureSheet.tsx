// SCR-005 feature details: a dialog (bottom sheet < 48rem, centred panel ≥ 48rem) with a Close button, opened by
// click / tap / Enter — never hover only. Properties are rendered as React text (escaped), never as HTML.
import { useTranslation } from "react-i18next";
import { Sheet, formatTime } from "../fr011/common";
import type { PickedFeature } from "./MapCanvas";

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const num = (v: unknown) => (typeof v === "number" ? v : Number(v) || 0);

export function FeatureSheet({ feature, headName, onClose }: { feature: PickedFeature; headName: (code: string) => string; onClose: () => void }): JSX.Element {
  const { t, i18n } = useTranslation();
  const p = feature.properties;
  let title = "";
  const rows: Array<[string, string]> = [];
  if (feature.kind === "incident") {
    title = t("map.feature_incident", { crimeHead: headName(str(p.crime_head_cd)), station: str(p.ps_cd), time: formatTime(str(p.registered_at), i18n.language) });
    rows.push([t("map.col_crime_head"), headName(str(p.crime_head_cd))]);
    rows.push([t("map.col_station"), str(p.ps_cd)]);
    rows.push([t("map.col_registered"), formatTime(str(p.registered_at), i18n.language)]);
    rows.push([t("map.col_precision"), t(str(p.geo_precision) === "STATION" ? "map.precision_station" : "map.precision_occurrence")]);
  } else if (feature.kind === "hotspot") {
    title = t("map.feature_hotspot", { n: str(p.cluster_no), count: num(p.fir_count), method: str(p.method) });
    rows.push([t("map.col_fir_count"), str(p.fir_count)]);
    rows.push([t("map.col_window"), `${formatTime(str(p.window_from), i18n.language, { dateStyle: "medium" })} – ${formatTime(str(p.window_to), i18n.language, { dateStyle: "medium" })}`]);
    rows.push([t("map.col_computed"), formatTime(str(p.computed_at), i18n.language)]);
  } else if (feature.kind === "grid") {
    title = t("map.feature_grid", { count: num(p.count), station: num(p.count_station) });
  } else {
    title = t("map.feature_heat", { count: num(p.fir_count), level: str(p.heat_level) });
  }
  return (
    <Sheet title={title} onClose={onClose}>
      {rows.length > 0 ? (
        <dl className="feature-sheet__list">
          {rows.map(([k, v]) => (
            <div key={k} className="feature-sheet__row">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </Sheet>
  );
}
