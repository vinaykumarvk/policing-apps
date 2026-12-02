/** FR-002-tests TC-001..TC-003 (TS-FR002-UNIT-01; LLD FR-002 D-7). */
import { describe, expect, it } from "vitest";
import { Alias } from "../generator/alias";
import { fnv1a32, stream, streamSeed } from "../generator/prng";

describe("PRNG (D-7)", () => {
  it("TC-001 stream(42,'train','careers') first 5 next() equal the committed golden uint32 values", () => {
    const r = stream(42, "train", "careers");
    // computed once from the reference implementation (src/generator/prng.ts) and committed here
    expect([1, 2, 3, 4, 5].map(() => r.next())).toEqual([372655602, 4097013315, 2740706676, 992928990, 2710421573]);
    expect(streamSeed(42, "train", "careers")).toBe(fnv1a32("42|train|careers"));
    expect(fnv1a32("")).toBe(0x811c9dc5); // FNV-1a offset basis
  });

  it("TC-002 streams are independent of draw order", () => {
    const a = stream(42, "train", "background");
    const seqA = Array.from({ length: 1000 }, () => a.next());
    const c = stream(42, "train", "careers");
    for (let i = 0; i < 5000; i++) c.next();
    const b = stream(42, "train", "background");
    expect(Array.from({ length: 1000 }, () => b.next())).toEqual(seqA);
    expect(stream(42, "holdout", "background").next()).not.toBe(seqA[0]);
  });

  it("TC-003 Poisson / normal / alias sanity over 100 000 draws", () => {
    const r = stream(1, "train", "tc003");
    for (const lambda of [0.5, 5, 50]) {
      let s = 0;
      for (let i = 0; i < 100000; i++) s += r.poisson(lambda);
      expect(Math.abs(s / 100000 - lambda) / lambda).toBeLessThan(0.01);
    }
    let sn = 0;
    let sq = 0;
    for (let i = 0; i < 100000; i++) {
      const x = r.normal(10, 2);
      sn += x;
      sq += (x - 10) ** 2;
    }
    expect(Math.abs(sn / 100000 - 10)).toBeLessThan(0.1);
    expect(Math.abs(Math.sqrt(sq / 100000) - 2) / 2).toBeLessThan(0.01);
    const w = [0.5, 0.2, 0.15, 0.1, 0.05];
    const al = new Alias(w);
    const counts = new Array(w.length).fill(0);
    for (let i = 0; i < 100000; i++) counts[al.draw(r)]++;
    counts.forEach((c, i) => expect(Math.abs(c / 100000 - w[i])).toBeLessThan(0.01));
  });
});
