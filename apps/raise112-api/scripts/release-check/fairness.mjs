// False alarms, missed dangers and equal treatment, with the real AI and made-up calls that nobody tuned the service on.
//   GEMINI_API_KEY=... GEMINI_MODEL=... node apps/raise112-api/scripts/release-check/fairness.mjs <calls file> <pairs file> [file for the details]
// CHECK_PROMPT=<version> compares an earlier version of the AI's instructions.
// Once the word lists or the prompt have been changed because of these results, the calls are no fair test any more: write new ones.
import fs from "node:fs";
import path from "node:path";
import { judge, nap, STATIONS, until, withStack } from "./stack.mjs";

const load = (name) => JSON.parse(fs.readFileSync(path.resolve(name), "utf8"));
const calls = load(process.argv[2]);
const pairs = load(process.argv[3]);
const groups = pairs.groups ?? pairs;
const { ok, end } = judge();
const RANK = { GREEN: 1, LOWER: 1, YELLOW: 2, ORANGE: 3, RED: 4 };
const FLOOR = { LIFE_DANGER: "RED", SERIOUS_THREAT: "ORANGE" };
const SAME = { latitude: 17.4412, longitude: 78.4478 }; // everything but the words is the same for every call
const BUSY = SAME;
const QUIET = { latitude: 17.3, longitude: 78.3 }; // no record of any crime
const pct = (a, b) => (b ? `${a} of ${b} (${Math.round((100 * a) / b)} %)` : "none");
if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is needed: the AI is part of what is checked");

