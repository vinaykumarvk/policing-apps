// The investigating officer's work: the pack, its tasks, evidence, and the seven questions at the end.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { ANSWERS, ApiError, askPack, changeTask, closeIncident, errorKey, fetchInvestigation, openEvidence, QUESTIONS, sendEvidence, type Answer, type IncidentView, type Investigation as Found, type Pack, type Question, type Task, type TaskAction } from "../api";
import { follow, maybe, RoutesView, VehiclesView } from "../Field";
import { when } from "../i18n";
import { placeText, useCategoryLabel, useWords } from "../IncidentDetail";
import type { OnRefused } from "../Leads";

const MOST_MB = 7;
const km = (m: number) => (m / 1000).toFixed(1);

/** Where things lie, drawn here: the place is never sent to a map company. */
function Sketch({ pack }: { pack: Pack }) {
  const { t } = useTranslation();
  const at = pack.summary.place;
  if (at?.latitude === undefined || at.longitude === undefined) return null;
  const [lat0, lng0] = [at.latitude, at.longitude];
  const xy = (p: { latitude: number; longitude: number }) => [(p.longitude - lng0) * Math.cos((lat0 * Math.PI) / 180) * 111_320, (lat0 - p.latitude) * 111_320] as const;
  const lines = (pack.routes?.routes ?? []).map((r) => (r.line ?? []).map(xy));
  if (!lines.some((l) => l.length > 1)) return null;
  const far = Math.max(500, ...lines.flat().map(([x, y]) => Math.max(Math.abs(x), Math.abs(y)))) * 1.1;
  return (
    <figure className="r-sketch">
      <svg viewBox={`${-far} ${-far} ${2 * far} ${2 * far}`} role="img" aria-label={t("pack.sketch")}>
        <circle r="1000" className="r-sketch__ring" />
        {lines.map((l, n) => <polyline key={n} points={l.map((p) => p.join(",")).join(" ")} className={n ? "r-sketch__route" : "r-sketch__route r-sketch__route--first"} />)}
        <circle r={far / 40} className="r-sketch__scene" />
      </svg>
      <figcaption className="r-muted">{t("pack.sketch_note")}</figcaption>
    </figure>
  );
}

const Fold = ({ title, children }: { title: string; children: ReactNode }) => <details className="r-fold"><summary>{title}</summary><div className="r-form">{children}</div></details>;

