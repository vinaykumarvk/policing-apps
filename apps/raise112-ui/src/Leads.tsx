import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { DIRECTIONS, errorKey, fetchCameras, fetchLeads, type Cameras, type IncidentView, type Lead, type Leads } from "./api";
import { when } from "./i18n";
import { useCategoryLabel, useWords } from "./IncidentDetail";
import { lastOnly } from "./Nearby";

/** What a search rests on. When it changes, an earlier answer is about another call. */
export const leadsKey = (v: IncidentView): string => JSON.stringify([v.data.category, v.data.place, v.data.facts?.filter((f) => f.status !== "REMOVED").map((f) => [f.name, f.value]).sort()]);

/** Asks only when the officer says so, because every look is recorded. */
function useAsk<T>(now: string) {
  const [found, setFound] = useState<{ value: T; about: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const last = useRef(lastOnly());
  const ask = async (p: Promise<T>) => {
    setBusy(true);
    setError(null);
    const r = await last.current(p);
    if (!r.last) return;
    setFound(r.value === undefined ? null : { value: r.value, about: now });
    setError(r.error === undefined ? null : errorKey(r.error));
    setBusy(false);
  };
  return { found: found?.value ?? null, changed: !!found && found.about !== now, error, busy, ask };
}

function useTraits() {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const words = useWords();
  const each = (v: string, f: (x: string) => string) => v.split(", ").map(f).join(", ");
  return (part: string, v: string) => (part === "category" ? each(v, category) : part === "method" ? each(v, (m) => (i18n.exists(`mo.${m}`) ? t(`mo.${m}`) : m)) : part === "distance" ? (Number(v) / 1000).toFixed(1) : words(v));
}

function LeadItem({ lead }: { lead: Lead }) {
  const { t } = useTranslation();
  const trait = useTraits();
  const { custody, daysSinceRelease, warrants } = lead.context;
  const background = [t(`custody.${custody}`), ...(daysSinceRelease !== null ? [t("leads.released", { n: daysSinceRelease })] : []), ...(warrants ? [t("leads.warrants", { n: warrants })] : [])].join(", ");
  return (
    <li>
      <span><strong>{lead.name}</strong> ({lead.personRef})</span>
      <span>{t("leads.points", { n: lead.points })}</span>
      <ul>{lead.reasons.map((r) => <li key={r.part}>{t(`leads.reason.${r.part}`, { value: trait(r.part, r.value) })} <span className="r-muted">({t("score.points", { n: r.points, max: r.max })})</span></li>)}</ul>
      {lead.differs.length > 0 && <span>{t("leads.differs", { what: lead.differs.map((d) => trait(d.part, d.value)).join("; ") })}</span>}
      <span className="r-muted">{t("leads.background", { what: background })}</span>
      <span className="r-muted">{t("leads.record", { time: when(lead.recordTime), n: Math.round(lead.confidence * 100) })}</span>
      <strong className="r-tag">{t("leads.disclaimer")}</strong>
    </li>
  );
}

export function LeadsView({ found }: { found: Leads }) {
  const { t } = useTranslation();
  const trait = useTraits();
  if (found.state === "NO_PLACE") return <p className="r-warning">{t("leads.no_place")}</p>;
  const basis = Object.entries(found.basis).filter(([, v]) => v).map(([k, v]) => trait(k, v!)).join("; ");
  const down = found.source !== null && found.source.status !== "ok";
  return (
    <>
      {basis && <p>{t("leads.based", { what: basis })}</p>}
      {found.state === "TOO_LITTLE" && <p className="r-warning">{t("leads.too_little")}</p>}
      {down && <p className="r-warning">{t("leads.source_down")}</p>}
      {!!found.source?.rejected && !down && <p className="r-warning">{t("leads.partial", { n: found.source.rejected })}</p>}
      {found.state === "OK" && !down && found.leads.length === 0 && <p>{t("leads.none", { km: found.askedM / 1000 })}</p>}
      {found.leads.length > 0 && (
        <>
          <p>{t("leads.found", { n: found.total, shown: found.leads.length })}</p>
          <p className="r-warning">{t("leads.not_chance")}</p>
          <ol className="r-lines">{found.leads.map((l) => <LeadItem key={l.personRef} lead={l} />)}</ol>
        </>
      )}
      {found.inCustody > 0 && <p className="r-muted">{t("leads.in_custody", { n: found.inCustody })}</p>}
    </>
  );
}

function Panel({ title, busy, error, loading, changed, form, children }: { title: string; busy: boolean; error: string | null; loading: string; changed: boolean; form: ReactNode; children: ReactNode }) {
  const { t } = useTranslation();
  const head = useId();
  return (
    <section className="r-card r-detail" aria-busy={busy} aria-labelledby={head}>
      <h2 id={head}>{title}</h2>
      {form}
      {error && <p className="r-warning" role="alert">{t(error)}</p>}
      {changed && <p className="r-warning" role="alert">{t("leads.changed")}</p>}
      <p role="status" className={busy ? undefined : "r-sr"}>{busy ? loading : ""}</p>
      {children}
    </section>
  );
}

export function SuspectLeads({ id, online, now }: { id: string; online: boolean; now: string }) {
  const { t } = useTranslation();
  const [purpose, setPurpose] = useState("");
  const { found, changed, error, busy, ask } = useAsk<Leads>(now);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (purpose.trim().length >= 5) void ask(fetchLeads(id, purpose.trim()));
  };
  const form = (
    <form onSubmit={submit} className="r-form">
      <label htmlFor="purpose">{t("leads.purpose")}</label>
      <textarea id="purpose" name="purpose" rows={2} maxLength={300} value={purpose} onChange={(e) => setPurpose(e.target.value)} aria-describedby="purpose-hint" />
      <p id="purpose-hint" className="r-muted">{t("leads.purpose_hint")}</p>
      <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online || purpose.trim().length < 5}>{t("leads.show")}</button>
    </form>
  );
  return <Panel title={t("leads.title")} busy={busy} error={error} loading={t("leads.loading")} changed={changed} form={form}>{found && <LeadsView found={found} />}</Panel>;
}

