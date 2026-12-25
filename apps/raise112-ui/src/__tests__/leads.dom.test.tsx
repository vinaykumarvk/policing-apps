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
  state: "OK", about: "a", asOf: "2026-12-24T10:00:01.000Z", askedM: 10_000, basis: { category: "robbery", method: null, vehicle: null, weapon: "knife" }, source: { status: "ok", rejected: 0, retrievedAt: "2026-12-24T10:00:00Z" }, total: 1, inCustody: 0,
  leads: [{ personRef: `P-${name}`, name, points: 40, reasons: [], differs: [], context: { custody: "free", releasedOn: null, daysSinceRelease: null, warrants: 0 }, recordTime: "2026-12-24T10:00:00Z", confidence: 1 }],
});
let sent: { url: string; body: unknown; answer: (status: number, body: unknown) => Promise<void> }[];
let root: Root;
let box: HTMLElement;
let refused: number[];
const page: Now = { about: "a", changedAt: "2026-12-24T10:00:01.000Z" };
const show = (now: Now = page, online = true) => act(async () => root.render(<SuspectLeads id="i" online={online} now={now} onRefused={(s) => refused.push(s)} />));
const button = () => box.querySelector("button")!;
const reason = () => box.querySelector("textarea")!;
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reason(), text);
  reason().dispatchEvent(new Event("input", { bubbles: true }));
});
const click = () => act(async () => { button().focus(); button().click(); });

beforeEach(() => {
  sent = [];
  refused = [];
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
  expect([box.textContent!.includes("Demo A"), reason().value, refused]).toEqual([false, "Case D-2", []]);
});

it("a refusal is handed to the page", async () => {
  await show();
  await type("Case D-1");
  await click();
  await sent[0].answer(403, { error: { code: "FORBIDDEN" } });
  expect(refused).toEqual([403]);
});

it("says that the call has changed only when a page loaded later rests on something else", async () => {
  await show({ about: "older", changedAt: "2026-12-24T10:00:00.000Z" });
  await type("Case D-1");
  await click();
  await sent[0].answer(200, person("Demo A"));
  const warned = () => box.textContent!.includes(en["leads.changed"]);
  expect(warned()).toBe(false); // the page is the older of the two
  await show(page);
  expect(warned()).toBe(false);
  await show({ about: "older", changedAt: "2026-12-24T10:00:00.500Z" }); // an old opening that comes in late
  expect(warned()).toBe(false);
  await show({ about: "a", changedAt: "2026-12-24T10:00:02.000Z" }); // a note, say
  expect(warned()).toBe(false);
  await show({ about: "b", changedAt: "2026-12-24T10:00:03.000Z" });
  expect(warned()).toBe(true);
});

it("reads the result out and does not lose the keyboard focus", async () => {
  await show();
  await type("Case D-1");
  await click();
  expect(box.querySelector("[role=status]")!.textContent).toBe(en["leads.loading"]);
  await sent[0].answer(200, { ...person("x"), leads: [], total: 0 });
  expect(box.querySelector("[role=status]")!.textContent).toContain("No one on record within 10 km");
  expect(document.activeElement!.className).toBe("r-answer");
});

it("leaves the focus and a new reason alone when the officer has gone on typing", async () => {
  await show();
  await type("Case D-1");
  await click();
  reason().focus();
  await type("Case D-2");
  await sent[0].answer(200, person("Demo A"));
  expect([document.activeElement === reason(), reason().value]).toEqual([true, "Case D-2"]);
});

it("asks for nothing while offline", async () => {
  await show(page, false);
  await type("Case D-1");
  expect(button().disabled).toBe(true);
  await act(async () => root.render(<CameraLeads id="i" online={false} now={page} onRefused={() => undefined} />));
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
  let answer = 200;
  let mark = "a";
  let changedAt = "2026-12-24T10:00:01.000Z";
  const view = (id: string) => ({ incidentId: id, areaPath: "ts", receivedAt: "2026-12-24T10:00:00Z", updatedAt: "", changedAt, isDemo: true, data: { category: "robbery" }, withheld: [], can: { correct: false, note: false, leads, cameras: true }, about: { leads: mark, cameras: "cam" } });
  globalThis.fetch = (async (url: string) => {
    const path = String(url).split("/v1/")[1];
    const id = path.split("/")[1];
    return Response.json(path === "auth/me" ? { userId: "u", roles: ["supervisor"], scope: [] } : path === "changes" ? { mark: "m" } : path === "incidents" ? { incidents: [] } : path.endsWith("/view") ? view(id) : path.endsWith("/leads") ? person("Demo A") : path.endsWith("/cameras") ? { error: { code: "X" } } : { aiState: "DONE", changedAt }, { status: /\/(leads|cameras)$/.test(path) ? answer : 200 });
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
  const refresh = () => act(async () => { Array.from(box.querySelectorAll("button")).find((b) => b.textContent === en["incidents.refresh"])!.click(); await new Promise((r) => setTimeout(r, 30)); });
  changedAt = "2026-12-24T10:00:02.000Z";
  await refresh();
  expect(box.textContent).not.toContain(en["leads.changed"]);
  mark = "b";
  changedAt = "2026-12-24T10:00:03.000Z";
  await refresh();
  expect(box.textContent).toContain(en["leads.changed"]);
  await go(2);
  expect([!!reason(), box.textContent!.includes("Demo A")]).toEqual([true, false]);

  // the right is lost while the page is open: the panel goes, the message stays
  await type("Case D-1");
  answer = 403;
  leads = false;
  await act(async () => reason().form!.querySelector("button")!.click());
  await settle();
  expect([!!box.querySelector("article"), !!reason(), box.textContent!.includes(en["error.forbidden"])]).toEqual([true, false, true]);

  // the incident itself is gone: nothing of it stays, names least of all
  leads = true;
  answer = 200;
  await go(3);
  await type("Case D-1");
  await act(async () => reason().form!.querySelector("button")!.click());
  await settle();
  expect(box.textContent).toContain("Demo A");
  answer = 404;
  await act(async () => box.querySelector<HTMLSelectElement>("#direction")!.form!.querySelector("button")!.click());
  await settle();
  expect([!!box.querySelector("article"), box.textContent!.includes("Demo A"), box.textContent!.includes(en["error.not_found"])]).toEqual([false, false, true]);
});
