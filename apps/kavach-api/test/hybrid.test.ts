// TS-FR005-INT-01 — hybrid answers through the ONE pipeline (lld/FR-005-tests.md TC-005-01..05, -07, -09..-18;
// AT-FR005-01..03, -05..-11; AMB-06). Real kavach DB (scratch copy in the throwaway container, a synthetic 3-page SOP
// ingested through ingestDocument) + D-SIM-1K cctns_sim; the gateway is the shared api-core gateway with a scripted
// provider (router, NL_TO_SQL, RATIONALE, DOCS_ANSWER scripted; EMBEDDING = sha256-seeded 1536-d vectors). No network.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { runNlQuery } from "@puda/api-core";
import { requireDbReady } from "../src/__tests__/helpers";
import type { KavachTestDb } from "../src/__tests__/db-env";
import { ingestDocument } from "../src/documents/ingest";
import { extractPdfText } from "../src/documents/pdf-text";
import { serverMessage } from "../src/query/server-messages";
import {
  ask, cctnsQueryDb, login, PERSONA, q, scratchKavachDb, startQueryApp, type GatewayCall, type QueryApp, type QueryDb, type Reply,
} from "./helpers/query-env";
import { makePdf, SOP_PAGES } from "./helpers/fixtures";
import { embeddingDown, retrievalDownCheck, routeAccuracy, runMixed, validateMixedSet, type MixedItem } from "../src/evaluation/mixed";
import { buildHybridHooks } from "../src/query/hybrid";

const GNT_THEFT = "SELECT count(*) AS count FROM cctns.t_fir_registration f JOIN cctns.t_crime_details d ON d.fir_id = f.fir_id WHERE d.crime_head_cd IN ('PRP_THF', 'PRP_BUR', 'PRP_VTH')";

let db: QueryDb;
let kdb: KavachTestDb;
let qa: QueryApp;
let owner: Pool;
let docId = "";
const SOP_TITLE = "Theft investigation SOP (synthetic test document)";

/** EXCERPT [n] chunkId=… parts the server provided to DOCS_ANSWER */
const excerptsOf = (call: GatewayCall) => [...call.user.matchAll(/EXCERPT \[(\d+)\] chunkId=([0-9a-f-]{36})/g)].map((m) => ({ n: Number(m[1]), chunkId: m[2] }));

interface HybridScript {
  route?: "SQL" | "DOCS" | "BOTH" | { status: number };
  sql?: string;
  docs?: (call: GatewayCall, ex: Array<{ n: number; chunkId: string }>) => Reply;
}
function hybridScript(o: HybridScript) {
  return (call: GatewayCall): Reply => {
    if (call.useCase === "HYBRID_ROUTER") {
      const r = o.route ?? "SQL";
      return typeof r === "string" ? { json: { route: r, reason: `scripted ${r} decision` } } : r;
    }
    if (call.useCase === "NL_TO_SQL") return { json: { sql: o.sql ?? GNT_THEFT, tables: [], assumptions: [] } };
    if (call.useCase === "ANSWER_RATIONALE") {
      const total = /TOTAL ROWS: (\d+)/.exec(call.user)?.[1] ?? "0";
      return { json: { answer: `There are ${total} matching records.`, rationale: `Counted rows; total ${total}.`, language: "en" } };
    }
    if (call.useCase === "DOCS_ANSWER") {
      const ex = excerptsOf(call);
      if (o.docs) return o.docs(call, ex);
      return { json: { answer: `Step A applies [1]. Step B applies [2].`, citations: ex.slice(0, 2) } };
    }
    return { status: 500 };
  };
}

beforeAll(async () => {
  requireDbReady();
  db = await cctnsQueryDb("p14_hybrid");
  kdb = await scratchKavachDb("p14_hyb");
  qa = await startQueryApp(db, { kavachDb: kdb, script: hybridScript({}) });
  owner = new Pool({ connectionString: kdb.migratorUrl, max: 2 });
  const doc = await ingestDocument({ kavachPool: qa.kavach, store: qa.store, llm: qa.gw.llm }, {
    bytes: makePdf(SOP_PAGES), title: SOP_TITLE, docType: "SOP", language: "en", sourceUrl: "https://example.org/sop.pdf",
    licence: "CC-BY-4.0 (synthetic test text)", actor: "test", requestId: "hyb-setup",
  });
  docId = doc.documentId;
});
afterAll(async () => {
  await owner?.end();
  await qa?.close();
});

