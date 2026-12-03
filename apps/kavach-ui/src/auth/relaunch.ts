// (copy of apps/dopams-ui/src/relaunch.ts for kavach-ui; routeKey kavach_return_route) Silent re-launch through the platform (LLD FR-008 §9.4, D-10; THR-FR008-SCOPE-LATENCY).
// App sessions live at most 15 minutes. At `exp − 60 s` — or when the tab becomes visible after that moment — and only
// when the tab is visible, the user was active in the last 15 minutes and the browser is online, the current hash route
// is saved in sessionStorage and the browser goes to the platform launch URL (`/domains/<slug>`), which mints claims from
// the user's postings at that moment. Otherwise nothing happens and the next API 401 shows the session-ended notice.
// All browser access goes through an injectable environment so the logic is unit-testable without a DOM.

export const RELAUNCH_LEAD_MS = 60_000;
export const ACTIVITY_WINDOW_MS = 15 * 60_000;
/** A restorable route: `#/` + up to 200 of [A-Za-z0-9/_-]; anything else (e.g. `javascript:`) is ignored. */
export const RETURN_ROUTE_RE = /^#\/[A-Za-z0-9/_-]{0,200}$/;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface RelaunchEnv {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  visibilityState(): string;
  onLine(): boolean;
  lastActivity(): number;
  hash(): string;
  /** may be null or throw (private mode / blocked storage) */
  storage(): StorageLike | null;
  assign(url: string): void;
  onVisible(fn: () => void): () => void;
}

let lastActivityAt = Date.now();

/** Records user activity (keydown / pointerdown / touchstart). Returns a remover. */
export function trackActivity(target: Pick<Window, "addEventListener" | "removeEventListener"> = window): () => void {
  const mark = () => {
    lastActivityAt = Date.now();
  };
  const events = ["keydown", "pointerdown", "touchstart"] as const;
  for (const e of events) target.addEventListener(e, mark, { passive: true });
  return () => {
    for (const e of events) target.removeEventListener(e, mark);
  };
}

export function browserEnv(): RelaunchEnv {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (h) => window.clearTimeout(h as number),
    visibilityState: () => document.visibilityState,
    onLine: () => navigator.onLine !== false,
    lastActivity: () => lastActivityAt,
    hash: () => window.location.hash,
    storage: () => window.sessionStorage,
    assign: (url) => window.location.assign(url),
    onVisible: (fn) => {
      const handler = () => {
        if (document.visibilityState === "visible") fn();
      };
      document.addEventListener("visibilitychange", handler);
      return () => document.removeEventListener("visibilitychange", handler);
    },
  };
}

function safeStorage(env: RelaunchEnv): StorageLike | null {
  try {
    return env.storage();
  } catch {
    return null;
  }
}

/** Saves the current hash route under `routeKey` (storage failures are ignored). */
export function saveReturnRoute(routeKey: string, env: RelaunchEnv = browserEnv()): void {
  try {
    const route = env.hash();
    const storage = safeStorage(env);
    if (storage && RETURN_ROUTE_RE.test(route)) storage.setItem(routeKey, route);
  } catch {
    // storage unavailable: re-launch still happens, the user lands on the role home
  }
}

/** Reads and removes the saved route; returns it only when it is a valid `#/…` route. */
export function takeReturnRoute(routeKey: string, env: RelaunchEnv = browserEnv()): string | null {
  try {
    const storage = safeStorage(env);
    if (!storage) return null;
    const value = storage.getItem(routeKey);
    storage.removeItem(routeKey);
    return value && RETURN_ROUTE_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Schedules the silent re-launch for a session expiring at `expMs`. Returns a cancel function. The relaunch fires at
 * most once.
 */
export function scheduleRelaunch(expMs: number, launchUrl: string, routeKey: string, env: RelaunchEnv = browserEnv()): () => void {
  const fireAt = expMs - RELAUNCH_LEAD_MS;
  let done = false;
  let timer: unknown = null;

  const attempt = () => {
    if (done || env.now() < fireAt) return;
    if (env.visibilityState() !== "visible") return;
    if (!env.onLine()) return;
    if (env.now() - env.lastActivity() > ACTIVITY_WINDOW_MS) return;
    done = true;
    saveReturnRoute(routeKey, env);
    env.assign(launchUrl);
  };

  timer = env.setTimeout(attempt, Math.max(0, fireAt - env.now()));
  const removeVisible = env.onVisible(attempt);
  return () => {
    done = true;
    if (timer !== null) env.clearTimeout(timer);
    removeVisible();
  };
}

/** `exp` (epoch ms) of a JWT, or null. Only the payload's exp is read; the token is never stored by this module. */
export function jwtExpMs(token: unknown): number | null {
  if (typeof token !== "string") return null;
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** sessionStorage helpers that never throw. */
export function readSessionNumber(key: string, env: RelaunchEnv = browserEnv()): number | null {
  try {
    const v = safeStorage(env)?.getItem(key);
    const n = v ? Number(v) : NaN;
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export function writeSession(key: string, value: string | null, env: RelaunchEnv = browserEnv()): void {
  try {
    const s = safeStorage(env);
    if (!s) return;
    if (value === null) s.removeItem(key);
    else s.setItem(key, value);
  } catch {
    // ignore
  }
}
