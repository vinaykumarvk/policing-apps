// @vitest-environment happy-dom
// P11: marking a sighting as used, and the periods an administrator sets.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IncidentView } from "../api";
import App from "../App";
import { VehicleSearch } from "../Field";
import en from "../locales/en";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const T = "2026-12-24T10:00:01.000Z";
const version = (n: number, x: object = {}) => ({ version: n, adviceDays: 30, sightingDays: 90, reason: "First values", by: "system", at: T, ...x });
let root: Root;
let box: HTMLElement;
let sent: { what: string; body: Record<string, unknown> }[];
let replies: Record<string, [number, unknown]>;
let versions: object[];
let roles: string[];
let said: string[];
const settle = (ms = 10) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const button = (name: string) => Array.from(box.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.startsWith(name))!;
const press = async (name: string) => { await act(async () => button(name).click()); await settle(); };
const type = (q: string, v: string) => act(async () => { const e = box.querySelector<HTMLInputElement>(q)!; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), "value")!.set!.call(e, v); e.dispatchEvent(new Event("input", { bubbles: true })); });
beforeEach(() => {
  [sent, replies, versions, roles, said] = [[], {}, [version(1)], ["administrator"], []];
  document.body.innerHTML = '<div id="root"></div>';
  box = document.getElementById("root")!;
  root = createRoot(box);
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const what = String(url).split("/v1/")[1];
    if (init?.body) sent.push({ what, body: JSON.parse(String(init.body)) });
    const own = init?.body && replies[what];
    if (own) return Response.json(own[1], { status: own[0] });
    return Response.json(what === "auth/me" ? { userId: "u", roles, scope: ["ts"] } : what === "retention" ? { versions } : what === "score-rules" ? { versions: [{ version: 1, weights: { severity: 100 }, bands: { YELLOW: 26, ORANGE: 51, RED: 76 }, reason: "r", by: "system", at: T }] } : what === "changes" ? { mark: "1" } : { incidents: [] });
  }) as typeof fetch;
});
afterEach(async () => { await act(async () => root.unmount()); });

describe("sightings", () => {
  const seen = (n: number, used = false) => ({ seenAt: `2026-12-24T10:00:0${n}.000Z`, confidence: 1, from: null, used });
  const show = async (may: boolean, sightings: object[]) => {
    const incident = { incidentId: "i", can: { vehicles: true, watch: may }, data: { facts: [] }, watches: [{ watchId: "w", registration: "TS09XX4587", reason: "r", role: "supervisor", since: T, until: T, ended: true, failing: false, checked: true, sightings }] } as unknown as IncidentView;
    await act(async () => root.render(<VehicleSearch id="i" online incident={incident} onRefused={() => undefined} onChanged={() => undefined} say={(x) => void said.push(x)} />));
    await settle();
  };
  it("are marked as used one by one, and the mark can be taken back", async () => {
    await show(true, [seen(2), seen(1, true)]);
    expect(box.textContent).toContain(en["watch.keep"]);
    await press("Mark as used");
    expect(sent).toEqual([{ what: "incidents/i/watches/w/used", body: { seenAt: "2026-12-24T10:00:02.000Z", used: true } }]);
    expect(said).toEqual([en["watch.used_done"]]);
    await press("Take the mark back");
    expect(sent[1].body).toEqual({ seenAt: "2026-12-24T10:00:01.000Z", used: false });
    replies["incidents/i/watches/w/used"] = [409, { error: { code: "NO_SIGHTING" } }];
    await press("Mark as used");
    expect(box.textContent).toContain(en["error.no_sighting"]);
  });
  it("older ones are folded away but can be reached; who may not watch sees the mark only", async () => {
    await show(true, [9, 8, 7, 6, 5, 4, 3].map((n) => seen(n)));
    expect(box.querySelector("details summary")!.textContent).toBe("Older sightings: 2");
    expect(Array.from(box.querySelectorAll("button")).filter((b) => b.textContent === en["watch.use"])).toHaveLength(7);
    await show(false, [seen(2, true)]);
    expect(box.textContent).toContain(en["watch.used"]);
    expect(button("Take the mark back")).toBeUndefined();
  });
});

describe("the periods", () => {
  const open = async () => { window.location.hash = "#/rules"; await act(async () => root.render(<App key={Math.random()} />)); await settle(30); };
  it("are saved with a reason, on top of the version that was read", async () => {
    await open();
    expect(box.textContent).toContain("Suggestions: 30 days. Sightings: 90 days.");
    await type("#keep-reason", "Order of the department");
    expect(button("Save the periods").disabled).toBe(true); // nothing changed
    await type("#keep-adviceDays", "6");
    expect([button("Save the periods").disabled, box.textContent!.includes("Use whole days from 7 to 3650.")]).toEqual([true, true]);
    await type("#keep-adviceDays", "45");
    versions = [version(2, { adviceDays: 45 }), version(1)];
    await press("Save the periods");
    expect(sent).toEqual([{ what: "retention", body: { basedOn: 1, adviceDays: 45, sightingDays: 90, reason: "Order of the department" } }]);
    expect(box.textContent).toContain(en["keep.saved"]);
    expect(box.querySelector<HTMLInputElement>("#keep-adviceDays")!.value).toBe("45");
  });
  it("someone else's change is told, and what was typed stays", async () => {
    await open();
    replies.retention = [409, { error: { code: "STALE" } }];
    await type("#keep-sightingDays", "120");
    await type("#keep-reason", "Order of the department");
    await press("Save the periods");
    expect(box.textContent).toContain(en["error.stale"]);
    expect(box.querySelector<HTMLInputElement>("#keep-sightingDays")!.value).toBe("120");
  });
  it("are for administrators only", async () => {
    roles = ["supervisor"];
    await open();
    expect(box.querySelector("#keep-title")).toBeNull();
  });
});
