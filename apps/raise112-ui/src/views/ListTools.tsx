// For those who watch over an area: how many of each colour, and which urgent ones have no unit yet.
import { useTranslation } from "react-i18next";
import { BANDS, type Band, type Incident } from "../api";
import { when } from "../i18n";
import { Chip } from "../Score";

export type Show = "ALL" | "URGENT" | "NO_UNIT";
export const bandOf = (i: Incident): Band | undefined => i.data.risk?.band ?? i.data.score?.inUse;
const urgent = (i: Incident) => bandOf(i) === "RED" || bandOf(i) === "ORANGE";
const waits = (i: Incident) => urgent(i) && i.unit === null;
/** Only a role that may see units has `unit` at all. */
export const watchesOver = (rows: Incident[] | null) => !!rows?.some((i) => i.unit !== undefined);
export const fits = (show: Show) => (i: Incident) => (show === "ALL" ? true : show === "URGENT" ? urgent(i) : waits(i));

export function ListTools({ rows, show, onShow }: { rows: Incident[]; show: Show; onShow: (s: Show) => void }) {
  const { t } = useTranslation();
  const n: Record<Show, number> = { ALL: rows.length, URGENT: rows.filter(urgent).length, NO_UNIT: rows.filter(waits).length };
  return (
    <section className="r-form" aria-label={t("list.title")}>
      <ul className="r-actions r-bands">{BANDS.map((b) => <li key={b}><Chip band={b} /> {rows.filter((i) => bandOf(i) === b).length}</li>)}</ul>
      <div className="r-actions">
        {(["ALL", "URGENT", "NO_UNIT"] as const).map((s) => <button key={s} type="button" className="r-btn" aria-pressed={show === s} onClick={() => onShow(s)}>{t(`list.${s}`, { n: n[s] })}</button>)}
      </div>
    </section>
  );
}

export function UnitLine({ incident }: { incident: Incident }) {
  const { t } = useTranslation();
  if (incident.unit === undefined) return null;
  return <span className={waits(incident) ? "r-tag" : "r-muted"}>{incident.unit ? t("head.unit_chosen", { unit: incident.unit.callSign, time: when(incident.unit.at) }) : t("head.no_unit")}</span>;
}
