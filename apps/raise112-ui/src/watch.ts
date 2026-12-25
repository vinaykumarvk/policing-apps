// Keeps an open page right: it looks when the server says that something has changed, and every so often in any case.
import { useEffect, useRef, useState } from "react";
import { ApiError } from "./api";
import type { Live } from "./live";

const HIDDEN_MS = 15_000;
const LIVE_MS = 15_000;
export interface Look {
  on: boolean;
  /** how often to look when no messages come */
  everyMs: number;
  /** messages can come in a row: at least this long between two looks */
  gapMs: number;
  live: Live;
  /** whether a message is about this page */
  about?: (incidents: string[]) => boolean;
}
/** `look` may answer with the milliseconds after which to look again. True when answers stop coming: then the page may be out of date. */
export function useWatch({ on, everyMs, gapMs, live, about }: Look, look: () => Promise<number | void>): boolean {
  const [lost, setLost] = useState(false);
  const latest = useRef({ look, about });
  latest.current = { look, about };
  const pace = useRef(everyMs);
  pace.current = live.alive ? Math.max(LIVE_MS, everyMs) : everyMs;
  const wake = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!on) return;
    let [failed, started, next, notBefore, running, news] = [0, 0, 0, 0, false, false];
    const step = () => {
      const now = Date.now();
      if (running) {
        if (now - started > 6000) setLost(true); // still waiting for an answer
        return;
      }
      if (now < notBefore || (now < next && !news)) return;
      [running, started, news] = [true, now, false];
      let [pause, soon] = [0, Infinity];
      latest.current.look()
        .then((again) => {
          failed = 0;
          if (typeof again === "number") soon = again;
        }, (e) => {
          failed++;
          if (e instanceof ApiError && e.status === 429) pause = 20_000;
        })
        .finally(() => {
          running = false;
          const end = Date.now();
          notBefore = end + Math.max(pause, gapMs);
          next = end + pause + Math.min(soon, document.hidden ? Math.max(HIDDEN_MS, pace.current) : failed ? everyMs : pace.current);
          setLost((was) => failed >= 2 || pause > 0 || (was && failed > 0)); // once said, it stands until an answer comes
        });
    };
    const shown = () => {
      if (!document.hidden) next = 0;
      step();
    };
    wake.current = () => {
      next = 0;
      step();
    };
    const deaf = live.hear((incidents) => {
      if (incidents && latest.current.about && !latest.current.about(incidents)) return;
      news = true;
      step();
    });
    const timer = setInterval(step, 250);
    document.addEventListener("visibilitychange", shown);
    return () => {
      clearInterval(timer);
      deaf();
      wake.current = () => undefined;
      document.removeEventListener("visibilitychange", shown);
    };
  }, [on, everyMs, gapMs, live.hear]);
  // the messages have stopped: what came in between is not known
  useEffect(() => {
    if (!live.alive) wake.current();
  }, [live.alive]);
  return lost;
}