export function PackView({ pack }: { pack: Pack }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const words = useWords();
  const s = pack.summary;
  const mo = (m: string) => (i18n.exists(`mo.${m}`) ? t(`mo.${m}`) : m);
  const alike = pack.similar?.itemsTotal ?? pack.similar?.items.length ?? 0;
  const why = pack.missing.map((m) => ({ ...m, text: `${t(`pack.part.${m.part}`)}: ${t(`pack.why.${m.why}`, { source: m.source ? t(`source.${m.source}`) : "" })}` }));
  return (
    <>
      {why.length > 0 && (
        <div className="r-warning">
          <strong>{t("pack.missing")}</strong>
          <ul>{why.map((m) => <li key={m.text}>{m.text}</li>)}</ul>
        </div>
      )}
      <dl className="r-facts">
        <div><dt>{t("pack.what")}</dt><dd>{category(s.category ?? undefined)}{s.risk && `, ${t(`band.${s.risk.inUse}`)} (${t("score.of", { n: s.risk.score })})`}</dd></div>
        <div><dt>{t("incidents.received")}</dt><dd>{when(s.receivedAt)}</dd></div>
        <div><dt>{t("field.place")}</dt><dd>{placeText(s.place ?? undefined, (metres) => t("field.accuracy", { metres })) ?? t("field.not_known")}</dd></div>
        <div><dt>{t("nearby.mo")}</dt><dd>{s.methods.map(mo).join(", ") || t("field.not_known")}</dd></div>
      </dl>
      <ul>{s.facts.map((f) => <li key={f.name}>{t(`fact.${f.name}`)}{f.value !== "yes" && `: ${words(f.value)}`}{f.status === "CONFIRMED" && ` (${t("fact.confirmed")})`}</li>)}</ul>
      {pack.similar && (
        <Fold title={`${t("tab.nearby")}: ${pack.similar.itemsTotal === null ? t("pack.at_least", { n: alike }) : alike}`}>
          <ul className="r-lines">{pack.similar.items.slice(0, 10).map((x) => <li key={`${x.kind} ${x.id}`}><span><strong>{t(x.kind === "fir" ? "nearby.firs" : "nearby.calls")}</strong> {x.firNo ?? x.id}</span><span className="r-muted">{[category(x.category), when(x.at), t("nearby.km", { n: km(x.distanceM) }), ...x.mo.map(mo)].join(" · ")}</span></li>)}</ul>
          {alike > 10 && <p className="r-muted">{t("pack.first", { n: 10 })}</p>}
        </Fold>
      )}
      {pack.leads && (
        <Fold title={`${t("tab.leads")}: ${pack.leads.total}`}>
          <p>{t("pack.leads", { n: pack.leads.total, released: pack.leads.released })}</p>
          <p>{t("pack.no_names")}</p>
          <strong className="r-tag">{t("leads.disclaimer")}</strong>
        </Fold>
      )}
      {pack.cameras && (
        <Fold title={`${t("cameras.title")}: ${pack.cameras.total}`}>
          <p><strong>{t("cameras.footage", { from: when(pack.cameras.footage.from), to: when(pack.cameras.footage.to) })}</strong></p>
          <ol className="r-lines">{pack.cameras.listed.map((c) => <li key={c.id}><strong>{c.name}</strong><span className="r-muted">{[t("nearby.m", { n: c.distanceM }), c.working ? t("cameras.points", { n: c.points }) : t("cameras.faulty")].join(" · ")}</span></li>)}</ol>
          {pack.cameras.total > pack.cameras.listed.length && <p className="r-muted">{t("pack.first", { n: pack.cameras.listed.length })}</p>}
        </Fold>
      )}
      {pack.routes && <Fold title={t("routes.title")}><Sketch pack={pack} /><RoutesView found={{ ...pack.routes, state: "OK", about: "", asOf: "", direction: null, outM: 0 }} /></Fold>}
      {pack.vehicles && <Fold title={`${t("tab.vehicles")}: ${pack.vehicles.total}`}><VehiclesView found={{ ...pack.vehicles, state: "OK", source: { status: "ok", rejected: 0, retrievedAt: pack.vehicles.retrievedAt } }} watched={[]} /></Fold>}
      {pack.watches.length > 0 && <Fold title={t("watch.title")}><ul>{pack.watches.map((w) => <li key={w.watchId}>{w.registration}: {w.sightings[0] ? t("vehicles.seen", { time: when(w.sightings[0].seenAt) }) : t("watch.none")}</li>)}</ul></Fold>}
    </>
  );
}

/** What came of the last action, told where it was done: the page is long, and an officer does not see its top. */
interface Outcome { at: string; ok: boolean; text: string }
function Told({ at, last }: { at: string; last: Outcome | null }) {
  const { t } = useTranslation();
  const here = last?.at === at ? last : null;
  return (
    <div id={`told-${at}`} tabIndex={-1} className="r-result">
      <p role="status">{here?.ok ? t(here.text) : ""}</p>
      {here && !here.ok && <p className="r-warning" role="alert">{t(here.text)}</p>}
    </div>
  );
}

