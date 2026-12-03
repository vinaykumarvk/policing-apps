// Chunking (LLD FR-005 D-5.7): per PDF page, never across pages (exact page in citations). Sentences — split on
// (?<=[.?!।])\s+ and blank lines — are packed into chunks of ≤ 1000 characters; a longer sentence is hard-split at
// 1000; the last sentence of a chunk (when ≤ 200 characters) is repeated at the start of the next chunk on the same
// page. chunk_no runs 1..N over the document in page order.
import type { PdfPage } from "./pdf-text";

export const CHUNK_MAX = 1000;
export const OVERLAP_MAX = 200;

export interface Chunk { pageNo: number; chunkNo: number; content: string }

export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    for (const s of block.replace(/\s*\n\s*/g, " ").split(/(?<=[.?!।])\s+/)) {
      const t = s.trim();
      if (!t) continue;
      for (let i = 0; i < t.length; i += CHUNK_MAX) out.push(t.slice(i, i + CHUNK_MAX));
    }
  }
  return out;
}

export function chunkPages(pages: PdfPage[]): Chunk[] {
  const chunks: Chunk[] = [];
  let chunkNo = 0;
  for (const page of pages) {
    const sentences = splitSentences(page.text);
    let cur: string[] = [];
    let curLen = 0;
    let fresh = 0; // sentences in `cur` that are not the carried-over overlap
    const flush = () => {
      if (fresh === 0) return;
      chunks.push({ pageNo: page.pageNo, chunkNo: ++chunkNo, content: cur.join(" ") });
      const last = cur[cur.length - 1];
      cur = last.length <= OVERLAP_MAX ? [last] : [];
      curLen = cur.length ? last.length : 0;
      fresh = 0;
    };
    for (const s of sentences) {
      const added = curLen === 0 ? s.length : curLen + 1 + s.length;
      if (added > CHUNK_MAX) {
        if (fresh > 0) flush();
        // the carried overlap does not fit with this sentence: drop it (a chunk never exceeds CHUNK_MAX)
        if (curLen > 0 && curLen + 1 + s.length > CHUNK_MAX) { cur = []; curLen = 0; }
      }
      cur.push(s);
      curLen = curLen === 0 ? s.length : curLen + 1 + s.length;
      fresh++;
    }
    flush();
  }
  return chunks;
}
