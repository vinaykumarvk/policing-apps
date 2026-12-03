// MIXED evaluation (LLD FR-005 §9; TS-FR005-ACC-01, THR-FR005-MIXED, AMB-05). The runner only READS the operator's
// MIXED set (eval/sets/mixed.v1.json, 10 items, ≥ 3 Telugu) — it never writes or derives it.
//  - item pass ⇔ answered, route BOTH, rowsMatch(expected_result), ≥ 1 citation, every citation resolves to an existing
//    chunk (the GET …/excerpts/{chunkId} lookup), and ≥ 1 cited chunk's document sha256 ∈ expected_result.documents;
//  - route accuracy: hybrid.decide (what the pipeline records in query_log.route) with route AUTO over SEALED + MIXED +
//    REHEARSAL(category DOCS) items, expected route per D-5.11;
//  - retrieval-down check (stubbed embedding failure): one MIXED item → 200 + notice, one DOCS item → 503.
import type { Pool } from "pg";
import {
  createMaskContext, LlmUnavailableError, maskWithContext, runNlQuery, type LlmProvider, type LlmUnavailableCause, type NlQueryRouteDeps, type NlRoute,
} from "@puda/api-core";
import { rowsMatch, type ExpectedResult } from "./row-compare";
import { expectedRoute } from "../query/router";

export interface MixedItem {
  id: string; language: "en" | "te"; question: string; expected_sql: string | null;
  expected_result: (ExpectedResult & { documents?: string[]; category?: string }) | null; expects_docs: boolean; scope_paths: string[];
}
export interface MixedItemResult { id: string; pass: boolean; reason?: string; route?: NlRoute; citations?: number }

export const MIXED_SIZE = 10;
export const ROUTE_ACCURACY_PASS = 0.9;

export function validateMixedSet(items: MixedItem[]): void {
  if (!Array.isArray(items) || items.length !== MIXED_SIZE) throw new Error(`MIXED: expected exactly ${MIXED_SIZE} items, found ${Array.isArray(items) ? items.length : 0}`);
  if (items.filter((i) => i.language === "te").length < 3) throw new Error("MIXED: fewer than 3 Telugu items");
  for (const i of items) {
    if (!i.expects_docs || !i.expected_sql || !i.expected_result || !Array.isArray(i.expected_result.documents) || i.expected_result.documents.length === 0) {
      throw new Error(`MIXED: item ${i.id} lacks expects_docs / expected_sql / expected_result.documents`);
    }
  }
}

const principalOf = (i: { scope_paths: string[] }) => ({ userId: "eval-runner", scopePaths: i.scope_paths, roles: ["analyst"] });

export async function runMixed(deps: NlQueryRouteDeps, kavachPool: Pool, items: MixedItem[]): Promise<{ passes: number; results: MixedItemResult[] }> {
  const results: MixedItemResult[] = [];
  for (const item of items) {
    const out = await runNlQuery(deps, { requestId: `eval-mixed-${item.id}`, principal: principalOf(item), question: item.question, language: item.language, route: "AUTO" });
    if (out.kind !== "answered") { results.push({ id: item.id, pass: false, reason: `outcome ${out.kind}` }); continue; }
    const b = out.body;
    const cites = b.citations as Array<{ documentId: string; chunkId: string }>;
    let reason = "";
    if (b.route !== "BOTH") reason = `route ${b.route}`;
    else if (!rowsMatch(item.expected_result, b)) reason = "rows differ from expected_result";
    else if (cites.length === 0) reason = "no citation";
    else {
      const r = await kavachPool.query<{ chunk_id: string; sha256: string }>(
        `SELECT c.chunk_id::text, d.sha256 FROM kavach.document_chunk c JOIN kavach.document d ON d.document_id = c.document_id
          WHERE c.chunk_id = ANY($1::uuid[]) AND c.document_id = ANY($2::uuid[])`,
        [cites.map((c) => c.chunkId), cites.map((c) => c.documentId)],
      );
      const found = new Map(r.rows.map((x) => [x.chunk_id, x.sha256.trim()]));
      if (cites.some((c) => !found.has(c.chunkId))) reason = "a citation does not resolve";
      else if (!cites.some((c) => (item.expected_result?.documents ?? []).includes(found.get(c.chunkId)!))) reason = "no citation from an expected document";
    }
    results.push({ id: item.id, pass: reason === "", ...(reason ? { reason } : {}), route: b.route, citations: cites.length });
  }
  return { passes: results.filter((r) => r.pass).length, results };
}

/** AMB-05 route accuracy: exactly the decision the pipeline records (masked question, route AUTO). */
export async function routeAccuracy(deps: NlQueryRouteDeps, items: Array<{ id: string; question: string; language: "en" | "te"; expects_docs: boolean; expected_sql: string | null }>):
  Promise<{ accuracy: number; total: number; misses: Array<{ id: string; expected: NlRoute; got: NlRoute | "ERROR" }> }> {
  if (!deps.hybrid) throw new Error("routeAccuracy needs the hybrid hook");
  const dict = deps.dictionary ? await deps.dictionary() : null;
  const misses: Array<{ id: string; expected: NlRoute; got: NlRoute | "ERROR" }> = [];
  for (const it of items) {
    const ctx = createMaskContext(`eval-route-${it.id}`, { allowTerms: dict?.allowTerms ?? [] });
    const masked = maskWithContext(it.question, ctx, { origin: "question" });
    const want = expectedRoute(it);
    let got: NlRoute | "ERROR";
    try {
      got = (await deps.hybrid.decide({ maskedQuestion: masked, requested: "AUTO", dict, ctx, language: it.language })).route;
    } catch {
      got = "ERROR";
    }
    if (got !== want) misses.push({ id: it.id, expected: want, got });
  }
  const total = items.length;
  return { accuracy: total ? (total - misses.length) / total : 0, total, misses };
}

/** A gateway whose EMBEDDING always fails (AMB-06 retrieval-down check); every other route is the real one. */
const STUB_OUTAGE: LlmUnavailableCause = "UPSTREAM_STATUS"; // a gateway failure cause (SU-GATEWAY-EMBED), not an API error code
export function embeddingDown(llm: LlmProvider): LlmProvider {
  return { ...llm, embed: async () => { throw new LlmUnavailableError("EMBEDDING", "EMBEDDING@0", "stub", "stub", STUB_OUTAGE); } };
}

/** §9.2 step 5: BOTH with retrieval down → 200 + notice; DOCS with retrieval down → 503 RETRIEVAL_UNAVAILABLE. */
export async function retrievalDownCheck(downDeps: NlQueryRouteDeps, item: MixedItem): Promise<{ bothNotice: boolean; docs503: boolean }> {
  const both = await runNlQuery(downDeps, { requestId: `eval-down-both-${item.id}`, principal: principalOf(item), question: item.question, language: item.language, route: "BOTH" });
  const docs = await runNlQuery(downDeps, { requestId: `eval-down-docs-${item.id}`, principal: principalOf(item), question: item.question, language: item.language, route: "DOCS" });
  return {
    bothNotice: both.kind === "answered" && both.body.route === "BOTH" && both.body.notices.includes("RETRIEVAL_UNAVAILABLE"),
    docs503: docs.kind === "retrieval_unavailable",
  };
}
