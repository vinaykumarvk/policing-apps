import { useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { Band, IncidentView, Seen } from "./api";
import { when } from "./i18n";

export type Change =
  | { kind: "category"; category: string }
  | { kind: "fact"; name: string; action: "confirm" | "remove"; value?: string }
  | { kind: "colour"; band: Band | null; reason: string; seen: Seen }
  | { kind: "note"; text: string };
interface Props {
  incident: IncidentView;
  busy: boolean;
  /** false when it was not saved */
  onChange: (c: Change) => Promise<boolean>;
}

export const CATEGORIES = ["suspicious_person", "suspicious_vehicle", "eve_teasing", "stalking", "sexual_harassment", "chain_snatching", "bodily_offence", "robbery", "dacoity", "murder", "other"];
/** The safety facts come first: they decide the colour. */
const YES_FACTS = ["attack_in_progress", "weapon_used", "serious_injury", "person_held", "child_in_danger", "weapon_seen", "being_followed_now", "offender_threatening", "offender_fled_recently", "offender_nearby", "victim_alone", "victim_vulnerable"];
const VALUE_FACTS = ["weapon_type", "offender_count", "offender_description", "vehicle_type", "vehicle_colour", "vehicle_number", "direction", "landmark"];
const FACTS = [...YES_FACTS, ...VALUE_FACTS];

/** After a save its button is disabled and drops the focus. It goes back to the list, unless the officer is already typing elsewhere. */
export function refocus(list: HTMLSelectElement | null): void {
  const at = document.activeElement;
  if (!at || at === document.body || (at.tagName === "BUTTON" && list?.form?.contains(at))) list?.focus();
}

/** Pick one of a list and save it. `needsValue` lists the choices that also need a word or two. */
function PickAndSave({ id, label, options, needsValue = [], busy, onSave }: { id: string; label: string; options: [string, string][]; needsValue?: string[]; busy: boolean; onSave: (picked: string, value?: string) => Promise<boolean> }) {
  const { t } = useTranslation();
  const [choice, setPicked] = useState("");
  const list = useRef<HTMLSelectElement>(null);
  // a live update can take the choice off the list: then nothing is chosen, as the screen shows
  const picked = options.some(([v]) => v === choice) ? choice : "";
  const [value, setValue] = useState("");
  const asks = needsValue.includes(picked);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!picked || !(await onSave(picked, asks ? value.trim() : undefined))) return;
    setPicked("");
    setValue("");
    refocus(list.current);
  };
  return (
    <form className="r-form" onSubmit={(e) => void submit(e)}>
      <label htmlFor={id}>{label}</label>
      <select ref={list} id={id} value={picked} onChange={(e) => setPicked(e.target.value)}>
        <option value="">{t("understanding.choose")}</option>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
      {asks && (
        <>
          <label htmlFor={`${id}-value`}>{t("understanding.fact_value")}</label>
          <input id={`${id}-value`} maxLength={100} value={value} onChange={(e) => setValue(e.target.value)} />
        </>
      )}
      <button type="submit" className="r-btn r-btn--primary" disabled={busy || !picked || (asks && !value.trim())}>{t("understanding.save")}</button>
    </form>
  );
}

