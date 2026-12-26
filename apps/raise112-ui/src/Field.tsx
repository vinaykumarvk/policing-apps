// What a dispatcher needs in the field: units that could go, likely roads out, and vehicles. Advice only: an officer decides.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, decidePatrol, endWatch, errorKey, fetchPatrol, fetchRoutes, fetchVehicles, markUsed, startWatch, type Decision, type IncidentView, type Patrol, type Routes, type Slot, type Unit, type Vehicles, type Watch } from "./api";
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
      {found.direction && <p>{t("routes.asked", { direction: t(`dir.${found.direction}`) })}</p>}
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

type Action = "ACCEPT" | "CHANGE" | "REJECT";
/** Where and when to wait, and how sure that is. */
function Wait({ found, unit }: { found: Patrol; unit: "SUGGESTED" | "OTHER" }) {
  const { t } = useTranslation();
  const w = found.intercept!;
  const { confidence, because, direction } = found.routes;
  return (
    <>
      <span>{t("patrol.wait", { where: roadsAt(w.at.roads, t), time: when(w.at.soonest) })} {t(`routes.rank.${w.route}`)}{direction && `, ${t("patrol.direction", { direction: t(`dir.${direction}`) })}`}.</span>
      <span className={confidence === "LOW" ? "r-warning" : undefined}>{t(`patrol.guess.${confidence}`)} {because.map((b) => t(`routes.because.${b}`)).join(" ")}</span>
      <strong>{t(unit === "OTHER" ? "patrol.other_unit" : w.ahead ? "patrol.ahead" : "patrol.not_ahead")}</strong>
    </>
  );
}

/** The unit that is to come: the newest choice, unless that unit was chosen for another incident since. */
export const comingUnit = (decisions: Decision[] | undefined): Decision | undefined => {
  const d = decisions?.find((x) => x.slot === "MAIN" && x.unitId);
  return d?.movedOn ? undefined : d;
};
/** The focus follows an action only when it has nowhere to be: never away from where an officer is typing by now. */
export const follow = (to: HTMLElement | null, pressed: Element | null) => {
  const now = document.activeElement;
  if (!now || now === document.body || now === pressed) to?.focus({ preventScroll: true });
};

