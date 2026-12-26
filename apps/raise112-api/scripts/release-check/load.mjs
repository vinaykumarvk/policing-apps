// NFR-3: every time target, for 95 % of calls, with 50 active incidents and 30 officers' screens open.
//   GEMINI_API_KEY=... node apps/raise112-api/scripts/release-check/load.mjs
import { judge, nap, NUMBER, percentile, STATIONS, until, withStack } from "./stack.mjs";

const CALLS = 50;
// every fifth is danger to life, so that packs are made while the rest goes on
const SAID = [
  "They are beating a man with iron rods right now near the bus stop, he is bleeding.",
  "Two men on a black motorcycle pulled my gold chain and went towards the flyover. The number ended with 4587.",
  "A man has been following me since the bus stop and I am alone.",
  "Two men are standing near the bank for an hour, please check once.",
  "My phone was taken by force by a boy who ran away.",
];
const { ok, end } = judge();
const times = {};
const note = (what, ms) => (times[what] ??= []).push(ms);
let failed = 0;

await withStack({}, async ({ api, sim, sql, logs }) => {
  let open = true;
  const timed = async (what, officer, p, body) => { const r = await api(officer, p, body); note(what, r.ms); if (r.status >= 400) { failed++; console.log(`${what}: ${r.status} ${r.body?.error?.code}`); } return r.body; };
  const nth = (role, i) => (i % 10 ? `${role}-${(i % 10) + 1}` : role);

  // the screens that are open all the while: each asks for changes every 5 seconds, and reads again when there are some
  const screens = ["call_taker", "dispatcher", "supervisor"].flatMap((role) => Array.from({ length: 10 }, (_, i) => (async () => {
    await nap(i * 480);
    for (let mark = ""; open; await nap(5000)) {
      const r = await timed("changes", nth(role, i), "/changes");
      if (r?.mark !== mark) await timed("list", nth(role, i), "/incidents");
      mark = r?.mark;
    }
  })()));
  const maps = [0, 1].map(async (i) => { while (open) { await timed("command map", nth("command_centre", i), "/command/map", { hours: 24 }); await timed("hotspots", nth("command_centre", i), "/command/hotspots", {}); await nap(5000); } });

  // 50 calls in ten seconds
  const sent = new Map();
  for (let i = 0; i < CALLS; i++) {
    sent.set(`L-${i}`, Date.now());
    await sim("POST", "/feeds/112", { ref: `L-${i}`, version: 1, channel: "voice", language: "en", callerPhone: "+91 00000 00112", text: SAID[i % 5], place: { text: `Demo place ${i}`, latitude: 17.41 + ((i * 37) % 70) / 1000, longitude: 78.41 + ((i * 53) % 80) / 1000, accuracyM: 50 }, stationPath: STATIONS[i % 5] });
    await nap(200);
  }
  await until("every call read by the AI", () => sql("SELECT count(*) FROM raise112.incident WHERE ai_state IN ('DONE', 'FAILED', 'NONE')") === String(CALLS), 60_000, 500);
  // read from the records of the service itself. The database can run in a machine of its own with its own clock
  const ahead = [0, 0, 0, 0, 0].map(() => { const a = Date.now(); const db = Number(sql("SELECT extract(epoch FROM clock_timestamp()) * 1000")); const b = Date.now(); return { by: db - (a + b) / 2, unsure: (b - a) / 2 }; }).sort((x, y) => x.unsure - y.unsure)[0];
  console.log(`     the database's clock is ${Math.round(ahead.by)} ms ahead, give or take ${Math.round(ahead.unsure)} ms; this is taken off`);
  const rows = (q) => sql(q).split("\n").filter(Boolean).map((l) => l.split("|"));
  const after = (what, q) => { const r = rows(q); for (const [ref, ms] of r) note(what, Number(ms) - ahead.by - sent.get(ref)); if (r.length < CALLS) { failed += CALLS - r.length; console.log(`${what}: only ${r.length} of ${CALLS}`); } };
  after("first score", "SELECT i.source_ref, extract(epoch FROM min(s.at)) * 1000 FROM raise112.incident_score s JOIN raise112.incident i USING (incident_id) GROUP BY 1");
  after("kind of incident", "SELECT i.source_ref, extract(epoch FROM min(c.created_at)) * 1000 FROM raise112.incident_category c JOIN raise112.incident i USING (incident_id) GROUP BY 1");
  const ai = rows("SELECT i.source_ref, extract(epoch FROM min(c.created_at)) * 1000 FROM raise112.incident_category c JOIN raise112.incident i USING (incident_id) WHERE c.origin = 'AI' GROUP BY 1");
  for (const [ref, ms] of ai) note("kind read by the AI", Number(ms) - ahead.by - sent.get(ref));
  if (process.env.GEMINI_API_KEY) ok("the AI read 95 % of the calls", ai.length >= CALLS * 0.95 && Number(sql("SELECT count(*) FROM raise112.incident WHERE ai_state = 'FAILED'")) <= CALLS * 0.05, `${ai.length} of ${CALLS}`);
  const ids = rows("SELECT i.source_ref, i.incident_id FROM raise112.incident i ORDER BY i.received_at").map(([, id]) => id);

  // ten officers at once work through all of them
  const work = ids.map((id, i) => ({ id, i }));
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let w; (w = work.shift()); ) {
      const [dispatcher, supervisor, p] = [nth("dispatcher", w.i), nth("supervisor", w.i), `/incidents/${w.id}`];
      await timed("incident page", dispatcher, `${p}/view`, {});
      await timed("crime nearby", supervisor, `${p}/nearby`, { radiusM: 3000 });
      await timed("patrol units", dispatcher, `${p}/patrol`, {});
      await timed("routes", dispatcher, `${p}/routes`, {});
      await timed("cameras", supervisor, `${p}/cameras`, {});
      await timed("suspect leads", supervisor, `${p}/leads`, { purpose: "Release check" });
      await timed("vehicle search", dispatcher, `${p}/vehicles`, { last4: "4587" });
    }
  }));

  // 20 watched vehicles, each seen by a camera
  const plates = [...new Set((await sim("POST", "/sources/vehicles/query", { incidentId: "x", at: new Date().toISOString(), category: null, location: { latitude: 17.44, longitude: 78.45, radiusM: 9000 } })).body.records.map((r) => r.data.registration))].slice(0, 20);
  for (const [i, registration] of plates.entries()) await timed("watch started", nth("supervisor", i), `/incidents/${ids[i]}/watches`, { registration, reason: "Release check" });
  await nap(2000);
  await Promise.all(plates.map(async (registration, i) => {
    await nap(i * 250);
    const [who, p] = [nth("supervisor", i), `/incidents/${ids[i]}/state`];
    const before = (await api(who, p)).body.sightings;
    const t = Date.now();
    await sim("POST", "/scenarios/sighting", { registration, latitude: 17.45, longitude: 78.46 });
    await until("the sighting", async () => (await api(who, p)).body.sightings > before, 15_000, 100).then(() => note("camera sighting", Date.now() - t), () => failed++);
  }));

  // packs were asked for when the colour became Red
  await until("the packs", () => sql("SELECT count(*) FROM raise112.investigation_pack WHERE made_at IS NULL") === "0", 30_000, 500).catch(() => failed++);
  for (const [ref, ms] of rows("SELECT i.source_ref, extract(epoch FROM p.made_at) * 1000 FROM raise112.investigation_pack p JOIN raise112.incident i USING (incident_id) WHERE p.made_at IS NOT NULL")) note("investigation pack", Number(ms) - ahead.by - sent.get(ref));
  open = false;
  await Promise.all([...screens, ...maps]);

  const LIMITS = { "first score": 5000, "kind of incident": 3000, "kind read by the AI": 3000, "crime nearby": 5000, "patrol units": 3000, "camera sighting": 5000, "investigation pack": 30_000 };
  for (const [what, all] of Object.entries(times)) {
    const [p50, p95, max] = [0.5, 0.95, 1].map((q) => Math.round(percentile(all, q)));
    const line = `n ${all.length}, half within ${p50} ms, 95 % within ${p95} ms, longest ${max} ms`;
    if (LIMITS[what]) ok(`${what} within ${LIMITS[what] / 1000} s`, p95 <= LIMITS[what], line);
    else console.log(`     ${what}: ${line}`);
  }
  for (const what of Object.keys(LIMITS)) if (!times[what] && (what !== "kind read by the AI" || process.env.GEMINI_API_KEY)) ok(`${what} was measured`, false);
  ok("nothing was refused or lost", failed === 0, `${failed}`);
  ok("ten packs, one for each call about danger to life", times["investigation pack"]?.length === CALLS / 5, `${times["investigation pack"]?.length}`);
  const said = logs().split("\n").filter((l) => NUMBER.test(l) || /iron rods|gold chain|ended with|\b4587\b/.test(l));
  ok("no number and no words of a call in the logs", said.length === 0, said[0]?.slice(0, 300));
});
end("load");
