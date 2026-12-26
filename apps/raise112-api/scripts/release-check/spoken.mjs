// Spoken calls on the real screens, from the administrator's button to the call taker's page, with the real speech service:
//   GEMINI_API_KEY=... GEMINI_MODEL=... node apps/raise112-api/scripts/release-check/spoken.mjs [folder for pictures]
import path from "node:path";
import { createRequire } from "node:module";
import { judge, nap, withStack } from "./stack.mjs";

const { chromium } = createRequire(import.meta.url)("@playwright/test");
const { ok, end } = judge();

await withStack({ ui: true }, async ({ token, webUrl, api, sql, logs }) => {
  const browser = await chromium.launch();
  try {
    const errors = [];
    // every officer's requests: a spoken call changes every few seconds, and nobody may run into the limit of 30 writes and 100 in all a minute
    const asked = new Map();
    const refused = [];
    const page = async (role, width) => {
      const c = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: width < 768, isMobile: width < 768, extraHTTPHeaders: { authorization: `Bearer ${token(role)}` } });
      const p = await c.newPage();
      p.setDefaultTimeout(15_000);
      p.on("pageerror", (e) => errors.push(`${role}: ${e.message}`));
      p.on("response", (r) => {
        if (!r.url().includes("/api/")) return;
        const n = asked.get(role) ?? { reads: 0, writes: 0 };
        n[r.request().method() === "POST" ? "writes" : "reads"]++;
        asked.set(role, n);
        if (r.status() === 429) refused.push(role);
      });
      return p;
    };
    const shot = async (p, name) => { if (process.argv[2]) await p.screenshot({ path: path.join(process.argv[2], `${name}.png`), fullPage: true }); };
    const fits = (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    const admin = await page("administrator", 390);
    await admin.goto(webUrl);
    const start = async (recording) => {
      await admin.getByLabel("Spoken call").selectOption(recording);
      await nap(500);
      await admin.getByRole("button", { name: "Start the spoken call" }).click();
      await admin.getByText("The call is being spoken now").waitFor();
    };
    /** one call from the button to the last word, on one screen */
    const follow = async (officer, recording, place, width, colour, words) => {
      const p = await page(officer, width);
      await p.goto(webUrl);
      await p.getByRole("heading", { level: 1 }).waitFor();
      return { p, watch: async () => {
        // a tap just after the list moved is ignored on purpose: tap again
        for (let i = 0; i < 6 && !(await p.getByText("The caller is speaking").isVisible()); i++) { await p.locator(".r-row", { hasText: place }).click({ timeout: 5000 }).catch(() => undefined); await nap(900); }
        await p.getByText("The caller is speaking").waitFor();
        ok(`${recording}: the page opens while the caller speaks`, true);
        await nap(600);
        await p.getByRole("button", { name: "Listen along" }).click();
        await p.getByRole("button", { name: "Stop listening" }).waitFor();
        ok(`${recording}: the call can be heard`, true);
        await p.locator("[role=log] p").nth(1).waitFor({ timeout: 25_000 });
        await shot(p, `${recording}-${width}-speaking`);
        const over = await p.getByText("The caller has hung up").waitFor({ timeout: 35_000 }).then(() => true, () => false);
        ok(`${recording}: the page says that the call is over`, over, over ? "" : `${(await p.locator("main").innerText()).slice(0, 700)}\nserver: ${sql(`SELECT source_version, ai_state, changed_at, now(), data->'speech' FROM raise112.incident WHERE data->'place'->>'text' LIKE '${place}%'`)}`);
        await nap(3000); // the AI's last reading
        const text = await p.locator("main").innerText();
        ok(`${recording}: ${colour}`, (await p.locator(".r-chip").first().innerText()).toUpperCase().includes(colour), await p.locator(".r-chip").first().innerText());
        ok(`${recording}: the words are there`, words.every((w) => text.toLowerCase().includes(w)));
        ok(`${recording}: nothing is missing`, !text.includes("Parts not understood"));
        ok(`${recording}: fits ${width} wide`, await fits(p));
        await shot(p, `${recording}-${width}-end`);
      } };
    };
    const plan = [["chain-snatching-te", "Demo Market", 390, "ORANGE", ["కత్తి", "knife"]], ["followed-hi", "Demo Bus Stop", 320, "ORANGE", ["पीछा"]], ["house-fire-en", "Demo Colony", 1280, "RED", ["grandmother"]], ["loud-music-mixed", "Demo Nagar", 390, "GREEN", ["గొడవ"]]];
    const watched = [];
    for (const [i, [r, ...x]] of plan.entries()) watched.push([r, await follow(i ? `call_taker-${i + 1}` : "call_taker", r, ...x)]);
    // all four speak at the same time
    await Promise.all(watched.map(async ([r, f], i) => { await nap(i * 1500); await start(r); await f.watch(); }));
    ok("the administrator's page fits", await fits(admin));
    await shot(admin, "administrator-390");
    const list = await api("call_taker", "/incidents");
    ok("nobody was refused for asking too often", refused.length === 0, [...asked].map(([w, n]) => `${w} ${n.reads} reads ${n.writes} writes`).join(", "));
    ok("four calls on the list", list.body.incidents.length === 4);
    ok("no page had a fault", errors.length === 0, errors.join("; "));
    ok("no caller's words in the service's log", !/గొలుసు|పీ|पीछा|grandmother|స్ట్రీట్/.test(logs()));
  } finally {
    await browser.close();
  }
});
end("spoken calls");
