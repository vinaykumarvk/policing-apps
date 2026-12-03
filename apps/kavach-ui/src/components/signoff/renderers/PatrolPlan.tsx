// PATROL_RECOMMENDATION renderer — STUB until P18 (FR-014 brings the map thumbnail and the full allocation view).
// Shows the per-area allocation table (cards < 48rem via data-label) when the payload carries `areas`.
import { useTranslation } from "react-i18next";
import { list, obj, text, type RendererProps } from "./shared";

export interface PatrolArea {
  label: string;
  station: string;
  risk: string;
  officers: number;
  vehicles: number;
}

export function patrolAreasOf(payload: Record<string, unknown>): PatrolArea[] {
  return list(payload.areas).map((a, i) => {
    const o = obj(a);
    return {
      label: text(o.areaName ?? o.areaId ?? o.rank) || String(i + 1),
      station: text(o.stationName ?? o.station),
      risk: text(o.risk),
      officers: Number(o.officers) || 0,
      vehicles: Number(o.vehicles) || 0,
    };
  });
}

export function PatrolPlan({ payload }: RendererProps): JSX.Element {
  const { t } = useTranslation();
  const areas = patrolAreasOf(payload);
  return (
    <div className="signoff-renderer">
      <p className="signoff-muted">{t("renderer.patrol_pending")}</p>
      {areas.length > 0 ? (
        <table className="signoff-table">
          <caption className="signoff-renderer__heading">{t("renderer.areas")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("renderer.area")}</th>
              <th scope="col">{t("renderer.station")}</th>
              <th scope="col">{t("renderer.risk")}</th>
              <th scope="col">{t("renderer.officers")}</th>
              <th scope="col">{t("renderer.vehicles")}</th>
            </tr>
          </thead>
          <tbody>
            {areas.map((a, i) => (
              <tr key={i}>
                <td data-label={t("renderer.area")}>{a.label}</td>
                <td data-label={t("renderer.station")}>{a.station}</td>
                <td data-label={t("renderer.risk")}>{a.risk}</td>
                <td data-label={t("renderer.officers")}>{a.officers}</td>
                <td data-label={t("renderer.vehicles")}>{a.vehicles}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

export function patrolSummary(payload: Record<string, unknown>): string {
  const areas = patrolAreasOf(payload);
  return [text(payload.districtName ?? payload.district), text(payload.shift), areas.length ? `${areas.length}` : ""].filter(Boolean).join(" · ");
}
