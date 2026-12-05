// Hybrid retrieval (LLD FR-005 §4.5, D-5.2): vector top 20 (cosine on the masked question's embedding, same
// embedding_model) + lexical top 20 (plainto_tsquery('simple', …) on content_tsv), fused by reciprocal-rank fusion
// Σ 1/(60 + rank), ties by chunkId, top 6. Both searches run in one READ ONLY transaction with a 3 s statement timeout;
// an embedding failure or any search error is RetrievalUnavailableError (AMB-06). Every value is a bind parameter.
import type { Pool } from "pg";
import { isLlmUnavailableError, logWarn, type LlmProvider, type MaskContext } from "@puda/api-core";

export interface RetrievedChunk { chunkId: string; documentId: string; title: string; page: number | null; content: string; score: number }

export class RetrievalUnavailableError extends Error {
  readonly code = "RETRIEVAL_UNAVAILABLE" as const;
  constructor(readonly why: string) {
    super(`RETRIEVAL_UNAVAILABLE: ${why}`);
    this.name = "RetrievalUnavailableError";
  }
}

export const VECTOR_K = 20;
export const LEXICAL_K = 20;
export const FUSED_K = 6;
export const RRF_K = 60;
export const RETRIEVAL_STATEMENT_TIMEOUT_MS = 3000;

export const SQL_VECTOR = `
SELECT c.chunk_id, c.document_id, d.title, c.page_no, c.content
  FROM kavach.document_chunk c JOIN kavach.document d ON d.document_id = c.document_id
 WHERE c.embedding_model = $2
 ORDER BY c.embedding <=> $1::vector
 LIMIT ${VECTOR_K}`;

export const SQL_LEXICAL = `
SELECT c.chunk_id, c.document_id, d.title, c.page_no, c.content
  FROM kavach.document_chunk c JOIN kavach.document d ON d.document_id = c.document_id, plainto_tsquery('simple', $1) q
 WHERE c.content_tsv @@ q
 ORDER BY ts_rank_cd(c.content_tsv, q) DESC, c.chunk_id
 LIMIT ${LEXICAL_K}`;

interface ChunkRow { chunk_id: string; document_id: string; title: string; page_no: number | null; content: string }

/** RRF over ranked lists (rank from 1); ties by chunkId; top `k` (TC-005-19). */
export function rrfFuse(lists: ChunkRow[][], k = FUSED_K): RetrievedChunk[] {
  const acc = new Map<string, { row: ChunkRow; score: number }>();
  for (const list of lists) {
    list.forEach((row, i) => {
      const e = acc.get(row.chunk_id) ?? { row, score: 0 };
      e.score += 1 / (RRF_K + i + 1);
      acc.set(row.chunk_id, e);
    });
  }
  return [...acc.values()]
    .sort((a, b) => b.score - a.score || (a.row.chunk_id < b.row.chunk_id ? -1 : a.row.chunk_id > b.row.chunk_id ? 1 : 0))
    .slice(0, k)
    .map(({ row, score }) => ({
      chunkId: row.chunk_id, documentId: row.document_id, title: row.title, page: row.page_no === null ? null : Number(row.page_no),
      content: row.content, score: Number(score.toFixed(6)),
    }));
}

export const toVectorLiteral = (v: number[]) => `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;

export async function retrieve(
  d: { kavachPool: Pool; llm: LlmProvider }, maskedQuestion: string, ctx: MaskContext,
): Promise<{ chunks: RetrievedChunk[]; embeddingModel: string; vectorMs: number; lexicalMs: number; call: { promptVersion: string; provider: string; model: string } }> {
  let vector: number[];
  let embeddingModel: string;
  let promptVersion: string;
  try {
    // the question was masked in strict mode by the pipeline; embedding re-checks it in strict mode too
    const e = await d.llm.embed({ texts: [maskedQuestion], useCase: "EMBEDDING", maskContext: ctx, textKind: "question" });
    vector = e.vectors[0];
    embeddingModel = e.model;
    promptVersion = e.promptVersion;
  } catch (err) {
    if (isLlmUnavailableError(err)) throw new RetrievalUnavailableError(`embedding ${err.cause}`);
    throw new RetrievalUnavailableError("embedding failed");
  }
  let client;
  try {
    client = await d.kavachPool.connect();
  } catch {
    throw new RetrievalUnavailableError("database unreachable");
  }
  let broken = false;
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${RETRIEVAL_STATEMENT_TIMEOUT_MS}`);
    const v0 = Date.now();
    const vec = (await client.query<ChunkRow>(SQL_VECTOR, [toVectorLiteral(vector), embeddingModel])).rows;
    const vectorMs = Date.now() - v0;
    const l0 = Date.now();
    const lex = (await client.query<ChunkRow>(SQL_LEXICAL, [maskedQuestion])).rows;
    const lexicalMs = Date.now() - l0;
    let stale = false;
    if (vec.length === 0) {
      const any = await client.query("SELECT 1 FROM kavach.document_chunk LIMIT 1");
      stale = (any.rowCount ?? 0) > 0;
    }
    await client.query("COMMIT");
    if (stale) logWarn("EMBEDDING_MODEL_STALE", { embeddingModel, hint: "corpus embedded with another model; run reembed-corpus" });
    return {
      chunks: rrfFuse([vec, lex]), embeddingModel, vectorMs, lexicalMs,
      call: { promptVersion, provider: "embedding", model: embeddingModel },
    };
  } catch (err) {
    broken = true;
    await client.query("ROLLBACK").catch(() => undefined);
    throw new RetrievalUnavailableError(`search ${(err as { code?: string }).code ?? "error"}`);
  } finally {
    client.release(broken ? true : undefined);
  }
}
