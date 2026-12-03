// TS-FR005-INT-01 — document ingestion and reading (lld/FR-005-tests.md TC-005-23..-32 + SQL invariants; AT-FR005-04,
// BR-G1). Scratch kavach DB in the throwaway container, in-memory object store (INT-MINIO contract), scripted gateway
// (EMBEDDING = sha256-seeded 1536-d vectors). Synthetic PDFs generated in memory (test/helpers/fixtures.ts).
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { requireDbReady } from "../src/__tests__/helpers";
import type { KavachTestDb } from "../src/__tests__/db-env";
import { probeEmbeddingDimension } from "../src/documents/embed-probe";
import { runIngestCorpus } from "../scripts/ingest-corpus";
import { reembedCorpus } from "../scripts/reembed-corpus";
import { cctnsQueryDb, login, PERSONA, scratchKavachDb, seededVector, startQueryApp, type QueryApp, type QueryDb } from "./helpers/query-env";
import { makePdf, multipart, SOP_PAGES, wrap } from "./helpers/fixtures";
import type { createMemoryObjectStore } from "../src/storage/object-store";

let db: QueryDb;
let kdb: KavachTestDb;
let qa: QueryApp;
let owner: Pool;
let admin = "";
type MemStore = ReturnType<typeof createMemoryObjectStore>;

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const pdfFor = (label: string, pages = 1) => makePdf(Array.from({ length: pages }, (_, i) => wrap(`${label} page ${i + 1}. This circular explains the procedure for ${label} in detail.`)));
const FIELDS = { title: "Circular on patrol duties", docType: "CIRCULAR", language: "en", licence: "Government Open Data Licence - India (test)" };

function form(fields: Record<string, string>, file?: { data: Buffer; filename?: string; contentType?: string }) {
  return multipart([
    ...Object.entries(fields).map(([name, value]) => ({ name, value })),
    ...(file ? [{ name: "file", filename: file.filename ?? "doc.pdf", contentType: file.contentType ?? "application/pdf", data: file.data }] : []),
  ]);
}
async function upload(cookie: string, fields: Record<string, string>, file?: { data: Buffer; filename?: string }) {
  const f = form(fields, file);
  const res = await qa.app.inject({ method: "POST", url: "/api/v1/documents", headers: { cookie, ...f.headers }, payload: f.payload });
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}
const docCount = async () => Number((await owner.query("SELECT count(*)::int AS n FROM kavach.document")).rows[0].n);
const objectKeys = () => [...(qa.store as MemStore).objects.keys()].sort();

beforeAll(async () => {
  requireDbReady();
  db = await cctnsQueryDb("p14_docs");
  kdb = await scratchKavachDb("p14_docs");
  qa = await startQueryApp(db, { kavachDb: kdb });
  owner = new Pool({ connectionString: kdb.migratorUrl, max: 2 });
  admin = (await login(qa, PERSONA["P-ADMIN"])).cookie;
});
afterAll(async () => {
  await owner?.end();
  await qa?.close();
});