const logRow = async (queryId: string) => (await qa.kavach.query("SELECT * FROM kavach.query_log WHERE query_id = $1", [queryId])).rows[0];
const since = (n0: number) => qa.gw.calls.slice(n0);

describe("TS-FR005-INT-01 routing (D-5.1, CAV-007)", () => {
  it("TC-005-01 / AT-FR005-08 forced route DOCS: router not called, USER_FORCED, no NL_TO_SQL, sql null, query_log route DOCS", async () => {
    qa.gw.setScript(hybridScript({}));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: "How many theft cases in Guntur?", route: "DOCS" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ route: "DOCS", routeReason: "USER_FORCED", sql: null, rows: [], rowCount: null, rationale: null });
    const calls = since(n0);
    expect(calls.some((c) => c.useCase === "HYBRID_ROUTER")).toBe(false);
    expect(calls.some((c) => c.useCase === "NL_TO_SQL")).toBe(false);
    expect((await logRow(r.body.queryId)).route).toBe("DOCS");
  });

  it("TC-005-02 empty corpus → route SQL, reason NO_DOCUMENTS, router not called", async () => {
    const empty = await scratchKavachDb("p14_empty");
    const qa2 = await startQueryApp(db, { kavachDb: empty, script: hybridScript({ route: "DOCS" }) });
    try {
      const { cookie } = await login(qa2, PERSONA["P-AN-GNT"]);
      const r = await ask(qa2, cookie, { question: "How many theft cases in Guntur?" });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ route: "SQL", routeReason: "NO_DOCUMENTS" });
      expect(qa2.gw.calls.some((c) => c.useCase === "HYBRID_ROUTER")).toBe(false);
      expect(r.body.trace.find((t: { step: string }) => t.step === "ROUTE").detail).toMatchObject({ route: "SQL", rule: "NO_DOCUMENTS" });
    } finally {
      await qa2.close();
    }
  });

  it("TC-005-03 / AT-FR005-01 LLM router decision recorded: response route = query_log route; route_reason starts 'LLM: '", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    for (const route of ["SQL", "DOCS", "BOTH"] as const) {
      qa.gw.setScript(hybridScript({ route }));
      const r = await ask(qa, cookie, { question: `Question routed to ${route}: theft cases and the SOP` });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.route).toBe(route);
      const row = await logRow(r.body.queryId);
      expect(row.route).toBe(route);
      expect(row.route_reason).toMatch(/^LLM: /);
      expect(r.body.routeReason).toBe(row.route_reason);
    }
  });

  it("TC-005-04 router payload: masked question, DATA = the non-master cctns tables with comments, DOCUMENTS from kavach.document; no master code rows", async () => {
    qa.gw.setScript(hybridScript({ route: "SQL" }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const n0 = qa.gw.calls.length;
    await ask(qa, cookie, { question: "How many theft cases, call 9876543210?" });
    const router = since(n0).find((c) => c.useCase === "HYBRID_ROUTER")!;
    expect(router.user).toContain("QUESTION: How many theft cases, call [PHONE_1]?");
    const data = /DATA:\n([\s\S]*?)\n\nDOCUMENTS:/.exec(router.user)![1].split("\n");
    expect(data).toHaveLength(10);
    for (const line of data) expect(line).toMatch(/^cctns\.t_[a-z_]+( — .+)?$/);
    expect(data.some((l) => l.includes(" — "))).toBe(true);
    expect(router.user).not.toMatch(/m_state|m_crime_head|PRP_THF/);
    expect(router.user).toContain(`DOCUMENTS:\nSOP — ${SOP_TITLE}`);
  });

  it("TC-005-05 router failure → 503 LLM_UNAVAILABLE; query_log route SQL, route_reason 'NOT_DECIDED: HYBRID_ROUTER unavailable', outcome LLM_UNAVAILABLE", async () => {
    qa.gw.setScript(hybridScript({ route: { status: 500 } }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "What does the SOP say about theft?" });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("LLM_UNAVAILABLE");
    const row = await logRow(r.body.details.queryId);
    expect(row).toMatchObject({ route: "SQL", route_reason: "NOT_DECIDED: HYBRID_ROUTER unavailable", outcome: "LLM_UNAVAILABLE" });
  });
});

