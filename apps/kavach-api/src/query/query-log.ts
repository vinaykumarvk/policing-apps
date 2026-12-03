// kavach.query_log writer and readers (LLD FR-004 §9.4, §10.2, §10.3; AC-004-5; NFR-5). One row per processed
// question; answer / rationale / rows_sample are stored MASKED (D-4.12). History and get are own-rows only (SR-OWN).
import type { NlQueryLogEntry, NlQueryResponse, QueryFn } from "@puda/api-core";

export const QUERY_LOG_INSERT = `
INSERT INTO kavach.query_log
  (query_id, user_id, scope_paths, question, language, route, route_reason, sql_text, row_count, rows_sample, answer, rationale,
   citations, trace, outcome, reject_reason, prompt_version, model, latency_ms)
VALUES ($1, $2, $3::ltree[], $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13::jsonb, $14::jsonb, $15, $16, $17, $18, $19)`;

export function createQueryLogWriter(queryFn: QueryFn) {
  return async function logQuery(e: NlQueryLogEntry): Promise<void> {
    await queryFn(QUERY_LOG_INSERT, [
      e.queryId, e.userId, e.scopePaths, e.question, e.language, e.route, e.routeReason, e.sqlText, e.rowCount,
      e.rowsSample === null ? null : JSON.stringify(e.rowsSample.slice(0, 200)), e.answer, e.rationale,
      JSON.stringify(e.citations ?? []), JSON.stringify(e.trace ?? []), e.outcome, e.rejectReason,
      e.promptVersion || "none", e.model || "none", Math.max(0, Math.round(e.latencyMs)),
    ]);
  };
}

export interface HistoryItem { queryId: string; question: string; route: string; outcome: string; latencyMs: number; createdAt: string }

export function encodeCursor(createdAt: Date | string, queryId: string): string {
  const t = createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString();
  return Buffer.from(JSON.stringify({ t, i: queryId }), "utf8").toString("base64url");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** null when the cursor cannot be decoded (→ 400 VALIDATION_ERROR). */
export function decodeCursor(cursor: string): { t: string; i: string } | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { t?: unknown; i?: unknown };
    if (typeof v.t !== "string" || typeof v.i !== "string" || !UUID_RE.test(v.i) || Number.isNaN(Date.parse(v.t))) return null;
    return { t: v.t, i: v.i };
  } catch {
    return null;
  }
}

export async function queryHistory(queryFn: QueryFn, userId: string, limit: number, cursor: { t: string; i: string } | null): Promise<{ items: HistoryItem[]; nextCursor: string | null }> {
  const res = await queryFn(
    `SELECT query_id, question, route, outcome, latency_ms, created_at
       FROM kavach.query_log
      WHERE user_id = $1
        AND ($2::timestamptz IS NULL OR (created_at, query_id) < ($2::timestamptz, $3::uuid))
      ORDER BY created_at DESC, query_id DESC
      LIMIT $4 + 1`,
    [userId, cursor?.t ?? null, cursor?.i ?? null, limit],
  );
  const rows = res.rows as Array<{ query_id: string; question: string; route: string; outcome: string; latency_ms: number; created_at: Date }>;
  const page = rows.slice(0, limit);
  const items = page.map((r) => ({
    queryId: r.query_id, question: r.question, route: r.route, outcome: r.outcome, latencyMs: Number(r.latency_ms),
    createdAt: new Date(r.created_at).toISOString(),
  }));
  const last = page[page.length - 1];
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.query_id) : null };
}

/** Stored (masked) record mapped to QueryResponse (§10.3); null when absent or another user's. */
export async function getOwnQuery(queryFn: QueryFn, queryId: string, userId: string): Promise<NlQueryResponse | null> {
  const res = await queryFn(`SELECT * FROM kavach.query_log WHERE query_id = $1 AND user_id = $2`, [queryId, userId]);
  const r = res.rows[0] as Record<string, any> | undefined;
  if (!r) return null;
  const rowCount = r.row_count === null || r.row_count === undefined ? null : Number(r.row_count);
  const trace = Array.isArray(r.trace) ? (r.trace as Array<{ step?: string; detail?: { error?: string } }>) : [];
  // LLD FR-005 §5 step 7: notices are not a column — reconstructed from the trace (AMB-06)
  const notices = trace.some((t) => t.step === "RETRIEVE" && t.detail?.error === "RETRIEVAL_UNAVAILABLE") ? ["RETRIEVAL_UNAVAILABLE"] : [];
  return {
    queryId: r.query_id, route: r.route, routeReason: r.route_reason ?? null, outcome: r.outcome, answer: r.answer ?? "",
    sql: r.sql_text ?? null, rows: Array.isArray(r.rows_sample) ? r.rows_sample : [], rowCount, truncated: rowCount !== null && rowCount > 200,
    rationale: r.rationale ?? null, citations: Array.isArray(r.citations) ? r.citations : [], trace,
    promptVersion: r.prompt_version, model: r.model, latencyMs: Number(r.latency_ms), language: r.language, dataLabel: "synthetic", notices,
  } as NlQueryResponse;
}
