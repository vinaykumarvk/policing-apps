// @vitest-environment happy-dom
// P11: the command centre's map, filters and emerging hotspots.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { CommandMap, Hotspot, Hotspots } from "../api";
import App from "../App";
import { setLanguage } from "../i18n";
import en from "../locales/en";
import { areaChoices } from "../views/CommandCentre";
import { viewOf, zoomed } from "../views/AreaMap";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const T = "2026-12-24T10:00:01.000Z";
const ZONE = "ts.com_demo.zon_1";
const PS = `${ZONE}.sdv_11.ps_01`;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const call = (n: number, x: Partial<CommandMap["incidents"][number]> = {}): CommandMap["incidents"][number] => ({ incidentId: id(n), areaPath: PS, receivedAt: T, category: "robbery", place: { text: `Place ${n}`, latitude: 17.44, longitude: 78.45, accuracyM: 40 }, band: "RED", state: "NO_UNIT", unit: null, isDemo: true, ...x });
const around = (): Exclude<CommandMap["around"], null | "FAR"> => ({
  units: { status: "ok", rejected: 0, outOfDate: 0, list: [{ id: "U1", callSign: "Demo 1", type: "car", free: true, recordTime: T, latitude: 17.441, longitude: 78.451 }] },
  cameras: { status: "ok", rejected: 0, total: 2, working: 1, list: [{ id: "K1", name: "a", working: true, anpr: false, latitude: 17.442, longitude: 78.45 }, { id: "K2", name: "b", working: false, anpr: false, latitude: 17.443, longitude: 78.45 }] },
});
const spot = (x: Partial<Hotspot> = {}): Hotspot => ({
  latitude: 17.46, longitude: 78.4, radiusM: 500, roads: ["Demo Road"], strength: "CLEAR", calls: { recent: 10, earlier: 6, usual: 1, percent: 900 }, firs: { recent: 2, earlier: 0, usual: 0, percent: null },
  signals: [{ source: "calls", kind: "ALL", recent: 10, earlier: 6, usual: 1, percent: 900 }, { source: "calls", kind: "MO", mo: "asks for directions", recent: 5, earlier: 1, usual: 0.2, percent: null }],
  categories: [{ category: "suspicious_person", calls: 7, firs: 0 }, { category: "chain_snatching", calls: 0, firs: 2 }], suggest: ["PATROL", "VEHICLE_CHECK"], ...x,
});
const src = (calls112 = "ok", cctns = "ok"): Hotspots["sources"] => [{ source: "calls112", status: calls112, rejected: 0, counted: 9, unplaced: 0, pastDays: 84 }, { source: "cctns", status: cctns, rejected: 0, counted: 9, unplaced: 0, pastDays: 84 }];

let root: Root;
let box: HTMLElement;
let calls: { what: string; body?: Record<string, unknown> }[];
let map: Partial<CommandMap>;
let spots: Hotspots;
let roles: string[];
let mark: string;
let down: Set<string>;
let hold: Promise<void> | null;
const settle = (ms = 5) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const text = () => box.querySelector("main")!.textContent!;
const button = (name: string) => Array.from(box.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!;
const press = async (name: string) => { await act(async () => button(name).click()); await settle(10); };
const choose = async (sel: string, value: string) => { await act(async () => { const e = box.querySelector<HTMLSelectElement>(sel)!; e.value = value; e.dispatchEvent(new Event("change", { bubbles: true })); }); await settle(10); };
const asked = (what: string) => calls.filter((c) => c.what === what).map((c) => c.body);
const marks = (kind: string) => box.querySelectorAll(`[data-mark="${kind}"]`).length;
const open = async (hash = "#/command") => {
  window.location.hash = hash;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("/platform/hierarchy/")) return down.has("names") ? new Response("", { status: 401 }) : Response.json({ nodes: [{ path: PS, nameEn: "Demo Police Station 1", nameTe: "డెమో పోలీస్ స్టేషన్ 1" }] });
    const what = String(url).split("/v1/")[1];
    calls.push({ what, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (what === "live") return new Response("{}", { status: 503 });
    if (down.has(what)) return Response.json({ error: { code: "INTERNAL_ERROR" } }, { status: 500 });
    if (what === "command/map") {
      const answer = { at: T, areas: [PS], incidents: [call(1)], more: false, around: around(), readings: [], ...map };
      if (hold) await hold;
      return Response.json(answer);
    }
    return Response.json(what === "auth/me" ? { userId: "u", roles, scope: [ZONE] } : what === "changes" ? { mark } : what === "command/hotspots" ? spots : what === "command/roads" ? { box: [17.36, 78.36, 17.52, 78.54], asOf: T, lines: [[1, 1744000, 7845000, 1745000, 7846000]] } : { incidents: [] });
  }) as typeof fetch;
  await act(async () => root.render(<App key={Math.random()} />));
  await settle(30);
};
beforeEach(() => {
  [calls, map, spots, roles, mark, down, hold] = [[], {}, { at: T, sources: src(), hotspots: [spot()] }, ["command_centre"], "1", new Set(), null];
  document.body.innerHTML = '<div id="root"></div>';
  box = document.getElementById("root")!;
  root = createRoot(box);
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); setLanguage("en"); });

