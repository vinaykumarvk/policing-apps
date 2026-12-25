// @vitest-environment happy-dom
// Units, routes and vehicles on the screen: what is asked, what an officer decides, and that a sighting shows by itself.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IncidentView, Patrol, Routes, Unit, Vehicles } from "../api";
import { askFrom, LikelyRoutes, PatrolUnits, VehicleSearch } from "../Field";
import i18n, { setLanguage } from "../i18n";
import en from "../locales/en";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const T = "2026-12-24T10:00:01.000Z";
const page = { about: "a", changedAt: T };
const asked = { status: "ok", rejected: 0, retrievedAt: T };
const unit = (id: string, x: Partial<Unit> = {}): Unit => ({ id, callSign: `DEMO ${id}`, type: "car", status: "free", minutes: 4, has: [], lacks: [], positionAt: T, ...x });
const advice: Patrol = {
  about: "a", asOf: T, adviceId: "adv", state: "OK", inexact: false, accuracyM: 40, source: asked, main: unit("1", { has: ["armed"] }), backup: unit("2", { status: "busy" }),
  intercept: { unit: unit("3"), route: "FIRST", at: { roads: ["A Road", "B Road"], distanceM: 2400, soonest: T }, ahead: false },
  units: [unit("1"), unit("2"), unit("3"), unit("4")], total: 4, outOfDate: 2, noWay: 0, routes: { direction: null, confidence: "LOW" },
};
const routes: Routes = {
  about: "a", asOf: T, state: "OK", direction: null, confidence: "LOW", because: ["NO_DIRECTION"], outM: 5000, map: { source: "x", asOf: T },
  routes: [{ rank: "FIRST", towards: "NW", distanceM: 5560, minutes: 11, roads: [{ name: "A Road", metres: 900 }, { name: "B Road", metres: 1900 }], stops: [{ roads: [], distanceM: 2400, soonest: T }] }],
};
const vehicles = (x: Partial<Vehicles> = {}): Vehicles => ({ state: "OK", source: asked, total: 1, vehicles: [{ id: "v", registration: "TS09XX4587", type: "motorcycle", colour: "black", linkedToCrime: true, seenAt: T, recordTime: T, confidence: 0.9, from: { distanceM: 1200, direction: "NE" } }], ...x });
const incident = (x: Partial<IncidentView> = {}): IncidentView => ({
  incidentId: "i", areaPath: "ts", receivedAt: T, updatedAt: T, changedAt: T, isDemo: true, withheld: [], can: { correct: false, note: false, vehicles: true, watch: true },
  data: { facts: [["vehicle_number", "4587"], ["vehicle_colour", "black"], ["vehicle_type", "motorcycle"]].map(([name, value]) => ({ name, value, quote: null, origin: "RULES", status: "STATED" as const })) }, watches: [], ...x,
});

let sent: { url: string; body: Record<string, unknown> }[];
let replies: Record<string, [status: number, body: unknown]>;
let root: Root;
let box: HTMLElement;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const show = (e: React.ReactElement) => act(async () => root.render(e));
const button = (name: string) => [...Array.from(box.querySelectorAll("button"))].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!;
const press = async (name: string) => { await act(async () => button(name).click()); await settle(); };
const set = (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, v: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
  el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
});
const text = () => box.textContent!;

