import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, DIRECTIONS, errorKey, fetchCameras, fetchLeads, type Cameras, type IncidentView, type Lead, type Leads } from "./api";
import { when } from "./i18n";
import { useCategoryLabel, useWords } from "./IncidentDetail";
import { lastOnly } from "./Nearby";

/** The incident as the page last loaded it. `about` is the server's mark of what a search rests on. */
export interface Now {
  about: string | undefined;
  changedAt: string | undefined;
}
/** Only a page newer than the answer can tell that the call has changed since. */
export const isOutdated = (answer: { about?: string; asOf?: string }, now: Now): boolean => answer.asOf !== undefined && (now.changedAt ?? "") > answer.asOf && now.about !== answer.about;

/** The page takes over: with the right goes this panel, and with it any message in it. */
export type OnRefused = (status: 403 | 404) => void;

/** Asks only when the officer says so, because every look is recorded. */
export function useAsk<T extends { about?: string; asOf?: string }>(now: Now, onRefused: OnRefused) {
  const [found, setFound] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const last = useRef(lastOnly());
  const ask = async (p: Promise<T>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setFound(null); // names from an earlier search do not stand under a new one
    const r = await last.current(p);
    if (!r.last) return false;
    setFound(r.value ?? null);
    setError(r.error === undefined ? null : errorKey(r.error));
    setBusy(false);
    if (r.error instanceof ApiError && (r.error.status === 403 || r.error.status === 404)) onRefused(r.error.status);
    return r.error === undefined;
  };
  return { found, changed: !!found && isOutdated(found, now), error, busy, ask };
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

type T = (key: string, values?: Record<string, unknown>) => string;
/** Read out when the answer arrives. */
export const leadsSummary = (f: Leads, t: T): string =>
  f.state === "NO_PLACE" ? t("leads.no_place") : f.state === "ROUGH" ? t("leads.rough") : f.state === "TOO_LITTLE" ? t("leads.too_little") : f.source?.status !== "ok" ? t("leads.source_down")
    : f.leads.length ? t("leads.found", { n: f.total, shown: f.leads.length }) : t(f.source.rejected ? "leads.none_read" : f.inCustody ? "leads.none_free" : "leads.none", { km: f.askedM / 1000 });
export const camerasSummary = (f: Cameras, t: T): string =>
  f.state !== "OK" ? t(f.state === "ROUGH" ? "cameras.rough" : "nearby.no_place") : f.source?.status !== "ok" ? t("cameras.source_down") : `${t(f.cameras.length || !f.source.rejected ? "cameras.listed" : "cameras.none_read", { n: f.cameras.length })}${f.wayStatus !== null && f.wayStatus !== "ok" ? ` ${t("cameras.way_down")}` : ""}`;

export function LeadsView({ found }: { found: Leads }) {
  const { t } = useTranslation();
  const trait = useTraits();
  if (found.state === "NO_PLACE" || found.state === "ROUGH") return <p className="r-warning">{t(found.state === "ROUGH" ? "leads.rough" : "leads.no_place")}</p>;
  const basis = Object.entries(found.basis).filter(([, v]) => v).map(([k, v]) => trait(k, v!)).join("; ");
  const down = found.source !== null && found.source.status !== "ok";
  return (
    <>
      {basis && <p>{t("leads.based", { what: basis })}</p>}
      {found.state === "TOO_LITTLE" && <p className="r-warning">{t("leads.too_little")}</p>}
      {down && <p className="r-warning">{t("leads.source_down")}</p>}
      {!!found.source?.rejected && !down && <p className="r-warning">{t("leads.partial", { n: found.source.rejected })}</p>}
      {found.state === "OK" && !down && found.leads.length === 0 && <p>{t(found.source?.rejected ? "leads.none_read" : found.inCustody ? "leads.none_free" : "leads.none", { km: found.askedM / 1000 })}</p>}
      {found.leads.length > 0 && (
        <>
          <p>{t("leads.found", { n: found.total, shown: found.leads.length })}</p>
          <p className="r-warning">{t("leads.not_chance")}</p>
          <ol className="r-lines">{found.leads.map((l) => <LeadItem key={l.personRef} lead={l} />)}</ol>
        </>
      )}
      {found.source && !down && <p className="r-muted">{t("leads.as_of", { time: when(found.source.retrievedAt) })}</p>}
      {found.inCustody > 0 && <p className="r-muted">{t("leads.in_custody", { n: found.inCustody })}</p>}
    </>
  );
}

export function Panel({ title, busy, error, loading, changed, form, children, summary, quiet = false }: { title: string; busy: boolean; error: string | null; loading: string; changed: boolean; form: ReactNode; children: ReactNode; summary: string; /** nobody pressed anything, so the focus stays where it is */ quiet?: boolean }) {
  const { t } = useTranslation();
  const head = useId();
  const answer = useRef<HTMLDivElement>(null);
  const wasBusy = useRef(false);
  useEffect(() => {
    // the button that was pressed is switched off while busy: browsers then drop the focus, or leave it there for nothing
    const at = document.activeElement;
    if (wasBusy.current && !busy && !quiet && (!at || at.matches("body, main, button:disabled"))) answer.current?.focus({ preventScroll: true });
    wasBusy.current = busy;
  }, [busy]);
  return (
    <section className="r-card r-detail" aria-busy={busy} aria-labelledby={head}>
      <h2 id={head}>{title}</h2>
      {form}
      <p role="status" className={busy ? undefined : "r-sr"}>{busy ? loading : summary}</p>
      <div ref={answer} tabIndex={-1} className="r-answer">
      {error && <p className="r-warning" role="alert">{t(error)}</p>}
      {changed && <p className="r-warning" role="alert">{t("leads.changed")}</p>}
      {children}
      </div>
    </section>
  );
}

export const isReason = (s: string) => (s.match(/[\p{L}\p{M}\p{N}]/gu)?.length ?? 0) >= 5;

export function SuspectLeads({ id, online, now, onRefused }: { id: string; online: boolean; now: Now; onRefused: OnRefused }) {
  const { t } = useTranslation();
  const [purpose, setPurpose] = useState("");
  const { found, changed, error, busy, ask } = useAsk<Leads>(now, onRefused);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!isReason(purpose)) return;
    // a reason counts for one look: the next one needs its own
    void ask(fetchLeads(id, purpose.trim())).then((ok) => ok && setPurpose((typed) => (typed === purpose ? "" : typed)));
  };
  const form = (
    <form onSubmit={submit} className="r-form">
      <label htmlFor="purpose">{t("leads.purpose")}</label>
      <textarea id="purpose" name="purpose" rows={2} maxLength={300} value={purpose} onChange={(e) => setPurpose(e.target.value)} aria-describedby="purpose-hint" />
      <p id="purpose-hint" className="r-muted">{t("leads.purpose_hint")}</p>
      <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online || !isReason(purpose)}>{t("leads.show")}</button>
    </form>
  );
  return <Panel title={t("leads.title")} busy={busy} error={error} loading={t("leads.loading")} changed={changed} form={form} summary={found ? leadsSummary(found, t) : ""}>{found && <LeadsView found={found} />}</Panel>;
}

