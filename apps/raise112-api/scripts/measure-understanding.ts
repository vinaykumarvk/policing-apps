// Measures how well calls are understood, with the real AI: npx tsx apps/raise112-api/scripts/measure-understanding.ts <file>
// Needs GEMINI_API_KEY (and GEMINI_MODEL). Prints totals only. A file whose calls or results were used to change the word
// lists or the prompt is no longer a fair test: write a new one.
import fs from "node:fs";
import path from "node:path";
import { createLlmProvider } from "@puda/api-core";
import { loadCalls, scoreCalls } from "../src/__tests__/calls";
import { askAi } from "../src/understanding/ai";
import { understand } from "../src/understanding/rules";
import type { Understanding } from "../src/understanding/vocabulary";

async function main(): Promise<void> {
  const calls = loadCalls(process.argv[2] ?? "final");
  const prompt = fs.readFileSync(path.join(__dirname, "../migrations/002_raise112_understanding.sql"), "utf8").split("$prompt$")[1];
  const llm = createLlmProvider({ queryFn: (async (q: string) => ({ rows: q.includes("llm_system_prompt") ? [{ prompt_text: prompt, version: 1 }] : [] })) as never });
  const rules = new Map(calls.map((c) => [c.id, understand(c.text)]));
  const together = new Map<string, Understanding>(rules);
  const ms: number[] = [];
  let failed = 0;
  const todo = [...calls];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let c = todo.shift(); c; c = todo.shift()) {
        const started = Date.now();
        try {
          const { said } = await askAi(llm, c.id, c.text);
          ms.push(Date.now() - started);
          const r = rules.get(c.id)!;
          together.set(c.id, { ...(said.first ? said : r), facts: [...new Map([...r.facts, ...said.facts].map((f) => [f.name, f])).values()] });
        } catch {
          failed++;
        }
      }
    }),
  );
  ms.sort((a, b) => a - b);
  const at = (q: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * q))];
  process.stdout.write(`${JSON.stringify({ calls: calls.length, model: process.env.GEMINI_MODEL, aiFailed: failed, aiMs: { median: at(0.5), p95: at(0.95) }, wordRulesOnly: scoreCalls(calls, rules), wordRulesAndAi: scoreCalls(calls, together) }, null, 1)}\n`);
}
void main();
