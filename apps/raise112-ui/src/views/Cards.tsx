// Insight cards (FR-CARD): the server decides which and in what order; here they get their words.
import { useTranslation } from "react-i18next";
import type { Card, Insights, PanelName } from "../api";
import { when } from "../i18n";

const km = (m: unknown) => (Number(m) / 1000).toFixed(1);

export function useCardWords(): (c: Card) => { title: string; why: string[] } {
  const { t } = useTranslation();
  const about = (v: Card["values"]) => (v.accuracyM ? [t("card.about", { metres: v.accuracyM })] : v.inexact ? [t("card.inexact")] : []);
  const words = ({ kind, values: v }: Pick<Card, "kind" | "values">): { title: string; why: string[] } => {
    const more = (yes: unknown, key: string, x = v) => (yes ? [t(key, x)] : []);
    switch (kind) {
      case "DANGER": return { title: t(`rule.${String(v.rule)}`), why: [(v.facts as string[]).map((f) => t(`fact.${f}`)).join(", ")] };
      case "SEEN": return { title: t("card.SEEN", v), why: v.direction ? [t("watch.where", { km: km(v.distanceM), direction: t(`dir.${String(v.direction)}`) })] : [t("card.no_place")] };
      case "NO_UNIT": return { title: t("card.NO_UNIT", v), why: [t("card.NO_UNIT.why")] };
      case "UNIT": return { title: t("card.UNIT", { km: km(v.distanceM) }), why: [t("card.UNIT.why")] };
      case "VEHICLE": return { title: t("card.VEHICLE", v), why: [t("card.VEHICLE.why")] };
      case "OFFENDERS": return { title: t("card.OFFENDERS", v), why: [...more(v.released, "card.OFFENDERS.released"), t("leads.disclaimer")] };
      case "SIMILAR": return { title: t(v.least ? "card.SIMILAR.least" : "card.SIMILAR", v), why: [...(v.lastDays === null ? [] : [`${Number(v.lastDays) > 0 ? t("card.SIMILAR.last", v) : t("card.SIMILAR.today")}${v.lastFrom ? ` (${t(`card.from.${String(v.lastFrom)}`)})` : ""}`]), ...more(v.sameMethod, "card.SIMILAR.method"), ...more(v.fits, "card.SIMILAR.fits")] };
      case "CAMERAS": return { title: t(v.least ? "card.CAMERAS.least" : "card.CAMERAS", v), why: [t("card.CAMERAS.why")] };
    }
  };
  return (c) => { const { title, why } = words(c); return { title, why: [...why, ...about(c.values)] }; };
}

export function Cards({ found, onOpen }: { found: Insights; onOpen: (panel: PanelName) => void }) {
  const { t } = useTranslation();
  const words = useCardWords();
  return (
    <section className="r-card r-detail" aria-labelledby="cards">
      <h2 id="cards">{t("card.title")}</h2>
      {found.asking ? <p>{t("card.asking")}</p> : found.cards.length === 0 && <p>{t("card.none")}</p>}
      <ol className="r-lines">
        {found.cards.map((c) => {
          const { title, why } = words(c);
          return (
            <li key={c.kind} className={c.urgent ? "r-urgent" : undefined}>
              {c.urgent && <strong className="r-tag">{t("card.urgent")}</strong>}
              <strong>{title}</strong>
              <span>{why.join(" ")}</span>
              <span className="r-muted">{t("card.source", { source: t(`card.from.${c.source}`), time: when(c.at) })}</span>
              <button type="button" className="r-btn r-go" onClick={() => onOpen(c.open)}>{t(`card.open.${c.open}`)}</button>
            </li>
          );
        })}
      </ol>
      {!!found.unweighed?.length && <p className="r-warning">{t("card.unweighed", { names: found.unweighed.map((s) => t(`source.${s}`)).join(", ") })}</p>}
      {found.unitsUnsure && <p className="r-warning">{t("card.units_unsure")}</p>}
      {found.silent.length > 0 && <p className="r-warning">{t("card.silent", { names: found.silent.map((s) => t(`source.${s}`)).join(", ") })}</p>}
    </section>
  );
}
