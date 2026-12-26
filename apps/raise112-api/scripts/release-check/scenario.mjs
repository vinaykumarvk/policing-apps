// The full chain-snatching scenario on the real screens, each step by the right officer, from the call to the feedback (ACC-E2E-1).
//   GEMINI_API_KEY=... node apps/raise112-api/scripts/release-check/scenario.mjs [folder for pictures]
import path from "node:path";
import { createRequire } from "node:module";
import { judge, nap, until, withStack } from "./stack.mjs";

const { chromium } = createRequire(import.meta.url)("@playwright/test");
const { ok, end } = judge();
const TAP = 500; // a tap within 0.4 s of a change on the page is ignored on purpose

await withStack({ ui: true }, async ({ token, webUrl, api, logs }) => {
  const browser = await chromium.launch();
  try {
    const errors = [];
    const outside = new Set();
    const page = async (role, width, height = 800) => {
      const c = await browser.newContext({ viewport: { width, height }, hasTouch: width < 768, isMobile: width < 768, extraHTTPHeaders: { authorization: `Bearer ${token(role)}` } });
      const p = await c.newPage();
      p.setDefaultTimeout(12_000);
      p.on("pageerror", (e) => errors.push(`${role}: ${e.message}`));
      p.on("request", (r) => { const u = new URL(r.url()); if (u.protocol.startsWith("http") && u.origin !== new URL(webUrl).origin) outside.add(u.host); });
      return p;
    };
    const shot = async (p, name) => { if (process.argv[2]) await p.screenshot({ path: path.join(process.argv[2], `${name}.png`), fullPage: true }); };
    const fits = (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    const main = (p) => p.locator("main").innerText();
    const press = async (p, what) => { await nap(TAP); await what.click(); };
    const panel = (p, heading) => p.locator("section", { has: p.getByRole("heading", { name: heading, exact: true }) }).last();
    for (const role of ["first_responder", "investigating_officer"]) await api(role, "/auth/me"); // signed in once, so that they can be chosen
    const pages = [];
    const made = async (role, width) => { const p = await page(role, width); pages.push([role, p]); return p; };

    // 1. the call taker's list is open when the call comes in
    const taker = await made("call_taker", 390);
    await taker.goto(webUrl);
    await taker.getByRole("heading", { level: 1 }).waitFor();
    const responder = await made("first_responder", 320);
    await responder.goto(webUrl);
    await responder.getByRole("heading", { level: 1 }).waitFor();
    ok("the first responder sees nothing before being sent", (await responder.locator(".r-row").count()) === 0);
    const admin = await made("administrator", 390);
    await admin.goto(webUrl);
    await admin.getByRole("button", { name: "Start the demo call" }).waitFor();
    const start = Date.now() + TAP;
    await press(admin, admin.getByRole("button", { name: "Start the demo call" }));
    await taker.locator(".r-row").first().waitFor();
    ok("the call is on the call taker's open list within 5 s", Date.now() - start < 5000, `${Date.now() - start} ms`);
    await press(taker, taker.locator(".r-row").first());
    await taker.locator("article").waitFor();
    const id = taker.url().split("/").pop();
    const url = `${webUrl}#/incident/${id}`;
    ok("every screen says that the call is made up", /demo/i.test(await taker.locator("body").innerText()));

    // 2. kind, facts, score with its reasons
    await until("the AI's reading", async () => (await api("call_taker", `/incidents/${id}/state`)).body.aiState !== "PENDING");
    await nap(1500);
    const call = await main(taker);
    ok("kind of crime with a confidence, and the facts", /Chain snatching/i.test(call) && /\d+ ?%/.test(call) && /knife/i.test(call) && /4587/.test(call));
    ok("the call taker sees no suspects, units or vehicle search", !/Suspect leads|Patrol units|Vehicle search/.test(call));
    await press(taker, taker.getByRole("button", { name: /^Confirm: Weapon seen/ }));
    await shot(taker, "1-call-taker");

    // 3. the dispatcher: score, crime nearby, units, vehicle
    const dispatcher = await made("dispatcher", 1280);
    await dispatcher.goto(url);
    await dispatcher.getByRole("heading", { name: "What matters now" }).waitFor();
    await dispatcher.locator("#panel-call", { hasText: /Weapon seen: confirmed/ }).waitFor();
    const score = (await api("dispatcher", `/incidents/${id}/view`, {})).body;
    ok("Orange or higher, with nine reasons and its confidence", ["ORANGE", "RED"].includes(score.data.score.inUse) && score.data.score.parts.length === 9 && !!score.data.score.confidenceBand, `${score.data.score.score} of 100, ${score.data.score.inUse}, confidence ${score.data.score.confidence} %`);
    const near = (await api("dispatcher", `/incidents/${id}/nearby`, {})).body;
    ok("similar crimes nearby", near.itemsTotal > 0 && near.mos.some((m) => m.mo === "two on a motorcycle"), `${near.itemsTotal}`);
    const units = panel(dispatcher, "Patrol units");
    await units.getByText("Main unit", { exact: true }).waitFor();
    ok("units are advice only", /Nothing is sent to any unit/.test(await units.innerText()));
    await press(dispatcher, units.getByRole("button", { name: /^Accept: Main unit/ }));
    await units.getByText(/^Suggestion accepted: DEMO/).first().waitFor();
    await press(dispatcher, units.getByRole("button", { name: /^Accept: Unit to wait/ }));
    await dispatcher.getByText(/accepted \(not sent/).nth(1).waitFor();
    ok("two suggestions accepted, and on the timeline", true);
    await press(dispatcher, dispatcher.getByRole("button", { name: "Assign an officer" }));
    await dispatcher.locator("#officer option").nth(1).waitFor({ state: "attached" });
    await dispatcher.selectOption("#officer", { index: 1 });
    await press(dispatcher, dispatcher.getByRole("button", { name: "Assign", exact: true }));
    await dispatcher.getByText(/assigned as: First responder/).first().waitFor();
    const vehicles = panel(dispatcher, "Vehicle search");
    await press(dispatcher, vehicles.getByRole("button", { name: "Search vehicles" }));
    await vehicles.getByText("TS09XX4587").first().waitFor();
    await press(dispatcher, vehicles.getByRole("button", { name: "Watch this vehicle: TS09XX4587" }));
    await vehicles.locator("#watch-reason").fill("Seen at the scene");
    await press(dispatcher, vehicles.getByRole("button", { name: "Start watching" }));
    await vehicles.getByText("Watched vehicles").waitFor();
    await nap(1000);
    const seen = Date.now();
    await press(admin, admin.getByRole("button", { name: "Let a camera see the vehicle" }));
    await dispatcher.locator(".r-seen", { hasText: "TS09XX4587" }).waitFor();
    ok("a camera's sighting is on the dispatcher's screen within 5 s", Date.now() - seen < 5000, `${Date.now() - seen} ms`);
    ok("the dispatcher sees no suspects", !/Demo Person|Suspect leads/.test(await main(dispatcher)) && (await api("dispatcher", `/incidents/${id}/leads`, { purpose: "Release check" })).status === 403);
    await shot(dispatcher, "2-dispatcher");

    // 4. the first responder's phone
    await responder.locator(".r-row").first().waitFor();
    await press(responder, responder.locator(".r-row").first());
    await responder.locator("article").waitFor();
    await responder.getByText(/to wait at|Demo Market/).first().waitFor();
    const field = await main(responder);
    ok("the first responder has place, warning, vehicle and direction", /Demo Market/.test(field) && /knife/i.test(field) && /motorcycle/i.test(field) && /flyover/.test(field));
    ok("and no names, history or caller", !/Demo Person|00112|Suspect|Similar|Timeline/.test(field));
    await responder.locator("#note").fill("At the scene, two witnesses");
    await press(responder, responder.getByRole("button", { name: "Add note" }));
    await dispatcher.getByText("At the scene, two witnesses").waitFor();
    ok("the note from the scene reaches the dispatcher", true);
    await shot(responder, "3-first-responder");

    // 5. the call taker learns that someone was cut: danger to life, Red, and the pack makes itself
    await taker.locator("#fact").selectOption("weapon_used");
    const red = Date.now() + TAP;
    await press(taker, taker.locator("form", { has: taker.locator("#fact") }).getByRole("button", { name: "Save" }));
    await dispatcher.getByText(/Danger to life, always Red/).first().waitFor();
    ok("Red on the dispatcher's open screen, with the rule named", true, `${Date.now() - red} ms`);
    const supervisor = await made("supervisor", 1280);
    await supervisor.goto(url);
    await supervisor.getByRole("tab").first().waitFor();
    await until("the pack", async () => (await api("supervisor", `/incidents/${id}/investigation`, {})).body.pack);
    ok("the investigation pack within 30 s", Date.now() - red < 30_000, `${Date.now() - red} ms`);
    await press(supervisor, supervisor.getByRole("button", { name: "Assign an officer" }));
    await supervisor.locator("#officer option").nth(1).waitFor({ state: "attached" });
    await supervisor.selectOption("#officer", { label: await supervisor.locator("#officer optgroup").last().locator("option").first().innerText() });
    await press(supervisor, supervisor.getByRole("button", { name: "Assign", exact: true }));
    await supervisor.getByText(/assigned as: Investigating officer/).first().waitFor();
    await shot(supervisor, "4-supervisor");

    // 6. the investigating officer: leads, cameras, tasks, evidence, closing
    const officer = await made("investigating_officer", 1280);
    await officer.goto(url);
    await press(officer, officer.getByRole("tab", { name: "Suspect leads" }));
    ok("no name before a reason is given", !/Demo Person/.test(await main(officer)));
    await officer.locator("#purpose").fill("Chain snatching inquiry");
    await press(officer, officer.getByRole("button", { name: "Show leads" }));
    await officer.getByText("Demo Person S1").waitFor();
    ok("each lead says that it is only a lead", (await officer.getByText("Investigative lead only. Human verification required.").filter({ visible: true }).count()) > 0);
    await shot(officer, "5-leads");
    await press(officer, officer.getByRole("tab", { name: "Cameras" }));
    const cameras = panel(officer, "Cameras to check");
    await press(officer, cameras.getByRole("button", { name: "Show cameras" }));
    await cameras.getByText("Ask for recordings").waitFor();
    ok("cameras around the scene, ranked", /Within 100 m: cameras \d+/.test(await cameras.innerText()));
    await press(officer, officer.getByRole("tab", { name: "Investigation" }));
    const work = officer.locator("#panel-investigation");
    await work.getByText("Made by itself at").waitFor();
    await press(officer, work.getByRole("button", { name: /^Accept: Get the recording/ }).first());
    await work.getByText("Responsible: investigating_officer").waitFor();
    await work.locator("#evidence-file").setInputFiles({ name: "scene.png", mimeType: "image/png", buffer: Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(50_000, 7)]) });
    await press(officer, work.getByRole("button", { name: "Add evidence" }));
    await work.getByText("scene.png", { exact: true }).waitFor();
    await press(officer, work.getByRole("button", { name: /^Mark as done/ }));
    await work.getByText(/^Done ·/).waitFor();
    ok("task accepted and done, evidence added", true);
    await shot(officer, "6-investigation");
    await work.locator("details", { hasText: "Close this incident" }).last().evaluate((e) => { e.open = true; });
    for (const q of ["classification", "score", "leads", "cameras", "vehicle", "detected"]) await officer.selectOption(`#q-${q}`, "YES");
    await press(officer, work.getByRole("button", { name: "Close the incident" }));
    await work.getByText(/^Closed at/).waitFor();
    ok("closed with the seven feedback answers", true);

    // 7. the command centre
    const command = await made("command_centre", 1280);
    await command.goto(`${webUrl}#/command`);
    await command.locator("svg.r-map [data-mark=incident]").first().waitFor();
    await command.getByRole("heading", { name: /^Hotspot 1/ }).waitFor();
    ok("the command centre has it on the map, closed, with the emerging hotspot", /Closed/i.test(await main(command)));
    await shot(command, "7-command-centre");

    // 8. everywhere: Telugu, a narrow phone, records
    for (const [role, p] of pages) {
      ok(`${role}: the page says that everything is made up`, /demo/i.test(await p.locator("header, [role=banner], .r-demo").allInnerTexts().then((x) => x.join(" "))));
      await press(p, p.getByRole("button", { name: "Language" }));
      await p.setViewportSize({ width: 320, height: 640 });
      await nap(400);
      ok(`${role}: Telugu, 320 pixels wide`, (await fits(p)) && /[\u0c00-\u0c7f]/.test(await main(p)));
    }
    ok("the audit chain is whole", (await api("administrator", "/audit/check")).body.intact === true);
    ok("nothing was asked from another address", outside.size === 0, [...outside].join());
    ok("no script errors", errors.length === 0, errors.join("; "));
    const said = logs().split("\n").filter((l) => /00000 ?00112|gold chain|Demo Person|Demo Market|TS09XX|scene\.png|two witnesses|Chain snatching inquiry/.test(l));
    ok("no number, name or words of the call in the logs", said.length === 0, said[0]?.slice(0, 200));
  } finally { await browser.close(); }
});
end("scenario");