beforeEach(() => {
  sent = [];
  replies = {};
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const what = String(url).split("/incidents/i/")[1];
    sent.push({ url: what, body: JSON.parse(String(init.body)) });
    const [status, body] = replies[what] ?? [200, {}];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  box = document.body.appendChild(document.createElement("main"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  setLanguage("en");
});

const units = (mayDecide = true, online = true) => show(<PatrolUnits id="i" online={online} now={page} onRefused={() => undefined} mayDecide={mayDecide} />);
it("units: says it is only advice, shows why, and records what the dispatcher decides", async () => {
  replies.patrol = [200, advice];
  await units();
  await press(en["patrol.show"]);
  for (const x of [en["patrol.notice"], "DEMO 1 (car), about 4 min away", "has: armed officers", en["patrol.busy"], "Wait at A Road × B Road", en["patrol.not_ahead"], "over 5 minutes old: 2"]) expect(text()).toContain(x);
  await press("Accept: Main unit, DEMO 1");
  expect(sent.at(-1)).toEqual({ url: "patrol/decisions", body: { adviceId: "adv", slot: "MAIN", action: "ACCEPT" } });
  expect(text()).toContain("Accepted: DEMO 1");
  expect(button("Accept: Main unit, DEMO 1")).toBeUndefined();
  const other = box.querySelector<HTMLSelectElement>("#other-BACKUP")!;
  expect(Array.from(other.options).map((o) => o.value)).toEqual(["", "3", "4"]); // not the one just sent, nor the one suggested
  await set(other, "4");
  await act(async () => other.form!.querySelector("button")!.click());
  await settle();
  expect(sent.at(-1)!.body).toEqual({ adviceId: "adv", slot: "BACKUP", action: "CHANGE", unitId: "4" });
  await press("Reject: Unit to wait on a route, DEMO 3");
  expect(sent.at(-1)!.body).toEqual({ adviceId: "adv", slot: "INTERCEPT", action: "REJECT" });
});
it("units: a refusal is shown and nothing counts as decided; others may look but not decide", async () => {
  replies.patrol = [200, advice];
  replies["patrol/decisions"] = [409, { error: { code: "ADVICE_OLD" } }];
  await units();
  await press(en["patrol.show"]);
  await press("Accept: Main unit, DEMO 1");
  expect(text()).toContain(en["error.advice_old"]);
  expect(text()).not.toContain("Accepted");
  await units(false);
  expect(box.querySelectorAll("li button, li select")).toHaveLength(0);
  expect(text()).toContain("DEMO 1");
});
it("units: a source that is down is not the same as no units", async () => {
  replies.patrol = [200, { ...advice, source: { ...asked, status: "timeout" }, total: 0, main: null, backup: null, intercept: null, units: [] }];
  await units();
  await press(en["patrol.show"]);
  expect(text()).toContain(en["patrol.source_down"]);
  expect(text()).not.toContain(en["patrol.none"]);
});

it("routes: low confidence and why, the roads, where to wait, and whose map it is", async () => {
  replies.routes = [200, routes];
  await show(<LikelyRoutes id="i" online now={page} onRefused={() => undefined} />);
  await press(en["routes.show"]);
  expect(sent[0]).toEqual({ url: "routes", body: {} });
  for (const x of [en["routes.LOW"], en["routes.because.NO_DIRECTION"], "First route: towards the north-west, 5.6 km, about 11 min", "A Road → B Road", `${en["routes.stop_unnamed"]}, after 2.4 km`, "© OpenStreetMap contributors"]) expect(text()).toContain(x);
  replies.routes = [200, { ...routes, state: "NO_MAP", routes: [] }];
  await press(en["routes.show"]);
  expect(text()).toContain(en["routes.no_map"]);
});

it("reads what an officer types as a number", () => {
  expect(["4587", " 45 87", "TS09 ?? 4587", "ts-09-ab-4587"].map(askFrom)).toEqual([{ last4: "4587" }, { last4: "4587" }, { plate: "TS09??4587" }, { plate: "TS09AB4587" }]);
  expect(["", "458", "????45", "TS09*4587"].map(askFrom)).toEqual([null, null, null, null]);
});
const search = (x: Partial<IncidentView> = {}, onChanged = () => undefined as void) => show(<VehicleSearch id="i" online incident={incident(x)} onRefused={() => undefined} onChanged={onChanged} />);
it("vehicles: starts from what the caller said, warns that a match is no proof, and shows source and time", async () => {
  replies.vehicles = [200, vehicles()];
  await search();
  await press(en["vehicles.show"]);
  expect(sent[0]).toEqual({ url: "vehicles", body: { last4: "4587", colour: "black", type: "motorcycle" } });
  for (const x of ["TS09XX4587 black motorcycle", en["vehicles.linked"], en["vehicles.warning"], "1.2 km to the north-east of the scene", "Source: vehicle records"]) expect(text()).toContain(x);
  replies.vehicles = [200, vehicles({ state: "TOO_MANY", total: 34, vehicles: [] })];
  await press(en["vehicles.show"]);
  expect(text()).toContain("34 vehicles fit");
  replies.vehicles = [200, vehicles({ total: 0, vehicles: [], source: { ...asked, rejected: 3 } })];
  await press(en["vehicles.show"]);
  expect(text()).toContain(en["vehicles.none_read"]);
});
it("watch: only with a reason; watched ones are listed with their sightings and can be ended", async () => {
  let changed = 0;
  replies.vehicles = [200, vehicles()];
  await search({}, () => void changed++);
  await press(en["vehicles.show"]);
  await press("Watch this vehicle: TS09XX4587");
  expect(button(en["watch.start"]).disabled).toBe(true);
  await set(box.querySelector<HTMLTextAreaElement>("#watch-reason")!, " Seen at the scene ");
  await press(en["watch.start"]);
  expect([sent.at(-1), changed]).toEqual([{ url: "watches", body: { registration: "TS09XX4587", reason: "Seen at the scene" } }, 1]);
  const watch = { watchId: "w", registration: "TS09XX4587", reason: "Seen at the scene", role: "dispatcher", since: T, until: T, failing: true, sightings: [{ seenAt: T, confidence: 0.9, from: { distanceM: 800, direction: "S" } }] };
  await search({ watches: [watch] });
  for (const x of [en["watch.failing"], "0.8 km to the south of the scene"]) expect(text()).toContain(x);
  expect(button("Watch this vehicle: TS09XX4587")).toBeUndefined();
  await press("End watch: TS09XX4587");
  expect(sent.at(-1)!.url).toBe("watches/w/end");
  await search({ watches: [watch], can: { correct: false, note: false, vehicles: true } });
  expect(button("End watch: TS09XX4587")).toBeUndefined();
});

it("a new sighting shows on the open page within 5 seconds, by itself (AC-VEH-1)", async () => {
  const { default: App } = await import("../App");
  let hits = 0;
  const seen = { seenAt: T, confidence: 0.9, from: { distanceM: 800, direction: "S" } };
  globalThis.fetch = (async (url: string) => {
    const p = String(url).split("/v1/")[1];
    const watch = { watchId: "w", registration: "TS09XX4587", reason: "r", role: "dispatcher", since: T, until: T, failing: false, sightings: hits ? [seen] : [] };
    return Response.json(p === "auth/me" ? { userId: "u", roles: ["dispatcher"], scope: [] } : p === "changes" ? { mark: "m" } : p === "incidents" ? { incidents: [] } : p.endsWith("/view") ? incident({ watches: [watch], sightings: hits, changedAt: `${T}${hits}` }) : { aiState: "DONE", changedAt: `${T}${hits}`, sightings: hits });
  }) as typeof fetch;
  window.location.hash = "#/incident/00000000-0000-4000-8000-000000000001";
  await show(<App />);
  await settle();
  expect(text()).toContain(en["watch.none"]);
  hits = 1; // at once after the page was opened, which is the worst moment
  const from = Date.now();
  while (!text().includes("TS09XX4587 was seen by a camera") && Date.now() - from < 6000) await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  expect(Date.now() - from).toBeLessThan(3700); // the server needs up to 1.3 s more
}, 10_000);

it("reads fully in Telugu", async () => {
  setLanguage("te");
  replies = { patrol: [200, { ...advice, source: { ...asked, rejected: 1 }, inexact: true, noWay: 1 }], routes: [200, routes], vehicles: [200, vehicles({ source: { ...asked, rejected: 1 } })] };
  const go = async (e: React.ReactElement, key: string) => { await show(e); await press(i18n.t(key)); return text().replace(/DEMO \d|TS09( \?\?|XX) ?4587|A Road|B Road|OpenStreetMap contributors|\d+[:/.]\d+|[ap]m|AM|PM|\{\{/g, ""); };
  for (const [e, key] of [[<PatrolUnits key="p" id="i" online now={page} onRefused={() => undefined} mayDecide />, "patrol.show"], [<LikelyRoutes key="r" id="i" online now={page} onRefused={() => undefined} />, "routes.show"], [<VehicleSearch key="v" id="i" online incident={incident()} onRefused={() => undefined} onChanged={() => undefined} />, "vehicles.show"]] as const)
    expect((await go(e, key)).match(/[A-Za-z]{3,}/g), key).toBeNull();
});
