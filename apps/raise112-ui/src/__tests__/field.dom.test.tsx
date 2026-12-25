// @vitest-environment happy-dom
// Units, routes and vehicles on the screen: what is asked, what an officer decides, and that a sighting shows by itself.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Decision, IncidentView, Patrol, Routes, Unit, Vehicles } from "../api";
import { askFrom, LikelyRoutes, PatrolUnits, PatrolView, VehicleSearch } from "../Field";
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
  units: [unit("1"), unit("2"), unit("3"), unit("4")], total: 4, outOfDate: 2, noWay: 0, farther: 7, routes: { direction: null, confidence: "LOW", because: ["NO_DIRECTION"] },
};
const routes: Routes = {
  about: "a", asOf: T, state: "OK", direction: null, confidence: "LOW", because: ["NO_DIRECTION"], outM: 5000, map: { source: "x", asOf: T },
  routes: [{ rank: "FIRST", towards: "NW", distanceM: 5560, minutes: 11, roads: [{ name: "A Road", metres: 900 }, { name: "B Road", metres: 1900 }], stops: [{ roads: [], distanceM: 2400, soonest: T }] }],
};
const vehicles = (x: Partial<Vehicles> = {}): Vehicles => ({ state: "OK", asked: { last4: "4587", colour: "black", type: "motorcycle" }, source: asked, total: 1, vehicles: [{ id: "v", registration: "TS09XX4587", type: "motorcycle", colour: "black", linkedToCrime: true, seenAt: T, recordTime: T, confidence: 0.9, from: { distanceM: 1200, direction: "NE" } }], ...x });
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

