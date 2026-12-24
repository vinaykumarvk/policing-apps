import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { errorKey, fetchNearby, type IncidentView, type Nearby as Found, type NearbyAsk, type Repeat, type RepeatKind } from "./api";
import { useCategoryLabel } from "./IncidentDetail";
import { CATEGORIES } from "./Understanding";

const DAYS = [1, 7, 30, 90, 180, 365];
const RADII = [500, 1000, 2000, 3000, 5000];
const COLUMNS = ["calls", "firs", "hotspots", "cameras", "units"] as const;

const KINDS: RepeatKind[] = ["place", "hour", "weekday", "season", "festival"];
const LISTED = 10;

/** Null when this role may not see nearby crime. It changes when the category or the place does, and then all is asked anew. */
export const nearbyKey = (v: IncidentView): string | null => (v.can?.nearby ? JSON.stringify([v.data.category, v.data.place]) : null);

export interface Choice {
  period: string;
  from: string;
  to: string;
  radius: string;
  /** null: the incident's own. "": every category */
  category: string | null;
  mo: string;
}
/** The question for the server; null while the dates are incomplete. Chosen dates are whole days in India. */
export function askOf(c: Choice): NearbyAsk | null {
  const custom = c.period === "custom";
  if (custom && !(c.from && c.to && c.from <= c.to)) return null;
  return {
    radiusM: Number(c.radius),
    ...(custom ? { from: `${c.from}T00:00:00+05:30`, to: `${c.to}T23:59:59+05:30` } : { days: Number(c.period) }),
    ...(c.category === null ? {} : { category: c.category || null }),
    ...(c.mo ? { mo: c.mo } : {}),
  };
}
/** Only the last question asked may answer; an earlier one that ends later is told so. */
export function lastOnly(): <T>(p: Promise<T>) => Promise<{ last: boolean; value?: T; error?: unknown }> {
  let n = 0;
  return async (p) => {
    const mine = ++n;
    return p.then((value) => ({ last: mine === n, value }), (error: unknown) => ({ last: mine === n, error }));
  };
}

