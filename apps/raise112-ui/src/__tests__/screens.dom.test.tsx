// @vitest-environment happy-dom
// P09: each role's own screen, insight cards, officers on an incident, the overview above the list, and live updates.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Card, Incident, IncidentView, Officer } from "../api";
import App from "../App";
import i18n, { setLanguage } from "../i18n";
import en from "../locales/en";
import te from "../locales/te";
import { screenOf } from "../views/Screen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const T = "2026-12-24T10:00:01.000Z";
const ID = "00000000-0000-4000-8000-000000000002";
const card = (kind: Card["kind"], values: Card["values"], x: Partial<Card> = {}): Card => ({ kind, urgent: false, values, source: "cctns", at: T, open: "nearby", ...x });
const SIMILAR = card("SIMILAR", { n: 3, least: false, km: 2, days: 90, sameMethod: 2, lastDays: 4, lastFrom: "calls112", fits: true });
const ALL: Card[] = [
  card("DANGER", { rule: "LIFE_DANGER", facts: ["weapon_used"] }, { urgent: true, source: "call", open: "patrol" }),
  card("SEEN", { registration: "TS09XX4587", distanceM: 1900, direction: "NE" }, { source: "anpr", open: "vehicles" }),
  card("NO_UNIT", { km: 3 }, { source: "units", open: "patrol" }), card("UNIT", { distanceM: 1200 }, { source: "units", open: "patrol" }),
  card("VEHICLE", { last4: "4587" }, { source: "vehicles", open: "vehicles" }), card("OFFENDERS", { n: 3, km: 3, released: 1 }, { source: "offenders", open: "leads" }), SIMILAR,
  card("CAMERAS", { n: 5, of: 6, least: false, m: 500 }, { source: "cameras", open: "cameras" }),
];
const can = (x: object = {}) => ({ correct: false, note: true, nearby: true, leads: true, cameras: true, routes: true, dispatch: false, vehicles: true, watch: true, assign: ["first_responder", "investigating_officer"] as Officer["role"][], ...x });
const RISK = { band: "RED" as const, calculated: null, safetyRule: "LIFE_DANGER", confidenceBand: "LOW" };
const incident = (x: Partial<IncidentView> = {}): IncidentView => ({
  incidentId: ID, areaPath: "ts", receivedAt: T, updatedAt: T, changedAt: T, isDemo: true, aiState: "DONE", withheld: [], via: ["supervisor"], can: can(), insights: { cards: ALL.slice(4), silent: [], asking: false }, team: [], decisions: [], watches: [], sightings: 0,
  data: { category: "chain_snatching", place: { text: "Demo Market", latitude: 17.44, longitude: 78.45, accuracyM: 40 }, description: "2 helmet", vehicle: "black motorcycle 4587", weapon: "knife", direction: "flyover", safetyWarning: ["weapon_used"], risk: RISK, facts: [], timeline: [] }, ...x,
});

