// @vitest-environment happy-dom
// What the leads and camera panels do over time: when they ask, what stays on screen and what goes.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Leads } from "../api";
import "../i18n";
import { CameraLeads, SuspectLeads, type Now } from "../Leads";
import en from "../locales/en";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const person = (name: string): Leads => ({
  state: "OK", about: "a", askedM: 10_000, basis: { category: "robbery", method: null, vehicle: null, weapon: "knife" }, source: { status: "ok", rejected: 0, retrievedAt: "2026-12-24T10:00:00Z" }, total: 1, inCustody: 0,
  leads: [{ personRef: `P-${name}`, name, points: 40, reasons: [], differs: [], context: { custody: "free", releasedOn: null, daysSinceRelease: null, warrants: 0 }, recordTime: "2026-12-24T10:00:00Z", confidence: 1 }],
});
let sent: { url: string; body: unknown; answer: (status: number, body: unknown) => Promise<void> }[];
let root: Root;
let box: HTMLElement;
let refused: number;
const page: Now = { about: "a", changedAt: "1" };
const show = (now: Now = page, online = true) => act(async () => root.render(<SuspectLeads id="i" online={online} now={now} onRefused={() => refused++} />));
const button = () => box.querySelector("button")!;
const reason = () => box.querySelector("textarea")!;
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reason(), text);
  reason().dispatchEvent(new Event("input", { bubbles: true }));
});
const click = () => act(async () => { button().focus(); button().click(); });

beforeEach(() => {
  sent = [];
  refused = 0;
  globalThis.fetch = ((url: string, init: RequestInit) => new Promise((ok) => {
    sent.push({ url, body: JSON.parse(String(init.body)), answer: (status, body) => act(async () => { ok(new Response(JSON.stringify(body), { status })); await new Promise((r) => setTimeout(r, 0)); }) });
  })) as typeof fetch;
  box = document.body.appendChild(document.createElement("main"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

it("asks nothing by itself, and only with a real reason, typed anew for every look", async () => {
  await show();
  for (const x of ["", "abcd", "\u200b\u200b\u200b\u200b\u200b"]) {
    await type(x);
    expect(button().disabled, JSON.stringify(x)).toBe(true);
  }
  await type("  Case D-1 ");
  await click();
  await click();
  expect(sent.map((s) => s.body)).toEqual([{ purpose: "Case D-1" }]);
  await sent[0].answer(200, person("Demo A"));
  expect(box.textContent).toContain("Demo A");
  expect([reason().value, button().disabled]).toEqual(["", true]);
});

it("takes old names away as soon as a new search starts, and after a failure; the reason then stays", async () => {
  await show();
  await type("Case D-1");
  await click();
  await sent[0].answer(200, person("Demo A"));
  await type("Case D-2");
  await click();
  expect(box.textContent).not.toContain("Demo A");
  await sent[1].answer(500, {});
  expect(box.textContent).toContain(en["error.server"]);
  expect([box.textContent!.includes("Demo A"), reason().value, refused]).toEqual([false, "Case D-2", 0]);
});

it("a refusal says so and makes the page look again at what this officer may do", async () => {
  await show();
  await type("Case D-1");
  await click();
  await sent[0].answer(403, { error: { code: "FORBIDDEN" } });
  expect(box.textContent).toContain(en["error.forbidden"]);
  expect(refused).toBe(1);
});

it("says that the call has changed only when a page loaded later rests on something else", async () => {
  await show({ about: "older", changedAt: "0" });
  await type("Case D-1");
  await click();
  await sent[0].answer(200, person("Demo A"));
  const warned = () => box.textContent!.includes(en["leads.changed"]);
  expect(warned()).toBe(false); // the page is the older of the two
  await show({ about: "a", changedAt: "1" });
  expect(warned()).toBe(false);
  await show({ about: "a", changedAt: "2" }); // a note, say
  expect(warned()).toBe(false);
  await show({ about: "b", changedAt: "3" });
  expect(warned()).toBe(true);
});

it("reads the result out and does not lose the keyboard focus", async () => {
  await show();
  await type("Case D-1");
  await click();
  expect(box.querySelector("[role=status]")!.textContent).toBe(en["leads.loading"]);
  (document.activeElement as HTMLElement | null)?.blur(); // as browsers do when the pressed button is switched off
  await sent[0].answer(200, { ...person("x"), leads: [], total: 0 });
  expect(box.querySelector("[role=status]")!.textContent).toContain("No one on record within 10 km");
  expect(box.contains(document.activeElement)).toBe(true);
});

it("asks for nothing while offline", async () => {
  await show(page, false);
  await type("Case D-1");
  expect(button().disabled).toBe(true);
});

it("cameras: the direction is sent only when the officer chose one", async () => {
  await act(async () => root.render(<CameraLeads id="i" online now={page} onRefused={() => undefined} />));
  const list = box.querySelector("select")!;
  const choose = (v: string) => act(async () => { list.value = v; list.dispatchEvent(new Event("change", { bubbles: true })); });
  for (const v of ["SAID", "", "NE"]) {
    await choose(v);
    await click();
    await sent.at(-1)!.answer(500, {});
  }
  expect(sent.map((s) => s.body)).toEqual([{}, { direction: null }, { direction: "NE" }]);
});

it("the page shows the leads panel only when the server allows it, and starts clean for another incident", async () => {
  const { default: App } = await import("../App");
  let leads = true;
  const view = (id: string) => ({ incidentId: id, areaPath: "ts", receivedAt: "2026-12-24T10:00:00Z", updatedAt: "", changedAt: "1", isDemo: true, data: { category: "robbery" }, withheld: [], can: { correct: false, note: false, leads }, about: { leads: "a" } });
  globalThis.fetch = (async (url: string) => {
    const path = String(url).split("/v1/")[1];
    const id = path.split("/")[1];
    return Response.json(path === "auth/me" ? { userId: "u", roles: ["supervisor"], scope: [] } : path === "changes" ? { mark: "m" } : path === "incidents" ? { incidents: [] } : path.endsWith("/view") ? view(id) : path.endsWith("/leads") ? person("Demo A") : { aiState: "DONE", changedAt: "1" });
  }) as typeof fetch;
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const go = async (n: number) => {
    window.location.hash = `#/incident/00000000-0000-4000-8000-00000000000${n}`;
    await act(async () => { window.dispatchEvent(new Event("hashchange")); });
    await settle();
  };
  window.location.hash = "#/incident/00000000-0000-4000-8000-000000000001";
  await act(async () => root.render(<App />));
  await settle();
  await type("Case D-1");
  await act(async () => reason().form!.querySelector("button")!.click());
  await settle();
  expect(box.textContent).toContain("Demo A");
  await go(2);
  expect([!!reason(), box.textContent!.includes("Demo A")]).toEqual([true, false]);
  leads = false;
  await go(3);
  expect([!!box.querySelector("article"), !!reason()]).toEqual([true, false]);
});