describe("who has it", () => {
  it("command centre and supervisor get the page; others get neither the link nor a request", async () => {
    await open("#/");
    expect(box.querySelector('a[href="#/command"]')).not.toBeNull();
    expect(asked("command/map")).toEqual([]);
    roles = ["dispatcher"];
    calls = [];
    await open();
    expect(box.querySelector('a[href="#/command"]')).toBeNull();
    expect(asked("command/map")).toEqual([]);
  });
});

describe("filters (AC-CMD-1)", () => {
  it("each choice asks the server anew, and only by what was chosen", async () => {
    await open();
    expect(asked("command/map")).toEqual([{ hours: 24 }]);
    await choose("#c-hours", "72");
    await choose("#c-kind", "stalking");
    await choose("#c-area", PS);
    await press("Green 0");
    expect(asked("command/map").at(-1)).toEqual({ hours: 72, category: "stalking", area: PS, bands: ["YELLOW", "ORANGE", "RED"].sort((a, b) => ["RED", "ORANGE", "YELLOW"].indexOf(a) - ["RED", "ORANGE", "YELLOW"].indexOf(b)) });
    expect(asked("command/hotspots")).toEqual([{}, { area: PS }]); // the area alone changes them
    await press("Green");
    expect(asked("command/map").at(-1)).not.toHaveProperty("bands");
  });
  it("the last colour cannot be taken away", async () => {
    await open();
    for (const b of ["Green 0", "Yellow 0", "Orange 0"]) await press(b);
    expect(button("Red 1").disabled).toBe(true);
  });
  it("lists the units above each station, inside the posting only, with names or else codes", async () => {
    expect(areaChoices([PS, `${ZONE}.sdv_12.ps_03`, "ts.other.ps_9"], [ZONE])).toEqual([
      { path: ZONE, depth: 0 }, { path: `${ZONE}.sdv_11`, depth: 1 }, { path: PS, depth: 2 }, { path: `${ZONE}.sdv_12`, depth: 1 }, { path: `${ZONE}.sdv_12.ps_03`, depth: 2 },
    ]);
    expect(areaChoices(["a.b_1", "a.b", "a.b.c"], ["a"]).map((x) => x.path)).toEqual(["a", "a.b", "a.b.c", "a.b_1"]);
    await open();
    expect(Array.from(box.querySelectorAll("#c-area option")).map((o) => o.textContent!.trim())).toEqual([en["command.all_mine"], "ZON_1", "SDV_11", "Demo Police Station 1"]);
    down.add("names");
    await open();
    expect(text()).toContain("PS_01");
  });
  it("an answer to an earlier choice does not replace the later one, and a failure does not leave the old map", async () => {
    await open();
    let go = () => undefined as void;
    hold = new Promise((r) => { go = () => r(); });
    map = { incidents: [call(7)] };
    await choose("#c-hours", "6");
    hold = null;
    map = { incidents: [call(8)] };
    await choose("#c-hours", "72");
    await act(async () => go());
    await settle(10);
    expect(text()).toContain("Place 8");
    expect(text()).not.toContain("Place 7");
    down.add("command/map");
    await choose("#c-hours", "1");
    expect(text()).not.toContain("Place 8");
    expect(box.querySelector("svg")).toBeNull();
    down.clear();
    await press("Try again");
    expect(text()).toContain("Place 8");
  });
});

