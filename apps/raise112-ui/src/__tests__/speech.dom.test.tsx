// @vitest-environment happy-dom
// P14, demo version: a spoken call on the screen, and listening to it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IncidentView } from "../api";
import { Demo } from "../Demo";
import "../i18n";
import { IncidentDetail } from "../IncidentDetail";
import en from "../locales/en";
import { Speech } from "../Speech";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let box: HTMLElement;
let sent: { url: string; body: unknown }[];
let answer: (url: string) => Promise<Response>;
let sounds: { startedAt: number | null; closed: boolean; end?: () => void }[];
const view = (speech: IncidentView["data"]["speech"], o: Partial<IncidentView> = {}): IncidentView =>
  ({ incidentId: "i-1", areaPath: "a", receivedAt: "2026-12-27T10:00:00Z", updatedAt: "2026-12-27T10:00:00Z", isDemo: true, data: { transcript: "first words\nsecond words", speech }, withheld: [], can: { correct: false, note: false, sound: true }, ...o });
const show = (i: IncidentView) => act(async () => root.render(<Speech incident={i} />));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const button = () => box.querySelector("button")!;
const tap = async () => { await act(async () => button().click()); await settle(); };
beforeEach(() => {
  [sent, sounds] = [[], []];
  answer = async () => Response.json({ wav: btoa("RIFF"), atMs: null });
  globalThis.fetch = (async (url: string, init?: RequestInit) => { sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null }); return answer(url); }) as typeof fetch;
  (globalThis as { AudioContext?: unknown }).AudioContext = class {
    currentTime = 0;
    destination = {};
    me = { startedAt: null as number | null, closed: false } as (typeof sounds)[number];
    constructor() { sounds.push(this.me); }
    async decodeAudioData() { return { duration: 26 }; }
    createBufferSource() {
      const me = this.me;
      const s = { buffer: null, onended: null as null | (() => void), connect() {}, start: (_: number, at: number) => { me.startedAt = at; } };
      me.end = () => s.onended?.();
      return s;
    }
    async close() { this.me.closed = true; }
  };
  document.body.innerHTML = '<div id="root"></div>';
  box = document.getElementById("root")!;
  root = createRoot(box);
});
afterEach(async () => { await act(async () => root.unmount()); });

it("shows each phrase on its own line, and that more is coming, or that it is over", async () => {
  await show(view({ state: "LISTENING", missed: 0 }));
  expect(Array.from(box.querySelectorAll("[role=log] p")).map((p) => p.textContent)).toEqual(["first words", "second words"]);
  for (const s of ["LISTENING", "DONE", "CUT"] as const) {
    await show(view({ state: s, missed: 0 }));
    expect(box.querySelector("[role=status]")!.textContent).toBe(en[`speech.${s}`]);
  }
  expect(box.querySelector("[role=note]")).toBeNull();
  await show(view({ state: "DONE", missed: 2 }));
  expect(box.querySelector("[role=note]")!.textContent).toContain("2");
});
it("plays a finished call from the start, a running one from where it is, and stops on a tap or at the end", async () => {
  await show(view({ state: "DONE", missed: 0 }));
  await tap();
  expect([sounds[0].startedAt, button().textContent]).toEqual([0, en["speech.stop"]]);
  await tap();
  expect([sounds[0].closed, button().textContent]).toEqual([true, en["speech.listen"]]);
  answer = async () => Response.json({ wav: btoa("RIFF"), atMs: 7000 });
  await show(view({ state: "LISTENING", missed: 0 }));
  expect(button().textContent).toBe(en["speech.join"]);
  await tap();
  expect(sounds[1].startedAt).toBe(7);
  await act(async () => sounds[1].end!());
  expect(button().textContent).toBe(en["speech.join"]);
});
it("goes silent when the officer opens another call or leaves", async () => {
  await show(view({ state: "DONE", missed: 0 }));
  await tap();
  await show(view({ state: "DONE", missed: 0 }, { incidentId: "i-2" }));
  expect([sounds[0].closed, button().textContent]).toEqual([true, en["speech.listen"]]);
  await tap();
  await act(async () => root.unmount());
  expect(sounds[1].closed).toBe(true);
  root = createRoot(box);
});
it("sound that comes after the officer left is not played", async () => {
  let come: (r: Response) => void = () => undefined;
  answer = () => new Promise((r) => { come = r; });
  await show(view({ state: "DONE", missed: 0 }));
  await tap();
  await show(view({ state: "DONE", missed: 0 }, { incidentId: "i-2" }));
  await act(async () => come(Response.json({ wav: btoa("RIFF"), atMs: null })));
  await settle();
  expect(sounds[0].startedAt).toBeNull();
});
it("says when the sound does not come", async () => {
  answer = async () => Response.json({ error: { code: "SOUND_UNAVAILABLE" } }, { status: 503 });
  await show(view({ state: "DONE", missed: 0 }));
  await tap();
  expect([box.querySelector("[role=alert]")!.textContent, button().textContent]).toEqual([en["speech.unavailable"], en["speech.listen"]]);
});
it("a phone that gives no sound at all leaves the button usable", async () => {
  (globalThis as { AudioContext?: unknown }).AudioContext = class { constructor() { throw new Error("no sound"); } };
  await show(view({ state: "DONE", missed: 0 }));
  await tap();
  expect([box.querySelector("[role=alert]")!.textContent, button().textContent]).toEqual([en["speech.unavailable"], en["speech.listen"]]);
});
it("offers no listening to a role that may not, and nothing at all for a written call", async () => {
  await show(view({ state: "DONE", missed: 0 }, { can: { correct: false, note: false, sound: false } }));
  expect(box.querySelector("button")).toBeNull();
  await show(view(undefined));
  expect(box.textContent).toBe("");
});
it("the call page shows the words once", async () => {
  await act(async () => root.render(<IncidentDetail incident={view({ state: "DONE", missed: 0 })} busy={false} onChange={async () => true} />));
  expect(box.textContent!.split("second words")).toHaveLength(2);
});
it("the administrator chooses a recording, only where speech can be understood", async () => {
  answer = async () => Response.json({ available: true, speech: true });
  await act(async () => root.render(<Demo online />));
  await settle();
  const list = box.querySelector("select")!;
  await act(async () => { list.value = "house-fire-en"; list.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => Array.from(box.querySelectorAll("button")).find((b) => b.textContent === en["demo.spoken"])!.click());
  await settle();
  expect(sent.at(-1)!.body).toEqual({ start: "spoken", recording: "house-fire-en" });
  expect(box.querySelector("[role=status]")!.textContent).toBe(en["demo.spoken_done"]);
  await act(async () => root.unmount());
  root = createRoot(box);
  answer = async () => Response.json({ available: true, speech: false });
  await act(async () => root.render(<Demo online />));
  await settle();
  expect(box.querySelector("select")).toBeNull();
});
