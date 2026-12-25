// The first responder's phone (T-22.2): only what is needed on the way there. No history, no other incidents, no names.
import { useTranslation } from "react-i18next";
import type { IncidentView } from "../api";
import { when } from "../i18n";
import { placeText, useCategoryLabel, useWords } from "../IncidentDetail";
import { RiskLine } from "../Score";
import { Notes, type Change } from "../Understanding";
import { Danger } from "./Head";

export function Responder({ incident, busy, onChange }: { incident: IncidentView; busy: boolean; onChange: (c: Change) => Promise<boolean> }) {
  const { t } = useTranslation();
  const category = useCategoryLabel();
  const words = useWords();
  const { place, risk, safetyWarning, meet, ...data } = incident.data;
  const rows: [string, string | null | undefined][] = [
    ["head.people", data.description], ["field.vehicle", data.vehicle && words(data.vehicle)], ["field.weapon", data.weapon && words(data.weapon)], ["fact.direction", data.direction],
  ];
  return (
    <article className="r-card r-detail r-field">
      <h2>{category(data.category)}</h2>
      {risk ? <RiskLine risk={risk} /> : <p className="r-muted">{t("score.none")}</p>}
      <Danger facts={safetyWarning} />
      <dl className="r-facts">
        <div className="r-where">
          <dt>{t("field.place")}</dt>
          <dd className={place?.text ? undefined : "r-muted"}>{placeText(place, (metres) => t("field.accuracy", { metres })) ?? t("field.not_known")}</dd>
          {place?.latitude !== undefined && place.longitude !== undefined && <dd className="r-muted">{t("responder.point", { point: `${place.latitude.toFixed(5)}, ${place.longitude.toFixed(5)}` })}</dd>}
        </div>
        {meet && (
          <div className="r-warning">
            <dt>{t("responder.meet")}</dt>
            <dd><strong>{t("responder.meet_at", { unit: meet.callSign, where: meet.roads.join(" × ") || t("routes.stop_unnamed") })}</strong> {t("responder.meet_from", { time: when(meet.soonest) })}</dd>
            <dd>{t("responder.not_order", { time: when(meet.at) })}{meet.changed && ` ${t("responder.meet_changed")}`}</dd>
          </div>
        )}
        {rows.map(([k, v]) => <div key={k}><dt>{t(k)}</dt><dd className={v ? undefined : "r-muted"}>{v || t("field.not_known")}</dd></div>)}
        <div><dt>{t("incidents.received")}</dt><dd>{when(incident.receivedAt)}</dd></div>
      </dl>
      <Notes incident={incident} busy={busy} onChange={onChange} />
    </article>
  );
}