describe("the map", () => {
  it("draws every kind of mark, and the layers can be turned off", async () => {
    map = { incidents: [call(1), call(2, { band: "GREEN" }), call(3, { place: { text: "Somewhere" } })], readings: [{ incidentId: id(1), registration: "TS09XX4587", seenAt: T, latitude: 17.45, longitude: 78.44 }] };
    await open();
    expect(["incident", "unit", "camera", "hotspot", "reading"].map(marks)).toEqual([2, 1, 0, 1, 1]);
    expect(text()).toContain("their place is not known: 1.");
    expect(text()).toContain("TS09XX4587");
    await press("Cameras");
    await press("Patrol units");
    expect([marks("camera"), marks("unit"), box.querySelectorAll(".r-map__camera--off").length]).toEqual([2, 0, 1]);
    // Red is drawn last, so that it lies on top
    expect(Array.from(box.querySelectorAll('[data-mark="incident"] text')).map((x) => x.textContent)).toEqual(["G", "R"]);
    expect(box.querySelectorAll("path.r-map__road")).toHaveLength(4);
  });
  it("a tap finds every incident under the finger; on an empty place it moves the map", async () => {
    map = { incidents: [call(1), call(2, { band: "ORANGE" }), call(3, { place: { text: "Place 3", latitude: 17.45, longitude: 78.45 } })] };
    await open();
    const svg = box.querySelector<SVGSVGElement>("svg.r-map")!;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 200 }) as DOMRect;
    const tap = async (x: number, y: number) => { await act(async () => { for (const k of ["pointerdown", "pointerup"]) svg.dispatchEvent(new PointerEvent(k, { bubbles: true, isPrimary: true, button: 0, clientX: x, clientY: y } as PointerEventInit)); }); await settle(); };
    // the middle lies between 1+2 (south) and 3 (north): 556 m each way; 1725 m are 100 px, so 32 px
    await tap(212, 145); // 18 px beside it
    const here = () => Array.from(box.querySelectorAll(`[aria-label="${en["command.here"]}"] > li`)).map((x) => /Place \d/.exec(x.textContent!)![0]);
    expect(here()).toEqual(["Place 1", "Place 2"]);
    expect(box.querySelectorAll(".r-map__chosen")).toHaveLength(2);
    const before = svg.getAttribute("viewBox");
    await tap(10, 10);
    expect(here()).toEqual([]);
    expect(svg.getAttribute("viewBox")).not.toBe(before);
  });
  it("the view holds all places, and closer and farther have ends", () => {
    expect(viewOf([])).toBeNull();
    const v = viewOf([{ latitude: 17.4, longitude: 78.4 }, { latitude: 17.5, longitude: 78.4 }])!;
    expect([v.latitude, Math.round(v.r)]).toEqual([17.45, Math.round(0.05 * 111_195 * 1.15)]);
    expect(viewOf([{ latitude: 17.4, longitude: 78.4 }])!.r).toBeCloseTo(1725);
    expect([zoomed(v, 0.0001).r, zoomed(v, 1e6).r]).toEqual([300, 60_000]);
  });
  it("a source that does not answer is not known, never zero", async () => {
    const a = around();
    a.units = { status: "timeout", rejected: 0, outOfDate: 0, list: [] };
    map = { around: a };
    await open();
    expect(text()).toContain("Not known: patrol units.");
    expect(text()).not.toMatch(/Patrol units within 3 km/);
    map = { around: "FAR" };
    await open();
    expect(text()).toContain(en["command.far"]);
  });
  it("says when more fit than are shown, and that drones are not connected", async () => {
    map = { more: true, incidents: Array.from({ length: 60 }, (_, i) => call(i + 1)) };
    await open();
    expect(text()).toContain("These are the 60 most urgent.");
    expect(text()).toContain("The list has the 50 most urgent of 60.");
    expect(text()).toContain(en["command.no_drones"]);
  });
  it("a change is fetched without moving the map; when answers stop, the page says so", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const run = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await open();
    await run(100);
    const n = asked("command/map").length;
    const window0 = box.querySelector("svg.r-map")!.getAttribute("viewBox");
    await run(6000);
    expect(asked("command/map")).toHaveLength(n); // nothing changed
    mark = "2";
    map = { incidents: [call(1), call(2, { place: { text: "Place 2", latitude: 17.5, longitude: 78.5 } })] };
    await run(6000);
    expect(asked("command/map")).toHaveLength(n + 1);
    expect(marks("incident")).toBe(2);
    expect(box.querySelector("svg.r-map")!.getAttribute("viewBox")).toBe(window0);
    await run(31_000); // units move though no incident changes
    expect(asked("command/map")).toHaveLength(n + 2);
    down.add("changes");
    await run(16_000);
    expect(text()).toContain(en["app.lost"]);
  });
});

