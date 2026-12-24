import { useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { BANDS, type Band, type IncidentView, type Risk, type Score, type Seen } from "./api";
import { when } from "./i18n";
import { refocus, type Change } from "./Understanding";

/** The colour is always written out too: it must not depend on seeing colours. */
export function Chip({ band }: { band: Band }) {
  const { t } = useTranslation();
  return <span className={`r-chip r-chip--${band.toLowerCase()}`}>{t(`band.${band}`)}</span>;
}

export function useReasons(): (s: Score) => string[] {
  const { t } = useTranslation();
  return (s) => [
    ...(s.floor ? [`${t(`rule.${s.floor.id}`)}: ${s.floor.facts.map((f) => t(`fact.${f}`)).join(", ")}`] : []),
    ...s.parts.filter((p) => p.points > 0).sort((a, b) => b.points - a.points).map((p) => (p.part === "severity" ? t(`category.${p.level}`) : t(`level.${p.part}.${p.level}`))),
  ];
}

/** One line for lists: colour, number, confidence and the main reasons, never the number alone (AC-RISK-2). */
export function ScoreLine({ score }: { score: Score }) {
  const { t } = useTranslation();
  const reasons = useReasons();
  return (
    <>
      <span className="r-actions">
        <Chip band={score.inUse} />
        <span>{t("score.of", { n: score.score })} · {t("score.confidence")}: {t(`confidence.${score.confidenceBand}`)}</span>
      </span>
      {score.override && score.inUse !== score.band && <span>{t("score.override_short", { calculated: t(`band.${score.band}`) })}</span>}
      <span className="r-muted">{reasons(score).slice(0, 2).join(" · ") || t("score.no_reasons")}</span>
    </>
  );
}

/** For roles that get the colour and not the number. */
export function RiskLine({ risk }: { risk: Risk }) {
  const { t } = useTranslation();
  return (
    <>
      <span className="r-actions">
        <Chip band={risk.band} />
        <span>{risk.safetyRule && `${t(`rule.${risk.safetyRule}`)} · `}{t("score.confidence")}: {t(`confidence.${risk.confidenceBand}`)}</span>
      </span>
      {risk.calculated && <span>{t("score.override_short", { calculated: t(`band.${risk.calculated}`) })}</span>}
    </>
  );
}

export function ScoreCard({ incident, busy, onChange }: { incident: IncidentView; busy: boolean; onChange: (c: Change) => Promise<boolean> }) {
  const { t } = useTranslation();
  const list = useRef<HTMLSelectElement>(null);
  const [choice, setPick] = useState("");
  const [seen, setSeen] = useState<Seen | null>(null); // the risk on screen when the colour was chosen
  const [reason, setReason] = useState("");
  const { score, risk } = incident.data;
  if (!score) return risk ? <RiskLine risk={risk} /> : <p className="r-muted">{t("score.none")}</p>;
  // a choice made before the risk changed does not count: the officer has to look and choose again
  const outdated = !!choice && !!seen && (seen.band !== score.band || seen.inUse !== score.inUse || score.safety.some((f) => !seen.safety.includes(f)));
  const pick = outdated || choice === score.inUse || (choice === "CALCULATED" && !score.override) ? "" : choice;
  // while danger to life is reported the colour stays Red; all an officer can do is take back a colour that is still in force
  const locked = score.floor?.band === "RED";
  const known = score.parts.filter((p) => p.level !== null).sort((a, b) => b.points - a.points);
  const unknown = score.parts.filter((p) => p.level === null);
  const silent = score.sources.filter((s) => s.status !== "ok");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pick || !seen || reason.trim().length < 5) return;
    if (await onChange({ kind: "colour", band: pick === "CALCULATED" ? null : (pick as Band), reason: reason.trim(), seen })) {
      setPick("");
      setReason("");
      refocus(list.current);
    }
  };
  return (
    <section className="r-form" aria-label={t("score.title")}>
      <p className="r-actions r-score">
        <Chip band={score.inUse} />
        <strong>{t("score.of", { n: score.score })}</strong>
        <span>{t("score.confidence")}: {t(`confidence.${score.confidenceBand}`)} ({score.confidence}%)</span>
      </p>
      {score.override && (
        <p className="r-warning">
          {t(score.override.lapsed ? "score.override_ended" : "score.override", { band: t(`band.${score.override.band}`), calculated: t(`band.${score.band}`), role: t(`role.${score.override.role}`), time: when(score.override.at) })}{" "}
          {t("score.reason")}: {score.override.reason}
        </p>
      )}
      {score.floor && <p><strong>{t(`rule.${score.floor.id}`)}:</strong> {score.floor.facts.map((f) => t(`fact.${f}`)).join(", ")}</p>}
      <h3>{t("score.reasons")}</h3>
      <ul className="r-lines">
        {known.map((p) => (
          <li key={p.part}>
            <span><strong>{t(`part.${p.part}`)}:</strong> {p.part === "severity" ? t(`category.${p.level}`) : t(`level.${p.part}.${p.level}`)}</span>
            <span className="r-muted">{t("score.points", { n: p.points, max: p.max })}</span>
          </li>
        ))}
      </ul>
      {score.floor?.raised && <p className="r-muted">{t("score.raised", { sum: score.sum, score: score.score })}</p>}
      {unknown.length > 0 && <p className="r-warning">{t("score.unknown", { parts: unknown.map((p) => t(`part.${p.part}`)).join(", ") })}</p>}
      {score.asking && <p className="r-muted" role="status">{t("score.asking")}</p>}
      {!score.asking && silent.length > 0 && <p className="r-warning">{t("score.silent", { names: silent.map((s) => t(`source.${s.source}`)).join(", ") })}</p>}
      <p className="r-muted">{t("score.made", { time: when(score.at), version: score.ruleVersion })}</p>
      {incident.can?.override && locked && <p>{t("score.locked")}</p>}
      {incident.can?.override && (!locked || (score.override && !score.override.lapsed)) && (
        <form className="r-form" onSubmit={(e) => void submit(e)}>
          <label htmlFor="colour">{t("score.set")}</label>
          <select ref={list} id="colour" value={pick} onChange={(e) => { setPick(e.target.value); setSeen({ band: score.band, inUse: score.inUse, safety: score.safety }); }}>
            <option value="">{t("understanding.choose")}</option>
            {BANDS.filter((b) => b !== score.inUse && (!locked || b === "RED")).map((b) => <option key={b} value={b}>{t(`band.${b}`)}</option>)}
            {score.override && <option value="CALCULATED">{t("score.use_calculated", { band: t(`band.${score.band}`) })}</option>}
          </select>
          {outdated && <p className="r-warning" role="alert">{t("score.choose_again")}</p>}
          {pick && (
            <>
              <label htmlFor="colour-reason">{t("score.reason_label")}</label>
              <textarea id="colour-reason" rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
            </>
          )}
          <button type="submit" className="r-btn r-btn--primary" disabled={busy || !pick || reason.trim().length < 5}>{t("understanding.save")}</button>
        </form>
      )}
    </section>
  );
}
