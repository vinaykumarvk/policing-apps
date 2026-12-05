/**
 * Re-embed the corpus with the current embedding model (LLD FR-005 §6.4; EMBEDDING_MODEL_STALE remedy).
 *   npm --workspace apps/kavach-api run reembed-corpus
 * For each chunk whose embedding_model differs from the gateway's current model, re-embeds in batches of 64 (masked by
 * the gateway) and updates embedding + embedding_model. Needs UPDATE on kavach.document_chunk: run with the migration
 * owner's URL (KAVACH_MIGRATOR_DATABASE_URL) unless the runtime grant was given (LLD FR-005 §11).
 */
import type { Pool } from "pg";
import { createLlmProvider, createMaskContext, MAX_EMBED_BATCH, type LlmProvider } from "@puda/api-core";
import { createKavachPool } from "../src/db";
import { toVectorLiteral } from "../src/query/retrieval";

export async function reembedCorpus(d: { pool: Pool; llm: LlmProvider }, log: (m: string) => void = console.log): Promise<{ updated: number; model: string }> {
  const probe = await d.llm.embed({ texts: ["model probe"], useCase: "EMBEDDING" });
  const model = probe.model;
  let updated = 0;
  for (;;) {
    const r = await d.pool.query<{ chunk_id: string; content: string }>(
      `SELECT chunk_id, content FROM kavach.document_chunk WHERE embedding_model <> $1 ORDER BY chunk_id LIMIT ${MAX_EMBED_BATCH}`, [model],
    );
    if (r.rows.length === 0) break;
    const e = await d.llm.embed({ texts: r.rows.map((x) => x.content), useCase: "EMBEDDING", maskContext: createMaskContext("reembed"), textKind: "document" });
    if (e.model !== model) throw new Error("EMBEDDING_MODEL_CHANGED during re-embed");
    for (let i = 0; i < r.rows.length; i++) {
      await d.pool.query(`UPDATE kavach.document_chunk SET embedding = $1::vector, embedding_model = $2 WHERE chunk_id = $3`, [toVectorLiteral(e.vectors[i]), model, r.rows[i].chunk_id]);
    }
    updated += r.rows.length;
    log(`[REEMBED] ${updated} chunks`);
  }
  return { updated, model };
}

async function main(): Promise<number> {
  const url = process.env.KAVACH_MIGRATOR_DATABASE_URL || process.env.KAVACH_DATABASE_URL;
  if (!url) {
    console.error("FATAL: KAVACH_MIGRATOR_DATABASE_URL (or KAVACH_DATABASE_URL) is required");
    return 1;
  }
  const pool = createKavachPool(url);
  try {
    const r = await reembedCorpus({ pool, llm: createLlmProvider({ queryFn: (t, p) => pool.query(t, p) }) });
    console.log(`[REEMBED] done: ${r.updated} chunks now on ${r.model}`);
    return 0;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error(`[REEMBED] FAILED ${(err as Error).message}`);
    process.exit(1);
  });
}
