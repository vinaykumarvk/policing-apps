// The first thing on every incident: what is happening, how serious it is, where, who and what to look for (T-22).
import { useTranslation } from "react-i18next";
import type { IncidentView } from "../api";
import { when } from "../i18n";
import { placeText, useCategoryLabel, useWords } from "../IncidentDetail";
import { RiskLine, ScoreLine } from "../Score";

export function Danger({ facts }: { facts: string[] | undefined }) {
  const { t } = useTranslation();
  return facts?.length ? <p className="r-warning" role="note"><strong>{t("field.safetyWarning")}:</strong> {facts.map((f) => t(`fact.${f}`)).join(", ")}</p> : null;
}

export function Head({ incident }: { incident: IncidentView }) {
  const { t } = useTranslation();
  const category = useCategoryLabel();
  const words = useWords();
  const { data, decisions } = incident;
  const unit = decisions?.find((d) => d.slot === "MAIN" && d.unitId);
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
        {rows.map(([k, v]) => <div key={k}><dt>{t(k)}</dt><dd className={v ? undefined : "r-muted"}>{v || t("field.not_known")}</dd></div>)}
        <div><dt>{t("incidents.received")}</dt><dd>{when(incident.receivedAt)}</dd></div>
      </dl>
    </section>
  );
}
