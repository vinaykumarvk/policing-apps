// LLD FR-008-tests TC-066 / TC-067 (D-10 silent re-launch, §9.4). Runs in node with an injected browser environment
// (the UI workspaces ship no DOM test library; jsdom is not in the dependency register).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACTIVITY_WINDOW_MS,
  jwtExpMs,
  scheduleRelaunch,
  takeReturnRoute,
  type RelaunchEnv,
  type StorageLike,
} from "../relaunch";

// The route key useAuth.ts uses (asserted against its source so the test needs no React/i18n runtime).
const RETURN_ROUTE_KEY = "forensic_return_route";

const LAUNCH = "https://platform.example.gov/domains/x";

function fakeEnv(opts: { visible?: boolean; activeAgoMs?: number; online?: boolean; storage?: "ok" | "throws"; hash?: string } = {}) {
  let clock = 1_800_000_000_000;
  const timers: Array<{ at: number; fn: () => void; cleared: boolean }> = [];
  const store = new Map<string, string>();
  const assigned: Array<{ url: string; at: number }> = [];
  let visibleListener: (() => void) | null = null;
  let visible = opts.visible ?? true;
  const storage: StorageLike = {
    getItem: (k) => (store.has(k) ? store.get(k)! : null),
    setItem: (k, v) => void store.set(k, v),
    removeItem: (k) => void store.delete(k),
  };
  const env: RelaunchEnv = {
    now: () => clock,
    setTimeout: (fn, ms) => {
      const t = { at: clock + ms, fn, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
    visibilityState: () => (visible ? "visible" : "hidden"),
    onLine: () => opts.online ?? true,
    lastActivity: () => clock - (opts.activeAgoMs ?? 60_000),
    hash: () => opts.hash ?? "#/alerts",
    storage: () => {
      if (opts.storage === "throws") throw new Error("SecurityError");
      return storage;
    },
    assign: (url) => void assigned.push({ url, at: clock }),
    onVisible: (fn) => {
      visibleListener = fn;
      return () => {
        visibleListener = null;
      };
    },
  };
  return {
    env,
    store,
    assigned,
    advance(ms: number) {
      const target = clock + ms;
      for (const t of timers.sort((a, b) => a.at - b.at)) {
        if (!t.cleared && t.at <= target) {
          clock = t.at;
          t.cleared = true;
          t.fn();
        }
      }
      clock = target;
    },
    becomeVisible() {
      visible = true;
      visibleListener?.();
    },
    get clock() {
      return clock;
    },
  };
}

describe("TC-066 scheduleRelaunch (D-10)", () => {
  it("useAuth uses the LLD route key and schedules from the SSO session expiry", () => {
    const useAuth = readFileSync(resolve(__dirname, "../useAuth.ts"), "utf8");
    expect(useAuth).toContain(`export const RETURN_ROUTE_KEY = "${RETURN_ROUTE_KEY}";`);
    expect(useAuth).toContain("scheduleRelaunch(expMs, platformLaunchUrl(config.platformLoginUrl), RETURN_ROUTE_KEY)");
    expect(useAuth).toContain("takeReturnRoute(RETURN_ROUTE_KEY)");
  });

  it("visible + active 1 min ago: location.assign at exp − 60 s with the platform launch URL; route saved", () => {
    const f = fakeEnv();
    const start = f.clock;
    scheduleRelaunch(start + 120_000, LAUNCH, RETURN_ROUTE_KEY, f.env);
    f.advance(59_000);
    expect(f.assigned).toEqual([]);
    f.advance(1_000);
    expect(f.assigned).toEqual([{ url: LAUNCH, at: start + 60_000 }]);
    expect(f.store.get(RETURN_ROUTE_KEY)).toBe("#/alerts");
  });

  it("hidden tab → not called; becoming visible after exp − 60 s → called", () => {
    const f = fakeEnv({ visible: false });
    scheduleRelaunch(f.clock + 120_000, LAUNCH, RETURN_ROUTE_KEY, f.env);
    f.advance(90_000);
    expect(f.assigned).toEqual([]);
    f.becomeVisible();
    expect(f.assigned.map((a) => a.url)).toEqual([LAUNCH]);
  });

  it("inactive for more than 15 minutes or offline → not called", () => {
    for (const env of [fakeEnv({ activeAgoMs: ACTIVITY_WINDOW_MS + 61_000 }), fakeEnv({ online: false })]) {
      scheduleRelaunch(env.clock + 120_000, LAUNCH, RETURN_ROUTE_KEY, env.env);
      env.advance(120_000);
      expect(env.assigned).toEqual([]);
    }
  });

  it("storage throwing → still calls assign", () => {
    const f = fakeEnv({ storage: "throws" });
    scheduleRelaunch(f.clock + 120_000, LAUNCH, RETURN_ROUTE_KEY, f.env);
    f.advance(60_000);
    expect(f.assigned.map((a) => a.url)).toEqual([LAUNCH]);
  });

  it("cancel stops the re-launch; it fires at most once", () => {
    const f = fakeEnv();
    const cancel = scheduleRelaunch(f.clock + 120_000, LAUNCH, RETURN_ROUTE_KEY, f.env);
    cancel();
    f.advance(120_000);
    f.becomeVisible();
    expect(f.assigned).toEqual([]);
    const g = fakeEnv();
    scheduleRelaunch(g.clock + 120_000, LAUNCH, RETURN_ROUTE_KEY, g.env);
    g.advance(60_000);
    g.becomeVisible();
    expect(g.assigned).toHaveLength(1);
  });
});

describe("TC-067 return route restore", () => {
  it("returns a valid #/ route once and ignores invalid values", () => {
    const f = fakeEnv();
    f.store.set(RETURN_ROUTE_KEY, "#/alerts");
    expect(takeReturnRoute(RETURN_ROUTE_KEY, f.env)).toBe("#/alerts");
    expect(takeReturnRoute(RETURN_ROUTE_KEY, f.env)).toBeNull();
    f.store.set(RETURN_ROUTE_KEY, "javascript:x");
    expect(takeReturnRoute(RETURN_ROUTE_KEY, f.env)).toBeNull();
    expect(f.store.has(RETURN_ROUTE_KEY)).toBe(false);
    expect(takeReturnRoute(RETURN_ROUTE_KEY, fakeEnv({ storage: "throws" }).env)).toBeNull();
  });

  it("jwtExpMs reads exp only", () => {
    const payload = Buffer.from(JSON.stringify({ exp: 1_800_000_900 })).toString("base64url");
    expect(jwtExpMs(`h.${payload}.s`)).toBe(1_800_000_900_000);
    expect(jwtExpMs("garbage")).toBeNull();
    expect(jwtExpMs(undefined)).toBeNull();
  });
});
