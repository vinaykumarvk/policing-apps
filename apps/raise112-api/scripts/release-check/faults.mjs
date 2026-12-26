// One source after another is down, slow or talks nonsense: everything else goes on, in time, and what is missing is said.
// Then everything is down, and then RAISE-112 itself stops in the middle of a call (NFR-1, NFR-2, ACC-E2E-2, ACC-E2E-3).
//   node apps/raise112-api/scripts/release-check/faults.mjs
import { judge, nap, STATIONS, until, withStack } from "./stack.mjs";

const SOURCES = ["calls112", "cctns", "techdatum", "offenders", "cameras", "vehicles", "units"];
const ATTACK = "They are beating a man with iron rods right now, he is bleeding.";
const SNATCH = "Two men on a black motorcycle pulled my gold chain and went towards the flyover. The number ended with 4587.";
// what each answer says of a source, and how long it may take
const ANSWERS = {
  nearby: { body: { radiusM: 3000 }, limit: 5000, of: (b) => Object.fromEntries(b.sources.map((s) => [s.source, s.status])) },
  leads: { body: { purpose: "Release check" }, limit: 5000, of: (b) => ({ offenders: b.source.status }) },
  cameras: { body: {}, limit: 5000, of: (b) => ({ cameras: b.source.status }) },
  patrol: { body: {}, limit: 3000, of: (b) => ({ units: b.source.status }) },
  vehicles: { body: { last4: "4587" }, limit: 5000, of: (b) => ({ vehicles: b.source.status }) },
  routes: { body: {}, limit: 3000, of: () => ({}) },
  view: { body: {}, limit: 3000, of: () => ({}) },
};
const { ok, end } = judge();
const only = process.argv[2]; // one kind of fault, "stop", or "ai" (needs GEMINI_API_KEY; about 80 s, as an unfinished reading is taken again after a minute)
if (only && !["down", "slow", "malformed", "stop", "ai"].includes(only)) throw new Error(`unknown: ${only}`);
if (only === "ai" && !process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is needed");

await withStack({ env: only === "ai" ? {} : { GEMINI_API_KEY: "" } }, async ({ api, sim, sql, startApi, stopApi }) => {
  let n = 0;
  const call = async (text, extra = {}) => {
    const ref = `F-${++n}`;
    await sim("POST", "/feeds/112", { ref, version: 1, channel: "voice", language: "en", text, place: { text: ref, latitude: 17.4412, longitude: 78.4478, accuracyM: 40 }, stationPath: STATIONS[0], ...extra });
    return ref;
  };
  const incident = async (ref) => (await api("supervisor", "/incidents?limit=100")).body.incidents.find((i) => i.data.place?.text === ref);
  const settled = (ref, ms = 30_000) => until(`${ref} is scored and asked for`, async () => { const i = await incident(ref); return i?.data.score && !i.data.score.asking && i; }, ms);
  const set = (sources, fault) => Promise.all(sources.map((s) => sim("PUT", `/faults/${s}`, { fault, delayMs: 20_000 })));
  const whole = (await settled(await call(SNATCH))).data.score;

  for (const fault of ["down", "slow", "malformed"]) {
    if (only && only !== fault) continue;
    for (const source of SOURCES) {
      await set([source], fault);
      const t = Date.now();
      const ref = await call(SNATCH);
      const i = await until("a first score", async () => { const x = await incident(ref); return x?.data.score && x; });
      const first = Date.now() - t;
      const wrong = [];
      if (first > 5000) wrong.push(`first score after ${first} ms`);
      for (const [what, a] of Object.entries(ANSWERS)) {
        const r = await api("supervisor", `/incidents/${i.incidentId}/${what}`, a.body);
        if (r.status !== 200) { wrong.push(`${what}: ${r.status}`); continue; }
        if (r.ms > a.limit) wrong.push(`${what}: ${Math.round(r.ms)} ms`);
        for (const [s, status] of Object.entries(a.of(r.body))) if ((status === "ok") !== (s !== source)) wrong.push(`${what}: ${s} is ${status}`);
      }
      const map = await api("command_centre", "/command/map", { hours: 24 });
      if (map.status !== 200 || map.ms > 5000) wrong.push(`command map: ${map.status}, ${Math.round(map.ms)} ms`);
      for (const s of ["units", "cameras"]) if ((map.body?.around?.[s].status === "ok") !== (s !== source)) wrong.push(`command map: ${s} is ${map.body?.around?.[s].status}`);
      const spots = await api("command_centre", "/command/hotspots", { area: STATIONS[SOURCES.indexOf(source) % STATIONS.length] });
      if (spots.status !== 200) wrong.push(`hotspots: ${spots.status}`);
      const now = (await until("the answers", async () => { const x = await incident(ref); return x.data.score.sources.length && x; }, 15_000)).data.score;
      // a missing source lowers confidence, never the colour (AC-RISK-4)
      if (now.inUse !== whole.inUse) wrong.push(`colour ${now.inUse}, with every source ${whole.inUse}`);
      const mine = now.sources.find((s) => s.source === source);
      if (mine && mine.status !== "ok" && now.confidence >= whole.confidence) wrong.push(`confidence ${now.confidence}, with every source ${whole.confidence}`);
      if (mine?.status === "ok") wrong.push(`the score says that ${source} answered`);
      ok(`${source} ${fault}`, wrong.length === 0, wrong.join("; ") || `first score after ${first} ms, confidence ${now.confidence} (${whole.confidence} with every source)`);
      await set([source], "none");
    }
  }

  if (only === "ai") { // killed while the AI reads: every call is read after all
    await Promise.all(Array.from({ length: 12 }, () => call(SNATCH)));
    const count = (state) => Number(sql(`SELECT count(*) FROM raise112.incident WHERE ai_state = '${state}'`));
    await until("the reading to begin", () => count("RUNNING") > 0, 10_000, 20);
    await stopApi("SIGKILL");
    const cut = count("RUNNING");
    await startApi();
    await until("every call read", () => count("DONE") === n, 110_000, 500).catch(() => undefined);
    ok("calls whose reading was cut off are read after the restart", cut > 0 && count("DONE") === n, `${cut} cut off, ${count("DONE")} of ${n} read`);
  }

  if (!only || only === "stop") {
    await set(SOURCES, "down");
    const t = Date.now();
    const ref = await call(ATTACK, { place: { text: "F-quiet", latitude: 17.3, longitude: 78.3, accuracyM: 30 } });
    const red = await until("the attack", async () => { const x = await incident("F-quiet"); return x?.data.score && x; });
    ok("an armed attack where nothing ever happened is Red with every source down, and the rule is named", red.data.score.inUse === "RED" && red.data.score.floor?.id === "LIFE_DANGER", `${ref} after ${Date.now() - t} ms`);
    await set(SOURCES, "none");

    // the service is killed, not asked to stop, while a call is going on
    const going = await call(SNATCH);
    await stopApi("SIGKILL");
    const sent = await Promise.all([call(ATTACK), sim("POST", "/feeds/112", { ref: going, version: 2, channel: "voice", language: "en", text: `${SNATCH} One of them has a knife.`, place: { text: going, latitude: 17.4412, longitude: 78.4478, accuracyM: 40 }, stationPath: STATIONS[0] })]);
    const took = await sim("GET", "/feeds/112?after=0&limit=100");
    ok("112 goes on while RAISE-112 is stopped", sent[1].status === 201 && took.body.items.length === n + 1);
    await startApi();
    const [missed, later] = await Promise.all([settled(sent[0], 60_000), until("the later version", async () => { const x = await incident(going); return x?.data.weapon === "knife" && x; }, 60_000)]);
    ok("after the restart the missed call and the missed change are there", missed.data.score.inUse === "RED" && later.data.score.inUse === "ORANGE");
    ok("every call once", sql("SELECT count(*) = count(DISTINCT source_ref) AND count(*) = " + n + " FROM raise112.incident") === "t");
    await stopApi("SIGTERM");
    await startApi();
    ok("the audit chain is whole", (await api("administrator", "/audit/check")).body.intact === true);
    await nap(100);
  }
});
end(`faults${only ? ` (${only})` : ""}`);