describe("POST /api/v1/documents (kavachIngestDocument, SR-ADMIN)", () => {
  it("TC-005-24 happy path: 201 Document (pageCount 3, chunkCount > 0); object documents/<sha>.pdf; chunk invariants; audit ALLOWED", async () => {
    const pdf = makePdf(SOP_PAGES);
    const r = await upload(admin, { ...FIELDS, title: "Theft SOP", docType: "SOP", sourceUrl: "https://example.org/sop.pdf" }, { data: pdf });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ title: "Theft SOP", docType: "SOP", language: "en", pageCount: 3, sha256: sha(pdf), sourceUrl: "https://example.org/sop.pdf" });
    expect(r.body.chunkCount).toBeGreaterThan(0);
    expect(objectKeys()).toContain(`documents/documents/${sha(pdf)}.pdf`);
    const chunks = (await owner.query("SELECT page_no, chunk_no, length(content) AS len, embedding_model FROM kavach.document_chunk WHERE document_id = $1 ORDER BY chunk_no", [r.body.documentId])).rows;
    expect(chunks.length).toBe(r.body.chunkCount);
    expect(chunks.map((c) => c.chunk_no)).toEqual(chunks.map((_, i) => i + 1));
    for (const c of chunks) { expect(c.len).toBeLessThanOrEqual(1000); expect(c.page_no).toBeGreaterThanOrEqual(1); expect(c.page_no).toBeLessThanOrEqual(3); expect(c.embedding_model).toBe("text-embedding-3-small"); }
    const a = (await owner.query("SELECT actor_user_id, outcome, detail FROM kavach.audit_event WHERE action = 'document.ingest' AND detail->>'documentId' = $1", [r.body.documentId])).rows;
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ outcome: "ALLOWED", detail: { documentId: r.body.documentId, sha256: sha(pdf), pages: 3, chunks: r.body.chunkCount } });
  });

  it("TC-005-25 duplicate → 409 DOCUMENT_DUPLICATE; two concurrent uploads of a new PDF → one 201 + one 409, one row, object kept", async () => {
    const pdf = pdfFor("duplicate check");
    expect((await upload(admin, FIELDS, { data: pdf })).status).toBe(201);
    const again = await upload(admin, FIELDS, { data: pdf });
    expect([again.status, again.body.error]).toEqual([409, "DOCUMENT_DUPLICATE"]);
    const fresh = pdfFor("concurrent ingest");
    const [x, y] = await Promise.all([upload(admin, FIELDS, { data: fresh }), upload(admin, FIELDS, { data: fresh })]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    expect(Number((await owner.query("SELECT count(*)::int AS n FROM kavach.document WHERE sha256 = $1", [sha(fresh)])).rows[0].n)).toBe(1);
    expect(objectKeys()).toContain(`documents/documents/${sha(fresh)}.pdf`);
  });

  it("TC-005-26 validation → 400 VALIDATION_ERROR each; nothing stored (no row, no new object)", async () => {
    const before = { docs: await docCount(), objects: objectKeys() };
    const cases: Array<[Record<string, string>, { data: Buffer; filename?: string } | undefined, string]> = [
      [FIELDS, { data: Buffer.from("this is not a pdf at all"), filename: "fake.pdf" }, "file"],
      [FIELDS, { data: Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(26 * 1024 * 1024 + 10, 0x20)]) }, "file"],
      [FIELDS, { data: makePdf([[], []]) }, "file"], // scanned: no text layer
      [{ ...FIELDS, licence: "" }, { data: pdfFor("no licence") }, "licence"],
      [{ title: FIELDS.title, docType: "CIRCULAR", language: "en" }, { data: pdfFor("missing licence") }, "licence"],
      [{ ...FIELDS, docType: "NOVEL" }, { data: pdfFor("bad type") }, "docType"],
      [{ ...FIELDS, extra: "x" }, { data: pdfFor("extra field") }, "extra"],
      [{ ...FIELDS, sourceUrl: "javascript:alert(1)" }, { data: pdfFor("bad url") }, "sourceUrl"],
      [FIELDS, undefined, "file"],
    ];
    for (const [fields, file, field] of cases) {
      const r = await upload(admin, fields, file);
      expect([r.status, r.body.error], `${field}: ${JSON.stringify(r.body)}`).toEqual([400, "VALIDATION_ERROR"]);
      expect(r.body.details?.field, JSON.stringify(r.body)).toBe(field);
    }
    expect(await docCount()).toBe(before.docs);
    expect(objectKeys()).toEqual(before.objects);
  });

  it("TC-005-27 embedding outage → 503 LLM_UNAVAILABLE; no row, no object", async () => {
    const before = { docs: await docCount(), objects: objectKeys() };
    qa.gw.setEmbedder(() => ({ status: 503 }));
    try {
      const r = await upload(admin, FIELDS, { data: pdfFor("embedding outage") });
      expect([r.status, r.body.error]).toEqual([503, "LLM_UNAVAILABLE"]);
    } finally {
      qa.gw.setEmbedder((t) => t.map((x) => seededVector(x)));
    }
    expect(await docCount()).toBe(before.docs);
    expect(objectKeys()).toEqual(before.objects);
  });

  it("TC-005-28 DB failure on the chunk insert → 500 INTERNAL_ERROR; new object removed; no document row", async () => {
    const before = { docs: await docCount(), objects: objectKeys() };
    await owner.query(`CREATE OR REPLACE FUNCTION kavach.p14_fail_chunk() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$`);
    await owner.query(`CREATE TRIGGER p14_fail_chunk BEFORE INSERT ON kavach.document_chunk FOR EACH ROW EXECUTE FUNCTION kavach.p14_fail_chunk()`);
    try {
      const r = await upload(admin, FIELDS, { data: pdfFor("db failure") });
      expect([r.status, r.body.error]).toEqual([500, "INTERNAL_ERROR"]);
      expect(JSON.stringify(r.body)).not.toContain("forced failure");
    } finally {
      await owner.query("DROP TRIGGER p14_fail_chunk ON kavach.document_chunk"); // scratch DB in the throwaway container
      await owner.query("DROP FUNCTION kavach.p14_fail_chunk()");
    }
    expect(await docCount()).toBe(before.docs);
    expect(objectKeys()).toEqual(before.objects);
  });

  it("TC-005-29 ingest auth: SP → 403, analyst → 403, no session → 401", async () => {
    const sp = await login(qa, PERSONA["P-SP-GNT"]);
    const an = await login(qa, PERSONA["P-AN-GNT"]);
    expect((await upload(sp.cookie, FIELDS, { data: pdfFor("sp") })).body.error).toBe("FORBIDDEN");
    expect((await upload(an.cookie, FIELDS, { data: pdfFor("analyst") })).status).toBe(403);
    const f = form(FIELDS, { data: pdfFor("anon") });
    expect((await qa.app.inject({ method: "POST", url: "/api/v1/documents", headers: f.headers, payload: f.payload })).statusCode).toBe(401);
  });
});