let root: Root;
let box: HTMLElement;
let calls: { what: string; body?: Record<string, unknown> }[];
let view: IncidentView;
let list: Partial<Incident>[];
let replies: Record<string, [number, unknown]>;
let mark: string;
let failing: boolean;
let flaky: boolean; // every connection opens and ends at once
let wait: Promise<void> | null; // holds back the answer to an assignment
let live: ((text: string | null) => void) | "none";
const settle = (ms = 5) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const count = (end: string) => calls.filter((c) => c.what.endsWith(end)).length;
const text = () => box.querySelector("main")!.textContent!;
const button = (name: string) => Array.from(box.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!;
const press = async (name: string) => { await act(async () => button(name).click()); await settle(); };
const parts = () => Array.from(box.querySelectorAll(".r-part")).map((p) => p.id.slice(6));
const patrol = { about: "p", asOf: T, adviceId: "a", state: "OK", inexact: false, accuracyM: 40, source: { status: "ok", rejected: 0, retrievedAt: T }, main: null, backup: null, intercept: null, units: [], total: 0, outOfDate: 0, noWay: 0, farther: 0, routes: { direction: null, confidence: "LOW", because: [] } };

const open = async (v: Partial<IncidentView> | null, streams = false) => {
  if (v) view = incident(v);
  live = "none";
  window.location.hash = v ? `#/incident/${ID}` : "#/";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const what = String(url).split("/v1/")[1];
    calls.push({ what, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (what === "live") {
      if (!streams) return new Response("{}", { status: 503 });
      return new Response(new ReadableStream({ start: (c) => {
        let over = false;
        live = (x) => { if (over) return; if (x === null) { over = true; c.close(); } else c.enqueue(new TextEncoder().encode(x)); };
        init!.signal!.addEventListener("abort", () => { if (!over) { over = true; c.error(new Error("aborted")); } });
        live("event: open\ndata: {}\n\n");
        if (flaky) live(null);
      } }), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    }
    if (failing) throw new Error("down");
    if (what.endsWith("/assignments") && wait) await wait;
    if (what.endsWith("/nearby")) return Response.json({ error: { code: "X" } }, { status: 503 });
    const own = replies[what.split("/").slice(2).join("/")];
    if (own) return Response.json(own[1], { status: own[0] });
    return Response.json(what === "auth/me" ? { userId: "u", roles: ["supervisor"], scope: [] } : what === "changes" ? { mark } : what === "incidents" ? { incidents: list } : what.endsWith("/view") ? view : what.endsWith("/patrol") ? patrol : { aiState: "DONE", changedAt: view.changedAt, sightings: 0 });
  }) as typeof fetch;
  await act(async () => root.render(<App key={Math.random()} />));
  await settle(20);
};
beforeEach(() => {
  [calls, list, replies, mark, failing, flaky, wait] = [[], [], {}, "m", false, false, null];
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  setLanguage("en");
});

describe("each role has its own screen", () => {
  it("the role that opens the incident decides", () => {
    expect([["dispatcher"], ["call_taker"], ["investigating_officer"], ["supervisor"], ["command_centre"], ["first_responder"], ["call_taker", "first_responder"], ["supervisor", "dispatcher"], undefined].map(screenOf))
      .toEqual(["dispatcher", "call_taker", "workspace", "workspace", "workspace", "responder", "call_taker", "dispatcher", "call_taker"]);
  });
  it("dispatcher: what, how serious, cards and units come first, and units are asked for at once", async () => {
    await open({ via: ["dispatcher"], can: can({ dispatch: true, leads: false }), about: { leads: "", cameras: "", patrol: "p" } });
    expect(parts()).toEqual(["head", "cards", "patrol", "team", "routes", "vehicles", "cameras", "call", "nearby"]);
    expect(count("/patrol")).toBe(1);
    expect(document.activeElement!.closest(".r-part")).toBeNull(); // nobody pressed anything, so the focus stays
    view = { ...view, changedAt: `${T}2` };
    await settle(3400);
    expect(count("/patrol")).toBe(1); // every look is recorded: only once
    const online = vi.spyOn(navigator, "onLine", "get");
    for (const on of [false, true]) { online.mockReturnValue(on); await act(async () => void window.dispatchEvent(new Event(on ? "online" : "offline"))); await settle(); }
    online.mockRestore();
    expect(count("/patrol")).toBe(1); // nor after a break in the network
    await open({ via: ["dispatcher"], can: can({ dispatch: true }), decisions: [{ adviceId: "x", slot: "MAIN", action: "ACCEPT", at: T, unitId: "1", callSign: "DEMO 1", suggested: "DEMO 1" }] });
    expect(count("/patrol")).toBe(1); // a unit has been chosen
    expect(text()).toContain("Chosen: DEMO 1");
  }, 10_000);
  it("call taker: what was understood comes before the score, and no cards", async () => {
    await open({ via: ["call_taker"], can: { correct: true, note: true, assign: [] }, insights: undefined, team: undefined, decisions: undefined });
    expect(parts()).toEqual(["head", "call"]);
    const at = (x: string) => box.querySelector("#panel-call")!.textContent!.indexOf(x);
    expect(at(en["understanding.title"])).toBeGreaterThan(0);
    expect(at(en["understanding.title"])).toBeLessThan(at("Red"));
    expect(text()).not.toContain(en["head.no_unit"]);
    expect(button(en["team.choose"])).toBeUndefined();
  });
  it("first responder: the way there and the dangers, and nothing else", async () => {
    await open({ via: ["first_responder"], can: { correct: false, note: true, assign: [] }, insights: undefined, team: undefined, decisions: undefined, watches: undefined, data: { ...incident().data, facts: undefined, timeline: undefined, meet: { callSign: "DEMO 3", roads: ["A Road", "B Road"], soonest: T, at: T, changed: true } } });
    expect(parts()).toEqual(["responder"]);
    for (const x of ["Demo Market (within 40 m)", "17.44000, 78.45000", "Weapon used", "Knife", "flyover", "DEMO 3 to wait at A Road × B Road", "This is not an order", en["responder.meet_changed"], en["note.label"]]) expect(text().toLowerCase()).toContain(x.toLowerCase());
    expect(text()).not.toContain(en["timeline.title"]);
  });
  it("an officer who is also a call taker still sees where a unit is to wait", async () => {
    await open({ via: ["call_taker", "first_responder"], data: { ...incident().data, meet: { callSign: "DEMO 3", roads: ["A Road"], soonest: T, at: T, changed: false } } });
    expect(box.querySelector("#panel-head")!.textContent).toContain("DEMO 3 to wait at A Road");
  });
  it("the units are asked for when the place is known, not before", async () => {
    const known = incident().data;
    await open({ via: ["dispatcher"], can: can({ dispatch: true }), data: { ...known, place: undefined } });
    expect(count("/patrol")).toBe(0);
    view = { ...view, changedAt: `${T}2`, data: known };
    await press("Refresh");
    expect(count("/patrol")).toBe(1);
    // known only to within 3 km the server names no unit: the one question is kept for the exact place
    calls = [];
    await open({ via: ["dispatcher"], can: can({ dispatch: true }), data: { ...known, place: { ...known.place!, accuracyM: 3000 } } });
    expect(count("/patrol")).toBe(0);
    view = { ...view, changedAt: `${T}3`, data: known };
    await press("Refresh");
    expect(count("/patrol")).toBe(1);
  });
  it("a unit that went to another incident is no longer shown as coming, nor an older choice", async () => {
    const d = (unitId: string, x: object = {}) => ({ adviceId: unitId, slot: "MAIN" as const, action: "ACCEPT" as const, at: T, unitId, callSign: `DEMO ${unitId}`, suggested: `DEMO ${unitId}`, ...x });
    await open({ via: ["dispatcher"], can: can({ dispatch: true }), decisions: [d("2", { movedOn: true }), d("1")], data: { ...incident().data, timeline: [{ at: T, kind: "PATROL", role: "dispatcher", body: { slot: "MAIN", action: "MOVED", unit: "DEMO 2" } }] } });
    expect(box.querySelector("#panel-head")!.textContent).toContain(en["head.no_unit"]);
    expect(count("/patrol")).toBe(1);
    expect(box.querySelector("#panel-patrol")!.textContent).toContain(en["patrol.moved_on"]);
    expect(text()).toContain("DEMO 2 is no longer coming");
  });
  it("investigating officer and supervisor: tabs, and what was typed in one stays when another is opened", async () => {
    await open({});
    const tabs = () => Array.from(box.querySelectorAll<HTMLElement>("[role=tab]"));
    expect(tabs().map((x) => x.textContent)).toEqual(["Call", "Similar crimes", "Suspect leads", "Cameras", "Vehicles", "Units and routes"]);
    const showing = () => Array.from(box.querySelectorAll<HTMLElement>("[role=tabpanel]")).filter((p) => !p.hidden).map((p) => p.id);
    expect([showing(), count("/patrol")]).toEqual([["tabpanel-call"], 0]);
    await press("Suspect leads");
    const typed = box.querySelector<HTMLTextAreaElement>("#purpose")!;
    typed.value = "kept";
    await act(async () => void tabs()[2].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect([showing(), document.activeElement!.id, tabs().map((x) => x.tabIndex)]).toEqual([["tabpanel-cameras"], "tab-cameras", [-1, -1, -1, 0, -1, -1]]);
    await act(async () => void tabs()[3].dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
    await act(async () => void tabs()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    expect(showing()).toEqual(["tabpanel-patrol"]);
    const back = new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true, cancelable: true });
    await act(async () => void tabs()[5].dispatchEvent(back)); // the browser's way back
    expect([showing(), back.defaultPrevented]).toEqual([["tabpanel-patrol"], false]);
    expect(box.querySelector("#purpose")).toBe(typed);
    await open({ via: ["command_centre"], can: can({ leads: false }) });
    expect(tabs().map((x) => x.textContent)).not.toContain("Suspect leads");
  });
});

describe("insight cards", () => {
  it("each says what, why, the source and the time; urgent is written out; the button leads to the panel", async () => {
    await open({ insights: { cards: ALL, silent: ["units"], asking: false } });
    const items = Array.from(box.querySelectorAll("#panel-cards li")).map((x) => x.textContent!);
    [["Urgent", "Danger to life", "Weapon used", "Source: the call"], ["TS09XX4587 was seen", "1.9 km to the north-east"], ["No free unit within 3 km"], ["nearest free unit is 1.2 km away", "straight line"], ["ending in 4587", "may be another vehicle"],
      ["within 3 km with something in common: at least 3", "Released in the last 30 days: at least 1", en["leads.disclaimer"]], ["Similar crimes within 2 km in 90 days: 3", "Days since the last one: 4. (112 calls)", "same method: 2", "fits a pattern", "FIRs in CCTNS"], ["Working cameras within 500 m: 5 of 6"]]
      .forEach((want, i) => want.forEach((x) => expect(items[i]).toContain(x)));
    expect(items.filter((x) => x.includes("Urgent"))).toHaveLength(1);
    expect(text()).toContain("not covered here: patrol units");
    await act(async () => Array.from(box.querySelectorAll<HTMLButtonElement>("#panel-cards li button")).at(-1)!.click());
    expect([box.querySelector<HTMLElement>("#tabpanel-cameras")!.hidden, document.activeElement!.textContent]).toEqual([false, en["cameras.title"]]);
  });
  it("what is not known is not said, and an empty answer is not the same as none yet", async () => {
    await open({ insights: { cards: [card("SIMILAR", { ...SIMILAR.values, least: true, lastDays: null, sameMethod: 0, fits: false }), card("SEEN", { registration: "X", distanceM: null, direction: null })], silent: [], asking: false } });
    const out = box.querySelector("#panel-cards")!.textContent!;
    expect(out).toContain("at least 3");
    expect(out).toContain(en["card.no_place"]);
    for (const x of ["Days since", "same method", "pattern", "less than a day"]) expect(out).not.toContain(x);
    await open({ insights: { cards: [SIMILAR], silent: ["units"], asking: true } });
    expect(box.querySelector("#panel-cards")!.textContent).toContain(en["card.asking"]);
    expect(box.querySelector("#panel-cards")!.textContent).toContain("not covered here: patrol units");
    await open({ insights: { cards: [card("UNIT", { distanceM: 1200, accuracyM: 400 })], silent: [], unweighed: ["cameras"], asking: false } });
    expect(box.querySelector("#panel-cards")!.textContent).toContain("only to within 400 m");
    expect(box.querySelector("#panel-cards")!.textContent).toMatch(/Not used, because .*: cameras/i);
    await open({ insights: { cards: [card("UNIT", { distanceM: 1200, inexact: true })], silent: [], unitsUnsure: true, asking: false } });
    expect(box.querySelector("#panel-cards")!.textContent).toContain(en["card.inexact"]);
    expect(box.querySelector("#panel-cards")!.textContent).toContain(en["card.units_unsure"]);
    await open({ insights: { cards: [], silent: [], asking: true } });
    expect(box.querySelector("#panel-cards")!.textContent).not.toContain(en["card.none"]);
    await open({ insights: { cards: [], silent: [], asking: false } });
    expect(box.querySelector("#panel-cards")!.textContent).toContain(en["card.none"]);
  });
});

describe("officers on an incident", () => {
  const officer = (n: string, role: Officer["role"] = "first_responder"): Officer => ({ userId: n, username: `Name ${n}`, role, seenAt: T });
  const pick = (v: string) => act(async () => { const s = box.querySelector<HTMLSelectElement>("#officer")!; s.value = v; s.dispatchEvent(new Event("change", { bubbles: true })); });
  it("assigns and removes, says so, and leaves out who is there already", async () => {
    await open({ team: [{ userId: "1", username: "Name 1", role: "first_responder", at: T }] });
    replies = { officers: [200, { officers: [officer("1"), officer("2"), officer("3", "investigating_officer")] }], assignments: [200, { ok: true }] };
    await press(en["team.choose"]);
    expect(Array.from(box.querySelectorAll<HTMLOptionElement>("#officer option")).map((o) => o.value)).toEqual(["", "first_responder 2", "investigating_officer 3"]);
    expect(document.activeElement!.id).toBe("officer");
    expect(button(en["team.add"]).disabled).toBe(true);
    await pick("investigating_officer 3");
    const views = count("/view");
    await press(en["team.add"]);
    expect(calls.find((c) => c.what.endsWith("/assignments"))!.body).toEqual({ userId: "3", role: "investigating_officer", on: true });
    expect(text()).toContain("Name 3 assigned as: Investigating officer.");
    expect(count("/view")).toBe(views + 1);
    await press("Remove: Name 1");
    expect(calls.filter((c) => c.what.endsWith("/assignments")).at(-1)!.body).toEqual({ userId: "1", role: "first_responder", on: false });
  });
  it("a refusal is shown and the list is read again; a dispatcher cannot remove an investigating officer", async () => {
    await open({ can: can({ assign: ["first_responder"] }), team: [{ userId: "1", username: null, role: "first_responder", at: T }, { userId: "3", username: "Name 3", role: "investigating_officer", at: T }] });
    expect(button("Remove: Name 3")).toBeUndefined();
    replies = { assignments: [409, { error: { code: "NOT_ASSIGNED" } }], officers: [200, { officers: [] }] };
    const views = count("/view");
    await press(`Remove: ${en["team.unnamed"]}`);
    expect(text()).toContain(en["error.assigned"]);
    expect(count("/view")).toBe(views + 1);
    expect(document.activeElement!.textContent).toBe(en["error.assigned"]);
    await press(en["team.choose"]);
    expect(box.querySelector(".r-result")!.textContent).toBe(en["team.nobody"]);
  });
  it("an answer that comes while the officer is typing does not take the focus; a lost one is not called a failure", async () => {
    await open({ team: [{ userId: "1", username: "Name 1", role: "first_responder", at: T }] });
    let go = () => undefined as void;
    wait = new Promise((r) => { go = () => r(); });
    replies = { assignments: [504, {}] };
    await press("Remove: Name 1");
    const field = box.querySelector<HTMLTextAreaElement>("#note")!;
    field.focus();
    await act(async () => { go(); await Promise.resolve(); });
    await settle(20);
    expect(document.activeElement).toBe(field);
    expect(text()).toContain(en["error.maybe_saved"]);
  });
  it("when somebody else assigns the last officer first, others can still be asked for; a list that did not load saved nothing", async () => {
    await open({});
    replies = { officers: [504, {}] };
    await press(en["team.choose"]);
    expect(text()).toContain(en["error.server"]);
    expect(text()).not.toContain(en["error.maybe_saved"]);
    replies = { officers: [200, { officers: [officer("2")] }], assignments: [409, { error: { code: "ASSIGNED" } }] };
    await press(en["team.choose"]);
    await pick("first_responder 2");
    view = { ...view, team: [{ userId: "2", username: "Name 2", role: "first_responder", at: T }] };
    await press(en["team.add"]);
    expect(box.querySelector("#officer")).toBeNull();
    await press(en["team.choose"]);
    expect(text()).toContain(en["team.nobody"]);
  });
  it("the timeline tells it", async () => {
    await open({ data: { ...incident().data, timeline: [{ at: T, kind: "ASSIGN", role: "dispatcher", body: { action: "ADD", role: "first_responder", officer: "Name 2" } }] } });
    expect(text()).toContain("Name 2 assigned as: First responder.");
  });
});

it("the list: counts of each colour, and the urgent ones without a unit; a call taker gets neither", async () => {
  const row = (id: string, band: "RED" | "ORANGE" | "GREEN", unit?: Incident["unit"]) => ({ incidentId: id, receivedAt: T, changedAt: T, isDemo: true, data: { category: "robbery", place: { text: `Place ${id}` }, risk: { ...RISK, band } }, unit });
  list = [row("a", "RED", null), row("b", "ORANGE", { callSign: "DEMO 7", at: T }), row("c", "GREEN", null)];
  await open(null);
  const places = () => Array.from(box.querySelectorAll(".r-row")).map((x) => /Place (\w)/.exec(x.textContent!)![1]).join("");
  expect(Array.from(box.querySelectorAll(".r-bands li")).map((x) => x.textContent)).toEqual(["Red 1", "Orange 1", "Yellow 0", "Green 1"]);
  expect(text()).toContain("Chosen: DEMO 7");
  await press("Red and Orange (2)");
  expect([places(), button("Red and Orange (2)").getAttribute("aria-pressed")]).toEqual(["ab", "true"]);
  await press("Of these, no unit chosen (1)");
  expect(places()).toBe("a");
  expect(text()).not.toContain("There may be more");
  // an urgent incident must not stay hidden behind the filter when the officer goes to it
  list = [...list, row("d", "GREEN", { callSign: "DEMO 8", at: T })];
  mark = "m2";
  await settle(3400);
  list = list.map((i) => (i.incidentId === "d" ? { ...i, data: { ...i.data!, risk: { ...RISK, band: "RED" as const } } } : i));
  mark = "m3";
  await settle(3400);
  expect(places()).toBe("a");
  await press("Refresh"); // the officer has not seen what the filter hides
  expect(box.querySelector(".r-news")!.textContent).toContain("Place d");
  await act(async () => box.querySelector<HTMLElement>(".r-news a")!.click());
  expect(places()).toBe("abcd");
  await press("Refresh");
  expect(box.querySelector(".r-news")).toBeNull();
  list = [...list, ...Array.from({ length: 46 }, (_, i) => ({ ...row(`z${i}`, "GREEN", null), data: { category: "robbery", place: { text: "Place z" } } }))];
  await open(null);
  expect(text()).toContain("only the 50 incidents");
  expect(text()).toContain("Without a colour yet: 46");
  list = list.slice(0, 3).map(({ unit: _u, ...i }) => i);
  await open(null);
  expect([places(), box.querySelector(".r-bands")]).toEqual(["abc", null]);
}, 15_000);

describe("live updates", () => {
  const say = (ids: string[]) => act(async () => { (live as (x: string) => void)(`data: ${JSON.stringify({ incidents: ids })}\n\n`); await new Promise((r) => setTimeout(r, 30)); });
  it("a message makes the page look at once; one about another incident does not; between messages it asks rarely", async () => {
    await open({}, true);
    await settle(1500);
    const [states, changes] = [count("/state"), count("changes")];
    await say(["other"]);
    expect(count("/state")).toBe(states);
    await say([ID]);
    expect(count("/state")).toBe(states + 1);
    await settle(4000);
    expect(count("/state")).toBe(states + 1); // without messages this would have been two more
    expect(count("changes")).toBeLessThanOrEqual(changes + 1);
  }, 10_000);
  it("a change held back because the page has just been opened comes right after, not with the next message", async () => {
    await open({}, true);
    view = incident({ changedAt: `${T}2`, data: { ...incident().data, direction: "new way" } });
    await settle(1100);
    await say([ID]);
    expect(count("/view")).toBe(1);
    await settle(5500);
    expect(count("/view")).toBe(2);
    expect(text()).toContain("new way");
  }, 12_000);
  it("messages cut in the middle are put together", async () => {
    await open({}, true);
    await settle(1500);
    const states = count("/state");
    const m = `data: ${JSON.stringify({ incidents: [ID] })}\n\n`;
    await act(async () => { (live as (x: string) => void)(m.slice(0, 20)); await new Promise((r) => setTimeout(r, 20)); (live as (x: string) => void)(m.slice(20)); await new Promise((r) => setTimeout(r, 30)); });
    expect(count("/state")).toBe(states + 1);
  });
  it("when the connection ends the page asks for itself again, and connects again", async () => {
    await open({}, true);
    await settle(1100);
    const [states, lives] = [count("/state"), count("live")];
    await act(async () => { (live as (x: null) => void)(null); await new Promise((r) => setTimeout(r, 1500)); });
    expect(count("/state")).toBeGreaterThan(states);
    expect(count("live")).toBe(lives + 1);
    expect(text()).not.toContain(en["app.lost"]); // the page is right, however it learns of changes
  }, 10_000);
  it("when the connection ends and none can be had, it asks often again from that moment", async () => {
    await open({}, true);
    await settle(1500);
    const real = globalThis.fetch;
    globalThis.fetch = (async (u: string, i?: RequestInit) => (String(u).endsWith("/live") ? new Response("{}", { status: 503 }) : real(u, i))) as typeof fetch;
    const states = count("/state");
    await act(async () => { (live as (x: null) => void)(null); await new Promise((r) => setTimeout(r, 400)); });
    expect(count("/state")).toBe(states + 1);
    await settle(3400);
    expect(count("/state")).toBe(states + 2);
  }, 10_000);
  it("a connection that opens and ends at once is tried less and less often", async () => {
    flaky = true;
    await open({}, true);
    await settle(9000);
    expect(count("live")).toBeLessThan(8); // with a steady half second it would be about 18
    expect(count("live")).toBeGreaterThan(2);
  }, 12_000);
  it("a page that is offline or whose incident is gone does not look again when the connection ends", async () => {
    await open({}, true);
    await settle(1500);
    replies = { state: [404, { error: { code: "INCIDENT_NOT_FOUND" } }] };
    await act(async () => { (live as (x: string) => void)(`data: ${JSON.stringify({ incidents: [ID] })}\n\n`); await new Promise((r) => setTimeout(r, 1200)); });
    expect(parts()).toEqual([]);
    replies = {};
    const [states, views] = [count("/state"), count("/view")];
    await act(async () => { (live as (x: null) => void)(null); await new Promise((r) => setTimeout(r, 600)); });
    expect([count("/state"), count("/view"), parts()]).toEqual([states, views, []]);
  });
  it("when a change is known but cannot be read, the page says that it may be out of date", async () => {
    await open({});
    view = { ...view, changedAt: `${T}2` };
    replies = { view: [503, { error: { code: "X" } }] };
    await settle(15_500);
    expect(text()).toContain("Live updates have stopped");
  }, 20_000);
  it("a connection that has gone silent is given up", async () => {
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms?: number) => real(f, ms === 12_000 ? 300 : ms)) as typeof setTimeout);
    try {
      await open({}, true);
      await settle(1500);
      expect(count("live")).toBeGreaterThan(1);
    } finally {
      spy.mockRestore();
    }
  });
  it("no server at all: a warning with the time when the page was last right, gone when answers come", async () => {
    await open({});
    failing = true;
    await settle(7500);
    expect(text()).toContain("Live updates have stopped");
    expect(text()).toMatch(/Last known to be right: .*\d/);
    failing = false;
    await settle(3500);
    expect(text()).not.toContain("Live updates have stopped");
  }, 15_000);
});

