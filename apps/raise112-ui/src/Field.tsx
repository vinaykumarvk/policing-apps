// What a dispatcher needs in the field: units that could go, likely roads out, and vehicles. Advice only: an officer decides.
import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, decidePatrol, endWatch, errorKey, fetchPatrol, fetchRoutes, fetchVehicles, startWatch, type IncidentView, type Patrol, type Routes, type Slot, type Unit, type Vehicles, type Watch } from "./api";
import { when } from "./i18n";
import { useWords } from "./IncidentDetail";
import { chosen, DirectionChoice, isReason, Panel, useAsk, type Now, type OnRefused } from "./Leads";

type T = (key: string, values?: Record<string, unknown>) => string;
const km = (m: number) => (m / 1000).toFixed(1);
const NO_ANSWER: Record<string, string> = { NO_PLACE: "routes.no_place", ROUGH: "routes.rough", NO_MAP: "routes.no_map" };
const roadsAt = (roads: string[], t: T) => roads.join(" × ") || t("routes.stop_unnamed");

interface PanelProps { id: string; online: boolean; now: Now; onRefused: OnRefused }

export function RoutesView({ found }: { found: Routes }) {
  const { t } = useTranslation();
  if (found.state !== "OK") return <p className="r-warning">{t(NO_ANSWER[found.state])}</p>;
  return (
    <>
      <p className={found.confidence === "LOW" ? "r-warning" : undefined}><strong>{t(`routes.${found.confidence}`)}</strong> {found.because.map((b) => t(`routes.because.${b}`)).join(" ")}</p>
      <p>{t("routes.what")}</p>
      {found.routes.length === 0 && <p>{t("routes.none")}</p>}
      <ol className="r-lines">
        {found.routes.map((r) => (
          <li key={r.rank}>
            <strong>{t("routes.line", { rank: t(`routes.rank.${r.rank}`), direction: t(`dir.${r.towards}`), km: km(r.distanceM), minutes: r.minutes })}</strong>
            {r.roads.length > 0 && <span>{t("routes.roads", { roads: r.roads.map((x) => x.name).join(" → ") })}</span>}
            {r.stops.length > 0 && (
              <>
                <span>{t("routes.stops")}</span>
                <ul>{r.stops.map((s) => <li key={s.distanceM}>{t("routes.stop", { where: roadsAt(s.roads, t), km: km(s.distanceM), time: when(s.soonest) })}</li>)}</ul>
              </>
            )}
          </li>
        ))}
      </ol>
      {found.map && <p className="r-muted">{t("routes.map", { time: when(found.map.asOf) })}</p>}
    </>
  );
}

export function LikelyRoutes({ id, online, now, onRefused }: PanelProps) {
  const { t } = useTranslation();
  const [direction, setDirection] = useState("SAID");
  const { found, changed, error, busy, ask } = useAsk<Routes>(now, onRefused);
  const form = (
    <form className="r-form" onSubmit={(e) => { e.preventDefault(); void ask(fetchRoutes(id, chosen(direction))); }}>
      <DirectionChoice id="routes-direction" value={direction} onChange={setDirection} />
      <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online}>{t("routes.show")}</button>
    </form>
  );
  const summary = !found ? "" : found.state === "OK" ? t("routes.found", { n: found.routes.length }) : t(NO_ANSWER[found.state]);
  return <Panel title={t("routes.title")} busy={busy} error={error} loading={t("routes.loading")} changed={changed} form={form} summary={summary}>{found && <RoutesView found={found} />}</Panel>;
}

function UnitLine({ unit }: { unit: Unit }) {
  const { t } = useTranslation();
  const words = useWords();
  const needs = (x: string[]) => x.map((n) => t(`patrol.need.${n}`)).join(", ");
  return (
    <>
      <span><strong>{t("patrol.unit", { callSign: unit.callSign, type: words(unit.type), minutes: unit.minutes })}</strong></span>
      <span className="r-muted">
        {[t(unit.status === "busy" ? "patrol.busy" : "patrol.free"), ...(unit.has.length ? [t("patrol.has", { what: needs(unit.has) })] : []), ...(unit.lacks.length ? [t("patrol.lacks", { what: needs(unit.lacks) })] : []), t("patrol.position", { time: when(unit.positionAt) })].join(" · ")}
      </span>
    </>
  );
}

