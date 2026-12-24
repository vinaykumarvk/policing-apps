// Scores a reading of calls against labels written by someone who had not seen the word lists. Only totals are reported.
import fs from "node:fs";
import path from "node:path";
import { SAFETY_FACTS, type Understanding } from "../understanding/vocabulary";

export interface LabelledCall {
  id: string;
  lang: "te" | "hi" | "en" | "mixed";
  text: string;
  category: string;
  facts: string[];
  weapon: string | null;
  vehicle: { type: string | null; colour: string | null; number: string | null };
}
export const loadCalls = (name: string): LabelledCall[] => JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", `calls-${name}.json`), "utf8"));

const pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) : 100);

export function scoreCalls(calls: LabelledCall[], read: Map<string, Understanding>) {
  const by = (cs: LabelledCall[]) => ({
    first: pct(cs.filter((c) => read.get(c.id)?.first?.category === c.category).length, cs.length),
    firstOrSecond: pct(cs.filter((c) => [read.get(c.id)?.first?.category, read.get(c.id)?.second?.category].includes(c.category as never)).length, cs.length),
  });
  let found = 0, stated = 0, wrong = 0;
  for (const c of calls) {
    const got = new Set(read.get(c.id)?.facts.map((f) => f.name as string));
    for (const f of SAFETY_FACTS) {
      if (c.facts.includes(f)) stated++, got.has(f) && found++;
      else if (got.has(f)) wrong++;
    }
  }
  return {
    all: by(calls),
    perLanguage: Object.fromEntries((["te", "hi", "en", "mixed"] as const).map((l) => [l, by(calls.filter((c) => c.lang === l))])),
    safetyFacts: { foundPct: pct(found, stated), stated, wronglyReported: wrong },
  };
}