it("every text exists in both languages, and the new screens read fully in Telugu", async () => {
  expect(Object.keys(te).sort()).toEqual(Object.keys(en).sort());
  const slots = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort().join();
  for (const k of Object.keys(en) as (keyof typeof en)[]) expect([k, slots(te[k])]).toEqual([k, slots(en[k])]);
  setLanguage("te");
  const left = () => box.querySelector("main")!.innerHTML.replace(/<[^>]+>/g, " ").replace(/Demo Market|TS09XX4587|Name \d|DEMO \d|A Road|flyover|RAISE|CCTNS|helmet/g, "").match(/[A-Za-z]{3,}/g);
  await open({ insights: { cards: ALL, silent: ["units"], asking: false }, team: [{ userId: "1", username: "Name 1", role: "first_responder", at: T }] });
  expect(left()).toBeNull();
  await open({ via: ["first_responder"], can: { correct: false, note: true }, data: { ...incident().data, meet: { callSign: "DEMO 3", roads: ["A Road"], soonest: T, at: T, changed: true } } });
  expect(left()).toBeNull();
  expect(i18n.language).toBe("te");
});

it("the investigation is read only when the officer opens it: its tab, or a button on a screen without tabs", async () => {
  const found = { pack: null, making: false, tasks: [], evidence: [], closed: null, userId: "u", asOf: T };
  replies = { investigation: [200, found] };
  await open({ can: can({ investigate: true }) });
  expect(count("/investigation")).toBe(0);
  await press("Investigation");
  expect([count("/investigation"), text().includes(en["pack.none"])]).toEqual([1, true]);
  await open({ can: can({ investigate: true, dispatch: true }), via: ["dispatcher", "supervisor"] });
  expect(count("/investigation")).toBe(1);
  await press(en["investigation.open"]);
  expect(count("/investigation")).toBe(2);
});
