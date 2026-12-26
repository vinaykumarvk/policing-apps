// Plays the demo's spoken calls in real time through the simulator, the database, the speech service and the AI:
//   bash apps/raise112-api/scripts/testdb.sh starts a database; or give RAISE112_DATABASE_URL of an empty, migrated one, then
//   npx tsx apps/raise112-api/scripts/measure-speech.ts
// Needs GEMINI_API_KEY and GEMINI_MODEL. Computer voices on a quiet line: real calls are harder, and this says nothing about them.
import pg from "pg";
import type { SourceConfig } from "@puda/api-integrations";
import { RECORDINGS } from "../../raise112-simulator/src/recordings";
import { buildSimulator } from "../../raise112-simulator/src/server";
import { listen, newListening } from "../src/speech/listen";
import { createTranscriber } from "../src/speech/transcribe";
import { createRaiseLlm, startReading } from "../src/understanding/ai";

const BANDS = ["none", "GREEN", "YELLOW", "ORANGE", "RED"];
const words = (s: string) => s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
/** Wrong, missing and extra words, as a share of the true ones. Another spelling counts as wrong. */
function wordErrors(truth: string[], heard: string[]): number {
  let row = heard.map((_, i) => i + 1);
  row.unshift(0);
  truth.forEach((t, i) => {
    const next = [i + 1];
    heard.forEach((h, j) => next.push(Math.min(row[j] + (t === h ? 0 : 1), row[j + 1] + 1, next[j] + 1)));
    row = next;
  });
  return row[heard.length] / truth.length;
}

async function main(): Promise<void> {
  const KEY = "k".repeat(40);
  const pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL });
  const sim = buildSimulator({ key: KEY });
  const feed: SourceConfig = { baseUrl: await sim.listen({ port: 0, host: "127.0.0.1" }), key: KEY, mode: "simulator" };
  const o = { feed, area: "ts.com_demo", ai: true, transcribe: createTranscriber({ key: process.env.GEMINI_API_KEY ?? "", pool }) };
  const names = Object.keys(RECORDINGS);
  const refs = new Map<string, { name: string; at: number }>();
  for (const name of names) {
    const r = await sim.inject({ method: "POST", url: "/scenarios/spoken-call", headers: { authorization: `Bearer ${KEY}` }, payload: { recording: name } });
    refs.set(r.json().ref, { name, at: Date.now() });
  }
  const [l, llm, reading] = [newListening(), createRaiseLlm(pool), new Set<Promise<void>>()];
  const story = new Map<string, string[]>(names.map((n) => [n, []]));
  const last = new Map<string, string>();
  const delays: number[] = [];
  const heardOf = new Map<string, number>();
  const until = Date.now() + 40_000;
  while (Date.now() < until) {
    await listen(pool, o, l);
    await startReading(pool, llm, reading);
    const rows = (await pool.query("SELECT source_ref, risk_rank, category, ai_state, data->>'transcript' AS text, data->'speech' AS speech, (SELECT string_agg(name || '=' || value, ' ' ORDER BY name) FROM raise112.incident_fact f WHERE f.incident_id = i.incident_id) AS facts FROM raise112.incident i")).rows;
    for (const r of rows) {
      const { name, at } = refs.get(r.source_ref)!;
      const t = Date.now() - at;
      if (r.speech.heardMs > (heardOf.get(name) ?? 0)) {
        heardOf.set(name, r.speech.heardMs);
        delays.push(t - (r.speech.heardMs - 200)); // the phrase's last word was said 200 ms before its end
      }
      const now = `${BANDS[r.risk_rank]} ${r.category ?? "-"} | ${r.text.split("\n").at(-1)} | ${r.facts ?? ""} | ai ${r.ai_state} ${r.speech.state}`;
      if (last.get(name) !== now) story.get(name)!.push(`${(t / 1000).toFixed(1).padStart(5)} s  ${now}`);
      last.set(name, now);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  await Promise.all([...l.now.values(), ...reading]);
  for (const [name, lines] of story) {
    const text = (await pool.query("SELECT data->>'transcript' AS text FROM raise112.incident WHERE source_ref = $1", [[...refs].find(([, x]) => x.name === name)![0]])).rows[0].text as string;
    const truth = RECORDINGS[name].lines.filter(([who]) => who === "caller").flatMap(([, x]) => words(x));
    process.stdout.write(`\n== ${name}: ${Math.round(100 * wordErrors(truth, words(text)))} % of words written differently\n${lines.join("\n")}\n`);
  }
  delays.sort((a, b) => a - b);
  process.stdout.write(`\nlast word of a phrase to text saved, ms: median ${delays[delays.length >> 1]}, slowest ${delays.at(-1)}, phrases ${delays.length}\n`);
  await sim.close();
  await pool.end();
}
void main();
