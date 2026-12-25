// Messages from the server that something has changed. They only make the page look sooner: a page without them asks every few
// seconds, so nothing depends on this connection.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { API_BASE } from "./api";

/** the server says something at least every 5 seconds */
const SILENT_MS = 12_000;
const [FIRST_WAIT_MS, LAST_WAIT_MS] = [500, 30_000];

export interface Live {
  /** messages are coming in, so asking often is not needed */
  alive: boolean;
  /** null: the connection is new, so anything may have changed */
  hear: (f: (incidents: string[] | null) => void) => () => void;
}
export const NOT_LIVE: Live = { alive: false, hear: () => () => undefined };

export function useLive(on: boolean): Live {
  const [alive, setAlive] = useState(false);
  const [shown, setShown] = useState(() => !document.hidden);
  const ears = useRef(new Set<(incidents: string[] | null) => void>());
  useEffect(() => {
    const f = () => setShown(!document.hidden);
    document.addEventListener("visibilitychange", f);
    return () => document.removeEventListener("visibilitychange", f);
  }, []);
  useEffect(() => {
    if (!on || !shown) return; // a page in the background asks now and then, and needs no connection
    let over = false;
    let wait = FIRST_WAIT_MS;
    let stop = new AbortController();
    let again: ReturnType<typeof setTimeout> | undefined;
    const tell = (ids: string[] | null) => ears.current.forEach((f) => f(ids));
    const listen = async () => {
      stop = new AbortController();
      let silence: ReturnType<typeof setTimeout> | undefined;
      const heard = () => {
        clearTimeout(silence);
        silence = setTimeout(() => stop.abort(), SILENT_MS);
      };
      heard();
      try {
        const r = await fetch(`${API_BASE}/v1/live`, { credentials: "same-origin", headers: { accept: "text/event-stream" }, signal: stop.signal });
        if (!r.ok || !r.body || !r.headers.get("content-type")?.startsWith("text/event-stream")) throw new Error("not live");
        const reader = r.body.getReader();
        const words = new TextDecoder();
        for (let rest = ""; ; ) {
          const { done, value } = await reader.read();
          if (done || over) break;
          heard();
          const parts = (rest + words.decode(value, { stream: true })).split("\n\n");
          rest = parts.pop()!;
          for (const part of parts) {
            if (part.startsWith("event: open")) {
              setAlive(true);
              tell(null);
            } else if (part.startsWith(":")) wait = FIRST_WAIT_MS; // it lasts; one that opens and ends at once must not be tried again and again
            else if (part.startsWith("data: ")) tell((JSON.parse(part.slice(6)) as { incidents: string[] }).incidents);
          }
        }
      } catch {
        /* the page asks for itself meanwhile */
      } finally {
        clearTimeout(silence);
        stop.abort();
      }
      if (over) return;
      setAlive(false);
      again = setTimeout(() => void listen(), wait * (0.5 + Math.random())); // not all screens at once
      wait = Math.min(wait * 2, LAST_WAIT_MS);
    };
    void listen();
    return () => {
      over = true;
      clearTimeout(again);
      stop.abort();
      setAlive(false);
    };
  }, [on, shown]);
  const hear = useCallback((f: (incidents: string[] | null) => void) => {
    ears.current.add(f);
    return () => void ears.current.delete(f);
  }, []);
  return useMemo(() => ({ alive, hear }), [alive, hear]);
}
