/**
 * Corpus ingestion CLI (LLD FR-005 §6.4; AT-FR005-04, TC-005-30).
 *   npm --workspace apps/kavach-api run ingest-corpus -- --dir <dir>
 * Reads <dir>/manifest.json = [{file, title, docType, language, sourceUrl?, licence}] — public, licensed documents only
 * (BR-G1: an entry without a licence of ≥ 3 characters FAILS). For each entry calls ingestDocument (the same service as
 * POST /api/v1/documents), writes an audit_event `document.ingest` with actor `cli:ingest-corpus`, and prints one line
 * per file: `OK <documentId> <chunks>` | `DUPLICATE` | `FAILED <code> <message>`. Continues after a failure; exit 1
 * if any entry FAILED. Env: KAVACH_DATABASE_URL, MINIO_*, the embedding provider key (environment only).
 */
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createLlmProvider, isLlmUnavailableError, type LlmProvider } from "@puda/api-core";
import { createAuditWriter } from "../src/audit";
import { createKavachPool } from "../src/db";
import { DocumentDuplicateError, DOC_TYPES, ingestDocument, MAX_PDF_BYTES, type DocType } from "../src/documents/ingest";
import { PdfRejectedError } from "../src/documents/pdf-text";
import { createObjectStore, type ObjectStore } from "../src/storage/object-store";

export interface ManifestEntry { file: string; title: string; docType: string; language: string; sourceUrl?: string | null; licence: string }

export const ACTOR = "cli:ingest-corpus";

/** Validated entry or the VALIDATION_ERROR message (the same rules as the route). */
function validateEntry(e: ManifestEntry): string | null {
  if (!e || typeof e.file !== "string" || !e.file || e.file.includes("..") || path.isAbsolute(e.file)) return "file must be a relative path inside the corpus directory";
  if (typeof e.title !== "string" || !e.title.trim() || e.title.trim().length > 300) return "title is required (≤ 300 characters)";
  if (!DOC_TYPES.includes(e.docType as DocType)) return "docType is not valid";
  if (e.language !== "en" && e.language !== "te") return "language must be en or te";
  if (typeof e.licence !== "string" || e.licence.trim().length < 3) return "licence is required (public documents only)";
  if (e.sourceUrl) {
    try {
      const u = new URL(e.sourceUrl);
      if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return "sourceUrl must be an absolute http(s) URL";
    } catch {
      return "sourceUrl must be an absolute http(s) URL";
    }
  }
  return null;
}

export async function runIngestCorpus(dir: string, d: { kavachPool: Pool; store: ObjectStore; llm: LlmProvider }, print: (line: string) => void = console.log): Promise<{ ok: number; duplicate: number; failed: number }> {
  const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) as ManifestEntry[];
  if (!Array.isArray(manifest)) throw new Error("manifest.json must be an array");
  const audit = createAuditWriter((t, p) => d.kavachPool.query(t, p));
  const tally = { ok: 0, duplicate: 0, failed: 0 };
  for (const e of manifest) {
    const requestId = `cli-${randomUUID()}`;
    const name = typeof e?.file === "string" ? e.file : "(no file)";
    const fail = async (code: string, message: string) => {
      tally.failed++;
      print(`FAILED ${code} ${message} (${name})`);
      await audit({ actorUserId: ACTOR, action: "document.ingest", resource: `CLI ${name}`, scopePaths: [], outcome: code === "INTERNAL_ERROR" || code === "LLM_UNAVAILABLE" ? "ERROR" : "DENIED", requestId, detail: { reason: code } });
    };
    const bad = validateEntry(e);
    if (bad) { await fail("VALIDATION_ERROR", bad); continue; }
    let bytes: Buffer;
    try {
      const root = realpathSync(dir);
      const real = realpathSync(path.join(dir, e.file));
      if (!real.startsWith(root + path.sep)) { await fail("VALIDATION_ERROR", "file resolves outside the corpus directory"); continue; }
      bytes = readFileSync(real);
    } catch {
      await fail("VALIDATION_ERROR", "file not found");
      continue;
    }
    if (bytes.length > MAX_PDF_BYTES) { await fail("VALIDATION_ERROR", "file exceeds 25 MiB"); continue; }
    try {
      const doc = await ingestDocument(d, {
        bytes, title: e.title.trim(), docType: e.docType as DocType, language: e.language as "en" | "te", sourceUrl: e.sourceUrl ?? null,
        licence: e.licence.trim(), actor: ACTOR, requestId,
      });
      tally.ok++;
      print(`OK ${doc.documentId} ${doc.chunkCount}`);
      await audit({ actorUserId: ACTOR, action: "document.ingest", resource: `CLI ${name}`, scopePaths: [], outcome: "ALLOWED", requestId, detail: { documentId: doc.documentId, sha256: doc.sha256, pages: doc.pageCount, chunks: doc.chunkCount } });
    } catch (err) {
      if (err instanceof DocumentDuplicateError) { tally.duplicate++; print("DUPLICATE"); continue; }
      if (err instanceof PdfRejectedError) { await fail("VALIDATION_ERROR", err.message); continue; }
      if (isLlmUnavailableError(err)) { await fail("LLM_UNAVAILABLE", "embedding service unavailable"); continue; }
      await fail("INTERNAL_ERROR", err instanceof Error ? err.name : "error");
    }
  }
  return tally;
}

async function main(): Promise<number> {
  const i = process.argv.indexOf("--dir");
  const dir = i >= 0 ? process.argv[i + 1] : undefined;
  if (!dir) {
    console.error("usage: ingest-corpus -- --dir <dir>");
    return 1;
  }
  const url = process.env.KAVACH_DATABASE_URL;
  if (!url) {
    console.error("FATAL: KAVACH_DATABASE_URL is required");
    return 1;
  }
  const pool = createKavachPool(url);
  try {
    const llm = createLlmProvider({ queryFn: (t, p) => pool.query(t, p) });
    const r = await runIngestCorpus(path.resolve(dir), { kavachPool: pool, store: createObjectStore(), llm });
    console.log(`[INGEST] ok ${r.ok}, duplicate ${r.duplicate}, failed ${r.failed}`);
    return r.failed > 0 ? 1 : 0;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error(`[INGEST] FAILED ${(err as Error).message}`);
    process.exit(1);
  });
}
