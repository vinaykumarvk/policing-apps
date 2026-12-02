// Postgres store for platform.hierarchy_node / platform.user_posting (LLD FR-008 §7). Every statement is
// parameterised; dates leave the database as YYYY-MM-DD text (never JS Dates in the server's local zone), and every
// status is derived from the caller-supplied IST date (D-2), never current_date.
import type { Pool, PoolClient } from "pg";
import type { HierarchyLevel, PostingRole } from "./ap-roles";
import {
  decideEnd,
  postingStatus,
  type CancelPostingResult,
  type CreatePostingResult,
  type EndPostingResult,
  type HierarchyNodeRecord,
  type NewPosting,
  type NodeSearch,
  type PostingConflict,
  type PostingRecord,
  type PostingStore,
} from "./posting-store";

const NODE_COLUMNS = `node_id, code, level, name_en, name_te, parent_id, path::text AS path, cctns_ps_cd,
  latitude::float8 AS latitude, longitude::float8 AS longitude, active`;

const POSTING_SELECT = `SELECT p.posting_id, p.user_id, p.node_id, n.path::text AS node_path, n.level AS node_level,
    n.name_en AS node_name_en, n.name_te AS node_name_te, p.role_template, p.is_additional_charge,
    to_char(p.effective_from, 'YYYY-MM-DD') AS effective_from, to_char(p.effective_to, 'YYYY-MM-DD') AS effective_to,
    p.created_by, to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
  FROM platform.user_posting p JOIN platform.hierarchy_node n ON n.node_id = p.node_id`;

interface NodeRow {
  node_id: string;
  code: string;
  level: HierarchyLevel;
  name_en: string;
  name_te: string;
  parent_id: string | null;
  path: string;
  cctns_ps_cd: string | null;
  latitude: number | null;
  longitude: number | null;
  active: boolean;
}

interface PostingRow {
  posting_id: string;
  user_id: string;
  node_id: string;
  node_path: string;
  node_level: HierarchyLevel;
  node_name_en: string;
  node_name_te: string;
  role_template: PostingRole;
  is_additional_charge: boolean;
  effective_from: string;
  effective_to: string | null;
  created_by: string;
  created_at: string;
}

function toNode(r: NodeRow): HierarchyNodeRecord {
  return {
    nodeId: r.node_id,
    code: r.code,
    level: r.level,
    nameEn: r.name_en,
    nameTe: r.name_te,
    parentId: r.parent_id,
    path: r.path,
    cctnsPsCd: r.cctns_ps_cd,
    latitude: r.latitude === null ? null : Number(r.latitude),
    longitude: r.longitude === null ? null : Number(r.longitude),
    active: r.active,
  };
}