/** Counts from the source systems. A number that is not known is shown as "?", never as zero. */
export function NearbyView({ found }: { found: Found }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const n = (v: number | null) => (v === null ? <span role="img" aria-label={t("field.not_known")}>?</span> : v);
  const mo = (v: string) => (i18n.exists(`mo.${v}`) ? t(`mo.${v}`) : v);
  const period = (days: number) => t(days === 1 ? "nearby.p1" : days === 365 ? "nearby.p365" : "nearby.pd", { n: days });
  const names = (list: Found["sources"]) => list.map((s) => t(`source.${s.source}`)).join(", ");
  const down = found.sources.filter((s) => s.status !== "ok");
  const partial = found.sources.filter((s) => s.status === "ok" && s.rejected > 0);
  const what = (r: Repeat) =>
    r.kind === "hour" ? t("repeat.hour", { from: r.value, to: (Number(r.value) + 3) % 24 })
      : r.kind === "place" ? t("repeat.place", { value: r.value })
      : t(`${r.kind}.${r.value}`);
  const day = (iso: string) => new Date(iso).toLocaleDateString(i18n.language === "te" ? "te-IN" : "en-IN", { timeZone: "Asia/Kolkata" });
  const km = (m: number) => (m < 1000 ? t("nearby.m", { n: m }) : t("nearby.km", { n: m / 1000 }));
  if (found.place.use === "NONE") return <p className="r-warning">{t("nearby.no_place")}</p>;
  const repeats = (["calls", "firs"] as const).flatMap((k) => (found.repeats[k]?.found ?? []).map((r) => ({ k, r })));
  const unchecked = (["calls", "firs"] as const).flatMap((k) => {
    const missing = KINDS.filter((x) => found.repeats[k] && !found.repeats[k].checked.includes(x));
    return missing.length ? [t("nearby.unchecked", { source: t(`nearby.${k}`), kinds: missing.map((x) => t(`kind.${x}`)).join(", ") })] : [];
  });
  const unknown = found.rings.some((r) => COLUMNS.some((c) => r[c] === null)) || found.periods.some((p) => p.calls === null || p.firs === null);
  return (
    <>
      <p role="status">
        {t("nearby.showing", { category: found.filter.category ? category(found.filter.category) : t("nearby.all"), from: day(found.filter.from), to: day(found.filter.to), radius: km(found.filter.radiusM) })}
        {found.filter.mo && ` · ${mo(found.filter.mo)}`}
      </p>
      {down.length > 0 && <p className="r-warning" role="status">{t("nearby.source_down", { names: names(down) })}</p>}
      {partial.length > 0 && <p className="r-warning">{t("nearby.source_partial", { names: names(partial) })}</p>}
      {found.place.use === "ROUGH" && <p className="r-warning">{found.place.accuracyM === null ? t("nearby.rough_unknown") : t("nearby.rough", { m: found.place.accuracyM })}</p>}
      <table className="r-counts">
        <thead><tr><th scope="col">{t("nearby.within")}</th>{COLUMNS.map((c) => <th scope="col" key={c}>{t(`nearby.${c}`)}</th>)}</tr></thead>
        <tbody>
          {found.rings.map((r) => (
            <tr key={r.radiusM}><th scope="row">{t("nearby.km", { n: r.radiusM / 1000 })}</th>{COLUMNS.map((c) => <td key={c} data-label={t(`nearby.${c}`)}>{n(r[c])}</td>)}</tr>
          ))}
        </tbody>
      </table>
      {unknown && <p className="r-muted">{t("nearby.unknown_hint")}</p>}
      {!!found.stationOnly?.total && <p>{t("nearby.station_only", { n: found.stationOnly.total, radius: km(found.askedM) })}: {found.stationOnly.stations.map((x) => `${x.stationPath.split(".").at(-1)} (${x.count})`).join(", ")}</p>}
      {!!found.unitsOutOfDate && <p className="r-muted">{t("nearby.units_old", { n: found.unitsOutOfDate })}</p>}
      <h4>{t("nearby.by_period")} ({km(found.filter.radiusM)}, {t("nearby.until", { date: day(found.filter.to) })})</h4>
      <table className="r-counts">
        <thead><tr><th scope="col">{t("nearby.period")}</th><th scope="col">{t("nearby.calls")}</th><th scope="col">{t("nearby.firs")}</th></tr></thead>
        <tbody>
          {found.periods.map((p) => (
            <tr key={p.days}><th scope="row">{period(p.days)}</th><td data-label={t("nearby.calls")}>{n(p.calls)}</td><td data-label={t("nearby.firs")}>{n(p.firs)}</td></tr>
          ))}
        </tbody>
      </table>
      <p className="r-muted">{t("nearby.overlap")}</p>
      <h4>{t("nearby.repeats")}</h4>
      <ul className="r-lines">
        {repeats.map(({ k, r }) => <li key={k + r.kind}>{t("nearby.repeat_line", { source: t(`nearby.${k}`), what: what(r), count: r.count, of: r.of, expected: r.expected })}</li>)}
      </ul>
      {repeats.length === 0 && <p className="r-muted">{t(found.repeats.calls === null || found.repeats.firs === null ? "field.not_known" : "nearby.no_repeats")}</p>}
      {unchecked.map((x) => <p key={x} className="r-muted">{x}</p>)}
      <p className="r-muted">{t("nearby.one_event")}</p>
      {!found.repeats.festivalsListed && <p className="r-muted">{t("nearby.festivals_missing")}</p>}
      <h4>{t("nearby.list")}</h4>
      {found.items.length > LISTED && <p className="r-muted">{t("nearby.nearest", { n: LISTED, of: found.itemsTotal ?? "?" })}</p>}
      <ul className="r-lines">
        {found.items.slice(0, LISTED).map((x) => (
          <li key={x.kind + x.id}>
            <span><strong>{category(x.category)}</strong> · {t("nearby.m", { n: x.distanceM })} · {x.timeOf === "record" ? t("nearby.registered", { date: day(x.at) }) : day(x.at)}</span>
            <span className="r-muted">{x.firNo ?? t("source.calls112")}{x.mo.length > 0 && ` · ${x.mo.map(mo).join(", ")}`}</span>
          </li>
        ))}
      </ul>
      {found.items.length === 0 && <p className="r-muted">{t(found.repeats.calls === null || found.repeats.firs === null ? "field.not_known" : "nearby.none")}</p>}
    </>
  );
}

