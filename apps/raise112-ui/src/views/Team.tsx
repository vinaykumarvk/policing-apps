// Which officers are on this incident. Responders and investigating officers see nothing until somebody puts them on it.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { errorKey, fetchOfficers, setAssigned, type IncidentView, type Officer } from "../api";
import { follow, maybe } from "../Field";
import { when } from "../i18n";

const keyOf = (o: { userId: string; role: string }) => `${o.role} ${o.userId}`;

export function Team({ id, incident, online, onChanged }: { id: string; incident: IncidentView; online: boolean; onChanged: () => void }) {
  const { t } = useTranslation();
  const [officers, setOfficers] = useState<Officer[] | null>(null);
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState("");
  const list = useRef<HTMLSelectElement>(null);
  const result = useRef<HTMLParagraphElement>(null);
  const problem = useRef<HTMLParagraphElement>(null);
  const pressed = useRef<Element | null>(null);
  const roles = incident.can?.assign ?? [];
  const team = incident.team ?? [];
  const free = officers?.filter((o) => !team.some((x) => keyOf(x) === keyOf(o))) ?? [];
  const pick = free.find((o) => keyOf(o) === picked);
  useEffect(() => {
    if (officers) follow(list.current, pressed.current);
  }, [officers]);
  const run = async (f: () => Promise<string>, problemOf = maybe) => {
    pressed.current = document.activeElement;
    let to = result;
    setBusy(true);
    setError(null);
    setDone("");
    try {
      setDone(await f());
    } catch (e) {
      setError(problemOf(e));
      to = problem;
    } finally {
      setBusy(false);
      setTimeout(() => follow(list.current ?? to.current, pressed.current), 0); // the button that was pressed may be gone
    }
  };
  const choose = async () => {
    const found = await fetchOfficers(id);
    if (!found.some((o) => !team.some((x) => keyOf(x) === keyOf(o)))) return t("team.nobody");
    setOfficers(found);
    return "";
  };
  const change = (o: { userId: string; role: Officer["role"] }, name: string, on: boolean) => run(async () => {
    try {
      await setAssigned(id, o.userId, o.role, on);
    } finally {
      onChanged(); // also after a refusal: someone else was faster
    }
    setPicked("");
    setOfficers(null); // who is free has changed
    return t(on ? "team.added" : "team.removed", { name, role: t(`role.${o.role}`) });
  });
  return (
    <section className="r-card r-detail" aria-labelledby="team" aria-busy={busy}>
      <h2 id="team">{t("team.title")}</h2>
      {team.length === 0 && <p>{t("team.none")}</p>}
      <ul className="r-lines">
        {team.map((o) => {
          const name = o.username ?? t("team.unnamed");
          return (
            <li key={keyOf(o)}>
              <span><strong>{name}</strong> ({t(`role.${o.role}`)})</span>
              <span className="r-muted">{t("team.since", { time: when(o.at) })}</span>
              {roles.includes(o.role) && <button type="button" className="r-btn r-go" disabled={busy || !online} aria-label={`${t("team.remove")}: ${name}`} onClick={() => void change(o, name, false)}>{t("team.remove")}</button>}
            </li>
          );
        })}
      </ul>
      <p ref={result} tabIndex={-1} role="status" className="r-result">{done}</p>
      {error && <p ref={problem} tabIndex={-1} className="r-warning" role="alert">{t(error)}</p>}
      {roles.length > 0 && !free.length && <button type="button" className="r-btn r-go" disabled={busy || !online} onClick={() => void run(choose, errorKey)}>{t("team.choose")}</button>}
      {free.length > 0 && (
        <form className="r-form" onSubmit={(e: FormEvent) => { e.preventDefault(); if (pick) void change(pick, pick.username, true); }}>
          <label htmlFor="officer">{t("team.officer")}</label>
          <select ref={list} id="officer" value={pick ? picked : ""} onChange={(e) => setPicked(e.target.value)}>
            <option value="">{t("understanding.choose")}</option>
            {roles.map((r) => <optgroup key={r} label={t(`role.${r}`)}>{free.filter((o) => o.role === r).map((o) => <option key={keyOf(o)} value={keyOf(o)}>{t("team.option", { name: o.username, time: when(o.seenAt) })}</option>)}</optgroup>)}
          </select>
          <p className="r-muted">{t("team.hint")}</p>
          <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online || !pick}>{t("team.add")}</button>
        </form>
      )}
    </section>
  );
}