const units = (mayDecide = true, online = true) => show(<PatrolUnits id="i" online={online} now={page} onRefused={() => undefined} mayDecide={mayDecide} decisions={made} onChanged={() => void refreshed++} />);
let made: Decision[];
let refreshed: number;
beforeEach(() => void ([made, refreshed] = [[], 0]));
const decided = (slot: Decision["slot"], action: Decision["action"], unitId: string | null, adviceId = "adv"): Decision => ({ adviceId, slot, action, at: T, unitId, callSign: unitId && `DEMO ${unitId}`, suggested: "DEMO 9" });
it("units: says it is only advice, shows why, and records what the dispatcher decides", async () => {
  replies.patrol = [200, advice];
  await units();
  await press(en["patrol.show"]);
  for (const x of [en["patrol.notice"], "DEMO 1 (car), about 4 min away", "has: armed officers", en["patrol.busy"], "Wait at A Road × B Road", en["patrol.not_ahead"], en["patrol.guess.LOW"], en["routes.because.NO_DIRECTION"], "over 5 minutes old: 2", "not looked at: 7"]) expect(text()).toContain(x);
  await press("Accept: Main unit, DEMO 1");
  expect(sent.at(-1)).toEqual({ url: "patrol/decisions", body: { adviceId: "adv", slot: "MAIN", action: "ACCEPT" } });
  expect(text()).toContain("Suggestion accepted: DEMO 1. Not sent");
  expect(refreshed).toBe(1);
  made = [decided("MAIN", "ACCEPT", "1")]; // as the page then reads it
  await units();
  expect(button("Accept: Main unit, DEMO 1")).toBeUndefined();
  const other = box.querySelector<HTMLSelectElement>("#other-BACKUP")!;
  expect(Array.from(other.options).map((o) => o.value)).toEqual(["", "3", "4"]); // not the one just sent, nor the one suggested
  await set(other, "4");
  await act(async () => other.form!.querySelector("button")!.click());
  await settle();
  expect(sent.at(-1)!.body).toEqual({ adviceId: "adv", slot: "BACKUP", action: "CHANGE", unitId: "4" });
  await press("Reject: Unit to wait on a route, DEMO 3");
  expect(sent.at(-1)!.body).toEqual({ adviceId: "adv", slot: "INTERCEPT", action: "REJECT" });
  expect(text()).toContain(en["patrol.done.REJECT"]);
});
it("units: a refusal is shown and nothing counts as decided; others may look but not decide", async () => {
  replies.patrol = [200, advice];
  replies["patrol/decisions"] = [409, { error: { code: "ADVICE_OLD" } }];
  await units();
  await press(en["patrol.show"]);
  await press("Accept: Main unit, DEMO 1");
  expect(text()).toContain(en["error.advice_old"]);
  expect(text()).not.toContain("Suggestion accepted");
  await units(false);
  expect(box.querySelectorAll("li button, li select")).toHaveLength(0);
  expect(text()).toContain("DEMO 1");
});
it("units: the record is what counts: lost answers, other dispatchers and earlier advice", async () => {
  replies.patrol = [200, advice];
  replies["patrol/decisions"] = [504, {}];
  made = [decided("MAIN", "ACCEPT", "2", "earlier")];
  await units();
  expect(text()).toContain(`${en["patrol.before"]}Main unit: suggestion DEMO 2 accepted (not sent from here).`);
  await press(en["patrol.show"]);
  await press("Accept: Main unit, DEMO 1");
  expect(text()).toContain(en["error.maybe_saved"]);
  made = [decided("MAIN", "CHANGE", "3"), ...made]; // someone else was first
  await units();
  expect(text()).toContain("Chosen instead: DEMO 3. Not sent");
  expect(text()).not.toContain(en["error.maybe_saved"]);
  expect(button("Accept: Main unit, DEMO 1")).toBeUndefined();
  expect(button("Accept: Unit to wait on a route, DEMO 3").disabled).toBe(true);
  expect(text()).toContain("Already chosen as: Main unit");
});
it("units: one that went to another incident is not shown as accepted, nor offered again", async () => {
  replies.patrol = [200, advice];
  await units();
  await press(en["patrol.show"]);
  await press("Accept: Main unit, DEMO 1");
  const gone = "DEMO 1 was chosen for another incident since. Ask for units again.";
  const options = () => Array.from(box.querySelectorAll("#other-BACKUP option")).map((o) => (o as HTMLOptionElement).value);
  made = [{ ...decided("MAIN", "ACCEPT", "1"), movedOn: true }];
  await units();
  expect(text()).toContain(gone);
  for (const x of ["Suggestion accepted", "DEMO 1 (car)"]) expect(text()).not.toContain(x);
  expect(button("Accept: Main unit, DEMO 1")).toBeUndefined(); // the server takes no second decision on this advice
  expect(options()).toEqual(["", "3", "4"]);
  // another dispatcher has chosen a unit for the place meanwhile
  const later = "2026-12-24T10:00:09.000Z";
  made = [{ ...decided("MAIN", "ACCEPT", "4", "newer"), at: later }, ...made];
  await units();
  expect(text()).toContain("Decided on other advice meanwhile: DEMO 4");
  expect(text()).not.toContain(gone);
  // chosen on other advice and gone: this place is open again, but not for that unit
  made = [{ ...decided("MAIN", "ACCEPT", "1", "newer"), at: later, movedOn: true }];
  replies.patrol = [200, { ...advice, adviceId: "adv2" }];
  await units();
  await press(en["patrol.show"]);
  expect(button("Accept: Main unit, DEMO 1").disabled).toBe(true);
  expect(text()).toContain(en["patrol.moved_on"]);
  expect(text()).not.toContain("Decided on other advice");
  expect(options()).toEqual(["", "3", "4"]);
  // chosen here once more: it is coming
  made = [{ ...decided("BACKUP", "ACCEPT", "1", "newest"), at: later }, ...made];
  await units();
  expect(text()).toContain("Already chosen as: Backup unit");
  const place = Array.from(box.querySelectorAll("h3")).find((h) => h.textContent === "Main unit")!.closest("li")!;
  expect(place.textContent).not.toContain(en["patrol.moved_on"]);
});
it("units: another unit to wait does not inherit the promise made for the first", async () => {
  replies.patrol = [200, { ...advice, intercept: { ...advice.intercept!, ahead: true } }];
  await units();
  await press(en["patrol.show"]);
  expect(text()).toContain(en["patrol.ahead"]);
  made = [decided("INTERCEPT", "CHANGE", "4", "earlier"), decided("INTERCEPT", "ACCEPT", "1", "first")];
  await units();
  expect(Array.from(box.querySelectorAll("#other-BACKUP option")).map((o) => (o as HTMLOptionElement).value)).toEqual(["", "1", "3"]); // 4 stands as the one who waits, 1 no longer
  expect(button("Accept: Unit to wait on a route, DEMO 3").disabled).toBe(false); // the same place may be decided anew
  made = [decided("INTERCEPT", "CHANGE", "4")];
  await units();
  for (const x of [en["patrol.ahead"], "DEMO 3 (car), about 4 min away"]) expect(text()).not.toContain(x);
  for (const x of [en["patrol.other_unit"], "Wait at A Road × B Road"]) expect(text()).toContain(x);
});
it("units: advice the call has moved on from, or read offline, cannot be accepted; a double tap sends once", async () => {
  replies.patrol = [200, advice];
  await units();
  await press(en["patrol.show"]);
  const accept = () => button("Accept: Main unit, DEMO 1");
  await units(true, false);
  expect([accept().disabled, button("Reject: Main unit, DEMO 1").disabled]).toEqual([true, true]);
  await show(<PatrolUnits id="i" online now={{ about: "b", changedAt: "2026-12-24T10:05:00.000Z" }} onRefused={() => undefined} mayDecide />);
  expect([accept().disabled, button("Reject: Main unit, DEMO 1").disabled]).toEqual([true, false]);
  expect(box.querySelectorAll("li select")).toHaveLength(0);
  expect(accept().closest("li")!.textContent).toContain(en["patrol.changed"]); // said where the finger is
  await units();
  sent = [];
  let answer: () => void = () => undefined;
  const quick = globalThis.fetch;
  globalThis.fetch = (async (u: string, i: RequestInit) => { await new Promise<void>((r) => (answer = r)); return quick(u, i); }) as typeof fetch;
  let begun = 0;
  const slow = globalThis.fetch;
  globalThis.fetch = ((u: string, i: RequestInit) => (begun++, slow(u, i))) as typeof fetch;
  await act(async () => { accept().click(); });
  await act(async () => { accept().click(); });
  expect(begun).toBe(1);
  expect(button(en["patrol.show"]).disabled).toBe(true); // a new question would hide a failed save
  await act(async () => answer());
  await settle();
  expect(sent).toHaveLength(1);
});
it("units: advice left open for 5 minutes says so and stops being offered", async () => {
  replies.patrol = [200, advice];
  await units();
  await press(en["patrol.show"]);
  vi.useFakeTimers();
  try {
    await show(<PatrolView key="new" found={advice} id="i" mayDecide online />);
    expect(button("Accept: Main unit, DEMO 1").disabled).toBe(false);
    await act(async () => void vi.advanceTimersByTime(5 * 60_000 + 1));
    expect(button("Accept: Main unit, DEMO 1").disabled).toBe(true);
    expect(text()).toContain(en["error.advice_old"]);
  } finally {
    vi.useRealTimers();
  }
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
const search = (x: Partial<IncidentView> = {}, onChanged = () => undefined as void) => show(<VehicleSearch id="i" online incident={incident(x)} onRefused={() => undefined} onChanged={onChanged} say={(x) => void spoken.push(x)} />);
let spoken: string[] = [];
it("vehicles: starts from what the caller said, warns that a match is no proof, and shows source and time", async () => {
  replies.vehicles = [200, vehicles()];
  await search();
  await press(en["vehicles.show"]);
  expect(sent[0]).toEqual({ url: "vehicles", body: { last4: "4587", colour: "black", type: "motorcycle" } });
  for (const x of ["TS09XX4587 black motorcycle", en["vehicles.linked"], en["vehicles.warning"], "1.2 km to the north-east of the scene", "Source: vehicle records", "Searched for: number ending 4587, black, motorcycle"]) expect(text()).toContain(x);
  replies.vehicles = [200, vehicles({ vehicles: [{ ...vehicles().vehicles[0], colour: null, linkedToCrime: null }] })];
  await press(en["vehicles.show"]);
  for (const x of [en["vehicles.no_colour"], en["vehicles.link_unknown"]]) expect(text()).toContain(x);
  replies.vehicles = [200, vehicles({ state: "TOO_MANY", total: 34, vehicles: [] })];
  await press(en["vehicles.show"]);
  expect(text()).toContain("34 vehicles fit");
  replies.vehicles = [200, vehicles({ total: 0, vehicles: [], source: { ...asked, rejected: 3 } })];
  await press(en["vehicles.show"]);
  expect(text()).toContain(en["vehicles.none_read"]);
});
it("watch: only with a reason; watched ones are listed with their sightings and can be ended", async () => {
  let changed = 0;
  spoken = [];
  replies.vehicles = [200, vehicles({ vehicles: [vehicles().vehicles[0], { ...vehicles().vehicles[0], id: "v2", registration: "TS10XX4587" }] })];
  await search({}, () => void changed++);
  await press(en["vehicles.show"]);
  await press("Watch this vehicle: TS10XX4587");
  await set(box.querySelector<HTMLTextAreaElement>("#watch-reason")!, "Meant for the other one");
  await press("Watch this vehicle: TS09XX4587");
  expect(document.activeElement!.id).toBe("watch-reason");
  expect([button(en["watch.start"]).disabled, box.querySelector<HTMLTextAreaElement>("#watch-reason")!.value]).toEqual([true, ""]);
  await set(box.querySelector<HTMLTextAreaElement>("#watch-reason")!, " Seen at the scene ");
  await press(en["watch.start"]);
  expect([sent.at(-1), changed]).toEqual([{ url: "watches", body: { registration: "TS09XX4587", reason: "Seen at the scene" } }, 1]);
  expect(spoken).toEqual(["TS09XX4587 is now watched."]);
  const watch = { watchId: "w", registration: "TS09XX4587", reason: "Seen at the scene", role: "dispatcher", since: T, until: T, failing: true, checked: true, ended: false, sightings: [{ seenAt: T, confidence: 0.9, from: { distanceM: 800, direction: "S" } }] };
  await search({ watches: [watch] });
  for (const x of [en["watch.failing"], "0.8 km to the south of the scene"]) expect(text()).toContain(x);
  expect(button("Watch this vehicle: TS09XX4587")).toBeUndefined();
  await search({ watches: [{ ...watch, sightings: [] }] });
  expect(text()).not.toContain(en["watch.none"]); // not known, which is not "not seen"
  await search({ watches: [{ ...watch, sightings: [], failing: false, checked: false }] });
  expect(text()).toContain(en["watch.not_yet"]);
  await search({ watches: [{ ...watch, ended: true, failing: false }] });
  expect(text()).toContain("watch ended");
  expect(text()).toContain("0.8 km to the south of the scene");
  expect([button("End watch: TS09XX4587"), button("Watch this vehicle: TS09XX4587")].map(Boolean)).toEqual([false, true]);
  await search({ watches: [watch] });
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
    const watch = { watchId: "w", registration: "TS09XX4587", reason: "r", role: "dispatcher", since: T, until: T, failing: false, checked: true, ended: false, sightings: hits ? [seen] : [] };
    return Response.json(p === "auth/me" ? { userId: "u", roles: ["dispatcher"], scope: [] } : p === "changes" ? { mark: "m" } : p === "incidents" ? { incidents: [] } : p.endsWith("/view") ? incident({ data: { risk: { band: hits ? "RED" : "ORANGE" } } as IncidentView["data"], watches: [watch], sightings: hits, changedAt: `${T}${hits}` }) : { aiState: "DONE", changedAt: `${T}${hits}`, sightings: hits });
  }) as typeof fetch;
  window.location.hash = "#/incident/00000000-0000-4000-8000-000000000001";
  await show(<App />);
  await settle();
  expect(text()).toContain(en["watch.none"]);
  hits = 1; // at once after the page was opened, which is the worst moment
  const from = Date.now();
  const strip = () => box.querySelector(".r-seen")?.textContent ?? "";
  const status = () => Array.from(box.querySelectorAll('[role="status"]')).map((x) => x.textContent).join(" ");
  while (!(strip().includes("TS09XX4587 was seen") && status().includes("TS09XX4587 was seen by a camera")) && Date.now() - from < 6000) await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  expect(Date.now() - from).toBeLessThan(3700); // the server needs up to 1.3 s more
  expect(status()).toContain("The risk colour is now"); // both of the same moment are read out
}, 10_000);

