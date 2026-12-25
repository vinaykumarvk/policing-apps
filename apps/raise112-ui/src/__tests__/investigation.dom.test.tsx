// @vitest-environment happy-dom
// P10: the investigation tab: pack, tasks, evidence, and the seven questions at the end.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QUESTIONS, type IncidentView, type Investigation as Found, type Pack, type Task } from "../api";
import { setLanguage } from "../i18n";
import en from "../locales/en";
import te from "../locales/te";
import { Notes } from "../Understanding";
import { Investigation } from "../views/Investigation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const T = "2026-12-24T10:00:01.000Z";
const LATER = "2099-01-01T00:00:00.000Z";
const at = { latitude: 17.44, longitude: 78.45 };
const pack = (x: Partial<Pack> = {}): Pack => ({
  asOf: T, timeline: [],
  summary: { category: "chain_snatching", receivedAt: T, place: { text: "Demo Market", ...at, accuracyM: 40 }, facts: [{ name: "weapon_used", value: "yes", status: "CONFIRMED" }, { name: "vehicle_type", value: "motorcycle", status: "STATED" }], methods: ["two on a motorcycle"], risk: { score: 80, band: "RED", inUse: "RED", confidenceBand: "LOW" } },
  similar: { items: [{ kind: "fir", id: "F1", firNo: "1/2026", category: "chain_snatching", at: T, timeOf: "event", distanceM: 500, mo: [] }], itemsTotal: 1 },
  leads: { total: 4, released: 1 },
  cameras: { listed: [{ id: "C1", name: "Cam 1", distanceM: 50, where: "100", working: true, points: 80, reasons: [], owner: null, checkedAt: T }], total: 5, footage: { from: T, to: T } },
  routes: { routes: [{ rank: "FIRST", towards: "N", distanceM: 5000, minutes: 9, roads: [], stops: [], line: [at, { latitude: 17.48, longitude: 78.45 }] }], confidence: "LOW", because: [], map: null },
  vehicles: null, watches: [], missing: [{ part: "vehicles", source: "vehicles", why: "SILENT" }, { part: "similar", source: "cctns", why: "PARTLY" }], ...x,
} as Pack);
const task = (kind: Task["kind"], x: Partial<Task> = {}): Task => ({ taskId: `t-${kind}`, kind, detail: kind === "CAMERA" ? { name: "Cam 1", from: T, to: T } : {}, priority: "HIGH", dueAt: LATER, state: "SUGGESTED", owner: null, notes: [], ...x });
const answers = Object.fromEntries(QUESTIONS.map((q) => [q, "YES"])) as NonNullable<Found["closed"]>["answers"];
const incident = (x: Partial<IncidentView> = {}) => ({ incidentId: "i", changedAt: T, team: [{ userId: "io", username: "Name io", role: "investigating_officer", at: T }, { userId: "r", username: "Name r", role: "first_responder", at: T }], data: {}, withheld: [], ...x }) as unknown as IncidentView;

