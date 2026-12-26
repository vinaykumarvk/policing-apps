import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorKey, fetchDemo, RECORDINGS, startDemo, type Recording } from "./api";

/** While the simulator stands in for 112, the administrator starts the made-up call here. With real calls there is nothing to see. */
export function Demo({ online }: { online: boolean }) {
  const { t } = useTranslation();
  const [there, setThere] = useState(false);
  const [speech, setSpeech] = useState(false);
  const [recording, setRecording] = useState<Recording>(RECORDINGS[0]);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setError(null);
    fetchDemo().then((d) => (setThere(d.available), setSpeech(!!d.speech)), (e) => setError(errorKey(e)));
  }, []);
  useEffect(load, [load]);
  const start = async (what: "call" | "sighting" | "spoken") => {
    if (busy) return;
    setBusy(true);
    setDone("");
    setError(null);
    try {
      await startDemo(what, what === "spoken" ? recording : undefined);
      setDone(`demo.${what}_done`);
    } catch (e) {
      setError(errorKey(e));
    } finally {
      setBusy(false);
    }
  };
  if (!there && !error) return null;
  return (
    <section className="r-card" aria-labelledby="demo-title">
      <h2 id="demo-title">{t("demo.title")}</h2>
      {error && <div className="r-warning" role="alert"><p>{t(error)}</p>{!there && <button type="button" className="r-btn" onClick={load}>{t("app.retry")}</button>}</div>}
      <p role="status">{done && t(done)}</p>
      {there && (
        <>
          <p>{t("demo.what")}</p>
          <div className="r-actions">
            <button type="button" className="r-btn r-btn--primary" disabled={!online} aria-disabled={busy} onClick={() => void start("call")}>{t("demo.call")}</button>
            <button type="button" className="r-btn" disabled={!online} aria-disabled={busy} onClick={() => void start("sighting")}>{t("demo.sighting")}</button>
          </div>
          {speech && (
            <div className="r-form">
              <label htmlFor="recording">{t("demo.recording")}</label>
              <select id="recording" value={recording} onChange={(e) => setRecording(e.target.value as Recording)}>
                {RECORDINGS.map((r) => <option key={r} value={r}>{t(`demo.recording.${r}`)}</option>)}
              </select>
              <button type="button" className="r-btn r-btn--primary" disabled={!online} aria-disabled={busy} onClick={() => void start("spoken")}>{t("demo.spoken")}</button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