describe("on the page", () => {
  const ID = "00000000-0000-4000-8000-000000000002";
  let calls: string[];
  let views: IncidentView;
  let hold: Promise<void> | null;
  const watchOf = (n: number, x: object = {}) => ({ watchId: `w${n}`, registration: `TS09XX000${n}`, reason: "r", role: "dispatcher", since: T, until: T, failing: false, checked: true, ended: false, sightings: [{ seenAt: T, confidence: 0.9, from: { distanceM: 800, direction: "S" } }], ...x });
  const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  const status = () => Array.from(box.querySelectorAll('[role="status"]')).map((x) => x.textContent).join(" ");
  const open = async (v: Partial<IncidentView>, list: unknown[] = []) => {
    const { default: App } = await import("../App");
    calls = [];
    hold = null;
    views = incident(v);
    globalThis.fetch = (async (url: string) => {
      const what = String(url).split("/v1/")[1];
      calls.push(what);
      if (what.endsWith("/decisions") || what.endsWith("/notes")) await hold;
      return Response.json(what === "auth/me" ? { userId: "u", roles: ["dispatcher"], scope: [] } : what === "changes" ? { mark: "m" } : what === "incidents" ? { incidents: list } : what.endsWith("/view") ? views : what.endsWith("/patrol") ? { ...advice, about: "p" } : what.endsWith("/routes") ? routes : { aiState: "DONE", changedAt: views.changedAt, sightings: views.sightings });
    }) as typeof fetch;
    window.location.hash = list.length ? "#/" : `#/incident/${ID}`;
    await show(<App key={Math.random()} />);
    await settle();
  };
  const CAN = { correct: false, note: true, routes: true, dispatch: true, vehicles: true, watch: true };
  const count = (end: string) => calls.filter((c) => c.endsWith(end)).length;

  it("a tap on a button that has just slid under the finger is not carried out, and says so; any other is", async () => {
    let grown: () => void = () => undefined;
    globalThis.ResizeObserver = class { constructor(f: () => void) { grown = f; } observe() {} disconnect() {} unobserve() {} } as unknown as typeof ResizeObserver;
    let y = 100;
    const real = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () { return { ...real.call(this), top: y } as DOMRect; };
    try {
      await open({ can: CAN });
      const tap = async (detail = 1) => { await act(async () => button(en["routes.show"]).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }))); await settle(); return count("/routes"); };
      act(() => grown());
      expect(await tap()).toBe(1); // the page has changed, this button has not moved
      y = 104;
      act(() => grown());
      expect(await tap()).toBe(2); // a hair's breadth
      y = 260;
      act(() => grown());
      expect(await tap()).toBe(2);
      expect(box.querySelector(".r-seen")!.textContent).toContain(en["app.tap_ignored"]);
      await wait(160);
      expect(status()).toContain(en["app.tap_ignored"]);
      expect(await tap(0)).toBe(3); // the keyboard cannot miss
      await wait(300);
      expect(await tap()).toBe(4);
      y = 500;
      act(() => void window.dispatchEvent(new Event("scroll"))); // the officer moved it
      act(() => grown());
      expect(await tap()).toBe(5);
    } finally {
      Element.prototype.getBoundingClientRect = real;
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    }
  });
  it("the page hands the panel what was decided, and only a dispatcher decides", async () => {
    await open({ can: CAN, about: { leads: "", cameras: "", patrol: "p" }, decisions: [decided("MAIN", "ACCEPT", "2", "earlier")] });
    expect(text()).toContain("Main unit: suggestion DEMO 2 accepted (not sent from here).");
    await press(en["patrol.show"]);
    expect(button("Accept: Main unit, DEMO 1").disabled).toBe(false);
    expect(text()).not.toContain(en["leads.changed"]);
    await open({ can: { ...CAN, dispatch: false } });
    await press(en["patrol.show"]);
    expect(button("Accept: Main unit, DEMO 1")).toBeUndefined();
    expect(text()).toContain("DEMO 1");
  });
  it("sightings: one line each, the rest counted; closed until the next; not for an ended watch; read out once", async () => {
    await open({ can: CAN, sightings: 3, watches: [1, 2, 3].map((n) => watchOf(n)) });
    const strip = () => box.querySelector(".r-seen");
    expect(strip()!.querySelectorAll("p")).toHaveLength(3);
    expect(strip()!.textContent).toContain("1 more");
    expect(document.title).toBe("Vehicle seen · RAISE-112");
    await wait(200);
    expect(status()).toContain("TS09XX0001 was seen");
    await press(en["watch.close"]);
    expect([strip(), document.title]).toEqual([null, "RAISE-112"]);
    views = { ...views, changedAt: `${T}x`, sightings: 4, watches: [watchOf(1, { sightings: [{ seenAt: "2026-12-24T11:00:00.000Z", confidence: 0.9, from: null }] }), watchOf(2), watchOf(3, { ended: true })] };
    await wait(3500);
    expect(strip()!.textContent).toContain("TS09XX0001");
    expect(strip()!.textContent).not.toContain("TS09XX0003");
    expect(status()).toContain("TS09XX0001 was seen");
    expect(status()).not.toContain("TS09XX0002"); // that one was said before
  }, 10_000);
  it("a page with a watch asks often, but opens again at once only for a sighting; also while a save is under way", async () => {
    await open({ can: CAN, sightings: 0, watches: [watchOf(1, { sightings: [] })] });
    let saved: () => void = () => undefined;
    hold = new Promise((r) => (saved = r));
    const note = box.querySelector<HTMLTextAreaElement>("form textarea")!;
    await set(note, "A note");
    await act(async () => note.form!.querySelector<HTMLButtonElement>("button[type=submit], button:not([type])")!.click());
    expect(count("/notes")).toBe(1);
    const views0 = count("/view");
    views = { ...views, changedAt: `${T}a` };
    await wait(3300);
    expect(count("/state")).toBeGreaterThanOrEqual(2);
    expect(count("/view")).toBe(views0); // an ordinary change waits its 6 seconds
    views = { ...views, changedAt: `${T}b`, sightings: 1, watches: [watchOf(1)] };
    await wait(2200);
    expect(box.querySelector(".r-seen")?.textContent).toContain("TS09XX0001");
    await act(async () => saved());
    await settle();
  }, 10_000);
  it("the list tells of a sighting", async () => {
    await open({}, [{ ...incident(), incidentId: ID, seen: { registration: "TS09XX4587", seenAt: T } }]);
    expect(text()).toContain("TS09XX4587 was seen by a camera");
  });
});