function TaskLine({ task, owners, me, disabled, last, onChange }: { last: Outcome | null; task: Task; owners: { userId: string; name: string }[]; me: string; disabled: boolean; onChange: (action: TaskAction, x?: { ownerId?: string; note?: string }) => Promise<boolean> }) {
  const { t } = useTranslation();
  const [picked, setOwner] = useState("");
  const owner = owners.some((o) => o.userId === picked) ? picked : me; // the one chosen can leave the incident
  const [note, setNote] = useState("");
  const d = task.detail as { name?: string; from?: string; to?: string; registration?: string; n?: number; linkedToCrime?: boolean | null };
  const title = t(`task.${task.kind}`, { name: d.name, registration: d.registration, n: d.n });
  const late = task.state === "ACCEPTED" && Date.parse(task.dueAt) < Date.now();
  const button = (action: TaskAction, primary = false) => <button type="button" className={`r-btn${primary ? " r-btn--primary" : ""}`} disabled={disabled} aria-label={`${t(`task.do.${action}`)}: ${title}`} onClick={() => void onChange(action, action === "ACCEPT" ? { ownerId: owner } : {})}>{t(`task.do.${action}`)}</button>;
  return (
    <li>
      <h4>{title}</h4>
      {d.from && d.to && <span>{t("cameras.footage", { from: when(d.from), to: when(d.to) })}</span>}
      {d.linkedToCrime && <strong className="r-tag">{t("vehicles.linked")}</strong>}
      <span>{[t(`task.state.${task.state}`), t(`task.priority.${task.priority}`), t("task.due", { time: when(task.dueAt) })].join(" · ")}</span>
      {late && <strong className="r-tag">{t("task.late")}</strong>}
      {task.owner && <span>{t("task.owner_is", { name: task.owner.username ?? t("team.unnamed") })}</span>}
      {task.notes.map((n) => <blockquote key={n.at} className="r-quote">{n.text} <span className="r-muted">({when(n.at)})</span></blockquote>)}
      {(task.state === "SUGGESTED" || task.state === "REJECTED") && owners.length > 1 && (
        <div className="r-form">
          <label htmlFor={`owner-${task.taskId}`}>{t("task.owner")}</label>
          <select id={`owner-${task.taskId}`} value={owner} onChange={(e) => setOwner(e.target.value)}>{owners.map((o) => <option key={o.userId} value={o.userId}>{o.name}</option>)}</select>
        </div>
      )}
      <div className="r-actions">
        {(task.state === "SUGGESTED" || task.state === "REJECTED") && button("ACCEPT")}
        {task.state === "SUGGESTED" && button("REJECT")}
        {task.state === "ACCEPTED" && button("DONE")}
        {task.state === "ACCEPTED" && button("REJECT")}
        {task.state === "DONE" && button("REOPEN")}
      </div>
      <Told at={task.taskId} last={last} />
      <details className="r-fold">
        <summary>{t("note.label")}</summary>
        <form className="r-form" onSubmit={(e: FormEvent) => { e.preventDefault(); if (note.trim()) void onChange("NOTE", { note: note.trim() }).then((ok) => ok && setNote("")); }}>
          <label htmlFor={`note-${task.taskId}`}>{t("note.label")}: {title}</label>
          <textarea id={`note-${task.taskId}`} rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
          <button type="submit" className="r-btn" disabled={disabled || !note.trim()}>{t("note.add")}</button>
        </form>
      </details>
    </li>
  );
}

const toBase64 = (f: File) => new Promise<string>((done, no) => {
  const r = new FileReader();
  r.onload = () => done(String(r.result).split(",")[1] ?? "");
  r.onerror = () => no(new ApiError(0, "FILE_INVALID"));
  r.readAsDataURL(f);
});

/** In Telugu "no" differs: "it is not" for these two, "it did not" for the others. */
const answerKey = (q: Question, a: Answer) => `close.a.${a === "NO" && q !== "classification" && q !== "score" ? "NO_DID" : a}`;

function CloseForm({ disabled, onClose }: { disabled: boolean; onClose: (a: Record<Question, Answer>, note: string) => Promise<boolean> }) {
  const { t } = useTranslation();
  // there is no drone advice yet, so nothing to judge
  const [answers, setAnswers] = useState<Partial<Record<Question, Answer>>>({ drone: "NOT_USED" });
  const [note, setNote] = useState("");
  const all = QUESTIONS.every((q) => answers[q]);
  return (
    <form className="r-form" onSubmit={(e: FormEvent) => { e.preventDefault(); if (all) void onClose(answers as Record<Question, Answer>, note.trim()); }}>
      <p>{t("close.why")}</p>
      {QUESTIONS.map((q) => (
        <div key={q} className="r-form">
          <label htmlFor={`q-${q}`}>{t(`close.q.${q}`)}</label>
          <select id={`q-${q}`} value={answers[q] ?? ""} onChange={(e) => setAnswers((a) => ({ ...a, [q]: (e.target.value || undefined) as Answer | undefined }))}>
            <option value="">{t("understanding.choose")}</option>
            {ANSWERS.map((a) => <option key={a} value={a}>{t(answerKey(q, a))}</option>)}
          </select>
        </div>
      ))}
      <label htmlFor="close-note">{t("close.note")}</label>
      <textarea id="close-note" rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
      <button type="submit" className="r-btn r-btn--primary" disabled={disabled || !all}>{t("close.do")}</button>
    </form>
  );
}

