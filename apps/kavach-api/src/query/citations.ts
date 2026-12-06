// Citation post-processing (LLD FR-005 §4.4; AT-FR005-03): after it, every [n] marker in the answer resolves to a
// citation and every citation is referenced by a marker. A citation is always built from the chunk the server
// PROVIDED as excerpt n — never from a chunk id the model wrote (a wrong chunkId with a valid n uses the provided
// chunk), so a model cannot cite a document it was not shown (citation forgery).
// AM-RBP17: grouped markers ([1, 2], [1;2], [1-3], [1–3], [1, 3-4], [Excerpt 2]) are split into single markers
// before the clean-up, and an in-range marker counts as a citation of the excerpt the server supplied under that
// number even when the model left it out of its citations list. Only numbers 1..K are ever accepted; nothing else is
// turned into a citation.
import type { RetrievedChunk } from "./retrieval";

export interface Citation { n: number; documentId: string; chunkId: string; title: string; page: number | null; excerpt: string }

export const EXCERPT_MAX = 1200;
/** a range marker [a-b] is expanded only when it spans at most this many numbers (else it is ordinary text) */
export const RANGE_MAX = 20;

const NUM_ITEM = String.raw`\d{1,6}(?:\s*[-–]\s*\d{1,6})?`;
/** [1, 2] / [1;2] / [1-3] / [1–3] / [1, 3-4] / [Excerpt 1] / [excerpts 1, 2] — one bracket group of numbers */
const GROUP_RE = new RegExp(String.raw`\[\s*(?:excerpts?\s*)?(${NUM_ITEM}(?:\s*[,;]\s*${NUM_ITEM})*)\s*\]`, "gi");
const SINGLE_RE = /\[(\d{1,6})\]/g;

/** Numbers of one bracket group, ranges expanded; null when the group is not a citation group (bad or huge range). */
export function groupNumbers(inner: string): number[] | null {
  const out: number[] = [];
  for (const item of inner.split(/[,;]/)) {
    const m = /^\s*(\d{1,6})(?:\s*[-–]\s*(\d{1,6}))?\s*$/.exec(item);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (b < a || b - a + 1 > RANGE_MAX) return null;
    for (let n = a; n <= b; n++) if (!out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Rewrites every grouped marker as single markers ([1, 3-4] → [1][3][4]). A group none of whose numbers is an excerpt
 * number 1..k (e.g. "[2019-2024]") is not a citation and stays as written; a plain [n] is left for the clean-up.
 */
export function splitGroupedMarkers(answer: string, k: number): string {
  return answer.replace(GROUP_RE, (whole, inner: string) => {
    const ns = groupNumbers(inner);
    if (!ns) return whole;
    const isPlainSingle = /^\[\d{1,6}\]$/.test(whole);
    if (isPlainSingle) return whole;
    if (!ns.some((n) => n >= 1 && n <= k)) return whole;
    return ns.map((n) => `[${n}]`).join("");
  });
}

export function finaliseCitations(
  answer: string, llmCitations: Array<{ n: number; chunkId: string }>, provided: RetrievedChunk[],
): { answer: string; citations: Citation[] } {
  const k = provided.length;
  const text = splitGroupedMarkers(String(answer ?? ""), k);
  const inRange = (n: number) => Number.isInteger(n) && n >= 1 && n <= k;
  // 1. valid n → provided chunk (n within 1..K): every in-range n the model listed, and every in-range marker it
  //    wrote (AM-RBP17); out-of-range n dropped
  const valid = new Map<number, RetrievedChunk>();
  for (const c of Array.isArray(llmCitations) ? llmCitations : []) {
    const raw = typeof c === "number" ? c : (c as { n?: unknown } | null)?.n;
    const n = typeof raw === "number" ? raw : Number(raw);
    if (inRange(n)) valid.set(n, provided[n - 1]);
  }
  for (const m of text.matchAll(SINGLE_RE)) {
    const n = Number(m[1]);
    if (inRange(n)) valid.set(n, provided[n - 1]);
  }
  // 2. markers whose number is not valid are removed (with one preceding space)
  const kept = text.replace(/ ?\[(\d{1,6})\]/g, (m, d: string) => (valid.has(Number(d)) ? m : ""));
  // 3. renumber by first appearance; build citations in that order; unreferenced citations are dropped
  const order: number[] = [];
  for (const m of kept.matchAll(SINGLE_RE)) {
    const n = Number(m[1]);
    if (!order.includes(n)) order.push(n);
  }
  const renum = new Map(order.map((old, i) => [old, i + 1]));
  const out = kept.replace(SINGLE_RE, (_m, d: string) => `[${renum.get(Number(d))}]`);
  const citations: Citation[] = order.map((old, i) => {
    const c = valid.get(old)!;
    return { n: i + 1, documentId: c.documentId, chunkId: c.chunkId, title: c.title, page: c.page, excerpt: c.content.slice(0, EXCERPT_MAX) };
  });
  return { answer: out, citations };
}
