// @vitest-environment happy-dom
// P12: the administrator starts the made-up call, and only while the simulator stands in for 112.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Demo } from "../Demo";
import "../i18n";
import en from "../locales/en";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let box: HTMLElement;
let sent: unknown[];
let answer: [number, object];
let available: boolean;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const show = async (online = true) => { await act(async () => root.render(<Demo online={online} />)); await settle(); };
const button = (name: string) => Array.from(box.querySelectorAll("button")).find((b) => b.textContent === name)!;
beforeEach(() => {
  [sent, answer, available] = [[], [201, {}], true];
  document.body.innerHTML = '<div id="root"></div>';
  box = document.getElementById("root")!;
  root = createRoot(box);
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (!init?.body) return Response.json({ available });
    sent.push(JSON.parse(String(init.body)));
    return Response.json(answer[1], { status: answer[0] });
  }) as typeof fetch;
});
afterEach(async () => { await act(async () => root.unmount()); });

it("starts the call and the sighting, and says what happens next", async () => {
  await show();
  await act(async () => button(en["demo.call"]).click());
  await settle();
  expect(box.querySelector("[role=status]")!.textContent).toBe(en["demo.call_done"]);
  await act(async () => button(en["demo.sighting"]).click());
  await settle();
  expect(sent).toEqual([{ start: "call" }, { start: "sighting" }]);
  expect(box.querySelector("[role=status]")!.textContent).toBe(en["demo.sighting_done"]);
});
it("says when the simulator does not answer", async () => {
  await show();
  answer = [503, { error: { code: "DEMO_NOT_STARTED" } }];
  await act(async () => button(en["demo.call"]).click());
  await settle();
  expect(box.querySelector("[role=alert]")!.textContent).toBe(en["demo.failed"]);
  expect(box.querySelector("[role=status]")!.textContent).toBe("");
});
it("is not there with real calls, and starts nothing without a connection", async () => {
  await show(false);
  expect(button(en["demo.call"]).disabled).toBe(true);
  await act(async () => root.unmount());
  root = createRoot(box);
  available = false;
  await show();
  expect(box.textContent).toBe("");
});
