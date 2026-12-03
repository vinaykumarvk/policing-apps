// TS-FR005-INT-01 (unit part) — citation post-processing (lld/FR-005.md §4.4; TC-005-08, AT-FR005-03) and chunking
// (D-5.7). Every [n] marker resolves; every citation is referenced; citations come only from server-provided chunks.
import { describe, expect, it } from "vitest";
import { finaliseCitations, EXCERPT_MAX } from "../src/query/citations";
import type { RetrievedChunk } from "../src/query/retrieval";
import { chunkPages, CHUNK_MAX, OVERLAP_MAX, splitSentences } from "../src/documents/chunker";

const chunk = (i: number, content = `content of chunk ${i}`): RetrievedChunk => ({
  chunkId: `00000000-0000-4000-8000-00000000000${i}`, documentId: `10000000-0000-4000-8000-00000000000${i}`, title: `Doc ${i}`, page: i, content, score: 0.01,
});
const SIX = [1, 2, 3, 4, 5, 6].map((i) => chunk(i));

describe("TC-005-08 / AT-FR005-03 citation clean-up", () => {
  it("markers [3] [1] [9]; citations n=1 (wrong chunkId), n=3, n=5 (uncited); K=6 → [1] [2], [9] removed, old 3 → n1, old 1 → n2, old 5 dropped", () => {
    const r = finaliseCitations("Alpha [3]. Beta [1]. Gamma [9].", [
      { n: 1, chunkId: "ffffffff-ffff-4fff-8fff-ffffffffffff" }, { n: 3, chunkId: SIX[2].chunkId }, { n: 5, chunkId: SIX[4].chunkId },
    ], SIX);
    expect(r.answer).toBe("Alpha [1]. Beta [2]. Gamma.");
    expect(r.citations.map((c) => [c.n, c.chunkId])).toEqual([[1, SIX[2].chunkId], [2, SIX[0].chunkId]]);
    // the wrong chunkId of n=1 is replaced by the PROVIDED chunk 1 (citation forgery impossible)
    expect(r.citations[1]).toMatchObject({ documentId: SIX[0].documentId, title: "Doc 1", page: 1, excerpt: "content of chunk 1" });
  });

  it("every marker resolvable and every citation referenced, for random inputs", () => {
    for (let t = 0; t < 200; t++) {
      const ns = Array.from({ length: 5 }, () => Math.floor(Math.random() * 10) - 1);
      const answer = ns.map((n, i) => `S${i} [${n}].`).join(" ");
      const cites = Array.from({ length: 4 }, () => ({ n: Math.floor(Math.random() * 9), chunkId: "x" }));
      const r = finaliseCitations(answer, cites, SIX);
      const markers = [...r.answer.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
      for (const m of markers) expect(r.citations.some((c) => c.n === m)).toBe(true);
      for (const c of r.citations) expect(markers).toContain(c.n);
      expect(r.citations.map((c) => c.n)).toEqual(r.citations.map((_, i) => i + 1));
    }
  });

  it("no valid citation → no marker left and citations [] (the pipeline then shows docs.not_found, D-5.6)", () => {
    const r = finaliseCitations("Section 303 says something [1].", [], SIX);
    expect(r).toEqual({ answer: "Section 303 says something.", citations: [] });
    expect(finaliseCitations("x [7]", [{ n: 7, chunkId: "a" }], SIX).citations).toEqual([]); // n outside 1..K
  });

  it("excerpt ≤ 1200 characters (contract Citation.excerpt)", () => {
    const long = chunk(1, "x".repeat(5000));
    const r = finaliseCitations("A [1].", [{ n: 1, chunkId: long.chunkId }], [long]);
    expect(r.citations[0].excerpt.length).toBe(EXCERPT_MAX);
  });
});

describe("D-5.7 chunking (TC-005-24 invariants)", () => {
  it("per page, ≤ 1000 chars, chunk_no contiguous from 1, overlap sentence ≤ 200 repeated on the same page only", () => {
    const sentence = (p: number, i: number) => `Page ${p} sentence ${i} explains a procedure step in some detail for the officer.`;
    const pages = [1, 2].map((p) => ({ pageNo: p, text: Array.from({ length: 40 }, (_, i) => sentence(p, i)).join(" ") }));
    const chunks = chunkPages(pages);
    expect(chunks.length).toBeGreaterThan(4);
    expect(chunks.map((c) => c.chunkNo)).toEqual(chunks.map((_, i) => i + 1));
    for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(CHUNK_MAX);
    for (const c of chunks) expect(c.content).toMatch(new RegExp(`^Page ${c.pageNo} `)); // never across pages
    const p1 = chunks.filter((c) => c.pageNo === 1);
    for (let i = 1; i < p1.length; i++) {
      const prevLast = splitSentences(p1[i - 1].content).at(-1)!;
      expect(prevLast.length).toBeLessThanOrEqual(OVERLAP_MAX);
      expect(p1[i].content.startsWith(prevLast)).toBe(true);
    }
  });

  it("a sentence longer than 1000 characters is hard-split; Telugu danda ends a sentence", () => {
    const chunks = chunkPages([{ pageNo: 1, text: "y".repeat(2500) }]);
    expect(chunks.map((c) => c.content.length)).toEqual([1000, 1000, 500]);
    expect(splitSentences("మొదటి వాక్యం। రెండవ వాక్యం.")).toEqual(["మొదటి వాక్యం।", "రెండవ వాక్యం."]);
  });
});
