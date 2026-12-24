import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { errorKey, fetchRules, saveRules, type RuleVersion } from "./api";

const LINES = ["YELLOW", "ORANGE", "RED"] as const;

/** Administrators change weights and colour limits here. The safety rules are not on this page because they cannot be changed. */
export function ScoreRules({ online }: { online: boolean }) {
  const { t, i18n } = useTranslation();
  const [versions, setVersions] = useState<RuleVersion[] | null>(null);
  const [weights, setWeights] = useState<Record<string, number>>({});
  const [bands, setBands] = useState<Record<string, number>>({});
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const v = await fetchRules();
      setVersions(v);
      setWeights(v[0].weights);
      setBands(v[0].bands);
      setError(null);
    } catch (e) {
      setError(errorKey(e));
    }
  }, []);
  useEffect(() => void load(), [load]);
  const total = Object.values(weights).reduce((a, b) => a + b, 0);
  const ready = total === 100 && bands.YELLOW > 0 && bands.ORANGE > bands.YELLOW && bands.RED > bands.ORANGE && bands.RED <= 100 && reason.trim().length >= 5;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || !versions) return;
    setBusy(true);
    setSaved(false);
    try {
      await saveRules({ basedOn: versions[0].version, weights, bands: { YELLOW: bands.YELLOW, ORANGE: bands.ORANGE, RED: bands.RED }, reason: reason.trim() });
      setReason("");
      setSaved(true);
      await load();
    } catch (x) {
      setError(errorKey(x));
    } finally {
      setBusy(false);
    }
  };
  const number = (id: string, label: string, value: number, set: (n: number) => void) => (
    <div key={id}>
      <label htmlFor={id}>{label}</label>
      <input id={id} type="number" inputMode="numeric" min={0} max={100} step={1} value={Number.isNaN(value) ? "" : value} onChange={(e) => set(Number.parseInt(e.target.value, 10))} />
    </div>
  );
  return (
    <>
      <h1>{t("rules.title")}</h1>
      {error && <p className="r-card r-warning" role="alert">{t(error)}</p>}
      {saved && <p className="r-card" role="status">{t("rules.saved")}</p>}
      {versions && (
        <>
          <form className="r-card r-form" onSubmit={(e) => void submit(e)}>
            <p>{t("rules.safety")}</p>
            <h2>{t("rules.weights")}</h2>
            <div className="r-filter">{Object.keys(versions[0].weights).map((p) => number(`w-${p}`, t(`part.${p}`), weights[p], (n) => setWeights({ ...weights, [p]: n })))}</div>
            <p role="status" className={total === 100 ? "r-muted" : "r-warning"}>{t("rules.total", { n: Number.isNaN(total) ? "?" : total })}</p>
            <h2>{t("rules.bands")}</h2>
            <div className="r-filter">{LINES.map((b) => number(`b-${b}`, t("rules.from", { band: t(`band.${b}`) }), bands[b], (n) => setBands({ ...bands, [b]: n })))}</div>
            <label htmlFor="rules-reason">{t("score.reason_label")}</label>
            <textarea id="rules-reason" rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
            <button type="submit" className="r-btn r-btn--primary" disabled={busy || !online || !ready}>{t("understanding.save")}</button>
          </form>
          <section className="r-card">
            <h2>{t("rules.history")}</h2>
            <ul className="r-lines">
              {versions.map((v) => (
                <li key={v.version}>
                  <strong>{t("rules.version", { n: v.version })}</strong>
                  <span>{v.reason}</span>
                  <span className="r-muted">{v.by} · {new Date(v.at).toLocaleString(i18n.language === "te" ? "te-IN" : "en-IN", { timeZone: "Asia/Kolkata" })}</span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </>
  );
}