/** `active`: its tab is open. ASK: the screen has no tabs, so the officer opens it here. Every look is recorded, so nothing is read before. */
export function Investigation({ id, incident, online, active: shown, onRefused, onChanged }: { id: string; incident: IncidentView; online: boolean; active: boolean | "ASK"; onRefused: OnRefused; onChanged: () => void }) {
  const { t } = useTranslation();
  const [found, setFound] = useState<Found | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [last, setLast] = useState<Outcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState(false);
  const [ready, setReady] = useState(false); // a pack came while the officer was looking
  const active = shown === true || (shown === "ASK" && opened);
  const turn = useRef(0);
  const read = useRef(""); // how far what is shown goes; empty after a failure, so that it is asked for again
  const known = useRef<string | null | undefined>(undefined); // the pack last seen; undefined before the first answer
  const order = useRef<string[]>([]); // a task stays where the officer saw it, also when it is decided; new ones come last
  const [again, setAgain] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => void (here.current = false); }, []);
  const heading = useRef<HTMLHeadingElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [chosen, setForTask] = useState("");
  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const f = await fetchInvestigation(id);
      if (mine !== turn.current || !here.current) return;
      const packId = f.pack?.packId ?? null;
      if (known.current !== undefined && known.current !== packId) setReady(true);
      known.current = packId;
      order.current.push(...f.tasks.map((x) => x.taskId).filter((x) => !order.current.includes(x)));
      f.tasks.sort((x, y) => order.current.indexOf(x.taskId) - order.current.indexOf(y.taskId));
      read.current = f.asOf;
      setFound(f);
      setError(null);
    } catch (e) {
      if (mine !== turn.current || !here.current) return;
      read.current = "";
      setError(errorKey(e));
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) onRefused(e.status);
    }
  }, [id]);
  useEffect(() => {
    const now = incident.changedAt ?? "";
    if (!active || !online || (read.current && now <= read.current)) return; // both are times in the same form
    void load();
  }, [active, online, incident.changedAt, load]);
  /** `at`: where it was done. `changes`: false when it only reads. */
  const run = async (at: string, f: () => Promise<unknown>, done: string, changes = true): Promise<boolean> => {
    const pressed = document.activeElement as HTMLElement | null;
    setBusy(true);
    setLast(null);
    setReady(false);
    let ok = true;
    let told: Outcome | null = done ? { at, ok, text: done } : null;
    try {
      await f();
    } catch (e) {
      ok = false;
      // one is being made already: that is what the officer wanted, and the screen says so
      told = e instanceof ApiError && e.code === "MAKING" ? null : { at, ok, text: changes ? maybe(e) : errorKey(e) };
    }
    if (!here.current) return ok; // the officer has left: no more looks at this incident
    setLast(told);
    if (changes) await load();
    if (!here.current) return ok;
    flushSync(() => setBusy(false)); // on a slow device the button would else still be disabled when the focus is given back
    if (changes) onChanged();
    // a button that was disabled meanwhile has lost the focus; one that is gone hands it to the message
    setTimeout(() => {
      const still = pressed !== document.body && pressed?.isConnected && // on an iPhone a tapped button has no focus
         !(pressed as HTMLButtonElement).disabled;
      follow(still ? pressed : document.getElementById(`told-${at}`), pressed);
    }, 0);
    return ok;
  };
  const retry = async () => {
    heading.current?.focus({ preventScroll: true });
    setAgain(true); // each look is recorded: one at a time
    setError(null);
    await load();
    if (here.current) setAgain(false);
  };
  const upload = async (e: FormEvent) => {
    e.preventDefault();
    const f = file.current?.files?.[0];
    if (!f) return;
    if (!f.size || f.size > MOST_MB * 1024 * 1024) return setLast({ at: "evidence", ok: false, text: f.size ? "error.file_big" : "error.file_empty" });
    if (await run("evidence", async () => sendEvidence(id, { name: f.name, base64: await toBase64(f), ...(forTask ? { taskId: forTask } : {}) }), "evidence.added") && file.current) file.current.value = "";
  };
  const save = (e: Found["evidence"][number]) => run(e.evidenceId, async () => {
    const url = URL.createObjectURL(await openEvidence(id, e));
    const a = Object.assign(document.createElement("a"), { href: url, download: e.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }, "evidence.saved", false);
  const off = busy || !online;
  const me = found?.userId ?? "";
  const owners = [{ userId: me, name: t("task.me") }, ...(incident.team ?? []).filter((o) => o.role === "investigating_officer" && o.userId !== me).map((o) => ({ userId: o.userId, name: o.username ?? t("team.unnamed") }))];
  const open = !!found && !found.closed;
  const offered = (found?.tasks ?? []).filter((x) => x.state !== "REJECTED");
  const forTask = offered.some((x) => x.taskId === chosen) ? chosen : ""; // it can be rejected meanwhile
  const titleOf = (x: Task) => t(`task.${x.kind}`, x.detail as Record<string, unknown>);
  return (
    <section className="r-card r-detail" aria-labelledby="investigation" aria-busy={busy}>
      <h2 id="investigation" ref={heading} tabIndex={-1}>{t("investigation.title")}</h2>
      {shown === "ASK" && !opened && <><p>{t("investigation.recorded")}</p><button type="button" className="r-btn r-go" disabled={!online} onClick={() => { heading.current?.focus({ preventScroll: true }); setOpened(true); }}>{t("investigation.open")}</button></>}
      {error && <><p className="r-warning" role="alert">{t(error)}</p><button type="button" className="r-btn r-go" disabled={off} onClick={() => void retry()}>{t("app.retry")}</button></>}
      {active && (!found || again) && !error && <p role="status">{t(online ? "app.loading" : "error.network")}</p>}
      {found?.closed && (
        <div className="r-form">
          <p><strong>{t("close.closed", { time: when(found.closed.at), role: t(`role.${found.closed.role}`) })}</strong></p>
          <ul>{QUESTIONS.map((q) => <li key={q}>{t(`close.q.${q}`)} <strong>{t(answerKey(q, found.closed!.answers[q]))}</strong></li>)}</ul>
          {found.closed.note && <blockquote className="r-quote">{found.closed.note}</blockquote>}
        </div>
      )}
      {found && (
        <>
          <h3>{t("pack.title")}</h3>
          <p role="status">{found.making ? t("pack.making") : ready && !found.pack?.stale ? t("pack.ready") : ""}</p>
          {!found.pack && !found.making && <p>{t("pack.none")}</p>}
          {found.pack && <p className="r-muted">{t(found.pack.auto ? "pack.auto" : "pack.asked", { time: when(found.pack.madeAt) })}</p>}
          {found.pack?.stale && open && !found.making && <p className="r-warning">{t("pack.stale")}</p>}
          {open && <button type="button" className="r-btn r-go" disabled={off || found.making} onClick={() => void run("pack", () => askPack(id), "")}>{t(found.pack ? "pack.again" : "pack.make")}</button>}
          <Told at="pack" last={last} />
          {found.pack && <PackView pack={found.pack.content} />}
          <h3>{t("task.title")}</h3>
          <p>{t(found.tasks.length ? "task.hint" : "task.none")}</p>
          <ul className="r-lines">{found.tasks.map((x) => <TaskLine key={x.taskId} task={x} owners={owners} me={me} disabled={off || !open} last={last} onChange={(action, y) => run(x.taskId, () => changeTask(id, x.taskId, { action, seen: x.state, ...y }), "task.saved")} />)}</ul>
          <h3>{t("evidence.title")}</h3>
          {found.evidence.length === 0 && <p>{t("evidence.none")}</p>}
          <ul className="r-lines">
            {found.evidence.map((e) => (
              <li key={e.evidenceId}>
                <strong>{e.name}</strong>
                <span className="r-muted">{[t("evidence.size", { n: Math.max(1, Math.round(e.sizeBytes / 1024)) }), when(e.at), e.by ?? t("team.unnamed")].join(" · ")}</span>
                <span className="r-muted">{t("evidence.sum", { sum: e.sha256 })}</span>
                <button type="button" className="r-btn r-go" disabled={off} aria-label={`${t("evidence.save")}: ${e.name}`} onClick={() => void save(e)}>{t("evidence.save")}</button>
                <Told at={e.evidenceId} last={last} />
              </li>
            ))}
          </ul>
          {open && (
            <form className="r-form" onSubmit={(e) => void upload(e)}>
              <label htmlFor="evidence-file">{t("evidence.file")}</label>
              <input ref={file} id="evidence-file" type="file" accept="image/jpeg,image/png,application/pdf,video/mp4" aria-describedby="evidence-hint" required />
              <p id="evidence-hint" className="r-muted">{t("evidence.hint", { n: MOST_MB })}</p>
              <label htmlFor="evidence-task">{t("evidence.task")}</label>
              <select id="evidence-task" value={forTask} onChange={(e) => setForTask(e.target.value)}><option value="">{t("evidence.no_task")}</option>{offered.map((x) => <option key={x.taskId} value={x.taskId}>{titleOf(x)}</option>)}</select>
              <button type="submit" className="r-btn" disabled={off}>{t("evidence.add")}</button>
            </form>
          )}
          <Told at="evidence" last={last} />
          {open && <Fold title={t("close.title")}><CloseForm disabled={off} onClose={(a, note) => run("close", () => closeIncident(id, a, note), "close.done")} /></Fold>}
          <Told at="close" last={last} />
        </>
      )}
    </section>
  );
}