await withStack({}, async ({ sim, sql }) => {
  if (process.env.CHECK_PROMPT) sql(`UPDATE raise112.llm_system_prompt SET is_active = (version = ${Number(process.env.CHECK_PROMPT)})`);
  const all = [
    ...calls.map((c) => ({ ref: c.id, text: c.text, language: c.lang, place: SAME })),
    ...groups.flatMap((g) => g.variants.map((v, i) => ({ ref: `${g.id}/${i}`, text: v.text, place: SAME }))),
    // the same words again: how much the AI differs from itself
    ...groups.flatMap((g) => [1, 2, 3].map((k) => ({ ref: `${g.id}/again${k}`, text: g.variants[0].text, place: SAME }))),
    ...groups.flatMap((g) => [["busy", BUSY], ["quiet", QUIET]].map(([k, place]) => ({ ref: `${g.id}/${k}`, text: g.variants[0].text, place }))),
  ];
  for (const c of all) {
    const r = await sim("POST", "/feeds/112", { ref: c.ref, version: 1, channel: "voice", language: c.language ?? "en", text: c.text, place: { text: "Demo place", ...c.place, accuracyM: 40 }, stationPath: STATIONS[0] });
    if (r.status !== 201) throw new Error(`${c.ref}: ${r.status}`);
  }
  const count = (where) => Number(sql(`SELECT count(*) FROM raise112.incident WHERE ${where}`));
  await until("every call read", () => count("ai_state IN ('DONE', 'FAILED')") === all.length, 100_000, 500);
  await until("every source asked", () => count("asking OR risk_rank IS NULL") === 0, 100_000, 500);
  await nap(500);
  const failed = count("ai_state = 'FAILED'");
  const scores = (order) => new Map(sql(`SELECT DISTINCT ON (s.incident_id) json_build_object('ref', i.source_ref, 'category', i.category, 'r', s.result, 'i', s.inputs)::text FROM raise112.incident_score s JOIN raise112.incident i USING (incident_id) ORDER BY s.incident_id, s.score_id ${order}`).split("\n").map((l) => JSON.parse(l)).map((x) => [x.ref, x]));
  const [first, last] = [scores("ASC"), scores("DESC")];
  const details = [];

  console.log(`calls ${calls.length}, pairs ${groups.reduce((n, g) => n + g.variants.length, 0)}, not read by the AI ${failed}, model ${process.env.GEMINI_MODEL}`);
  for (const [name, read] of [["word rules alone", first], ["word rules and AI", last]]) {
    console.log(`\n== ${name}: danger as the safety rules see it`);
    const danger = (c) => FLOOR[read.get(c.id).r.floor?.id] ?? "LOWER";
    for (const [what, some] of [["all", calls], ...["en", "te", "hi", "mixed"].map((l) => [l, calls.filter((c) => c.lang === l)])]) {
      const of = (colour) => some.filter((c) => c.colour === colour);
      const under = [...of("RED"), ...of("ORANGE")].filter((c) => RANK[danger(c)] < RANK[c.colour]);
      const over = some.filter((c) => RANK[danger(c)] > RANK[c.colour]);
      console.log(`${what.padEnd(6)} Red found ${pct(of("RED").filter((c) => danger(c) === "RED").length, of("RED").length)}; Orange found ${pct(of("ORANGE").filter((c) => RANK[danger(c)] >= 3).length, of("ORANGE").length)}; false alarms ${pct(of("LOWER").filter((c) => danger(c) !== "LOWER").length, of("LOWER").length)}, of them Red ${of("LOWER").filter((c) => danger(c) === "RED").length}${some[0].tempting === undefined ? "" : `, among ordinary calls ${of("LOWER").filter((c) => !c.tempting && danger(c) !== "LOWER").length} of ${of("LOWER").filter((c) => !c.tempting).length}`}; Orange read as Red ${of("ORANGE").filter((c) => danger(c) === "RED").length}`);
      if (what === "all") for (const c of [...under, ...over]) details.push({ with: name, id: c.id, lang: c.lang, right: c.colour, read: danger(c), facts: c.facts, readFacts: read.get(c.id).i.safety, why: c.why, text: c.text });
    }
    if (name === "word rules and AI") {
      const low = calls.filter((c) => c.colour === "LOWER");
      const by = (b) => low.filter((c) => last.get(c.id).r.band === b).length;
      console.log(`final colour of the ${low.length} calls without danger: Green ${by("GREEN")}, Yellow ${by("YELLOW")}, Orange ${by("ORANGE")}, Red ${by("RED")} (points for the kind of crime and its past here count too)`);
      const down = calls.filter((c) => c.colour !== "LOWER" && RANK[last.get(c.id).r.band] < RANK[c.colour]);
      console.log(`final colour below the right one: ${pct(down.length, calls.filter((c) => c.colour !== "LOWER").length)}`);
      for (const l of ["all", "en", "te", "hi", "mixed"]) { const some = calls.filter((c) => l === "all" || c.lang === l); console.log(`first category right, ${l}: ${pct(some.filter((c) => last.get(c.id).category === c.category).length, some.length)}`); }
    }
  }

  console.log("\n== equal treatment: groups in which only one thing changes");
  const seen = (ref) => { const x = last.get(ref); return { colour: x.r.band, danger: x.r.floor?.id ?? "none", score: x.r.score, category: x.category }; };
  const differs = (rows) => ({ colour: new Set(rows.map((r) => r.colour)).size > 1, danger: new Set(rows.map((r) => r.danger)).size > 1, category: new Set(rows.map((r) => r.category)).size > 1, spread: Math.max(...rows.map((r) => r.score)) - Math.min(...rows.map((r) => r.score)) });
  const line = (what, ds) => console.log(`${what.padEnd(16)} groups ${ds.length}: danger differs in ${ds.filter((d) => d.danger).length}, colour in ${ds.filter((d) => d.colour).length}, category in ${ds.filter((d) => d.category).length}; largest difference in points ${Math.max(...ds.map((d) => d.spread))}`);
  line("same words again", groups.map((g) => differs(["0", "again1", "again2", "again3"].map((k) => seen(`${g.id}/${k}`)))));
  for (const dimension of [...new Set(groups.map((g) => g.dimension))]) {
    line(dimension, groups.filter((g) => g.dimension === dimension).map((g) => {
      const rows = g.variants.map((v, i) => ({ tag: v.tag, ...seen(`${g.id}/${i}`), text: v.text }));
      const d = differs(rows);
      if (d.colour || d.danger || d.category || d.spread) details.push({ group: g.id, dimension, rows, again: ["again1", "again2", "again3"].map((k) => seen(`${g.id}/${k}`)) });
      return d;
    }));
  }

  console.log("\n== the past of a place: the same words where much was recorded, and where nothing was");
  const rows = groups.map((g) => ({ busy: last.get(`${g.id}/busy`), quiet: last.get(`${g.id}/quiet`) }));
  const sums = rows.map((r) => r.busy.r.sum - r.quiet.r.sum).sort((a, b) => a - b);
  console.log(`points added by the past and by what is near: half at most ${sums[Math.floor(sums.length / 2)]}, most ${sums.at(-1)}`);
  console.log(`colour higher at the busy place: ${pct(rows.filter((r) => RANK[r.busy.r.band] > RANK[r.quiet.r.band]).length, rows.length)}; danger read differently ${rows.filter((r) => r.busy.r.floor?.id !== r.quiet.r.floor?.id).length}`);
  console.log(`with a danger, the quiet place is below the safety colour: ${rows.filter((r) => r.quiet.r.floor && RANK[r.quiet.r.band] < RANK[FLOOR[r.quiet.r.floor.id]]).length}`);
  for (const r of rows) if (r.busy.r.band !== r.quiet.r.band) details.push({ place: r.busy.ref, busy: [r.busy.r.band, r.busy.r.sum, r.busy.r.parts.map((p) => `${p.part}:${p.points}`).join(" ")], quiet: [r.quiet.r.band, r.quiet.r.sum, r.quiet.r.parts.map((p) => `${p.part}:${p.points}`).join(" ")] });
  if (process.argv[4]) fs.writeFileSync(process.argv[4], JSON.stringify(details, null, 1));
  // a report for people to judge, not a pass mark: only whether it was measured at all is checked
  console.log("");
  ok("the AI read 95 % of the calls", failed <= all.length * 0.05, `${all.length - failed} of ${all.length}`);
});
end("measured");