it("units: decided on other advice meanwhile: the place is closed; earlier ones stay open", async () => {
  replies.patrol = [200, advice];
  await units();
  await press(en["patrol.show"]);
  made = [{ ...decided("MAIN", "ACCEPT", "4", "other"), at: "2026-12-24T10:00:09.000Z" }];
  await units();
  expect(text()).toContain("Decided on other advice meanwhile: DEMO 4");
  expect(button("Accept: Main unit, DEMO 1")).toBeUndefined();
  expect(button("Accept: Backup unit, DEMO 2").disabled).toBe(false);
  made = ["1", "2", "3", "4"].map((n) => decided("MAIN", "REJECT", null, `old${n}`));
  await units();
  expect(box.querySelector("details")!.textContent).toContain("Earlier decisions: 1");
  expect(text().split("suggestion DEMO 9 rejected")).toHaveLength(5); // each of the four once
  expect(text()).toContain("Main unit: suggestion DEMO 9 rejected.");
});
it("units: the focus goes to the result, but never away from where someone is typing", async () => {
  replies.patrol = [200, advice];
  await show(<><input id="elsewhere" /><PatrolUnits id="i" online now={page} onRefused={() => undefined} mayDecide /></>);
  await press(en["patrol.show"]);
  button("Accept: Main unit, DEMO 1").focus();
  await press("Accept: Main unit, DEMO 1");
  expect([document.activeElement!.tagName, document.activeElement!.textContent]).toEqual(["P", "Suggestion accepted: DEMO 1. Not sent: send the unit through 112."]);
  button("Reject: Backup unit, DEMO 2").focus();
  await act(async () => { button("Reject: Backup unit, DEMO 2").click(); box.querySelector<HTMLInputElement>("#elsewhere")!.focus(); });
  await settle();
  expect(text()).toContain(en["patrol.done.REJECT"]);
  expect(document.activeElement!.id).toBe("elsewhere");
});
it("watch: after saving the focus is on the list, a failure is shown, and pressing again leads to the form again", async () => {
  replies.vehicles = [200, vehicles()];
  await search();
  await press(en["vehicles.show"]);
  await press("Watch this vehicle: TS09XX4587");
  button(en["vehicles.show"]).focus();
  await press("Watch this vehicle: TS09XX4587");
  expect(document.activeElement!.id).toBe("watch-reason");
  await set(box.querySelector<HTMLTextAreaElement>("#watch-reason")!, "Seen at the scene");
  replies.watches = [409, { error: { code: "TOO_MANY_WATCHES" } }];
  await press(en["watch.start"]);
  expect(text()).toContain(en["error.watches"]);
  replies.watches = [201, {}];
  button(en["watch.start"]).focus();
  await press(en["watch.start"]);
  await settle();
  expect(document.activeElement!.className).toBe("r-result");
});
it("routes and units say at the top when the call has changed, and when the place is not exact", async () => {
  replies = { patrol: [200, { ...advice, inexact: true }], routes: [200, routes] };
  const later = { about: "b", changedAt: "2026-12-24T10:05:00.000Z" };
  await show(<PatrolUnits id="i" online now={later} onRefused={() => undefined} mayDecide={false} />);
  await press(en["patrol.show"]);
  for (const x of [en["leads.changed"], en["patrol.inexact"]]) expect(text()).toContain(x);
  expect(Array.from(box.querySelectorAll(".r-warning")).some((x) => x.textContent!.includes(en["patrol.guess.LOW"]))).toBe(true);
  await show(<LikelyRoutes id="i" online now={later} onRefused={() => undefined} />);
  await press(en["routes.show"]);
  expect(text()).toContain(en["leads.changed"]);
});

it("reads fully in Telugu", async () => {
  setLanguage("te");
  replies = { patrol: [200, { ...advice, source: { ...asked, rejected: 1 }, inexact: true, noWay: 1 }], routes: [200, routes], vehicles: [200, vehicles({ source: { ...asked, rejected: 1 } })] };
  const go = async (e: React.ReactElement, key: string) => { await show(e); await press(i18n.t(key)); return text().replace(/DEMO \d|TS09( \?\?|XX) ?4587|A Road|B Road|OpenStreetMap contributors|\d+[:/.]\d+|[ap]m|AM|PM|\{\{/g, ""); };
  for (const [e, key] of [[<PatrolUnits key="p" id="i" online now={page} onRefused={() => undefined} mayDecide />, "patrol.show"], [<LikelyRoutes key="r" id="i" online now={page} onRefused={() => undefined} />, "routes.show"], [<VehicleSearch key="v" id="i" online incident={incident()} onRefused={() => undefined} onChanged={() => undefined} say={() => undefined} />, "vehicles.show"]] as const)
    expect((await go(e, key)).match(/[A-Za-z]{3,}/g), key).toBeNull();
});