type Done = { action: "ACCEPT" | "CHANGE" | "REJECT"; unit?: string };
/** One place of the advice, with the dispatcher's decision. */
function Place({ slot, unit, found, id, disabled, taken, onDone }: { slot: Slot; unit: Unit | null; found: Patrol; id: string; disabled: boolean; taken: string[]; onDone: (unitId: string | null) => void }) {
  const { t } = useTranslation();
  const [done, setDone] = useState<Done | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [other, setOther] = useState("");
  const words = useWords();
  const name = t(`slot.${slot}`);
  const others = found.units.filter((u) => u.id !== unit?.id && !taken.includes(u.id));
  const decide = async (action: Done["action"], u?: Unit) => {
    setBusy(true);
    setError(null);
    try {
      await decidePatrol(id, { adviceId: found.adviceId, slot, action, ...(action === "CHANGE" ? { unitId: u!.id } : {}) });
      setDone({ action, unit: u?.callSign });
      onDone(u?.id ?? null);
    } catch (e) {
      setError(e instanceof ApiError && [0, 502, 504].includes(e.status) ? "error.maybe_saved" : errorKey(e));
    } finally {
      setBusy(false);
    }
  };
  const off = disabled || busy;
  return (
    <li>
      <h3>{name}</h3>
      {unit ? <UnitLine unit={unit} /> : <span>{t("patrol.nobody")}</span>}
      {slot === "INTERCEPT" && found.intercept && (
        <span>{t("patrol.wait", { where: roadsAt(found.intercept.at.roads, t), time: when(found.intercept.at.soonest) })} <strong>{t(found.intercept.ahead ? "patrol.ahead" : "patrol.not_ahead")}</strong></span>
      )}
      <span role="status">{done && <strong>{t(`patrol.done.${done.action}`, { unit: done.unit })}</strong>}</span>
      {error && <p className="r-warning" role="alert">{t(error)}</p>}
      {!done && unit && (
        <span className="r-actions">
          <button type="button" className="r-btn" disabled={off || taken.includes(unit.id)} aria-label={`${t("patrol.accept")}: ${name}, ${unit.callSign}`} onClick={() => void decide("ACCEPT", unit)}>{t("patrol.accept")}</button>
          <button type="button" className="r-btn" disabled={off} aria-label={`${t("patrol.reject")}: ${name}, ${unit.callSign}`} onClick={() => void decide("REJECT")}>{t("patrol.reject")}</button>
        </span>
      )}
      {!done && others.length > 0 && (
        <form className="r-form" onSubmit={(e) => { e.preventDefault(); const u = others.find((x) => x.id === other); if (u) void decide("CHANGE", u); }}>
          <label htmlFor={`other-${slot}`}>{t("patrol.other")} ({name})</label>
          <select id={`other-${slot}`} value={other} onChange={(e) => setOther(e.target.value)}>
            <option value="">{t("patrol.pick")}</option>
            {others.map((u) => <option key={u.id} value={u.id}>{t("patrol.unit", { callSign: u.callSign, type: words(u.type), minutes: u.minutes })}, {t(u.status === "busy" ? "patrol.busy" : "patrol.free")}</option>)}
          </select>
          <button type="submit" className="r-btn" disabled={off || !others.some((u) => u.id === other)}>{t("patrol.change")}</button>
        </form>
      )}
    </li>
  );
}

export function PatrolView({ found, id, mayDecide, online }: { found: Patrol; id: string; mayDecide: boolean; online: boolean }) {
  const { t } = useTranslation();
  const [taken, setTaken] = useState<string[]>([]);
  if (found.state !== "OK") return <p className="r-warning">{t(NO_ANSWER[found.state])}</p>;
  if (found.source?.status !== "ok") return <p className="r-warning">{t("patrol.source_down")}</p>;
  const places: [Slot, Unit | null][] = [["MAIN", found.main], ["BACKUP", found.backup], ["INTERCEPT", found.intercept?.unit ?? null]];
  return (
    <>
      <p className="r-warning">{t("patrol.notice")}</p>
      {found.inexact && <p className="r-warning">{t("patrol.inexact")}</p>}
      {found.source.rejected > 0 && <p className="r-warning">{t("patrol.partial", { n: found.source.rejected })}</p>}
      {found.total === 0 ? <p>{t("patrol.none")}</p> : mayDecide ? (
        <ol className="r-lines">{places.map(([slot, unit]) => <Place key={slot} slot={slot} unit={unit} found={found} id={id} disabled={!online} taken={taken} onDone={(u) => u && setTaken((x) => [...x, u])} />)}</ol>
      ) : (
        <ol className="r-lines">{places.map(([slot, unit]) => <li key={slot}><h3>{t(`slot.${slot}`)}</h3>{unit ? <UnitLine unit={unit} /> : <span>{t("patrol.nobody")}</span>}</li>)}</ol>
      )}
      {found.outOfDate > 0 && <p className="r-muted">{t("patrol.out_of_date", { n: found.outOfDate })}</p>}
      {found.noWay > 0 && <p className="r-muted">{t("patrol.no_way", { n: found.noWay })}</p>}
      <p className="r-muted">{t("leads.as_of", { time: when(found.source.retrievedAt) })}</p>
    </>
  );
}

