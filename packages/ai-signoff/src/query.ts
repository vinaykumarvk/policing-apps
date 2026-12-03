/**
 * list / get (LLD FR-012 §4.6, D-6 effective status, D-9 cursor). One statement each; scope = node_path <@ ANY(scope).
 * Timestamps are read as text with microseconds so keyset cursors never lose precision.
 */
import type { PoolClient } from "pg";
import { signoffError } from "./errors";
import type { AiOutput, OutputStatus, Signoff } from "./types";

const ISO_US = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const OUTPUT_STATUSES: readonly OutputStatus[] = ["PENDING_REVIEW", "SIGNED_CONCUR", "SIGNED_MODIFIED", "REJECTED", "EXPIRED", "INFORMATIONAL"];

const SELECT = `
SELECT o.output_id, o.app, o.output_type, o.subject_ref, o.node_path::text AS node_path, o.payload, o.explanation, o.sources,
       o.model_ref, o.requested_by, ${ISO_US("o.expires_at")} AS expires_at, ${ISO_US("o.created_at")} AS created_at, t.min_rank_level,
       CASE WHEN o.status = 'PENDING_REVIEW' AND o.expires_at IS NOT NULL AND o.expires_at <= now() THEN 'EXPIRED' ELSE o.status END AS eff_status,
       s.signoff_id, s.signer_user_id, s.signer_rank, s.signer_rank_level, s.signer_designation, s.signer_node_path::text AS signer_node_path,
       s.decision, s.modified_payload, s.basis, ${ISO_US("s.signed_at")} AS signed_at
  FROM ai_output o
  JOIN ai_output_type t ON t.output_type = o.output_type
  LEFT JOIN ai_signoff s ON s.output_id = o.output_id`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const LTREE_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;

export function isUuid(s: unknown): s is string {
  return typeof s === "string" && UUID_RE.test(s);
}

export function isLtree(s: unknown): s is string {
  return typeof s === "string" && s.length <= 1000 && LTREE_RE.test(s);
}

/** D-9 cursor: base64url(JSON {c: createdAt ISO (µs), i: outputId}). */
export function encodeCursor(createdAt: string, outputId: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, i: outputId }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { c: string; i: string } {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error("charset");
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("shape");
    const o = v as Record<string, unknown>;
    if (Object.keys(o).sort().join(",") !== "c,i") throw new Error("keys");
    if (typeof o.c !== "string" || !ISO_RE.test(o.c) || Number.isNaN(Date.parse(o.c))) throw new Error("c");
    if (!isUuid(o.i)) throw new Error("i");
    return { c: o.c, i: o.i };
  } catch {
    throw signoffError("VALIDATION_ERROR", "cursor is invalid");
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function rowToOutput(r: any): AiOutput {
  const signoff: Signoff | null = r.signoff_id
    ? {
        signoffId: r.signoff_id,
        outputId: r.output_id,
        signerUserId: r.signer_user_id,
        signerRank: r.signer_rank,
        signerRankLevel: Number(r.signer_rank_level),
        signerDesignation: r.signer_designation,
        signerNodePath: r.signer_node_path,
        decision: r.decision,
        modifiedPayload: r.modified_payload ?? null,
        basis: r.basis,
        signedAt: r.signed_at,
      }
    : null;
  return {
    outputId: r.output_id,
    app: r.app,
    outputType: r.output_type,
    subjectRef: r.subject_ref ?? null,
    nodePath: r.node_path,
    payload: r.payload,
    explanation: r.explanation ?? {},
    sources: Array.isArray(r.sources) ? r.sources : [],
    modelRef: r.model_ref,
    requestedBy: r.requested_by,
    status: r.eff_status,
    expiresAt: r.expires_at ?? null,
    createdAt: r.created_at,
    minRankLevel: Number(r.min_rank_level),
    signoff,
  };
}

export interface ListQuery {
  scopePaths: string[];
  ownOnlyUser?: string;
  status?: OutputStatus;
  outputType?: string;
  nodePath?: string;
  requestedBy?: string;
  createdAfter?: Date | string;
  limit: number;
  cursor?: string;
}

export async function list(client: PoolClient, q: ListQuery): Promise<{ items: AiOutput[]; nextCursor: string | null }> {
  if (!Array.isArray(q.scopePaths) || q.scopePaths.length === 0) return { items: [], nextCursor: null };
  const limit = Math.max(1, Math.min(200, Math.floor(q.limit)));
  const cur = q.cursor ? decodeCursor(q.cursor) : null;
  const asc = q.status === "PENDING_REVIEW";
  const keyset = asc ? "(o.created_at, o.output_id) > ($8::timestamptz, $9::uuid)" : "(o.created_at, o.output_id) < ($8::timestamptz, $9::uuid)";
  const order = asc ? "ORDER BY o.created_at ASC, o.output_id ASC" : "ORDER BY o.created_at DESC, o.output_id DESC";
  const sql = `${SELECT}
 WHERE o.node_path <@ ANY ($1::ltree[])
   AND ($2::text IS NULL OR o.requested_by = lower(btrim($2::text)))
   AND (CASE
          WHEN $3::text IS NULL THEN true
          WHEN $3::text = 'PENDING_REVIEW' THEN o.status = 'PENDING_REVIEW' AND (o.expires_at IS NULL OR o.expires_at > now())
          WHEN $3::text = 'EXPIRED' THEN o.status = 'EXPIRED' OR (o.status = 'PENDING_REVIEW' AND o.expires_at <= now())
          ELSE o.status = $3::text END)
   AND ($4::text IS NULL OR o.output_type = $4::text)
   AND ($5::ltree IS NULL OR o.node_path <@ $5::ltree)
   AND ($6::text IS NULL OR o.requested_by = lower(btrim($6::text)))
   AND ($7::timestamptz IS NULL OR o.created_at > $7::timestamptz)
   AND ($8::timestamptz IS NULL OR ${keyset})
 ${order}
 LIMIT $10::int + 1`;
  const createdAfter = q.createdAfter instanceof Date ? q.createdAfter.toISOString() : q.createdAfter ?? null;
  const r = await client.query(sql, [
    q.scopePaths,
    q.ownOnlyUser ?? null,
    q.status ?? null,
    q.outputType ?? null,
    q.nodePath ?? null,
    q.requestedBy ?? null,
    createdAfter,
    cur ? cur.c : null,
    cur ? cur.i : null,
    limit,
  ]);
  const rows = r.rows.slice(0, limit).map(rowToOutput);
  const nextCursor = r.rows.length > limit ? encodeCursor(rows[rows.length - 1].createdAt, rows[rows.length - 1].outputId) : null;
  return { items: rows, nextCursor };
}

export async function get(client: PoolClient, outputId: string, scopePaths: string[], ownOnlyUser?: string): Promise<AiOutput | null> {
  if (!isUuid(outputId) || !Array.isArray(scopePaths) || scopePaths.length === 0) return null;
  const r = await client.query(
    `${SELECT}
 WHERE o.output_id = $1::uuid AND o.node_path <@ ANY ($2::ltree[])
   AND ($3::text IS NULL OR o.requested_by = lower(btrim($3::text)))`,
    [outputId, scopePaths, ownOnlyUser ?? null],
  );
  return r.rows[0] ? rowToOutput(r.rows[0]) : null;
}
