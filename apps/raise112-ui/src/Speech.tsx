// A spoken call: its words as they are understood, and the call itself to compare them with.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorKey, fetchSound, type IncidentView } from "./api";

export function Speech({ incident }: { incident: IncidentView }) {
  const { t } = useTranslation();
  const { speech, transcript } = incident.data;
  const [state, setState] = useState<"off" | "loading" | "on">("off");
  const [error, setError] = useState<string | null>(null);
  const player = useRef<AudioContext | null>(null);
  const stop = () => {
    void player.current?.close().catch(() => undefined);
    player.current = null;
    setState("off");
  };
  // another call, or away from this one: the voice must not go on
  useEffect(() => stop, [incident.incidentId]);
  if (!speech) return null;
  const listen = async (): Promise<void> => {
    setError(null);
    setState("loading");
    let here: AudioContext;
    try {
      here = new AudioContext(); // made in the tap itself, or a phone keeps it silent
    } catch {
      setState("off");
      return setError("speech.unavailable");
    }
    player.current = here;
    try {
      const { wav, atMs } = await fetchSound(incident.incidentId);
      const asked = here.currentTime;
      const sound = await here.decodeAudioData(Uint8Array.from(atob(wav), (c) => c.charCodeAt(0)).buffer);
      if (player.current !== here) return; // stopped meanwhile
      const source = here.createBufferSource();
      source.buffer = sound;
      source.connect(here.destination);
      source.onended = () => player.current === here && stop();
      source.start(0, atMs === null ? 0 : Math.min(sound.duration, atMs / 1000 + here.currentTime - asked)); // a call still going on is joined where it is
      setState("on");
    } catch (e) {
      if (player.current !== here) return;
      stop();
      setError(errorKey(e));
    }
  };
  const lines = (transcript ?? "").split("\n").filter(Boolean);
  return (
    <section className="r-form" aria-labelledby="speech-title">
      <h3 id="speech-title">{t("field.transcript")}</h3>
      <p className="r-muted" role="status">{t(`speech.${speech.state}`)}</p>
      {speech.missed > 0 && <p className="r-warning" role="note">{t("speech.missed", { n: speech.missed })}</p>}
      {/* a log: a screen reader says each new line, not all of them again */}
      <div role="log" aria-labelledby="speech-title">
        {lines.map((x, i) => <p key={i}>{x}</p>)}
      </div>
      <p className="r-muted">{t("speech.check")}</p>
      {incident.can?.sound && (
        <>
          {error && <p className="r-warning" role="alert">{t(error)}</p>}
          <button type="button" className="r-btn r-go" aria-disabled={state === "loading"} onClick={() => (state === "off" ? void listen() : state === "on" ? stop() : undefined)}>
            {t(state === "on" ? "speech.stop" : state === "loading" ? "speech.loading" : speech.state === "LISTENING" ? "speech.join" : "speech.listen")}
          </button>
        </>
      )}
    </section>
  );
}