export function Nearby({ id, online }: { id: string; online: boolean }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const [found, setFound] = useState<Found | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState<Choice>({ period: "90", from: "", to: "", radius: "2000", category: null, mo: "" });
  const set = (part: Partial<Choice>) => setChoice((c) => ({ ...c, ...part }));
  const last = useRef(lastOnly());
  const load = useCallback(async (ask: NearbyAsk) => {
    setBusy(true);
    const r = await last.current(fetchNearby(id, ask));
    if (!r.last) return;
    // after a failure the old counts go: they answer another question
    setFound(r.value ?? null);
    setError(r.error === undefined ? null : errorKey(r.error));
    setBusy(false);
  }, [id]);
  const first = useRef(false);
  useEffect(() => {
    if (first.current) return; // every look is recorded, so ask once
    first.current = true;
    void load({});
  }, [load]);
  const ask = askOf(choice);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ask) void load(ask);
  };
  return (
    <section className="r-card" aria-busy={busy}>
      <h2>{t("nearby.title")}</h2>
      <form className="r-form" onSubmit={submit}>
        <div className="r-filter">
          <div>
            <label htmlFor="n-period">{t("nearby.period")}</label>
            <select id="n-period" value={choice.period} onChange={(e) => set({ period: e.target.value })}>
              {DAYS.map((d) => <option key={d} value={d}>{t(d === 1 ? "nearby.p1" : d === 365 ? "nearby.p365" : "nearby.pd", { n: d })}</option>)}
              <option value="custom">{t("nearby.custom")}</option>
            </select>
          </div>
          <div>
            <label htmlFor="n-radius">{t("nearby.radius")}</label>
            <select id="n-radius" value={choice.radius} onChange={(e) => set({ radius: e.target.value })}>
              {RADII.map((r) => <option key={r} value={r}>{r < 1000 ? t("nearby.m", { n: r }) : t("nearby.km", { n: r / 1000 })}</option>)}
            </select>
          </div>
          {choice.period === "custom" && (["from", "to"] as const).map((k) => (
            <div key={k}>
              <label htmlFor={`n-${k}`}>{t(`nearby.${k}`)}</label>
              <input id={`n-${k}`} type="date" value={choice[k]} onChange={(e) => set({ [k]: e.target.value })} />
            </div>
          ))}
          <div>
            <label htmlFor="n-category">{t("nearby.category")}</label>
            <select id="n-category" value={choice.category ?? found?.filter.category ?? ""} onChange={(e) => set({ category: e.target.value })}>
              <option value="">{t("nearby.all")}</option>
              {CATEGORIES.map((c) => <option key={c} value={c}>{category(c)}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="n-mo">{t("nearby.mo")}</label>
            <select id="n-mo" value={choice.mo} onChange={(e) => set({ mo: e.target.value })}>
              <option value="">{t("nearby.all")}</option>
              {[...new Set([...(choice.mo ? [choice.mo] : []), ...(found?.mos.map((m) => m.mo) ?? [])])].map((m) => <option key={m} value={m}>{i18n.exists(`mo.${m}`) ? t(`mo.${m}`) : m}</option>)}
            </select>
          </div>
        </div>
        <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online || !ask}>{t("nearby.apply")}</button>
      </form>
      {error && <p className="r-warning" role="alert">{t(error)}</p>}
      {busy && !found && <p role="status">{t("nearby.loading")}</p>}
      {found && <NearbyView found={found} />}
    </section>
  );
}