/** What the system understood, where each part comes from, and the call taker's corrections. */
export function Understanding({ incident, busy, onChange }: Props) {
  const { t, i18n } = useTranslation();
  const { data, withheld, aiState } = incident;
  if (withheld.includes("classification")) return null;
  const can = !!incident.can?.correct;
  const c = data.classification;
  const sure = (n: number | null) => (n === null ? "" : ` (${t("field.confidence", { n })})`);
  const factValue = (v: string) => (i18n.exists(`value.${v}`) ? t(`value.${v}`) : v);
  const facts = [...(data.facts ?? [])].sort((a, b) => FACTS.indexOf(a.name) - FACTS.indexOf(b.name));
  return (
    <section className="r-form">
      <h3>{t("understanding.title")}</h3>
      {(aiState === "PENDING" || aiState === "RUNNING") && <p className="r-muted" role="status">{t("ai.waiting")}</p>}
      {aiState === "FAILED" && <p className="r-warning" role="status">{t("ai.failed")}</p>}
      {c && (
        <>
          <p><strong>{t(`category.${c.category}`)}</strong>{sure(c.confidence)}</p>
          <p className="r-muted">{t(`origin.${c.origin}`)}</p>
          {c.second && <p>{t("understanding.second")}: {t(`category.${c.second.category}`)}{sure(c.second.confidence)}</p>}
          {c.suggested && <p className="r-muted">{t("understanding.suggested")}: {t(`category.${c.suggested.category}`)}{sure(c.suggested.confidence)}</p>}
        </>
      )}
      {can && (
        <PickAndSave id="category" label={t("understanding.set_category")} busy={busy} onSave={(category) => onChange({ kind: "category", category })}
          options={CATEGORIES.filter((x) => x !== c?.category || c.origin !== "CALL_TAKER").map((x) => [x, t(`category.${x}`)])} />
      )}
      <h3>{t("understanding.facts")}</h3>
      {facts.length === 0 && <p className="r-muted">{t("field.not_known")}</p>}
      <ul className="r-lines">
        {facts.map((f) => {
          const name = t(`fact.${f.name}`);
          return (
            <li key={f.name}>
              <span className={f.status === "REMOVED" ? "r-removed" : undefined}>
                <strong>{name}</strong>{f.value !== "yes" && `: ${factValue(f.value)}`}
              </span>
              {f.quote && f.status !== "REMOVED" && <blockquote className="r-quote">{f.quote}</blockquote>}
              {f.status !== "STATED" && <span className="r-muted">{t(f.status === "CONFIRMED" ? "fact.confirmed" : "fact.removed")}</span>}
              {can && (
                <span className="r-actions">
                  {f.status !== "CONFIRMED" && (
                    <button type="button" className="r-btn" disabled={busy} aria-label={`${t("fact.confirm")}: ${name}`} onClick={() => void onChange({ kind: "fact", name: f.name, action: "confirm" })}>{t("fact.confirm")}</button>
                  )}
                  {f.status !== "REMOVED" && (
                    <button type="button" className="r-btn" disabled={busy} aria-label={`${t("fact.remove")}: ${name}`} onClick={() => void onChange({ kind: "fact", name: f.name, action: "remove" })}>{t("fact.remove")}</button>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {can && (
        <PickAndSave id="fact" label={t("understanding.add_fact")} busy={busy} needsValue={VALUE_FACTS}
          onSave={(name, value) => onChange({ kind: "fact", name, action: "confirm", ...(value ? { value } : {}) })}
          options={FACTS.filter((n) => VALUE_FACTS.includes(n) || !facts.some((f) => f.name === n)).map((n) => [n, t(`fact.${n}`)])} />
      )}
    </section>
  );
}

export function Notes({ incident, busy, onChange }: Props) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const { timeline } = incident.data;
  const known = (prefix: string, v: unknown) => (v ? t(`${prefix}.${String(v)}`) : t("field.not_known"));
  const scored = (x: unknown) => { const v = x as { score: number; band: string } | null; return v ? `${t(`band.${v.band}`)} (${v.score})` : ""; };
  const line = (kind: string, b: Record<string, unknown>) =>
    kind === "NOTE" ? String(b.text)
      : kind === "CALL" ? t("timeline.CALL", { version: b.version })
      : kind === "SCORE" ? t(b.before ? "timeline.SCORE" : "timeline.SCORE_FIRST", { before: scored(b.before), after: scored(b.after), cause: t(`cause.${String(b.cause)}`) })
      : kind === "OVERRIDE" && b.ended ? t("timeline.OVERRIDE_ENDED", { before: known("band", b.before), after: known("band", b.after) })
      : kind === "OVERRIDE" ? `${t("timeline.OVERRIDE", { before: known("band", b.before), after: known("band", b.after) })} ${String(b.reason)}`
      : kind === "PATROL" ? `${t(`timeline.PATROL_${b.action === "CHANGE" && !b.suggested ? "CHOSEN" : String(b.action)}`, { slot: t(`slot.${String(b.slot)}`), unit: b.unit, suggested: b.suggested ?? t("field.not_known") })} ${b.reason ? String(b.reason) : ""}`
      : kind === "VEHICLE" ? `${t(`timeline.VEHICLE_${String(b.action)}`, { registration: b.registration, time: b.seenAt ? when(String(b.seenAt)) : "" })} ${b.reason ? String(b.reason) : ""}`
      : kind === "ASSIGN" ? t(b.action === "ADD" ? "team.added" : "team.removed", { name: b.officer ?? t("team.unnamed"), role: t(`role.${String(b.role)}`) })
      : kind === "CATEGORY" ? t("timeline.CATEGORY", { before: known("category", b.before), after: known("category", b.after) })
      : kind === "FACT" ? t(`timeline.FACT_${(b.after as { status: string }).status}`, { fact: known("fact", b.name) })
      : kind === "PACK" ? t("timeline.PACK", { n: b.tasks })
      : kind === "TASK" ? `${t(`timeline.TASK_${String(b.action)}`, { task: t(`task.kind.${String(b.kind)}`) })} ${b.note ? String(b.note) : ""}`
      : kind === "EVIDENCE" ? t("timeline.EVIDENCE")
      : kind === "CLOSED" ? t("timeline.CLOSED")
      : t("timeline.other"); // a newer server may know kinds that this page does not
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() && (await onChange({ kind: "note", text: text.trim() }))) setText("");
  };
  return (
    <>
      {timeline && (
        <section className="r-form">
          <h3>{t("timeline.title")}</h3>
          <ul className="r-lines">
            {timeline.map((x, i) => (
              <li key={`${x.at}-${i}`}>
                <span className="r-muted">
                  {when(x.at)}{x.role && ` · ${t(`role.${x.role}`)}`}
                </span>
                <span>{line(x.kind, x.body)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {incident.can?.note && (
        <form className="r-form" onSubmit={(e) => void submit(e)}>
          <label htmlFor="note">{t("note.label")}</label>
          <textarea id="note" rows={2} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} />
          <button type="submit" className="r-btn r-btn--primary" disabled={busy || !text.trim()}>{t("note.add")}</button>
        </form>
      )}
    </>
  );
}