describe("emerging hotspots (AC-HOT-1, AC-HOT-2)", () => {
  it("shows counts and percentage; without enough before, no percentage", async () => {
    await open();
    expect(text()).toContain("10 in the last 14 days, usually 1 (+900%)");
    expect(text()).toContain("2 in the last 14 days, 0 in all the time before that was compared. Too few before for a percentage.");
    expect(text()).toContain("Suspicious person (calls: 7); Chain snatching (FIRs: 2)");
    expect(text()).toContain("same method, asks for directions");
    expect(text()).toContain("To consider: more patrols, a temporary vehicle checking point");
  });
  it("none, partly known and not known read differently", async () => {
    spots = { at: T, sources: src(), hotspots: [] };
    await open();
    expect(text()).toContain(en["hot.none"]);
    spots = { at: T, sources: src("ok", "timeout"), hotspots: [] };
    await open();
    expect(text()).toContain("Not known: CCTNS.");
    expect(text()).toContain(en["hot.none_part"]);
    spots = { at: T, sources: src("timeout", "TOO_SHORT"), hotspots: [] };
    await open();
    expect(text()).toContain(en["hot.unknown"]);
    expect(text()).not.toContain(en["hot.none"]);
    down.add("command/hotspots");
    await open();
    expect(text()).not.toContain(en["hot.none"]);
    expect(button("Try again")).toBeDefined();
  });
  it("shows a hotspot on the map", async () => {
    await open();
    await press("Show on the map: Hotspot 1");
    const [x, y, w] = box.querySelector("svg.r-map")!.getAttribute("viewBox")!.split(" ").map(Number);
    expect(w).toBe(3000);
    const at = /translate\((\S+) (\S+)\)/.exec(box.querySelector('[data-mark="hotspot"]')!.getAttribute("transform")!)!.slice(1).map(Number);
    expect([Math.round(x + 1500 - at[0]), Math.round(y + 1500 - at[1])]).toEqual([0, 0]);
  });
  it("speaks Telugu throughout", async () => {
    setLanguage("te");
    map = { incidents: [call(1, { place: { text: "స్థలం", latitude: 17.44, longitude: 78.45, accuracyM: 40 } })], areas: [PS] };
    spots = { at: T, sources: src("ok", "timeout"), hotspots: [spot({ roads: [] })] };
    await open();
    expect(text()).toContain("డెమో పోలీస్ స్టేషన్ 1");
    const left = text().replace(/OpenStreetMap|ZON_1|SDV_11|CCTNS|am|pm/gi, "");
    expect(left.match(/[A-Za-z]{3,}/g)).toBeNull();
  });
});
