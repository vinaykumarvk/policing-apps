import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { errorKey, fetchNearby, type Nearby as Found, type NearbyAsk, type Repeat } from "./api";
import { useCategoryLabel } from "./IncidentDetail";
import { CATEGORIES } from "./Understanding";

const DAYS = [1, 7, 30, 90, 180, 365];
const RADII = [500, 1000, 2000, 3000, 5000];
const COLUMNS = ["calls", "firs", "hotspots", "cameras", "units"] as const;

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
  if (found.place.use === "NONE") return <p className="r-warning">{t("nearby.no_place")}</p>;
  const repeats = (["calls", "firs"] as const).flatMap((k) => (found.repeats[k] ?? []).map((r) => ({ k, r })));
  const unknown = found.rings.some((r) => COLUMNS.some((c) => r[c] === null)) || found.periods.some((p) => p.calls === null || p.firs === null);
  return (
    <>
      {down.length > 0 && <p className="r-warning" role="status">{t("nearby.source_down", { names: names(down) })}</p>}
      {partial.length > 0 && <p className="r-warning">{t("nearby.source_partial", { names: names(partial) })}</p>}
      {found.place.use === "ROUGH" && <p className="r-warning">{t("nearby.rough", { m: found.place.accuracyM })}</p>}
      <table className="r-counts">
        <thead><tr><th scope="col">{t("nearby.within")}</th>{COLUMNS.map((c) => <th scope="col" key={c}>{t(`nearby.${c}`)}</th>)}</tr></thead>
        <tbody>
          {found.rings.map((r) => (
            <tr key={r.radiusM}><th scope="row">{t("nearby.km", { n: r.radiusM / 1000 })}</th>{COLUMNS.map((c) => <td key={c} data-label={t(`nearby.${c}`)}>{n(r[c])}</td>)}</tr>
          ))}
        </tbody>
      </table>
      {unknown && <p className="r-muted">{t("nearby.unknown_hint")}</p>}
      {!!found.stationOnly?.total && <p>{t("nearby.station_only", { n: found.stationOnly.total })}</p>}
      {!!found.unitsOutOfDate && <p className="r-muted">{t("nearby.units_old", { n: found.unitsOutOfDate })}</p>}
      <h4>{t("nearby.by_period")} ({t("nearby.km", { n: found.filter.radiusM / 1000 })})</h4>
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
      {!found.repeats.festivalsListed && <p className="r-muted">{t("nearby.festivals_missing")}</p>}
      <h4>{t("nearby.list")}</h4>
      <ul className="r-lines">
        {found.items.slice(0, 10).map((x) => (
          <li key={x.kind + x.id}>
            <span><strong>{category(x.category)}</strong> · {t("nearby.m", { n: x.distanceM })} · {new Date(x.at).toLocaleDateString(i18n.language === "te" ? "te-IN" : "en-IN", { timeZone: "Asia/Kolkata" })}</span>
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
  const [period, setPeriod] = useState("90");
  const [dates, setDates] = useState({ from: "", to: "" });
  const [radius, setRadius] = useState("2000");
  const [cat, setCat] = useState<string | null>(null); // null: the incident's own
  const [mo, setMo] = useState("");
  const latest = useRef(0);
  const load = useCallback(async (ask: NearbyAsk) => {
    const mine = ++latest.current;
    setBusy(true);
    try {
      const r = await fetchNearby(id, ask);
      if (mine !== latest.current) return; // a later question has been asked
      setFound(r);
      setError(null);
    } catch (e) {
      if (mine === latest.current) setError(errorKey(e));
    } finally {
      if (mine === latest.current) setBusy(false);
    }
  }, [id]);
  const first = useRef(false);
  useEffect(() => {
    if (first.current) return; // every look is recorded, so ask once
    first.current = true;
    void load({});
  }, [load]);
  const custom = period === "custom";
  const ready = !custom || (!!dates.from && !!dates.to && dates.from <= dates.to);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    void load({
      radiusM: Number(radius),
      ...(custom ? { from: `${dates.from}T00:00:00+05:30`, to: `${dates.to}T23:59:59+05:30` } : { days: Number(period) }),
      ...(cat === null ? {} : { category: cat || null }),
      ...(mo ? { mo } : {}),
    });
  };
  const chosen = cat ?? found?.filter.category ?? "";
  return (
    <section className="r-card" aria-busy={busy}>
      <h2>{t("nearby.title")}</h2>
      <form className="r-form" onSubmit={submit}>
        <div className="r-filter">
          <div>
            <label htmlFor="n-period">{t("nearby.period")}</label>
            <select id="n-period" value={period} onChange={(e) => setPeriod(e.target.value)}>
              {DAYS.map((d) => <option key={d} value={d}>{t(d === 1 ? "nearby.p1" : d === 365 ? "nearby.p365" : "nearby.pd", { n: d })}</option>)}
              <option value="custom">{t("nearby.custom")}</option>
            </select>
          </div>
          <div>
            <label htmlFor="n-radius">{t("nearby.radius")}</label>
            <select id="n-radius" value={radius} onChange={(e) => setRadius(e.target.value)}>
              {RADII.map((r) => <option key={r} value={r}>{r < 1000 ? t("nearby.m", { n: r }) : t("nearby.km", { n: r / 1000 })}</option>)}
            </select>
          </div>
          {custom && (["from", "to"] as const).map((k) => (
            <div key={k}>
              <label htmlFor={`n-${k}`}>{t(`nearby.${k}`)}</label>
              <input id={`n-${k}`} type="date" value={dates[k]} onChange={(e) => setDates({ ...dates, [k]: e.target.value })} />
            </div>
          ))}
          <div>
            <label htmlFor="n-category">{t("nearby.category")}</label>
            <select id="n-category" value={chosen} onChange={(e) => setCat(e.target.value)}>
              <option value="">{t("nearby.all")}</option>
              {CATEGORIES.map((c) => <option key={c} value={c}>{category(c)}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="n-mo">{t("nearby.mo")}</label>
            <select id="n-mo" value={mo} onChange={(e) => setMo(e.target.value)}>
              <option value="">{t("nearby.all")}</option>
              {[...new Set([...(mo ? [mo] : []), ...(found?.mos.map((m) => m.mo) ?? [])])].map((m) => <option key={m} value={m}>{i18n.exists(`mo.${m}`) ? t(`mo.${m}`) : m}</option>)}
            </select>
          </div>
        </div>
        <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online || !ready}>{t("nearby.apply")}</button>
      </form>
      {error && <p className="r-warning" role="alert">{t(error)}</p>}
      {busy && !found && <p role="status">{t("nearby.loading")}</p>}
      {found && <NearbyView found={found} />}
    </section>
  );
}