/** One place of the advice, with the dispatcher's decision. */
function Place({ slot, unit, found, id, stop, taken, left, made, since, onBusy, onChanged }: { slot: Slot; unit: Unit | null; found: Patrol; id: string; stop: string | null; taken: Map<string, Slot>; left: Set<string>; made: Decision | undefined; since: Decision | undefined; onBusy: (by: 1 | -1) => void; onChanged: () => void }) {
  const { t } = useTranslation();
  const words = useWords();
  const [saved, setSaved] = useState<{ action: Action; callSign: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [other, setOther] = useState("");
  const result = useRef<HTMLParagraphElement>(null);
  const pressed = useRef<Element | null | undefined>(undefined); // undefined: nothing was done here
  const gone = !!made?.movedOn; // the server takes no second decision on the same advice, so new advice is needed
  const closed = (!made || gone) && !!since; // decided on other advice after this one came: the server takes no second decision
  const done = made ?? saved; // the record is what counts, also when another dispatcher made it
  const name = t(`slot.${slot}`);
  const others = found.units.filter((u) => u.id !== unit?.id && !left.has(u.id) && (taken.get(u.id) ?? slot) === slot);
  const chosenAs = unit && taken.get(unit.id);
  const elsewhere = chosenAs !== slot && chosenAs;
  useEffect(() => {
    if (pressed.current === undefined || !(done || error)) return;
    follow(result.current, pressed.current);
    pressed.current = undefined;
  }, [done?.action, error]);
  const decide = async (action: Action, u?: Unit) => {
    if (busy) return;
    pressed.current = document.activeElement;
    setBusy(true);
    onBusy(1);
    setError(null);
    try {
      await decidePatrol(id, { adviceId: found.adviceId, slot, action, ...(action === "CHANGE" ? { unitId: u!.id } : {}) });
      setSaved({ action, callSign: u?.callSign ?? null });
    } catch (e) {
      setError(maybe(e));
    } finally {
      setBusy(false);
      onBusy(-1);
      onChanged(); // the page then holds what was really recorded
    }
  };
  return (
    <li>
      <h3>{name}</h3>
      {done?.action === "CHANGE" || gone ? null : unit ? <UnitLine unit={unit} /> : <span>{t("patrol.nobody")}</span>}
      {slot === "INTERCEPT" && found.intercept && done?.action !== "REJECT" && !gone && <Wait found={found} unit={done?.action === "CHANGE" ? "OTHER" : "SUGGESTED"} />}
      <p ref={result} tabIndex={-1} role="status" className="r-result">{done && !(gone && closed) && <strong>{t(gone ? "patrol.gone" : `patrol.done.${done.action}`, { unit: done.callSign })}</strong>}</p>
      {closed && (!done || gone) && <p className="r-warning">{t("patrol.other_advice", { unit: since!.callSign })}</p>}
      {error && !done && !closed && <p className="r-warning" role="alert">{t(error)}</p>}
      {!done && !closed && stop && <p className="r-warning">{t(stop)}</p>}
      {!done && !closed && elsewhere && <span className="r-muted">{t("patrol.elsewhere", { slot: t(`slot.${elsewhere}`) })}</span>}
      {!done && !closed && unit && left.has(unit.id) && <span className="r-tag">{t("patrol.moved_on")}</span>}
      {!done && !closed && unit && (
        <span className="r-actions">
          <button type="button" className="r-btn" disabled={busy || !!stop || !!elsewhere || left.has(unit.id)} aria-label={`${t("patrol.accept")}: ${name}, ${unit.callSign}`} onClick={() => void decide("ACCEPT", unit)}>{t("patrol.accept")}</button>
          <button type="button" className="r-btn" disabled={busy || stop === "app.offline"} aria-label={`${t("patrol.reject")}: ${name}, ${unit.callSign}`} onClick={() => void decide("REJECT")}>{t("patrol.reject")}</button>
        </span>
      )}
      {!done && !closed && !stop && others.length > 0 && (
        <form className="r-form" onSubmit={(e) => { e.preventDefault(); const u = others.find((x) => x.id === other); if (u) void decide("CHANGE", u); }}>
          <label htmlFor={`other-${slot}`}>{t("patrol.other")} ({name})</label>
          <select id={`other-${slot}`} value={other} onChange={(e) => setOther(e.target.value)}>
            <option value="">{t("patrol.pick")}</option>
            {others.map((u) => <option key={u.id} value={u.id}>{t("patrol.to_scene", { callSign: u.callSign, type: words(u.type), minutes: u.minutes })}, {t(u.status === "busy" ? "patrol.busy" : "patrol.free")}</option>)}
          </select>
          {found.total > found.units.length && <p className="r-muted">{t("patrol.listed", { n: found.units.length, of: found.total })}</p>}
          <button type="submit" className="r-btn" aria-label={`${t("patrol.change")}: ${name}`} disabled={busy || !others.some((u) => u.id === other)}>{t("patrol.change")}</button>
        </form>
      )}
    </li>
  );
}
/** Sent, but no readable answer: it may have been saved. */
export const maybe = (e: unknown) => (e instanceof ApiError && [0, 502, 504].includes(e.status) ? "error.maybe_saved" : errorKey(e));

const SLOTS: Slot[] = ["MAIN", "BACKUP", "INTERCEPT"];
const OLD_MS = 5 * 60_000;
const NEAR_KM = 10;
export function PatrolView({ found, id, mayDecide, online, changed = false, decisions = [], onBusy = () => undefined, onChanged = () => undefined }: { found: Patrol; id: string; mayDecide: boolean; online: boolean; changed?: boolean; decisions?: Decision[]; onBusy?: (by: 1 | -1) => void; onChanged?: () => void }) {
  const { t } = useTranslation();
  const [old, setOld] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setOld(true), OLD_MS); // from its arrival, so a wrong clock on this device does not matter
    return () => clearTimeout(timer);
  }, []);
  if (found.state !== "OK") return <p className="r-warning">{t(NO_ANSWER[found.state])}</p>;
  if (found.source?.status !== "ok") return <p className="r-warning">{t("patrol.source_down")}</p>;
  const places: [Slot, Unit | null][] = [["MAIN", found.main], ["BACKUP", found.backup], ["INTERCEPT", found.intercept?.unit ?? null]];
  const mine = decisions.filter((d) => d.adviceId === found.adviceId);
  const later = (d: Decision) => d.adviceId !== found.adviceId && Date.parse(d.at) > Date.parse(found.asOf);
  // units that went to another incident after this advice was made, and were not chosen here again
  const left = new Set(decisions.filter((d) => d.movedOn && decisions.find((x) => x.unitId === d.unitId) === d && (d.adviceId === found.adviceId || later(d))).map((d) => d.unitId!));
  // what stands now, whatever advice it came from: the newest choice for each place, while its unit is still coming
  const newest = (slot: Slot) => { const d = decisions.find((x) => x.slot === slot && x.unitId); return d?.movedOn ? undefined : d; };
  const taken = new Map(SLOTS.flatMap((slot) => { const d = newest(slot); return d ? [[d.unitId!, slot] as const] : []; }));
  const stop = !online ? "app.offline" : changed ? "patrol.changed" : old ? "error.advice_old" : null;
  return (
    <>
      <p className="r-warning">{t("patrol.notice")}</p>
      {found.routes.direction && <p>{t("routes.asked", { direction: t(`dir.${found.routes.direction}`) })}</p>}
      {found.inexact && <p className="r-warning">{t("patrol.inexact")}</p>}
      {found.source.rejected > 0 && <p className="r-warning">{t("patrol.partial", { n: found.source.rejected })}</p>}
      {found.total === 0 ? <p>{t(found.source.rejected ? "patrol.none_read" : "patrol.none", { km: NEAR_KM })}</p> : (
        <ol className="r-lines">
          {places.map(([slot, unit]) => mayDecide ? <Place key={slot} slot={slot} unit={unit} found={found} id={id} stop={stop} taken={taken} left={left} made={mine.find((d) => d.slot === slot)} since={[newest(slot)].find((d) => d && later(d))} onBusy={onBusy} onChanged={onChanged} />
            : <li key={slot}><h3>{t(`slot.${slot}`)}</h3>{unit ? <UnitLine unit={unit} /> : <span>{t("patrol.nobody")}</span>}{slot === "INTERCEPT" && found.intercept && <Wait found={found} unit="SUGGESTED" />}</li>)}
        </ol>
      )}
      {found.outOfDate > 0 && <p className="r-muted">{t("patrol.out_of_date", { n: found.outOfDate })}</p>}
      {found.farther > 0 && <p className="r-muted">{t("patrol.farther", { n: found.farther })}</p>}
      {found.noWay > 0 && <p className="r-muted">{t("patrol.no_way", { n: found.noWay })}</p>}
      <p className="r-muted">{t("leads.as_of", { time: when(found.source.retrievedAt) })}</p>
    </>
  );
}