export function PatrolUnits({ id, online, now, onRefused, mayDecide }: PanelProps & { mayDecide: boolean }) {
  const { t } = useTranslation();
  const [direction, setDirection] = useState("SAID");
  const { found, changed, error, busy, ask } = useAsk<Patrol>(now, onRefused);
  const form = (
    <form className="r-form" onSubmit={(e) => { e.preventDefault(); void ask(fetchPatrol(id, chosen(direction))); }}>
      <DirectionChoice id="patrol-direction" value={direction} onChange={setDirection} />
      <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online}>{t("patrol.show")}</button>
    </form>
  );
  const summary = !found ? "" : found.state !== "OK" ? t(NO_ANSWER[found.state]) : found.source?.status !== "ok" ? t("patrol.source_down") : t(found.total ? "patrol.found" : "patrol.none", { n: found.total });
  return <Panel title={t("patrol.title")} busy={busy} error={error} loading={t("patrol.loading")} changed={changed} form={form} summary={summary}>{found && <PatrolView key={found.adviceId} found={found} id={id} mayDecide={mayDecide} online={online} />}</Panel>;
}

const COLOURS = ["black", "white", "red", "blue", "green", "yellow", "grey", "silver", "brown"];
const TYPES = ["motorcycle", "car", "auto"];
const plain = (s: string) => s.toUpperCase().replace(/[\s.-]/g, "");
/** Four digits are the end of a number; anything else is a whole one, with ? for what nobody read. */
export function askFrom(typed: string): { last4: string } | { plate: string } | null {
  const p = plain(typed);
  if (/^\d{4}$/.test(p)) return { last4: p };
  return /^[A-Z0-9?]{4,12}$/.test(p) && p.replace(/\?/g, "").length >= 4 ? { plate: p } : null;
}

const useFrom = () => {
  const { t } = useTranslation();
  return (from: { distanceM: number; direction: string } | null) => (from ? t("watch.where", { km: km(from.distanceM), direction: t(`dir.${from.direction}`) }) : "");
};

