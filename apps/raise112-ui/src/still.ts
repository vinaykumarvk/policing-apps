// A tap is aimed at what the officer saw a moment ago. When a button has just slid under the finger, the tap was meant for
// something else: it is not carried out, and the page says so.
import { useEffect, useLayoutEffect, useRef, type MouseEvent, type RefObject } from "react";

const JUST_MS = 400; // about what it takes to see a change and hold the finger back
const FAR_PX = 8;
const CONTROLS = "button, a, select, summary";

export function useSteadyTaps(box: RefObject<HTMLElement | null>, there: boolean, onIgnored: () => void) {
  const moved = useRef(new WeakMap<Element, number>());
  useEffect(() => {
    if (!there || !box.current || typeof ResizeObserver === "undefined") return;
    const [root, page] = [box.current, box.current.parentElement ?? box.current];
    let at = new Map<Element, number>();
    // where each control stands on the screen: scrolling moves them too, but that the officer does
    const look = (mark: boolean) => {
      const next = new Map<Element, number>();
      root.querySelectorAll(CONTROLS).forEach((e) => {
        const y = e.getBoundingClientRect().top;
        const before = at.get(e);
        if (mark && before !== undefined && Math.abs(y - before) >= FAR_PX) moved.current.set(e, Date.now());
        next.set(e, y);
      });
      at = next;
    };
    const scrolled = () => look(false);
    const sizes = new ResizeObserver(() => look(true));
    const watchAll = () => [page, ...Array.from(page.children), ...Array.from(root.children)].forEach((e) => sizes.observe(e));
    const parts = new MutationObserver(watchAll);
    look(false);
    watchAll();
    parts.observe(page, { childList: true });
    parts.observe(root, { childList: true });
    window.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      sizes.disconnect();
      parts.disconnect();
      window.removeEventListener("scroll", scrolled);
    };
  }, [there, box]);
  return (e: MouseEvent) => {
    const control = (e.target as Element).closest?.(CONTROLS);
    if (!control || e.detail === 0 || Date.now() - (moved.current.get(control) ?? 0) >= JUST_MS) return; // detail 0: from the keyboard, which cannot miss
    e.preventDefault();
    e.stopPropagation();
    onIgnored();
  };
}

const ROWS_STILL_MS = 600;
/** For a list whose rows carry `data-id`: true when a tap comes just after the rows moved, so that it was meant for another one. */
export function useSteadyRows(box: RefObject<HTMLElement | null>): (e: MouseEvent) => boolean {
  const moved = useRef(0);
  const places = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const now = new Map(Array.from(box.current?.children ?? ([] as Element[])).map((li) => [(li as HTMLElement).dataset.id!, (li as HTMLElement).offsetTop]));
    if ([...now].some(([id, top]) => places.current.has(id) && places.current.get(id) !== top)) moved.current = Date.now();
    places.current = now;
  });
  return (e) => e.detail > 0 && Date.now() - moved.current < ROWS_STILL_MS;
}