export function CamerasView({ found }: { found: Cameras }) {
  const { t } = useTranslation();
  if (found.state !== "OK") return <p className="r-warning">{t(found.state === "ROUGH" ? "cameras.rough" : "nearby.no_place")}</p>;
  if (found.source?.status !== "ok") return <p className="r-warning">{t("cameras.source_down")}</p>;
  const why = (checkedAt: string) => (r: Cameras["cameras"][number]["reasons"][number]) =>
    r.part === "view" ? t(`cameras.view.${r.value}`) : r.part === "way" ? t("cameras.on_way") : r.part === "route" ? t(`cameras.route.${r.value}`) : r.part === "kind" ? t(`cameras.kind.${r.value}`) : r.part === "checked" && r.value === "old" ? t("cameras.checked.old", { time: when(checkedAt) }) : null;
  return (
    <>
      <p><strong>{t("cameras.footage", { from: when(found.footage.from), to: when(found.footage.to) })}</strong></p>
      {/* without the wider answer nothing was looked at along the roads */}
      {(!found.way || found.wayStatus === "ok") && <p>{found.way ? t(found.way === "ROADS" ? (found.direction ? "cameras.roads" : "cameras.roads_guess") : "cameras.way", { direction: found.direction && t(`dir.${found.direction}`) }) : t("cameras.no_way")}</p>}
      {found.source.rejected > 0 && <p className="r-warning">{t("cameras.partial", { n: found.source.rejected })}</p>}
      {found.wayStatus !== null && found.wayStatus !== "ok" && <p className="r-warning">{t("cameras.way_down")}</p>}
      <p className="r-muted">{t("leads.as_of", { time: when(found.source.retrievedAt) })}</p>
      {(found.accuracyM ?? 0) > 100 && <p className="r-warning">{t("cameras.inexact", { m: found.accuracyM })}</p>}
      <ul>{found.rings.map((r) => <li key={r.radiusM}>{r.cameras === null ? t("cameras.ring_unknown", { m: r.radiusM, accuracy: found.accuracyM }) : t(found.source!.rejected ? "cameras.ring_least" : "cameras.ring", { m: r.radiusM, n: r.cameras, working: r.working })}</li>)}</ul>
      {found.total > found.cameras.length && <p className="r-muted">{t("cameras.nearest", { n: found.cameras.length, of: found.total })}</p>}
      {found.cameras.length === 0 && <p>{t(found.source.rejected ? "cameras.none_read" : found.way && found.wayStatus !== "ok" ? "cameras.none_near" : "cameras.none")}</p>}
      <ol className="r-lines">
        {found.cameras.map((c) => (
          <li key={c.id}>
            <span><strong>{c.name}</strong>{c.owner && ` (${t(`owner.${c.owner}`)})`}</span>
            {c.working ? <span>{t("cameras.points", { n: c.points })}</span> : <strong className="r-tag">{t("cameras.faulty")}</strong>}
            <span className="r-muted">{[t("nearby.m", { n: c.distanceM }), t(`cameras.at.${c.where}`), ...c.reasons.map(why(c.checkedAt)).filter(Boolean)].join(" · ")}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

/** "SAID": as the caller said; "": not known */
export function DirectionChoice({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  const { t } = useTranslation();
  return (
    <>
      <label htmlFor={id}>{t("cameras.direction")}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="SAID">{t("cameras.said")}</option>
        <option value="">{t("cameras.unknown")}</option>
        {DIRECTIONS.map((d) => <option key={d} value={d}>{t(`dir.${d}`)}</option>)}
      </select>
    </>
  );
}
export const chosen = (direction: string): string | null | undefined => (direction === "SAID" ? undefined : direction || null);

export function CameraLeads({ id, online, now, onRefused }: { id: string; online: boolean; now: Now; onRefused: OnRefused }) {
  const { t } = useTranslation();
  const [direction, setDirection] = useState("SAID");
  const { found, changed, error, busy, ask } = useAsk<Cameras>(now, onRefused);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void ask(fetchCameras(id, chosen(direction)));
  };
  const form = (
    <form onSubmit={submit} className="r-form">
      <DirectionChoice id="direction" value={direction} onChange={setDirection} />
      <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online}>{t("cameras.show")}</button>
    </form>
  );
  return <Panel title={t("cameras.title")} busy={busy} error={error} loading={t("cameras.loading")} changed={changed} form={form} summary={found ? camerasSummary(found, t) : ""}>{found && <CamerasView found={found} />}</Panel>;
}