function toPosting(r: PostingRow): PostingRecord {
  return {
    postingId: r.posting_id,
    userId: r.user_id,
    nodeId: r.node_id,
    nodePath: r.node_path,
    nodeLevel: r.node_level,
    nodeNameEn: r.node_name_en,
    nodeNameTe: r.node_name_te,
    roleTemplate: r.role_template,
    isAdditionalCharge: r.is_additional_charge,
    effectiveFrom: r.effective_from,
    effectiveTo: r.effective_to,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

/** `%`, `_` and `\` are literal in the search text (TC-022: no wildcard match-all). */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function pgCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null ? (err as { code?: string }).code : undefined;
}

async function overlapConflict(
  db: Pool | PoolClient,
  userId: string,
  from: string,
  to: string | null,
  exceptPostingId: string | null,
): Promise<PostingConflict | null> {
  const result = await db.query<{
    posting_id: string;
    node_id: string;
    name_en: string;
    name_te: string;
    effective_from: string;
    effective_to: string | null;
  }>(
    `SELECT p.posting_id, p.node_id, n.name_en, n.name_te,
            to_char(p.effective_from, 'YYYY-MM-DD') AS effective_from, to_char(p.effective_to, 'YYYY-MM-DD') AS effective_to
       FROM platform.user_posting p JOIN platform.hierarchy_node n ON n.node_id = p.node_id
      WHERE p.user_id = $1 AND NOT p.is_additional_charge AND ($4::text IS NULL OR p.posting_id <> $4)
        AND daterange(p.effective_from, COALESCE(p.effective_to, 'infinity'::date), '[]')
            && daterange($2::date, COALESCE($3::date, 'infinity'::date), '[]')
      ORDER BY p.effective_from LIMIT 1`,
    [userId, from, to, exceptPostingId],
  );
  const r = result.rows[0];
  return r
    ? {
        postingId: r.posting_id,
        nodeId: r.node_id,
        nodeNameEn: r.name_en,
        nodeNameTe: r.name_te,
        effectiveFrom: r.effective_from,
        effectiveTo: r.effective_to,
      }
    : null;
}

export function createPgPostingStore(pool: Pool): PostingStore {
  const loadPosting = async (db: Pool | PoolClient, postingId: string): Promise<PostingRecord | null> => {
    const result = await db.query<PostingRow>(`${POSTING_SELECT} WHERE p.posting_id = $1`, [postingId]);
    return result.rows[0] ? toPosting(result.rows[0]) : null;
  };

  return {
    searchNodes: async (s: NodeSearch) => {
      const result = await pool.query<NodeRow>(
        `SELECT ${NODE_COLUMNS} FROM platform.hierarchy_node
          WHERE active
            AND ($1::text IS NULL OR code ILIKE $1 || '%' OR name_en ILIKE '%' || $1 || '%' OR name_te LIKE '%' || $1 || '%')
            AND ($2::text IS NULL OR level = $2) AND ($3::text IS NULL OR parent_id = $3)
            AND ($4::ltree IS NULL OR path <@ $4::ltree)
          ORDER BY nlevel(path), name_en
          LIMIT $5`,
        [s.q === null ? null : escapeLike(s.q), s.level, s.parentId, s.under, s.limit],
      );
      return result.rows.map(toNode);
    },
    getNode: async (nodeId) => {
      const result = await pool.query<NodeRow>(`SELECT ${NODE_COLUMNS} FROM platform.hierarchy_node WHERE node_id = $1`, [nodeId]);
      return result.rows[0] ? toNode(result.rows[0]) : null;
    },
    getAncestors: async (path, nodeId) => {
      const result = await pool.query<NodeRow>(
        `SELECT ${NODE_COLUMNS} FROM platform.hierarchy_node WHERE path @> $1::ltree AND node_id <> $2 ORDER BY nlevel(path)`,
        [path, nodeId],
      );
      return result.rows.map(toNode);
    },
    activePostings: async (userId, today) => {
      const result = await pool.query<PostingRow>(
        `${POSTING_SELECT}
          WHERE p.user_id = $1 AND p.effective_from <= $2::date AND (p.effective_to IS NULL OR p.effective_to >= $2::date)
          ORDER BY p.is_additional_charge, p.effective_from DESC, p.posting_id`,
        [userId, today],
      );
      return result.rows.map(toPosting);
    },
    listPostings: async (userId) => {
      const result = await pool.query<PostingRow>(
        `${POSTING_SELECT} WHERE p.user_id = $1 ORDER BY p.effective_from DESC, p.created_at DESC`,
        [userId],
      );
      return result.rows.map(toPosting);
    },
    createPosting: async (input: NewPosting): Promise<CreatePostingResult> => {
      try {
        await pool.query(
          `INSERT INTO platform.user_posting
             (posting_id, user_id, node_id, role_template, is_additional_charge, effective_from, effective_to, created_by)
           VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8)`,
          [
            input.postingId,
            input.userId,
            input.nodeId,
            input.roleTemplate,
            input.isAdditionalCharge,
            input.effectiveFrom,
            input.effectiveTo,
            input.createdBy,
          ],
        );
      } catch (err) {
        if (pgCode(err) === "23P01") {
          // New statement, outside the failed one (§7.5).
          return {
            ok: false,
            error: "POSTING_OVERLAP",
            conflict: await overlapConflict(pool, input.userId, input.effectiveFrom, input.effectiveTo, null),
          };
        }
        if (pgCode(err) === "23514") return { ok: false, error: "POSTING_DATES_INVALID" };
        throw err;
      }
      const posting = await loadPosting(pool, input.postingId);
      if (!posting) throw new Error("posting vanished after insert");
      return { ok: true, posting };
    },
    endPosting: async (userId, postingId, effectiveTo, today): Promise<EndPostingResult> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const locked = await client.query<{ posting_id: string }>(
          `SELECT posting_id FROM platform.user_posting WHERE posting_id = $1 AND user_id = $2 FOR UPDATE`,
          [postingId, userId],
        );
        if (!locked.rowCount) {
          await client.query("ROLLBACK");
          return { ok: false, error: "POSTING_NOT_FOUND" };
        }
        const current = await loadPosting(client, postingId);
        if (!current) {
          await client.query("ROLLBACK");
          return { ok: false, error: "POSTING_NOT_FOUND" };
        }
        const refused = decideEnd(current, effectiveTo, today);
        if (refused) {
          await client.query("ROLLBACK");
          return { ok: false, error: refused };
        }
        try {
          await client.query(`UPDATE platform.user_posting SET effective_to = $2::date WHERE posting_id = $1`, [
            postingId,
            effectiveTo,
          ]);
        } catch (err) {
          await client.query("ROLLBACK");
          if (pgCode(err) === "23P01") {
            return {
              ok: false,
              error: "POSTING_OVERLAP",
              conflict: await overlapConflict(pool, userId, current.effectiveFrom, effectiveTo, postingId),
            };
          }
          if (pgCode(err) === "23514") return { ok: false, error: "POSTING_DATES_INVALID" };
          throw err;
        }
        const updated = await loadPosting(client, postingId);
        await client.query("COMMIT");
        if (!updated) throw new Error("posting vanished after update");
        return { ok: true, posting: updated, previousEffectiveTo: current.effectiveTo };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    cancelPosting: async (userId, postingId, today): Promise<CancelPostingResult> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const locked = await client.query(
          `SELECT posting_id FROM platform.user_posting WHERE posting_id = $1 AND user_id = $2 FOR UPDATE`,
          [postingId, userId],
        );
        const current = locked.rowCount ? await loadPosting(client, postingId) : null;
        if (!current) {
          await client.query("ROLLBACK");
          return { ok: false, error: "POSTING_NOT_FOUND" };
        }
        if (postingStatus(current, today) !== "SCHEDULED") {
          await client.query("ROLLBACK");
          return { ok: false, error: "POSTING_HISTORY_IMMUTABLE" };
        }
        await client.query(`DELETE FROM platform.user_posting WHERE posting_id = $1`, [postingId]);
        await client.query("COMMIT");
        return { ok: true, posting: current };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