describe("reading the corpus", () => {
  it("TC-005-31 list: docType filter, keyset pages (limit 1), chunkCount correct; platform administrator and officers allowed; bad cursor 400", async () => {
    const sp = await login(qa, PERSONA["P-SP-GNT"]);
    const all = (await qa.app.inject({ method: "GET", url: "/api/v1/documents?limit=200", headers: { cookie: sp.cookie } })).json();
    expect(all.items.length).toBeGreaterThanOrEqual(3);
    for (const d of all.items) {
      const n = Number((await owner.query("SELECT count(*)::int AS n FROM kavach.document_chunk WHERE document_id = $1", [d.documentId])).rows[0].n);
      expect(d.chunkCount).toBe(n);
      expect(d.licence.length).toBeGreaterThanOrEqual(3);
    }
    const sops = (await qa.app.inject({ method: "GET", url: "/api/v1/documents?docType=SOP", headers: { cookie: admin } })).json();
    expect(sops.items.every((d: { docType: string }) => d.docType === "SOP")).toBe(true);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r = await qa.app.inject({ method: "GET", url: `/api/v1/documents?limit=1${cursor ? `&cursor=${cursor}` : ""}`, headers: { cookie: admin } });
      const b = r.json();
      expect(b.items.length).toBeLessThanOrEqual(1);
      seen.push(...b.items.map((d: { documentId: string }) => d.documentId));
      cursor = b.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all.items.map((d: { documentId: string }) => d.documentId));
    expect((await qa.app.inject({ method: "GET", url: "/api/v1/documents?cursor=bad!", headers: { cookie: admin } })).statusCode).toBe(400);
  });

  it("TC-005-32 excerpt: valid → 200 DocumentExcerpt; chunk of another document → 404; random uuid → 404; bad uuid → 400", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const rows = (await owner.query("SELECT document_id, chunk_id, page_no, content FROM kavach.document_chunk ORDER BY chunk_id LIMIT 2")).rows;
    const other = (await owner.query("SELECT document_id FROM kavach.document WHERE document_id <> $1 LIMIT 1", [rows[0].document_id])).rows[0];
    const ok = await qa.app.inject({ method: "GET", url: `/api/v1/documents/${rows[0].document_id}/excerpts/${rows[0].chunk_id}`, headers: { cookie } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ documentId: rows[0].document_id, chunkId: rows[0].chunk_id, page: rows[0].page_no, content: rows[0].content });
    expect((await qa.app.inject({ method: "GET", url: `/api/v1/documents/${other.document_id}/excerpts/${rows[0].chunk_id}`, headers: { cookie } })).statusCode).toBe(404);
    expect((await qa.app.inject({ method: "GET", url: `/api/v1/documents/${rows[0].document_id}/excerpts/0a0a0a0a-0000-4000-8000-000000000000`, headers: { cookie } })).statusCode).toBe(404);
    expect((await qa.app.inject({ method: "GET", url: `/api/v1/documents/not-a-uuid/excerpts/${rows[0].chunk_id}`, headers: { cookie } })).statusCode).toBe(400);
  });
});