export function PatrolUnits({ id, online, now, onRefused, mayDecide, auto = false, decisions = [], onChanged }: PanelProps & { mayDecide: boolean; /** ask at once when the page opens: for a dispatcher the nearest unit is the first question */ auto?: boolean; decisions?: Decision[]; onChanged?: () => void }) {
  const { t } = useTranslation();
  const [direction, setDirection] = useState("SAID");
  const [saving, setSaving] = useState(0);
  const { found, changed, error, busy, ask } = useAsk<Patrol>(now, onRefused);
  const [pressed, setPressed] = useState(false);
  const begun = useRef(false);
  useEffect(() => {
    if (!auto || !online || begun.current) return;
    begun.current = true; // once: every look is recorded
    if (!comingUnit(decisions)) void ask(fetchPatrol(id));
  }, [auto, online]);
  const before = decisions.filter((d) => d.adviceId !== found?.adviceId);
  // the words of the timeline: whether the unit has been sent through 112 by now is not known here
  const past = (d: Decision) => <li key={`${d.adviceId} ${d.slot}`}><span>{t(`timeline.PATROL_${d.action === "CHANGE" && !d.suggested ? "CHOSEN" : d.action}`, { slot: t(`slot.${d.slot}`), unit: d.callSign, suggested: d.suggested })}</span><span className="r-muted">{when(d.at)}</span>{d.movedOn && <span className="r-tag">{t("patrol.moved_on")}</span>}</li>;
  const form = (
    <>
      {before.length > 0 && (
        <section className="r-form">
          <h3>{t("patrol.before")}</h3>
          <ul className="r-lines">{before.slice(0, 3).map(past)}</ul>
          {before.length > 3 && <details><summary>{t("patrol.earlier", { n: before.length - 3 })}</summary><ul className="r-lines">{before.slice(3).map(past)}</ul></details>}
        </section>
      )}
      <form className="r-form" onSubmit={(e) => { e.preventDefault(); if (saving) return; setPressed(true); void ask(fetchPatrol(id, chosen(direction))); }}>
        <DirectionChoice id="patrol-direction" value={direction} onChange={setDirection} />
        <button type="submit" className="r-btn r-btn--primary" disabled={busy || saving > 0 || !online}>{t("patrol.show")}</button>
      </form>
    </>
  );
  const summary = !found ? "" : found.state !== "OK" ? t(NO_ANSWER[found.state]) : found.source?.status !== "ok" ? t("patrol.source_down") : `${t(found.total ? "patrol.found" : found.source.rejected ? "patrol.none_read" : "patrol.none", { n: found.total, km: NEAR_KM })} ${found.source.rejected ? t("patrol.partial", { n: found.source.rejected }) : ""}`;
  return <Panel title={t("patrol.title")} quiet={!pressed} busy={busy} error={error} loading={t("patrol.loading")} changed={changed} form={form} summary={summary}>{found && <PatrolView key={found.adviceId} found={found} id={id} mayDecide={mayDecide} online={online} changed={changed} decisions={decisions} onBusy={(by) => setSaving((n) => n + by)} onChanged={onChanged} />}</Panel>;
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
  const { plate, last4, colour, type } = found.asked;
  return (
    <>
      <p>{t("vehicles.asked", { what: [plate ?? t("vehicles.ends", { last4 }), ...[colour, type].filter(Boolean).map((x) => words(x!))].join(", ") })}</p>
      {found.source.rejected > 0 && <p className="r-warning">{t("vehicles.partial", { n: found.source.rejected })}</p>}
      {found.state === "TOO_MANY" ? <p className="r-warning">{t("vehicles.too_many", { n: found.total })}</p> : found.vehicles.length === 0 ? <p>{t(found.source.rejected ? "vehicles.none_read" : "vehicles.none")}</p> : (
        <>
          <p>{t("vehicles.found", { n: found.total })}</p>
          <p className="r-warning">{t("vehicles.warning")}</p>
          <ul className="r-lines">
            {found.vehicles.map((v) => (
              <li key={v.id}>
                <span><strong>{v.registration}</strong> {[v.colour, v.type].filter(Boolean).map((x) => words(x!)).join(" ")}</span>
                {([["colour", v.colour], ["type", v.type]] as const).filter(([k, x]) => !x && found.asked[k]).map(([k]) => <span key={k} className="r-muted">{t(`vehicles.no_${k}`)}</span>)}
                {v.linkedToCrime ? <strong className="r-tag">{t("vehicles.linked")}</strong> : <span className="r-muted">{t(v.linkedToCrime === null ? "vehicles.link_unknown" : "vehicles.not_linked")}</span>}
                <span>{v.seenAt ? t("vehicles.seen", { time: when(v.seenAt) }) : t(v.removed ? "vehicles.removed" : "vehicles.not_seen")}{v.from && `, ${from(v.from)}`}</span>
                {v.recordTime && <span className="r-muted">{t("vehicles.record", { time: when(v.recordTime), n: Math.round(v.confidence * 100) })}</span>}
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

/** as many as are read at a glance; the others are folded away */
const NEWEST = 5;
function Watches({ watches, may, disabled, onEnd, onUsed }: { watches: Watch[]; may: boolean; disabled: boolean; onEnd: (w: Watch) => void; onUsed: (w: Watch, s: Watch["sightings"][number]) => void }) {
  const { t } = useTranslation();
  const from = useFrom();
  const line = (w: Watch) => (s: Watch["sightings"][number], n: number) => (
    <li key={s.seenAt}>
      <span>{t(n ? "watch.earlier" : "vehicles.seen", { time: when(s.seenAt) })}{s.from && `, ${from(s.from)}`}</span> {s.used && <strong>{t("watch.used")}</strong>}{" "}
      {may && <button type="button" className="r-btn" disabled={disabled} aria-label={`${t(s.used ? "watch.unuse" : "watch.use")}: ${w.registration}, ${when(s.seenAt)}`} onClick={() => onUsed(w, s)}>{t(s.used ? "watch.unuse" : "watch.use")}</button>}
    </li>
  );
  if (!watches.length) return null;
  return (
    <section className="r-form">
      <h3>{t("watch.title")}</h3>
      {may && watches.some((w) => w.sightings.length > 0) && <p className="r-muted">{t("watch.keep")}</p>}
      <ul className="r-lines">
        {watches.map((w) => (
          <li key={w.watchId}>
            <strong>{w.registration}</strong>
            <span className="r-muted">{t(w.ended ? "watch.ended" : "watch.until", { time: when(w.until), reason: w.reason })}</span>
            {w.failing && <p className="r-warning" role="alert">{t("watch.failing")}</p>}
            {w.sightings.length === 0 ? !w.failing && <span>{t(w.checked ? "watch.none" : "watch.not_yet")}</span> : <ul className="r-lines">{w.sightings.slice(0, NEWEST).map(line(w))}</ul>}
            {w.sightings.length > NEWEST && <details className="r-fold"><summary>{t("watch.older", { n: w.sightings.length - NEWEST })}</summary><ul className="r-lines">{w.sightings.slice(NEWEST).map((s) => line(w)(s, 1))}</ul></details>}
            {may && !w.ended && <button type="button" className="r-btn" disabled={disabled} aria-label={`${t("watch.end")}: ${w.registration}`} onClick={() => onEnd(w)}>{t("watch.end")}</button>}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function VehicleSearch({ id, online, incident, onRefused, onChanged, say }: { id: string; online: boolean; incident: IncidentView; onRefused: OnRefused; onChanged: () => void; say: (text: string) => void }) {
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
  const [asked, setAsked] = useState(0);
  const reasonBox = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const watch = (registration: string | null) => {
    if (registration !== watching) setReason(""); // a reason belongs to one vehicle
    setNotSaved(null);
    setWatching(registration);
    setAsked((n) => n + 1);
  };
  useEffect(() => {
    if (!asked) return;
    if (!watching) return follow(list.current, null);
    reasonBox.current?.focus();
    reasonBox.current?.scrollIntoView({ block: "center" });
  }, [asked]); // at every press, also for the same vehicle
  const save = async (p: Promise<unknown>, registration: string, saved: string) => {
    const pressed = document.activeElement;
    setSaving(true);
    setNotSaved(null);
    try {
      await p;
      setWatching((w) => (w === registration ? null : w));
      say(saved);
      setTimeout(() => follow(list.current, pressed), 0); // when the form has gone
    } catch (e) {
      setNotSaved(maybe(e));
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
      <div ref={list} tabIndex={-1} className="r-result"><Watches watches={incident.watches ?? []} may={may} disabled={saving || !online} onEnd={(w) => void save(endWatch(id, w.watchId), "", t("timeline.VEHICLE_UNWATCH", { registration: w.registration }))} onUsed={(w, s) => void save(markUsed(id, w.watchId, s.seenAt, !s.used), "", t(s.used ? "watch.unused_done" : "watch.used_done"))} /></div>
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
        <form className="r-form" onSubmit={(e) => { e.preventDefault(); if (isReason(reason)) void save(startWatch(id, watching, reason.trim()), watching, t("timeline.VEHICLE_WATCH", { registration: watching })); }}>
          <label htmlFor="watch-reason">{t("watch.reason", { registration: watching })}</label>
          <textarea id="watch-reason" rows={2} maxLength={300} ref={reasonBox} value={reason} onChange={(e) => setReason(e.target.value)} aria-describedby="watch-hint" />
          <p id="watch-hint" className="r-muted">{t("watch.hint")}</p>
          <button type="submit" className="r-btn r-btn--primary" disabled={saving || !online || !isReason(reason)}>{t("watch.start")}</button>
          <button type="button" className="r-btn" disabled={saving} onClick={() => watch(null)}>{t("watch.cancel")}</button>
        </form>
      )}
    </>
  );
  const summary = !found ? "" : found.source.status !== "ok" ? t("vehicles.source_down") : found.state === "TOO_MANY" ? t("vehicles.too_many", { n: found.total }) : t(found.vehicles.length ? "vehicles.found" : found.source.rejected ? "vehicles.none_read" : "vehicles.none", { n: found.total });
  return (
    <Panel title={t("vehicles.title")} busy={busy} error={error} loading={t("vehicles.loading")} changed={false} form={form} summary={summary}>
      {found && <VehiclesView found={found} watched={(incident.watches ?? []).filter((w) => !w.ended).map((w) => w.registration)} onWatch={may && !saving ? watch : undefined} />}
    </Panel>
  );
}
