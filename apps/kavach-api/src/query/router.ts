// Routing rule (LLD FR-005 D-5.1, CAV-007), evaluated in order:
//  1. request route ≠ AUTO → that route, reason USER_FORCED;
//  2. empty corpus (NOT EXISTS kavach.document) → SQL, reason NO_DOCUMENTS (no LLM call);
//  3. the gateway route HYBRID_ROUTER decides from the masked question, the data list (one line per non-master
//     dictionary table: schema.table — comment) and the document catalogue (doc_type — title, ≤ 100 rows);
//     reason stored as "LLM: <reason ≤ 200 chars>". No keyword fallback: a router failure is LLM_UNAVAILABLE.
//     Before step 3 starts, onLlmStage() (AM-NFR1-PAR) tells the pipeline it may start speculative work.
// Document titles are public-corpus text supplied by the platform administrator; they go in a "catalog" part (never
// instructions) and the reply is constrained to the three route literals (schema enum → repair → BAD_SHAPE).
import type { Pool } from "pg";
import type { LlmProvider, MaskContext, NlRequestedRoute, NlRoute } from "@puda/api-core";
import type { DataDictionary } from "./dictionary";

export const ROUTER_SCHEMA = {
  required: ["route", "reason"],
  types: { route: "string", reason: "string" },
  enums: { route: ["SQL", "DOCS", "BOTH"] },
} as const;

export const DOC_CATALOGUE_LIMIT = 100;

/** DATA list: one line per non-master (transactional) table. */
export function dataList(dict: Pick<DataDictionary, "tables"> | null): string {
  if (!dict) return "";
  return dict.tables
    .filter((t) => !t.isMaster)
    .map((t) => `${t.qualified}${t.comment ? ` — ${t.comment}` : ""}`)
    .sort()
    .join("\n");
}

const oneLine = (s: string, max: number) => s.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

export async function documentCatalogue(kavachPool: Pool): Promise<string[]> {
  const r = await kavachPool.query<{ doc_type: string; title: string }>(
    `SELECT doc_type, title FROM kavach.document ORDER BY ingested_at DESC, document_id DESC LIMIT ${DOC_CATALOGUE_LIMIT}`,
  );
  return r.rows.map((x) => `${x.doc_type} — ${oneLine(x.title, 300)}`);
}

export async function corpusEmpty(kavachPool: Pool): Promise<boolean> {
  const r = await kavachPool.query<{ e: boolean }>(`SELECT EXISTS (SELECT 1 FROM kavach.document) AS e`);
  return !r.rows[0]?.e;
}

export interface RouteDecision {
  route: NlRoute;
  reason: string;
  rule: "USER_FORCED" | "NO_DOCUMENTS" | "LLM";
  call?: { promptVersion: string; provider: string; model: string };
}

export async function decideRoute(
  d: { kavachPool: Pool; llm: LlmProvider; dictionary: () => Promise<DataDictionary | null> },
  i: { maskedQuestion: string; requested: NlRequestedRoute; ctx: MaskContext; queryId?: string; onLlmStage?: () => void },
): Promise<RouteDecision> {
  if (i.requested !== "AUTO") return { route: i.requested, reason: "USER_FORCED", rule: "USER_FORCED" };
  if (await corpusEmpty(d.kavachPool)) return { route: "SQL", reason: "NO_DOCUMENTS", rule: "NO_DOCUMENTS" };
  // AM-NFR1-PAR: rules 1–2 did not decide — the pipeline may start speculative work now (overlaps the catalogue reads too)
  i.onLlmStage?.();
  const [dict, docs] = await Promise.all([d.dictionary().catch(() => null), documentCatalogue(d.kavachPool)]);
  const r = await d.llm.llmRoute<{ route: NlRoute; reason: string }>({
    useCase: "HYBRID_ROUTER",
    parts: [
      { type: "text", source: "user", text: `QUESTION: ${i.maskedQuestion}` },
      { type: "text", source: "catalog", text: `DATA:\n${dataList(dict)}` },
      { type: "text", source: "catalog", text: `DOCUMENTS:\n${docs.join("\n")}` },
    ],
    schema: ROUTER_SCHEMA as unknown as { required: string[]; types: Record<string, "string">; enums: Record<string, string[]> },
    maskContext: i.ctx,
    temperature: 0,
    maxTokens: 200,
    timeoutMs: 4000,
    ...(i.queryId ? { entityType: "kavach.query_log", entityId: i.queryId } : {}),
  });
  const reason = oneLine(String(r.data.reason ?? ""), 200);
  return {
    route: r.data.route, reason: `LLM: ${reason}`, rule: "LLM",
    call: { promptVersion: r.promptVersion, provider: r.provider, model: r.model, ...(r.hedge ? { hedge: r.hedge } : {}) },
  };
}

/** D-5.11 expected route of an evaluation question (AMB-05). */
export function expectedRoute(item: { expects_docs: boolean; expected_sql: string | null }): NlRoute {
  if (item.expects_docs && item.expected_sql !== null && item.expected_sql !== undefined) return "BOTH";
  if (item.expects_docs) return "DOCS";
  return "SQL";
}