describe("TS-FR005-INT-01 DOCS answers and citations", () => {
  it("TC-005-07 / AT-FR005-02 DOCS answer with citations: n=1,2 with documentId, title, page, excerpt — the excerpt is on that page of the PDF", async () => {
    qa.gw.setScript(hybridScript({ route: "DOCS" }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "What does the SOP require for theft cases?" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.answer).toBe("Step A applies [1]. Step B applies [2].");
    expect(r.body.citations.map((c: { n: number }) => c.n)).toEqual([1, 2]);
    const pages = await extractPdfText(makePdf(SOP_PAGES));
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    for (const c of r.body.citations) {
      expect(c).toMatchObject({ documentId: docId, title: SOP_TITLE });
      expect(c.excerpt.length).toBeLessThanOrEqual(1200);
      expect(norm(pages[c.page - 1].text)).toContain(norm(c.excerpt));
      // every citation resolves through GET /documents/{id}/excerpts/{chunkId}
      const ex = await qa.app.inject({ method: "GET", url: `/api/v1/documents/${c.documentId}/excerpts/${c.chunkId}`, headers: { cookie } });
      expect(ex.statusCode).toBe(200);
      expect(ex.json()).toMatchObject({ documentId: c.documentId, chunkId: c.chunkId, page: c.page });
    }
    const row = await logRow(r.body.queryId);
    expect(row.citations).toEqual(r.body.citations);
  });

  it("TC-005-09 / AT-FR005-09 uncited DOCS answer is replaced by docs.not_found; citations []", async () => {
    qa.gw.setScript(hybridScript({ route: "DOCS", docs: () => ({ json: { answer: "Section 303 says that offenders are punished.", citations: [] } }) }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "What does Section 303 say?" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ answer: serverMessage("docs.not_found", "en"), citations: [] });
    const te = await ask(qa, cookie, { question: "సెక్షన్ 303 ఏమి చెబుతుంది?" });
    expect(te.body.answer).toBe(serverMessage("docs.not_found", "te"));
  });

  it("TC-005-10 zero chunks retrieved → DOCS_ANSWER not called; docs.not_found", async () => {
    const deps = qa.app.kavach.nlDeps;
    const n0 = qa.gw.calls.length;
    const out = await runNlQuery({
      ...deps,
      hybrid: { ...deps.hybrid!, retrieve: async () => ({ chunks: [], embeddingModel: "text-embedding-3-small", vectorMs: 0, lexicalMs: 0, call: { promptVersion: "EMBEDDING@0", provider: "embedding", model: "m" } }) },
    }, { requestId: "zero", principal: { userId: "an_zero", scopePaths: [PERSONA["P-AN-GNT"].paths[0]], roles: ["analyst"] }, question: "Unrelated question?", route: "DOCS" });
    expect(out.kind).toBe("answered");
    if (out.kind !== "answered") return;
    expect(out.body.answer).toBe(serverMessage("docs.not_found", "en"));
    expect(out.body.citations).toEqual([]);
    expect(since(n0).some((c) => c.useCase === "DOCS_ANSWER")).toBe(false);
  });

  it("TC-005-13 / AT-FR005-07 pure data question cites nothing", async () => {
    qa.gw.setScript(hybridScript({ route: "SQL" }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "How many theft cases in Guntur?" });
    expect(r.status).toBe(200);
    expect(r.body.citations).toEqual([]);
    expect(r.body.answer).not.toMatch(/\[\d+\]/);
  });
});

describe("TS-FR005-INT-01 BOTH (D-5.3, D-5.4)", () => {
  it("TC-005-11 BOTH composition: sql, rows, rationale from RATIONALE, answer = DOCS_ANSWER text, citations ≥ 1, DATABASE FACTS with masked rows", async () => {
    qa.gw.setScript(hybridScript({
      route: "BOTH",
      docs: (call, ex) => {
        const total = /TOTAL ROWS: (\d+)/.exec(call.user)?.[1];
        return { json: { answer: `There were ${total} cases [1]. The SOP requires registration without delay [1].`, citations: [ex[0]] } };
      },
    }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: "How many theft cases were registered and what does the SOP require?" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.route).toBe("BOTH");
    expect(r.body.sql).toBe(GNT_THEFT);
    expect(r.body.rows).toHaveLength(1);
    expect(r.body.rationale).toMatch(/^Counted rows; total 1\.$/);
    expect(r.body.answer).toBe("There were 1 cases [1]. The SOP requires registration without delay [1].");
    expect(r.body.citations).toHaveLength(1);
    const docs = since(n0).find((c) => c.useCase === "DOCS_ANSWER")!;
    expect(docs.user).toContain("DATABASE FACTS:\nSQL: ");
    expect(docs.user).toContain("TOTAL ROWS: 1");
    expect(docs.user).toContain('ROWS (JSON): [{"count":');
  });

  it("TC-005-12 / AT-FR005-05 trace order and timing; DOCS_ANSWER.detail.cited = citation chunkIds", async () => {
    qa.gw.setScript(hybridScript({ route: "BOTH" }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "How many theft cases and what does the SOP say?" });
    expect(r.status).toBe(200);
    const steps = r.body.trace.map((t: { step: string }) => t.step);
    expect(steps).toEqual(["DICTIONARY", "MASK", "ROUTE", "RETRIEVE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "RATIONALE", "DOCS_ANSWER"]);
    // AM-NFR1-PAR: RETRIEVE / NL_TO_SQL may overlap ROUTE and DOCS_ANSWER may overlap RATIONALE, each with its true
    // duration. Every step lies inside the request window; the dependency chain never overlaps (VALIDATE after ROUTE
    // and NL_TO_SQL; RATIONALE and DOCS_ANSWER after EXECUTE); the critical path's durations sum to ≤ latencyMs.
    const at = (s: string) => r.body.trace.find((t: { step: string }) => t.step === s) as { startedAt: string; durationMs: number };
    const start = (s: string) => Date.parse(at(s).startedAt);
    const end = (s: string) => start(s) + at(s).durationMs;
    const t0 = start("DICTIONARY");
    for (const t of r.body.trace) {
      expect(t.durationMs).toBeGreaterThanOrEqual(0);
      expect(Date.parse(t.startedAt)).toBeGreaterThanOrEqual(t0);
      expect(Date.parse(t.startedAt) + t.durationMs).toBeLessThanOrEqual(t0 + r.body.latencyMs + 1);
    }
    expect(start("VALIDATE")).toBeGreaterThanOrEqual(Math.max(end("ROUTE"), end("NL_TO_SQL")) - 1);
    expect(start("RATIONALE")).toBeGreaterThanOrEqual(end("EXECUTE") - 1);
    expect(start("DOCS_ANSWER")).toBeGreaterThanOrEqual(end("EXECUTE") - 1);
    const critical = ["DICTIONARY", "MASK"].reduce((a, s) => a + at(s).durationMs, 0)
      + Math.max(at("ROUTE").durationMs, at("RETRIEVE").durationMs, at("NL_TO_SQL").durationMs)
      + at("VALIDATE").durationMs + at("EXECUTE").durationMs + Math.max(at("RATIONALE").durationMs, at("DOCS_ANSWER").durationMs);
    expect(critical).toBeLessThanOrEqual(r.body.latencyMs);
    const docs = r.body.trace.find((t: { step: string }) => t.step === "DOCS_ANSWER");
    expect(docs.detail.cited).toEqual(r.body.citations.map((c: { chunkId: string }) => c.chunkId));
    const ret = r.body.trace.find((t: { step: string }) => t.step === "RETRIEVE");
    expect(ret.detail.sources.length).toBeGreaterThan(0);
    expect(ret.detail.embeddingModel).toBe("text-embedding-3-small");
  });

  it("TC-005-14 / AMB-06 retrieval down on BOTH → 200 SQL-only with notice RETRIEVAL_UNAVAILABLE; GET /query/{id} returns the notice", async () => {
    qa.gw.setScript(hybridScript({ route: "BOTH" }));
    qa.gw.setEmbedder(() => ({ status: 503 }));
    try {
      const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
      const n0 = qa.gw.calls.length;
      const r = await ask(qa, cookie, { question: "How many theft cases and what does the SOP require?" });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toMatchObject({ route: "BOTH", notices: ["RETRIEVAL_UNAVAILABLE"], citations: [], answer: "There are 1 matching records." });
      expect(r.body.trace.find((t: { step: string }) => t.step === "RETRIEVE").detail).toEqual({ error: "RETRIEVAL_UNAVAILABLE" });
      expect(since(n0).some((c) => c.useCase === "DOCS_ANSWER")).toBe(false);
      const g = await qa.app.inject({ method: "GET", url: `/api/v1/query/${r.body.queryId}`, headers: { cookie } });
      expect(g.json().notices).toEqual(["RETRIEVAL_UNAVAILABLE"]);
    } finally {
      qa.gw.setEmbedder((t) => t.map(() => Array(1536).fill(0).map((_, i) => (i === 0 ? 1 : 0))));
    }
  });

  it("TC-005-15 / AMB-06 retrieval down on DOCS → 503 RETRIEVAL_UNAVAILABLE (Retry-After 10); query_log ERROR / RETRIEVAL_UNAVAILABLE — embedding outage and DB search error", async () => {
    qa.gw.setScript(hybridScript({ route: "DOCS" }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    qa.gw.setEmbedder(() => ({ status: 503 }));
    const r = await ask(qa, cookie, { question: "What does the SOP require?" });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("RETRIEVAL_UNAVAILABLE");
    expect(r.headers["retry-after"]).toBe("10");
    expect(await logRow(r.body.details.queryId)).toMatchObject({ outcome: "ERROR", reject_reason: "RETRIEVAL_UNAVAILABLE", route: "DOCS" });
    // DB search error: SELECT on document_chunk revoked in this scratch database only (throwaway container)
    qa.gw.setEmbedder((t) => t.map(() => Array(1536).fill(0).map((_, i) => (i === 1 ? 1 : 0))));
    await owner.query("REVOKE SELECT ON kavach.document_chunk FROM kavach_api_runtime");
    try {
      const r2 = await ask(qa, cookie, { question: "What does the SOP require?" });
      expect(r2.status).toBe(503);
      expect(r2.body.error).toBe("RETRIEVAL_UNAVAILABLE");
    } finally {
      await owner.query("GRANT SELECT ON kavach.document_chunk TO kavach_api_runtime");
    }
  });

  it("TC-005-16 DOCS_ANSWER failure on BOTH → the whole question 503 LLM_UNAVAILABLE; no rows or answer in the body", async () => {
    qa.gw.setScript(hybridScript({ route: "BOTH", docs: () => ({ status: 500 }) }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "How many theft cases and what does the SOP require?" });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("LLM_UNAVAILABLE");
    expect(r.body.rows).toBeUndefined();
    expect(r.body.answer).toBeUndefined();
  });

  it("TC-005-17 SQL rejected on BOTH → 422 QUERY_REJECTED NOT_SELECT; DOCS_ANSWER not called", async () => {
    qa.gw.setScript(hybridScript({ route: "BOTH", sql: "DROP TABLE cctns.t_fir_registration" }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: "How many theft cases and what does the SOP require?" });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ error: "QUERY_REJECTED", reason: "NOT_SELECT" });
    expect(since(n0).some((c) => c.useCase === "DOCS_ANSWER")).toBe(false);
    expect((await logRow(r.body.details.queryId)).route).toBe("BOTH");
  });
});

describe("TC-005-18 / AT-FR005-11 PII masked in hybrid payloads (D-PII-CANARY)", () => {
  it("router, EMBEDDING, RATIONALE and DOCS_ANSWER payloads carry no canary value", async () => {
    const CANARY = { name: "Zorvath Quillane", mobile: "9876543210", uid: "234567890123" };
    const fir = (await q<{ fir_id: string }>(db.owner, "SELECT fir_id::text FROM cctns.t_fir_registration WHERE ps_cd = '28140014' ORDER BY fir_id LIMIT 1"))[0];
    const p = await q<{ person_id: string }>(db.owner,
      `INSERT INTO cctns.t_person (name_en, name_te, gender_cd, age_yrs, relative_name, address_text, dist_cd, mobile_no, uid_no)
       VALUES ($1, 'జోర్వత్', 'M', 34, 'Merkos Quillane', 'Gandhi Nagar, Guntur', '2814', $2, $3) RETURNING person_id::text`, [CANARY.name, CANARY.mobile, CANARY.uid]);
    await q(db.owner, "INSERT INTO cctns.t_fir_person (fir_id, person_id, role_cd) VALUES ($1, $2, 'ACC')", [fir.fir_id, p[0].person_id]);
    const sql = "SELECT p.name_en, p.mobile_no, p.uid_no, f.fir_reg_num FROM cctns.t_person p JOIN cctns.t_fir_person fp ON fp.person_id = p.person_id JOIN cctns.t_fir_registration f ON f.fir_id = fp.fir_id WHERE p.mobile_no = '[PHONE_1]'";
    qa.gw.setScript(hybridScript({ route: "BOTH", sql }));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: `List accused ${CANARY.name} with phone ${CANARY.mobile} and what the SOP requires` });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const calls = since(n0);
    expect(new Set(calls.map((c) => c.useCase))).toEqual(new Set(["HYBRID_ROUTER", "EMBEDDING", "NL_TO_SQL", "ANSWER_RATIONALE", "DOCS_ANSWER"]));
    for (const c of calls) for (const v of [CANARY.name, CANARY.mobile, CANARY.uid, "Zorvath", "Quillane", "జోర్వత్", "Gandhi Nagar"]) {
      expect(c.raw, `${c.useCase} payload leaked "${v}"`).not.toContain(v);
    }
  });
});

describe("TS-FR005-ACC-01 runner logic (eval --set MIXED) on a synthetic in-memory item — NOT the operator's MIXED set", () => {
  const item = (documents: string[]): MixedItem => ({
    id: "synthetic-1", language: "en", question: "How many theft cases were registered and what does the SOP require?",
    expected_sql: GNT_THEFT, expects_docs: true, scope_paths: [PERSONA["P-AN-GNT"].paths[0]],
    expected_result: { columns: ["count"], rows: [[1]], orderSensitive: false, documents },
  });

  it("item passes ⇔ BOTH, rows match, ≥ 1 resolvable citation from an expected document; fails with the reason otherwise", async () => {
    qa.gw.setScript(hybridScript({ route: "BOTH" }));
    const shaOf = (await qa.kavach.query("SELECT sha256 FROM kavach.document WHERE document_id = $1", [docId])).rows[0].sha256.trim();
    const ok = await runMixed(qa.app.kavach.nlDeps, qa.kavach, [item([shaOf])]);
    expect(ok.passes, JSON.stringify(ok.results)).toBe(1);
    const wrongDoc = await runMixed(qa.app.kavach.nlDeps, qa.kavach, [item(["f".repeat(64)])]);
    expect(wrongDoc.results[0]).toMatchObject({ pass: false, reason: "no citation from an expected document" });
    qa.gw.setScript(hybridScript({ route: "SQL" }));
    const wrongRoute = await runMixed(qa.app.kavach.nlDeps, qa.kavach, [item([shaOf])]);
    expect(wrongRoute.results[0]).toMatchObject({ pass: false, reason: "route SQL" });
  });

  it("AMB-05 route accuracy uses hybrid.decide on the masked question; retrieval-down check: BOTH → notice, DOCS → 503", async () => {
    qa.gw.setScript(hybridScript({ route: "BOTH" }));
    const n0 = qa.gw.calls.length;
    const acc = await routeAccuracy(qa.app.kavach.nlDeps, [
      { id: "m", question: "q1 with 9876543210", language: "en", expects_docs: true, expected_sql: "SELECT 1" },
      { id: "s", question: "q2", language: "en", expects_docs: false, expected_sql: "SELECT 1" },
    ]);
    expect(acc).toMatchObject({ accuracy: 0.5, total: 2, misses: [{ id: "s", expected: "SQL", got: "BOTH" }] });
    for (const c of since(n0)) expect(c.raw).not.toContain("9876543210");
    const downDeps = { ...qa.app.kavach.nlDeps, hybrid: buildHybridHooks({ kavachPool: qa.kavach, llm: embeddingDown(qa.gw.llm), dictionary: () => qa.app.kavach.dictionary.get() }) };
    expect(await retrievalDownCheck(downDeps, item([]))).toEqual({ bothNotice: true, docs503: true });
  });

  it("validateMixedSet: exactly 10 items, ≥ 3 Telugu, each with expects_docs + expected_sql + expected documents", () => {
    expect(() => validateMixedSet([item(["a"])])).toThrow("exactly 10");
    const ten = Array.from({ length: 10 }, (_, i) => ({ ...item(["a"]), id: `i${i}`, language: (i < 3 ? "te" : "en") as "en" | "te" }));
    expect(() => validateMixedSet(ten)).not.toThrow();
    expect(() => validateMixedSet(ten.map((x, i) => (i === 0 ? { ...x, expected_result: { ...x.expected_result!, documents: [] } } : x)))).toThrow("lacks");
  });
});
