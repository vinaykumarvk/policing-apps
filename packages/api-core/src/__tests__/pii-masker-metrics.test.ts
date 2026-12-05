/**
 * PPB-001 metrics (LLD FR-004 §5.3 AM-PPB001-3): name recall and name-free over-masking of the PII masker on the
 * development set packages/api-core/test/fixtures/pii-names-dev.json (synthetic; tune slice + held-back slice reported
 * separately). Two configurations: the NL-query path (caller allow-terms = dictionary master values) and the document
 * path (no caller allow-terms, built-in lists only). No network, no LLM.
 *
 * Targets (LLD AM-PPB001-3):
 *   Telugu-script name recall               >= 98 %   (asserted on every slice: privacy)
 *   Latin single-token name recall          >= 90 %   (asserted on every slice: privacy)
 *   name-free Telugu queries with any [PERSON_n]  <= 5 %   (asserted on the tune slice)
 *   name-free English queries with any [PERSON_n] <= 10 %  (asserted where present)
 * The held-back slice v2 was scored once (2026-12-05): Telugu recall 100 %, Latin 85.7 %, Telugu over-mask 17 %.
 * Later rule fixes were checked against it, so it is no longer independent; its over-mask is asserted only as a
 * ratchet (<= 17 %, the independent value) and the 5 % target is recorded as NOT met on unseen data (LLD AM-PPB001-3).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { createMaskContext, maskWithContext } from "../llm/pii-masker";

/** Telugu over-mask of held-back v2 at its single independent scoring (ratchet; LLD AM-PPB001-3). */
const HELDBACK_V2_INDEPENDENT_TE_OVERMASK = 17;

type Item = { id: string; split: "tune" | "heldback"; script: "te" | "latin"; kind: "name" | "name_free"; text: string; names: string[] };

const DEV = JSON.parse(readFileSync(join(__dirname, "../../test/fixtures/pii-names-dev.json"), "utf8")) as { items: Item[] };
const SIM = join(__dirname, "../../../../apps/cctns-simulator/data");
const sim = (f: string) => JSON.parse(readFileSync(join(SIM, f), "utf8"));

function dictionaryAllowTerms(): string[] {
  const out = new Set<string>();
  const d = sim("ap-districts.json");
  for (const n of [...d.districts, ...d.ranges]) { out.add(n.name_en.toLowerCase()); out.add(n.name_te); }
  const ch = sim("crime-heads.json");
  for (const c of [...ch.top, ...ch.leaves]) { out.add(c.crime_head_en.toLowerCase()); out.add(c.crime_head_te); }
  for (const a of sim("acts-sections.json").acts) { out.add(String(a.act_name).toLowerCase()); out.add(String(a.act_short).toLowerCase()); }
  return [...out];
}

/** A mention is recalled when none of its tokens of >= 3 code points remains in the masked text. */
const nameTokens = (n: string) => n.split(/[\s.]+/u).filter((t) => [...t].length >= 3);

type Cell = { n: number; ok: number; misses: string[] };
function score(items: Item[], allowTerms: string[]) {
  const cells: Record<string, Cell> = {};
  const cell = (k: string) => (cells[k] ??= { n: 0, ok: 0, misses: [] });
  for (const it of items) {
    const ctx = createMaskContext(`metrics-${it.id}`, { allowTerms });
    const out = maskWithContext(it.text, ctx, { origin: "question" });
    if (it.kind === "name") {
      const c = cell(`${it.script}_recall`);
      for (const nm of it.names) {
        c.n++;
        if (nameTokens(nm).every((t) => !out.includes(t))) c.ok++;
        else c.misses.push(it.id);
      }
    } else {
      const c = cell(`${it.script}_overmask`);
      c.n++;
      if (/\[PERSON_\d+\]/.test(out)) c.misses.push(it.id);
      else c.ok++;
    }
  }
  const pct = (c?: Cell, inverse = false) => (c && c.n ? Math.round((1000 * (inverse ? c.n - c.ok : c.ok)) / c.n) / 10 : NaN);
  return {
    teRecall: pct(cells.te_recall), teMentions: cells.te_recall?.n ?? 0,
    latinRecall: pct(cells.latin_recall), latinMentions: cells.latin_recall?.n ?? 0,
    teOvermask: pct(cells.te_overmask, true), teFree: cells.te_overmask?.n ?? 0,
    enOvermask: pct(cells.latin_overmask, true), enFree: cells.latin_overmask?.n ?? 0,
    misses: Object.fromEntries(Object.entries(cells).map(([k, c]) => [k, c.misses])),
  };
}

describe("PPB-001 name-masking metrics on the development set", () => {
  it("the set has the required size and held-back share", () => {
    const count = (f: (i: Item) => boolean) => DEV.items.filter(f).reduce((a, i) => a + (i.kind === "name" ? i.names.length : 1), 0);
    const teNames = count((i) => i.script === "te" && i.kind === "name");
    const laNames = count((i) => i.script === "latin" && i.kind === "name");
    const teFree = count((i) => i.script === "te" && i.kind === "name_free");
    expect(teNames).toBeGreaterThanOrEqual(150);
    expect(laNames).toBeGreaterThanOrEqual(50);
    expect(teFree).toBeGreaterThanOrEqual(150);
    const held = DEV.items.filter((i) => i.split === "heldback").length;
    expect(held / DEV.items.length).toBeGreaterThanOrEqual(0.3);
  });

  for (const [config, allowTerms] of [["nl-query (dictionary allow-terms)", dictionaryAllowTerms()], ["documents (built-in lists only)", [] as string[]]] as const) {
    for (const split of ["tune", "heldback"] as const) {
      it(`${config} — ${split} slice meets the thresholds`, () => {
        const m = score(DEV.items.filter((i) => i.split === split), allowTerms);
        // evidence line for the exit check / report
        console.log(`PII_NAME_METRICS ${JSON.stringify({ config, split, ...m })}`);
        expect(m.teRecall).toBeGreaterThanOrEqual(98);
        expect(m.latinRecall).toBeGreaterThanOrEqual(90);
        expect(m.teOvermask).toBeLessThanOrEqual(split === "tune" ? 5 : HELDBACK_V2_INDEPENDENT_TE_OVERMASK);
        if (m.enFree) expect(m.enOvermask).toBeLessThanOrEqual(10);
      });
    }
  }
});