export function CamerasView({ found }: { found: Cameras }) {
  const { t } = useTranslation();
  if (found.state !== "OK") return <p className="r-warning">{t(found.state === "ROUGH" ? "cameras.rough" : "nearby.no_place")}</p>;
  if (found.source?.status !== "ok") return <p className="r-warning">{t("cameras.source_down")}</p>;
  const why = (r: Cameras["cameras"][number]["reasons"][number]) =>
    r.part === "view" ? t(`cameras.view.${r.value}`) : r.part === "way" ? t("cameras.on_way") : r.part === "kind" ? t(`cameras.kind.${r.value}`) : r.part === "checked" && r.value === "old" ? t("cameras.checked.old") : null;
  return (
    <>
      <p><strong>{t("cameras.footage", { from: when(found.footage.from), to: when(found.footage.to) })}</strong></p>
      <p>{found.direction ? t("cameras.way", { direction: t(`dir.${found.direction}`) }) : t("cameras.no_way")}</p>
      {found.source.rejected > 0 && <p className="r-warning">{t("cameras.partial", { n: found.source.rejected })}</p>}
      <ul>{found.rings.map((r) => <li key={r.radiusM}>{r.cameras === null ? t("cameras.ring_unknown", { m: r.radiusM, accuracy: found.accuracyM }) : t("cameras.ring", { m: r.radiusM, n: r.cameras, working: r.working })}</li>)}</ul>
      {found.total > found.cameras.length && <p className="r-muted">{t("cameras.nearest", { n: found.cameras.length, of: found.total })}</p>}
      {found.cameras.length === 0 && <p>{t("cameras.none")}</p>}
      <ol className="r-lines">
        {found.cameras.map((c) => (
          <li key={c.id}>
            <span><strong>{c.name}</strong>{c.owner && ` (${t(`owner.${c.owner}`)})`}</span>
            {c.working ? <span>{t("cameras.points", { n: c.points })}</span> : <strong className="r-tag">{t("cameras.faulty")}</strong>}
            <span className="r-muted">{[t("nearby.m", { n: c.distanceM }), t(`cameras.at.${c.where}`), ...c.reasons.map(why).filter(Boolean)].join(" · ")}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

export function CameraLeads({ id, online, now }: { id: string; online: boolean; now: string }) {
  const { t } = useTranslation();
  const [direction, setDirection] = useState("SAID");
  const { found, changed, error, busy, ask } = useAsk<Cameras>(now);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void ask(fetchCameras(id, direction === "SAID" ? undefined : direction || null));
  };
  const form = (
    <form onSubmit={submit} className="r-form">
      <label htmlFor="direction">{t("cameras.direction")}</label>
      <select id="direction" value={direction} onChange={(e) => setDirection(e.target.value)}>
        <option value="SAID">{t("cameras.said")}</option>
        <option value="">{t("cameras.unknown")}</option>
        {DIRECTIONS.map((d) => <option key={d} value={d}>{t(`dir.${d}`)}</option>)}
      </select>
      <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online}>{t("cameras.show")}</button>
    </form>
  );
  return <Panel title={t("cameras.title")} busy={busy} error={error} loading={t("cameras.loading")} changed={changed} form={form}>{found && <CamerasView found={found} />}</Panel>;
}
