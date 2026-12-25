import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { errorKey, fetchRetention, saveRetention, type RetentionVersion } from "./api";
import { when } from "./i18n";

const [LEAST, MOST] = [7, 3650];
const PERIODS = ["adviceDays", "sightingDays"] as const;
type Days = Record<(typeof PERIODS)[number], number>;

/** Administrators set here how long suggestions and sightings are kept. */
export function Retention({ online }: { online: boolean }) {
  const { t } = useTranslation();
  const [versions, setVersions] = useState<RetentionVersion[] | null>(null);
  const [days, setDays] = useState<Days>({ adviceDays: 0, sightingDays: 0 });
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const v = await fetchRetention();
      setVersions(v);
      setDays({ adviceDays: v[0].adviceDays, sightingDays: v[0].sightingDays });
      setError(null);
    } catch (e) {
      setError(errorKey(e));
    }
  }, []);
  useEffect(() => void load(), [load]);
  const fits = PERIODS.every((p) => Number.isInteger(days[p]) && days[p] >= LEAST && days[p] <= MOST);
  const now = versions?.[0];
  const ready = !!now && fits && PERIODS.some((p) => days[p] !== now[p]) && (reason.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 5;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setSaved(false);
    try {
      await saveRetention({ basedOn: now.version, ...days, reason: reason.trim() });
      setReason("");
      setSaved(true);
      await load();
    } catch (x) {
      setError(errorKey(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="r-card" aria-labelledby="keep-title">
      <h2 id="keep-title">{t("keep.title")}</h2>
      <p>{t("keep.what")}</p>
      {error && <div className="r-warning" role="alert"><p>{t(error)}</p><button type="button" className="r-btn" onClick={() => void load()}>{t("app.retry")}</button></div>}
      {!versions && !error && <p role="status">{t("app.loading")}</p>}
      {saved && <p role="status">{t("keep.saved")}</p>}
      {versions && (
        <>
          <form className="r-form" onSubmit={(e) => void submit(e)}>
            {PERIODS.map((p) => (
              <div key={p} className="r-form">
                <label htmlFor={`keep-${p}`}>{t(`keep.${p}`)}</label>
                <input id={`keep-${p}`} type="number" inputMode="numeric" min={LEAST} max={MOST} step={1} value={Number.isNaN(days[p]) ? "" : days[p]} onChange={(e) => setDays({ ...days, [p]: Number(e.target.value || NaN) })} />
              </div>
            ))}
            {!fits && <p role="status" className="r-warning">{t("keep.range", { least: LEAST, most: MOST })}</p>}
            <p className="r-muted">{t("keep.when")}</p>
            <label htmlFor="keep-reason">{t("score.reason_label")}</label>
            <textarea id="keep-reason" rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
            <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online || !ready}>{t("keep.save")}</button>
          </form>
          <h3>{t("rules.history")}</h3>
          <ul className="r-lines">
            {versions.map((v) => (
              <li key={v.version}>
                <strong>{t("rules.version", { n: v.version })}</strong>
                <span>{t("keep.values", { advice: v.adviceDays, sightings: v.sightingDays })}</span>
                <span>{v.reason}</span>
                <span className="r-muted">{v.by} · {when(v.at)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
