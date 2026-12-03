// TS-FR005-INT-01 — hybrid retrieval (lld/FR-005.md §4.5, D-5.2; TC-005-19, TC-005-20) on a scratch kavach DB in the
// throwaway container. EMBEDDING is the shared gateway with a scripted provider: deterministic sha256-seeded vectors.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { createMaskContext, logWarn } from "@puda/api-core";
import { requireDbReady } from "../src/__tests__/helpers";
import { retrieve, rrfFuse, RetrievalUnavailableError, toVectorLiteral } from "../src/query/retrieval";
import { scratchKavachDb, seededVector, stubGateway } from "./helpers/query-env";
import type { KavachTestDb } from "../src/__tests__/db-env";

vi.mock("@puda/api-core", async (orig) => {
  const m = await orig<typeof import("@puda/api-core")>();
  return { ...m, logWarn: vi.fn(m.logWarn) };
});

let kdb: KavachTestDb;
let api: Pool;
let owner: Pool;

beforeAll(async () => {
  requireDbReady();
  kdb = await scratchKavachDb("p14_retr");
  api = new Pool({ connectionString: kdb.apiUrl, max: 3 });
  owner = new Pool({ connectionString: kdb.migratorUrl, max: 2 });
});
afterAll(async () => {
  await api?.end();
  await owner?.end();
});

const row = (id: string) => ({ chunk_id: id, document_id: "d", title: "t", page_no: 1, content: id });

describe("TC-005-19 RRF fusion", () => {
  it("vector [a,b,c] + lexical [c,d] → c, a, b, d (1/61+1/63, 1/61, 1/62, 1/62 — tie b/d by chunkId)", () => {
    const fused = rrfFuse([[row("a"), row("b"), row("c")], [row("c"), row("d")]]);
    expect(fused.map((c) => c.chunkId)).toEqual(["c", "a", "b", "d"]);
    expect(fused[0].score).toBeCloseTo(1 / 63 + 1 / 61, 6);
  });
  it("top 6 only", () => {
    expect(rrfFuse([Array.from({ length: 20 }, (_, i) => row(`v${String(i).padStart(2, "0")}`))]).length).toBe(6);
  });
});

async function insertDoc(title: string, chunks: Array<{ content: string; model: string }>): Promise<string> {
  const d = await owner.query(`INSERT INTO kavach.document (title, doc_type, language, licence, sha256, page_count) VALUES ($1, 'SOP', 'en', 'CC-BY-4.0 (test)', $2, 1) RETURNING document_id`,
    [title, Math.random().toString(16).slice(2).padEnd(64, "0").slice(0, 64)]);
  const id = d.rows[0].document_id as string;
  let n = 0;
  for (const c of chunks) {
    await owner.query(`INSERT INTO kavach.document_chunk (document_id, page_no, chunk_no, content, embedding, embedding_model) VALUES ($1, 1, $2, $3, $4::vector, $5)`,
      [id, ++n, c.content, toVectorLiteral(seededVector(c.content)), c.model]);
  }
  return id;
}

describe("retrieval against the store", () => {
  it("vector + lexical hits fused; masked question embedded through the gateway (EMBEDDING@0)", async () => {
    await insertDoc("Theft SOP", [
      { content: "Step A: register the FIR for theft without delay.", model: "text-embedding-3-small" },
      { content: "Unrelated circular about uniforms.", model: "text-embedding-3-small" },
    ]);
    const gw = stubGateway((t, p) => api.query(t, p), () => ({ status: 500 }));
    const r = await retrieve({ kavachPool: api, llm: gw.llm }, "register FIR theft", createMaskContext("t"));
    expect(r.embeddingModel).toBe("text-embedding-3-small");
    expect(r.chunks[0].content).toContain("register the FIR for theft");
    expect(r.chunks.length).toBeLessThanOrEqual(6);
    expect(r.call.promptVersion).toBe("EMBEDDING@0");
    expect(gw.calls.filter((c) => c.useCase === "EMBEDDING")).toHaveLength(1);
  });

  it("TC-005-20 chunks embedded with another model → vector list empty, lexical only, warning EMBEDDING_MODEL_STALE", async () => {
    const k2 = await scratchKavachDb("p14_stale");
    const a2 = new Pool({ connectionString: k2.apiUrl, max: 2 });
    const o2 = new Pool({ connectionString: k2.migratorUrl, max: 2 });
    try {
      const d = await o2.query(`INSERT INTO kavach.document (title, doc_type, language, licence, sha256, page_count) VALUES ('Old', 'SOP', 'en', 'CC-BY-4.0 (test)', repeat('b', 64), 1) RETURNING document_id`);
      await o2.query(`INSERT INTO kavach.document_chunk (document_id, page_no, chunk_no, content, embedding, embedding_model) VALUES ($1, 1, 1, 'seizure memo procedure', $2::vector, 'old')`,
        [d.rows[0].document_id, toVectorLiteral(seededVector("x"))]);
      const gw = stubGateway((t, p) => a2.query(t, p), () => ({ status: 500 }));
      vi.mocked(logWarn).mockClear();
      const r = await retrieve({ kavachPool: a2, llm: gw.llm }, "seizure memo", createMaskContext("t"));
      expect(r.chunks.map((c) => c.content)).toEqual(["seizure memo procedure"]);
      expect(vi.mocked(logWarn).mock.calls.some((c) => c[0] === "EMBEDDING_MODEL_STALE")).toBe(true);
    } finally {
      await a2.end();
      await o2.end();
    }
  });

  it("AMB-06: embedding outage or a search error → RetrievalUnavailableError (code RETRIEVAL_UNAVAILABLE)", async () => {
    const gw = stubGateway((t, p) => api.query(t, p), () => ({ status: 500 }));
    gw.setEmbedder(() => ({ status: 503 }));
    const e1 = await retrieve({ kavachPool: api, llm: gw.llm }, "q", createMaskContext("t")).catch((e) => e);
    expect(e1).toBeInstanceOf(RetrievalUnavailableError);
    expect(e1.code).toBe("RETRIEVAL_UNAVAILABLE");
    const gw2 = stubGateway((t, p) => api.query(t, p), () => ({ status: 500 }));
    const broken = new Pool({ connectionString: kdb.apiUrl.replace(/\/[^/]+$/, "/no_such_db"), max: 1 });
    const e2 = await retrieve({ kavachPool: broken, llm: gw2.llm }, "q", createMaskContext("t")).catch((e) => e);
    await broken.end();
    expect(e2).toBeInstanceOf(RetrievalUnavailableError);
  });
});
