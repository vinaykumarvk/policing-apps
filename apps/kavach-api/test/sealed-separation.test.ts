// TC-004-58 / AT-FR004-17 — the SEALED held-out set is kept separate from every prompt-tuning artefact (LLD FR-004
// §13.1). Normalise (lower-case, strip punctuation and whitespace) every SEALED question and every string under
// apps/kavach-api/prompts/**; the intersection must be empty. The SEALED file is an operator-supplied oracle: this test
// only reads it and FAILS (never skips) while it is absent. The FR-013 `llm-sealed` evaluation_set sha256 check joins
// when FR-013 (register-eval-sets) lands.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SET_FILES } from "../scripts/eval";
import { PROMPTS_DIR } from "../src/query/kavach-nl-deps";

const norm = (s: string) => s.toLowerCase().replace(/[\p{P}\s]+/gu, "");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

function stringsOf(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => stringsOf(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => stringsOf(x, out));
  return out;
}

describe("TC-004-58 sealed separation (AT-FR004-17)", () => {
  it("no SEALED question appears in any prompt or few-shot file", () => {
    expect(existsSync(SET_FILES.SEALED), "operator input missing: eval/sets/sealed.v1.json (held-out SEALED set, 50) is not present").toBe(true);
    const sealedRaw = readFileSync(SET_FILES.SEALED);
    const sealed = (JSON.parse(sealedRaw.toString("utf8")) as Array<{ question: string }>).map((i) => norm(i.question)).filter(Boolean);
    expect(sealed).toHaveLength(50);
    const promptStrings = new Set<string>();
    const promptBlob: string[] = [];
    for (const f of filesUnder(PROMPTS_DIR)) {
      const text = readFileSync(f, "utf8");
      promptBlob.push(norm(text));
      const strings = f.endsWith(".json") ? stringsOf(JSON.parse(text)) : text.split("\n");
      for (const s of strings) promptStrings.add(norm(s));
    }
    const blob = promptBlob.join("\n");
    const leaked = sealed.filter((s) => promptStrings.has(s) || blob.includes(s));
    expect(leaked).toEqual([]);
    console.log(`[AT-FR004-17] sealed sha256 ${createHash("sha256").update(sealedRaw).digest("hex")}`);
  });

  it("the sealed set lives outside the prompt paths", () => {
    expect(path.relative(PROMPTS_DIR, SET_FILES.SEALED).startsWith("..")).toBe(true);
  });
});