export function VehiclesView({ found, watched, onWatch }: { found: Vehicles; watched: string[]; onWatch?: (registration: string) => void }) {
  const { t } = useTranslation();
  const words = useWords();
  const from = useFrom();
  if (found.source.status !== "ok") return <p className="r-warning">{t("vehicles.source_down")}</p>;
  return (
    <>
      {found.source.rejected > 0 && <p className="r-warning">{t("vehicles.partial", { n: found.source.rejected })}</p>}
      {found.state === "TOO_MANY" ? <p className="r-warning">{t("vehicles.too_many", { n: found.total })}</p> : found.vehicles.length === 0 ? <p>{t(found.source.rejected ? "vehicles.none_read" : "vehicles.none")}</p> : (
        <>
          <p>{t("vehicles.found", { n: found.total })}</p>
          <p className="r-warning">{t("vehicles.warning")}</p>
          <ul className="r-lines">
            {found.vehicles.map((v) => (
              <li key={v.id}>
                <span><strong>{v.registration}</strong> {[v.colour, v.type].filter(Boolean).map((x) => words(x!)).join(" ")}</span>
                {v.linkedToCrime && <strong className="r-tag">{t("vehicles.linked")}</strong>}
                <span>{v.seenAt ? t("vehicles.seen", { time: when(v.seenAt) }) : t("vehicles.not_seen")}{v.from && `, ${from(v.from)}`}</span>
                <span className="r-muted">{t("vehicles.record", { time: when(v.recordTime), n: Math.round(v.confidence * 100) })}</span>
                {onWatch && !watched.includes(v.registration) && <button type="button" className="r-btn" aria-label={`${t("watch.watch")}: ${v.registration}`} onClick={() => onWatch(v.registration)}>{t("watch.watch")}</button>}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="r-muted">{t("leads.as_of", { time: when(found.source.retrievedAt) })}</p>
    </>
  );
}

function Watches({ watches, may, disabled, onEnd }: { watches: Watch[]; may: boolean; disabled: boolean; onEnd: (w: Watch) => void }) {
  const { t } = useTranslation();
  const from = useFrom();
  if (!watches.length) return null;
  return (
    <section className="r-form">
      <h3>{t("watch.title")}</h3>
      <ul className="r-lines">
        {watches.map((w) => (
          <li key={w.watchId}>
            <strong>{w.registration}</strong>
            <span className="r-muted">{t("watch.until", { time: when(w.until), reason: w.reason })}</span>
            {w.failing && <p className="r-warning" role="alert">{t("watch.failing")}</p>}
            {w.sightings.length === 0 ? <span>{t("watch.none")}</span> : <ul>{w.sightings.map((s) => <li key={s.seenAt}>{t("vehicles.seen", { time: when(s.seenAt) })}{s.from && `, ${from(s.from)}`}</li>)}</ul>}
            {may && <button type="button" className="r-btn" disabled={disabled} aria-label={`${t("watch.end")}: ${w.registration}`} onClick={() => onEnd(w)}>{t("watch.end")}</button>}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function VehicleSearch({ id, online, incident, onRefused, onChanged }: { id: string; online: boolean; incident: IncidentView; onRefused: OnRefused; onChanged: () => void }) {
  const { t } = useTranslation();
  const fact = (name: string) => incident.data.facts?.find((f) => f.name === name && f.status !== "REMOVED")?.value.toLowerCase() ?? "";
  const known = (name: string, all: string[]) => (all.includes(fact(name)) ? fact(name) : "");
  // what the caller said is filled in once; after that the fields are the officer's
  const [number, setNumber] = useState(() => /(\d{4})$/.exec(fact("vehicle_number"))?.[1] ?? "");
  const [colour, setColour] = useState(() => known("vehicle_colour", COLOURS));
  const [type, setType] = useState(() => known("vehicle_type", TYPES));
  const { found, error, busy, ask } = useAsk<Vehicles & { about?: string; asOf?: string }>({ about: undefined, changedAt: undefined }, onRefused);
  const [watching, setWatching] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [notSaved, setNotSaved] = useState<string | null>(null);
  const may = !!incident.can?.watch;
  const wanted = askFrom(number);
  const save = async (p: Promise<unknown>) => {
    setSaving(true);
    setNotSaved(null);
    try {
      await p;
      setWatching(null);
      setReason("");
    } catch (e) {
      setNotSaved(errorKey(e));
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) onRefused(e.status);
    } finally {
      setSaving(false);
      onChanged();
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (wanted) void ask(fetchVehicles(id, { ...wanted, ...(colour ? { colour } : {}), ...(type ? { type } : {}) }));
  };
  const form = (
    <>
      <Watches watches={incident.watches ?? []} may={may} disabled={saving || !online} onEnd={(w) => void save(endWatch(id, w.watchId))} />
      {notSaved && <p className="r-warning" role="alert">{t(notSaved)}</p>}
      <form className="r-form" onSubmit={submit}>
        <label htmlFor="vehicle-number">{t("vehicles.number")}</label>
        <input id="vehicle-number" type="text" autoComplete="off" autoCapitalize="characters" maxLength={20} value={number} onChange={(e) => setNumber(e.target.value)} aria-describedby="vehicle-hint" />
        <p id="vehicle-hint" className="r-muted">{t("vehicles.number_hint")}</p>
        <label htmlFor="vehicle-colour">{t("vehicles.colour")}</label>
        <select id="vehicle-colour" value={colour} onChange={(e) => setColour(e.target.value)}>
          <option value="">{t("vehicles.any")}</option>
          {COLOURS.map((c) => <option key={c} value={c}>{t(`value.${c}`)}</option>)}
        </select>
        <label htmlFor="vehicle-type">{t("vehicles.type")}</label>
        <select id="vehicle-type" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">{t("vehicles.any")}</option>
          {TYPES.map((c) => <option key={c} value={c}>{t(`value.${c}`)}</option>)}
        </select>
        <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online || !wanted}>{t("vehicles.show")}</button>
      </form>
      {watching && (
        <form className="r-form" onSubmit={(e) => { e.preventDefault(); if (isReason(reason)) void save(startWatch(id, watching, reason.trim())); }}>
          <label htmlFor="watch-reason">{t("watch.reason", { registration: watching })}</label>
          <textarea id="watch-reason" rows={2} maxLength={300} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} aria-describedby="watch-hint" />
          <p id="watch-hint" className="r-muted">{t("watch.hint")}</p>
          <button type="submit" className="r-btn r-btn--primary" disabled={saving || !online || !isReason(reason)}>{t("watch.start")}</button>
        </form>
      )}
    </>
  );
  const summary = !found ? "" : found.source.status !== "ok" ? t("vehicles.source_down") : found.state === "TOO_MANY" ? t("vehicles.too_many", { n: found.total }) : t(found.vehicles.length ? "vehicles.found" : found.source.rejected ? "vehicles.none_read" : "vehicles.none", { n: found.total });
  return (
    <Panel title={t("vehicles.title")} busy={busy} error={error} loading={t("vehicles.loading")} changed={false} form={form} summary={summary}>
      {found && <VehiclesView found={found} watched={(incident.watches ?? []).map((w) => w.registration)} onWatch={may ? setWatching : undefined} />}
    </Panel>
  );
}
