// Citation post-processing (LLD FR-005 §4.4; AT-FR005-03): after it, every [n] marker in the answer resolves to a
// citation and every citation is referenced by a marker. A citation is always built from the chunk the server
// PROVIDED as excerpt n — never from a chunk id the model wrote (a wrong chunkId with a valid n uses the provided
// chunk), so a model cannot cite a document it was not shown (citation forgery).
import type { RetrievedChunk } from "./retrieval";

export interface Citation { n: number; documentId: string; chunkId: string; title: string; page: number | null; excerpt: string }

export const EXCERPT_MAX = 1200;

export function finaliseCitations(
  answer: string, llmCitations: Array<{ n: number; chunkId: string }>, provided: RetrievedChunk[],
): { answer: string; citations: Citation[] } {
  // 1. valid n → provided chunk (n within 1..K); out-of-range n dropped
  const valid = new Map<number, RetrievedChunk>();
  for (const c of Array.isArray(llmCitations) ? llmCitations : []) {
    const raw = (c as { n?: unknown } | null)?.n;
    const n = typeof raw === "number" ? raw : Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= provided.length) valid.set(n, provided[n - 1]);
  }
  // 2. markers whose number is not valid are removed (with one preceding space)
  const kept = String(answer ?? "").replace(/ ?\[(\d{1,6})\]/g, (m, d: string) => (valid.has(Number(d)) ? m : ""));
  // 3. renumber by first appearance; build citations in that order; unreferenced citations are dropped
  const order: number[] = [];
  for (const m of kept.matchAll(/\[(\d{1,6})\]/g)) {
    const n = Number(m[1]);
    if (!order.includes(n)) order.push(n);
  }
  const renum = new Map(order.map((old, i) => [old, i + 1]));
  const out = kept.replace(/\[(\d{1,6})\]/g, (_m, d: string) => `[${renum.get(Number(d))}]`);
  const citations: Citation[] = order.map((old, i) => {
    const c = valid.get(old)!;
    return { n: i + 1, documentId: c.documentId, chunkId: c.chunkId, title: c.title, page: c.page, excerpt: c.content.slice(0, EXCERPT_MAX) };
  });
  return { answer: out, citations };
}
