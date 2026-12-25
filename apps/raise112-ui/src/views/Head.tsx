// The first thing on every incident: what is happening, how serious it is, where, who and what to look for (T-22).
import { useTranslation } from "react-i18next";
import type { IncidentView } from "../api";
import { when } from "../i18n";
import { comingUnit } from "../Field";
import { placeText, useCategoryLabel, useWords } from "../IncidentDetail";
import { RiskLine, ScoreLine } from "../Score";

export function Danger({ facts }: { facts: string[] | undefined }) {
  const { t } = useTranslation();
  return facts?.length ? <p className="r-warning" role="note"><strong>{t("field.safetyWarning")}:</strong> {facts.map((f) => t(`fact.${f}`)).join(", ")}</p> : null;
}

/** Where a unit was chosen to wait. It comes only to officers on their way there. */
export function MeetAt({ meet }: { meet: IncidentView["data"]["meet"] }) {
  const { t } = useTranslation();
  return meet ? (
    <div className="r-warning">
      <dt>{t("responder.meet")}</dt>
      <dd><strong>{t("responder.meet_at", { unit: meet.callSign, where: meet.roads.join(" × ") || t("routes.stop_unnamed") })}</strong> {t("responder.meet_from", { time: when(meet.soonest) })}</dd>
      <dd>{t("responder.not_order", { time: when(meet.at) })}{meet.changed && ` ${t("responder.meet_changed")}`}</dd>
    </div>
  ) : null;
}

export function Head({ incident }: { incident: IncidentView }) {
  const { t } = useTranslation();
  const category = useCategoryLabel();
  const words = useWords();
  const { data, decisions } = incident;
  const unit = comingUnit(decisions);
  const rows: [string, string | null | undefined][] = [
    ["field.place", placeText(data.place, (metres) => t("field.accuracy", { metres }))],
    ["head.people", data.description],
    ["field.vehicle", data.vehicle && words(data.vehicle)],
    ["field.weapon", data.weapon && words(data.weapon)],
    ["fact.direction", data.direction],
    ...(decisions ? [["head.unit", unit ? t("head.unit_chosen", { unit: unit.callSign, time: when(unit.at) }) : t("head.no_unit")] as [string, string]] : []),
  ];
  return (
    <section className="r-card r-detail" aria-labelledby="head">
      <h2 id="head">{category(data.category)}</h2>
      {data.score ? <ScoreLine score={data.score} /> : data.risk ? <RiskLine risk={data.risk} /> : <p className="r-muted">{t("score.none")}</p>}
      <Danger facts={data.safetyWarning} />
      <dl className="r-facts">
        <MeetAt meet={data.meet} />
        {rows.map(([k, v]) => <div key={k}><dt>{t(k)}</dt><dd className={v ? undefined : "r-muted"}>{v || t("field.not_known")}</dd></div>)}
        <div><dt>{t("incidents.received")}</dt><dd>{when(incident.receivedAt)}</dd></div>
      </dl>
    </section>
  );
}
