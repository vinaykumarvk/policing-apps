// Document ingestion service (LLD FR-005 §6.2), used by POST /api/v1/documents and scripts/ingest-corpus.ts.
// Public, licensed documents only (BR-G1: licence NOT NULL, ≥ 3 chars). Order: duplicate pre-check → text extraction →
// chunking → embedding (all before anything is stored; an embedding outage stores nothing) → object put (if new) →
// one DB transaction (document + chunks in batches of 200). A DB failure rolls back and removes the object if it was
// new. The original PDF is kept at documents/<sha256>.pdf with server-side encryption.
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { createMaskContext, type LlmProvider } from "@puda/api-core";
import type { ObjectStore } from "../storage/object-store";
import { toVectorLiteral } from "../query/retrieval";
import { chunkPages } from "./chunker";
import { extractPdfText } from "./pdf-text";

export const DOC_TYPES = ["SOP", "POLICE_MANUAL", "ACT", "JUDGMENT", "CIRCULAR", "OTHER"] as const;
export type DocType = (typeof DOC_TYPES)[number];
export const MAX_PDF_BYTES = 26_214_400; // 25 MiB
export const EMBED_BATCH = 64;
export const INSERT_BATCH = 200;

export interface DocumentDto {
  documentId: string; title: string; docType: DocType; language: "en" | "te"; sourceUrl: string | null; licence: string;
  sha256: string; pageCount: number | null; chunkCount: number; ingestedAt: string;
}

export class DocumentDuplicateError extends Error {
  readonly code = "DOCUMENT_DUPLICATE" as const;
  constructor() { super("A document with the same content is already ingested"); this.name = "DocumentDuplicateError"; }
}

export interface IngestInput {
  bytes: Buffer; title: string; docType: DocType; language: "en" | "te"; sourceUrl: string | null; licence: string;
  actor: string; requestId: string;
}

export async function ingestDocument(d: { kavachPool: Pool; store: ObjectStore; llm: LlmProvider }, input: IngestInput): Promise<DocumentDto & { embedMs: number }> {
  const sha = createHash("sha256").update(input.bytes).digest("hex");
  const dup = await d.kavachPool.query(`SELECT 1 FROM kavach.document WHERE sha256 = $1`, [sha]);
  if ((dup.rowCount ?? 0) > 0) throw new DocumentDuplicateError();

  const pages = await extractPdfText(input.bytes);
  const chunks = chunkPages(pages);

  const ctx = createMaskContext(`ingest-${input.requestId}`);
  const vectors: string[] = [];
  let model = "";
  const e0 = Date.now();
  for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
    const batch = chunks.slice(i, i + EMBED_BATCH);
    const r = await d.llm.embed({ texts: batch.map((c) => c.content), useCase: "EMBEDDING", maskContext: ctx, textKind: "document" }); // LlmUnavailableError → 503
    if (model && r.model !== model) throw new Error("embedding model changed during the ingest");
    model = r.model;
    for (const v of r.vectors) vectors.push(toVectorLiteral(v));
  }
  const embedMs = Date.now() - e0;

  const key = `documents/${sha}.pdf`;
  const existed = await d.store.exists("documents", key);
  if (!existed) await d.store.put("documents", key, input.bytes, "application/pdf");

  const c = await d.kavachPool.connect();
  let broken = false;
  try {
    await c.query("BEGIN");
    const ins = await c.query<{ document_id: string; ingested_at: Date }>(
      `INSERT INTO kavach.document (title, doc_type, language, source_url, licence, sha256, page_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING document_id, ingested_at`,
      [input.title, input.docType, input.language, input.sourceUrl, input.licence, sha, pages.length],
    );
    const documentId = ins.rows[0].document_id;
    for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
      const b = chunks.slice(i, i + INSERT_BATCH);
      await c.query(
        `INSERT INTO kavach.document_chunk (document_id, page_no, chunk_no, content, embedding, embedding_model)
         SELECT $1, p, n, t, e::vector, $6 FROM unnest($2::int[], $3::int[], $4::text[], $5::text[]) AS u(p, n, t, e)`,
        [documentId, b.map((x) => x.pageNo), b.map((x) => x.chunkNo), b.map((x) => x.content), vectors.slice(i, i + INSERT_BATCH), model],
      );
    }
    await c.query("COMMIT");
    return {
      documentId, title: input.title, docType: input.docType, language: input.language, sourceUrl: input.sourceUrl, licence: input.licence,
      sha256: sha, pageCount: pages.length, chunkCount: chunks.length, ingestedAt: new Date(ins.rows[0].ingested_at).toISOString(), embedMs,
    };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => { broken = true; });
    const e = err as { code?: string; constraint?: string };
    if (e.code === "23505" && e.constraint === "document_sha256_key") throw new DocumentDuplicateError(); // concurrent duplicate: same bytes, object kept
    // security review S-3: keep the object when a concurrent ingest of the same bytes committed meanwhile
    const referenced = await d.kavachPool.query(`SELECT 1 FROM kavach.document WHERE sha256 = $1`, [sha]).then((r) => (r.rowCount ?? 0) > 0, () => true);
    if (!existed && !referenced) await d.store.remove("documents", key).catch(() => undefined);
    throw err;
  } finally {
    c.release(broken ? true : undefined);
  }
}

export interface DocumentRow {
  document_id: string; title: string; doc_type: DocType; language: "en" | "te"; source_url: string | null; licence: string;
  sha256: string; page_count: number | null; ingested_at: Date; chunk_count: string | number;
}

export function documentDto(r: DocumentRow): DocumentDto {
  return {
    documentId: r.document_id, title: r.title, docType: r.doc_type, language: r.language, sourceUrl: r.source_url, licence: r.licence,
    sha256: r.sha256.trim(), pageCount: r.page_count === null ? null : Number(r.page_count), chunkCount: Number(r.chunk_count),
    ingestedAt: new Date(r.ingested_at).toISOString(),
  };
}