let root: Root;
let box: HTMLElement;
let calls: { what: string; body: Record<string, unknown> }[];
let found: Found;
let replies: Record<string, [number, object]>;
let changed: number;
let refused: number[];
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const show = async (x: { active?: boolean; online?: boolean; incident?: IncidentView } = {}) => {
  await act(async () => root.render(<Investigation id="i" incident={x.incident ?? incident()} online={x.online ?? true} active={x.active ?? true} onRefused={(s) => void refused.push(s)} onChanged={() => void changed++} />));
  await settle();
};
const text = () => box.textContent!;
const button = (name: string) => Array.from(box.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!;
const press = async (name: string) => { await act(async () => button(name).click()); await settle(); };
const set = (q: string, v: string) => act(async () => {
  const el = box.querySelector<HTMLSelectElement | HTMLTextAreaElement>(q)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
  el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
});
const looks = () => calls.filter((c) => c.what === "investigation").length;
const last = () => calls.filter((c) => c.what !== "investigation").at(-1);
beforeEach(() => {
  [calls, replies, changed, refused] = [[], {}, 0, []];
  found = { pack: { packId: "p", auto: true, madeAt: T, content: pack() }, making: false, tasks: [task("CAMERA"), task("ANPR", { state: "ACCEPTED", owner: { userId: "io", username: "Name io" }, dueAt: "2020-01-01T00:00:00.000Z", notes: [{ at: T, role: "supervisor", text: "Asked" }] })], evidence: [], closed: null, userId: "me" };
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const what = String(url).split("/incidents/i/")[1];
    calls.push({ what, body: JSON.parse(String(init.body)) });
    const [status, body] = replies[what] ?? [200, what === "investigation" ? found : { ok: true }];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  box = document.body.appendChild(document.createElement("main"));
  root = createRoot(box);
});
afterEach(async () => { await act(async () => root.unmount()); box.remove(); setLanguage("en"); });

it("nothing is read before the tab is open; after that once for each change", async () => {
  await show({ active: false });
  expect(looks()).toBe(0);
  await show();
  await show();
  expect(looks()).toBe(1);
  await show({ incident: incident({ changedAt: LATER }) });
  expect(looks()).toBe(2);
});
it("the pack says what is missing and that it names nobody; the sketch asks no map company", async () => {
  await show();
  for (const x of ["Made by itself at", "Vehicles: no answer from vehicle records", "Similar crimes: some of CCTNS could not be read", "Chain snatching, Red (80 of 100)", "Weapon used (Confirmed)", "Similar crimes: 1", "1/2026", "People who match: 4", en["pack.no_names"], en["leads.disclaimer"], "Cam 1"]) expect(text()).toContain(x);
  expect(box.querySelectorAll("svg polyline")).toHaveLength(1);
  expect(box.querySelectorAll("img, iframe, image")).toHaveLength(0);
});
it("no pack yet, one being made, and asking for one", async () => {
  found = { ...found, pack: null, tasks: [] };
  await show();
  expect(text()).toContain(en["pack.none"]);
  found = { ...found, making: true };
  await press(en["pack.make"]);
  expect(last()).toEqual({ what: "pack", body: {} });
  expect([text().includes(en["pack.making"]), button(en["pack.make"]).disabled]).toEqual([true, true]);
});
it("accepting names the officer responsible: oneself, or an investigating officer on the incident", async () => {
  await show();
  const name = "Accept: Get the recording of Cam 1";
  expect(Array.from(box.querySelectorAll("#owner-t-CAMERA option")).map((o) => o.textContent)).toEqual(["Me", "Name io"]);
  await press(name);
  expect(last()).toEqual({ what: "tasks/t-CAMERA", body: { action: "ACCEPT", seen: "SUGGESTED", ownerId: "me" } });
  await set("#owner-t-CAMERA", "io");
  await press(name);
  expect(last()!.body.ownerId).toBe("io");
  expect(changed).toBe(2);
});
it("a running task: who, overdue, notes; done, a note, and a refusal that is shown while the note stays typed", async () => {
  await show();
  for (const x of ["Responsible: Name io", en["task.late"], "Asked"]) expect(text()).toContain(x);
  expect(button("Mark as done: Get the recording of Cam 1")).toBeUndefined(); // nobody has accepted it
  await press(`Mark as done: ${en["task.ANPR"]}`);
  expect(last()!.body).toEqual({ action: "DONE", seen: "ACCEPTED" });
  await set("#note-t-ANPR", " Called again ");
  replies["tasks/t-ANPR"] = [409, { error: { code: "TASK_CHANGED" } }];
  const save = async () => { await act(async () => box.querySelector<HTMLElement>("#note-t-ANPR")!.closest("form")!.querySelector("button")!.click()); await settle(); };
  await save();
  expect(last()!.body).toEqual({ action: "NOTE", seen: "ACCEPTED", note: "Called again" });
  expect([text().includes(en["error.assigned"]), box.querySelector<HTMLTextAreaElement>("#note-t-ANPR")!.value]).toEqual([true, " Called again "]);
  replies = {};
  await save();
  expect(box.querySelector<HTMLTextAreaElement>("#note-t-ANPR")!.value).toBe("");
});
it("evidence: too big is refused here, the rest is sent as it is", async () => {
  await show();
  const pick = (f: File) => Object.defineProperty(box.querySelector("#evidence-file")!, "files", { configurable: true, value: [f] });
  const send = async () => { await act(async () => box.querySelector("#evidence-file")!.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))); await settle(); await settle(); };
  const big = new File(["x"], "big.mp4");
  Object.defineProperty(big, "size", { value: 8 * 1024 * 1024 });
  pick(big);
  await send();
  expect([text().includes(en["error.file_big"]), last()]).toEqual([true, undefined]);
  pick(new File(["made up"], "scene.png", { type: "image/png" }));
  await set("#evidence-task", "t-ANPR");
  await send();
  expect(last()).toEqual({ what: "evidence", body: { name: "scene.png", base64: btoa("made up"), taskId: "t-ANPR" } });
  expect(text()).toContain(en["evidence.added"]);
});
it("closing needs all seven answers; a closed incident shows them and can no longer be changed", async () => {
  await show();
  expect(box.querySelectorAll("[id^='q-']")).toHaveLength(7);
  expect(button(en["close.do"]).disabled).toBe(true);
  for (const q of QUESTIONS.filter((x) => x !== "drone")) await set(`#q-${q}`, q === "score" ? "NO" : "YES");
  expect(button(en["close.do"]).disabled).toBe(false);
  found = { ...found, closed: { at: T, role: "supervisor", answers: { ...answers, score: "NO" }, note: "Too high" } };
  await press(en["close.do"]);
  expect(last()).toEqual({ what: "close", body: { answers: { ...answers, score: "NO", drone: "NOT_USED" } } });
  for (const x of ["by: Supervisor", "Was the risk score right? No", "Too high"]) expect(text()).toContain(x);
  expect([button(en["pack.again"]), box.querySelector("#evidence-file"), box.querySelector("[id^='q-']")]).toEqual([undefined, null, null]);
  expect(button("Accept: Get the recording of Cam 1").disabled).toBe(true);
});
it("offline nothing can be sent; when the incident is no longer the officer's, the page is told", async () => {
  await show();
  await show({ online: false });
  expect(button("Accept: Get the recording of Cam 1").disabled).toBe(true);
  replies.investigation = [404, { error: { code: "INCIDENT_NOT_FOUND" } }];
  await show({ incident: incident({ changedAt: LATER }) });
  expect(refused).toEqual([404]);
});
it("the timeline tells all of it, also a kind it does not know", async () => {
  const line = (kind: string, body: object = {}) => ({ at: T, kind, role: "supervisor", body });
  const lines = [line("PACK", { tasks: 3, missing: [] }), ...["ACCEPT", "REJECT", "DONE", "REOPEN", "NOTE"].map((action) => line("TASK", { action, kind: "ANPR", note: action === "NOTE" ? "Hello" : undefined })), line("EVIDENCE"), line("CLOSED"), line("LATER_KIND")];
  for (const l of ["en", "te"] as const) {
    setLanguage(l);
    await act(async () => root.render(<Notes incident={incident({ data: { timeline: lines } } as Partial<IncidentView>)} busy={false} onChange={async () => true} />));
    const words = l === "en" ? en : te;
    for (const x of [words["timeline.CLOSED"], words["timeline.other"], "Hello"]) expect(text()).toContain(x);
    expect(text()).not.toMatch(/timeline\.|task\./);
  }
});