describe("CLIs and start-up", () => {
  it("TC-005-30 / AT-FR005-04 ingest-corpus over a directory incl. a truncated PDF: that file FAILED VALIDATION_ERROR, the others OK; no chunk references it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "p14-corpus-"));
    try {
      const good1 = pdfFor("corpus one", 2);
      const good2 = pdfFor("corpus two");
      const broken = pdfFor("corpus broken").subarray(0, 120);
      writeFileSync(path.join(dir, "one.pdf"), good1);
      writeFileSync(path.join(dir, "two.pdf"), good2);
      writeFileSync(path.join(dir, "broken.pdf"), broken);
      writeFileSync(path.join(dir, "manifest.json"), JSON.stringify([
        { file: "one.pdf", title: "Corpus one", docType: "CIRCULAR", language: "en", licence: "CC-BY-4.0 (test)" },
        { file: "broken.pdf", title: "Corpus broken", docType: "CIRCULAR", language: "en", licence: "CC-BY-4.0 (test)" },
        { file: "two.pdf", title: "Corpus two", docType: "ACT", language: "en", licence: "CC-BY-4.0 (test)", sourceUrl: "https://example.org/two" },
        { file: "two.pdf", title: "Corpus two again", docType: "ACT", language: "en", licence: "x" }, // BR-G1: licence required
      ]));
      const lines: string[] = [];
      const r = await runIngestCorpus(dir, { kavachPool: qa.kavach, store: qa.store, llm: qa.gw.llm }, (l) => lines.push(l));
      expect(r).toEqual({ ok: 2, duplicate: 0, failed: 2 });
      expect(lines[0]).toMatch(/^OK [0-9a-f-]{36} \d+$/);
      expect(lines[1]).toMatch(/^FAILED VALIDATION_ERROR /);
      expect(lines[2]).toMatch(/^OK /);
      expect(lines[3]).toMatch(/^FAILED VALIDATION_ERROR licence/);
      expect(Number((await owner.query("SELECT count(*)::int AS n FROM kavach.document WHERE sha256 = $1", [sha(broken)])).rows[0].n)).toBe(0);
      const audit = (await owner.query("SELECT outcome FROM kavach.audit_event WHERE actor_user_id = 'cli:ingest-corpus' AND action = 'document.ingest'")).rows.map((x) => x.outcome).sort();
      expect(audit).toEqual(["ALLOWED", "ALLOWED", "DENIED", "DENIED"]);
      // security review S-7: a symlink or ../ escaping the corpus directory is refused; credentials in sourceUrl too
      const outside = mkdtempSync(path.join(tmpdir(), "p14-outside-"));
      try {
        writeFileSync(path.join(outside, "secret.pdf"), pdfFor("outside the corpus"));
        symlinkSync(path.join(outside, "secret.pdf"), path.join(dir, "link.pdf"));
        writeFileSync(path.join(dir, "manifest.json"), JSON.stringify([
          { file: "link.pdf", title: "Escape", docType: "OTHER", language: "en", licence: "CC-BY-4.0 (test)" },
          { file: "../x.pdf", title: "Escape 2", docType: "OTHER", language: "en", licence: "CC-BY-4.0 (test)" },
          { file: "one.pdf", title: "Creds", docType: "OTHER", language: "en", licence: "CC-BY-4.0 (test)", sourceUrl: "https://user:pw@example.org/x" },
        ]));
        const l2: string[] = [];
        expect(await runIngestCorpus(dir, { kavachPool: qa.kavach, store: qa.store, llm: qa.gw.llm }, (l) => l2.push(l))).toEqual({ ok: 0, duplicate: 0, failed: 3 });
        expect(l2.every((l) => l.startsWith("FAILED VALIDATION_ERROR"))).toBe(true);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reembed-corpus moves chunks of an old model onto the current one", async () => {
    await owner.query("UPDATE kavach.document_chunk SET embedding_model = 'old-model' WHERE chunk_id IN (SELECT chunk_id FROM kavach.document_chunk ORDER BY chunk_id LIMIT 3)");
    const r = await reembedCorpus({ pool: owner, llm: qa.gw.llm }, () => undefined);
    expect(r.updated).toBe(3);
    expect(Number((await owner.query("SELECT count(*)::int AS n FROM kavach.document_chunk WHERE embedding_model <> 'text-embedding-3-small'")).rows[0].n)).toBe(0);
  });

  it("TC-005-23 start-up dimension probe: 1024-d vectors → 'FATAL: embedding dimension 1024 ≠ 1536'; 1536 ok; outage → warning only", async () => {
    qa.gw.setEmbedder((t) => t.map(() => Array(1024).fill(0.01)));
    expect(await probeEmbeddingDimension(qa.gw.llm)).toEqual({ ok: false, fatal: "FATAL: embedding dimension 1024 ≠ 1536" });
    qa.gw.setEmbedder(() => ({ status: 502 }));
    expect(await probeEmbeddingDimension(qa.gw.llm)).toMatchObject({ ok: false, warning: expect.stringContaining("EMBEDDING_PROBE_FAILED") });
    qa.gw.setEmbedder((t) => t.map((x) => seededVector(x)));
    expect(await probeEmbeddingDimension(qa.gw.llm)).toEqual({ ok: true, model: "text-embedding-3-small" });
  });

  it("lld/FR-005-tests.md SQL invariants hold (expected 0 each)", async () => {
    const zero = async (sql: string) => expect(Number((await owner.query(sql)).rows[0].count), sql).toBe(0);
    await zero("SELECT count(*) FROM kavach.document_chunk WHERE length(content) > 1000");
    await zero("SELECT count(*) FROM kavach.document_chunk c WHERE c.page_no IS NOT NULL AND c.page_no > (SELECT d.page_count FROM kavach.document d WHERE d.document_id = c.document_id)");
    await zero("SELECT count(*) FROM (SELECT document_id, max(chunk_no) m, count(*) n FROM kavach.document_chunk GROUP BY 1) s WHERE m <> n");
    await zero("SELECT count(*) FROM kavach.document WHERE NOT EXISTS (SELECT 1 FROM kavach.document_chunk c WHERE c.document_id = document.document_id)");
    await zero("SELECT count(*) FROM kavach.document WHERE licence IS NULL OR length(licence) < 3");
  });
});
