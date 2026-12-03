/**
 * Officer-authored (MANUAL) legal mapping, guarded — security review S-01 + security repair P12-R2 (FR-012-legacy §5 D-9).
 *
 * A MANUAL mapping is not gated, so it must never duplicate a pending AI suggestion for the same entity + statute
 * ("copy the AI suggestion as MANUAL" would bypass the sign-off). The repair closes three gaps of the first S-01 check:
 *   1. entity_type aliases: the type is normalised to ONE canonical form on write (here and in the AI auto-map), and
 *      the duplicate check matches every alias of the type, so rows stored under an older alias are still found;
 *   2. atomicity: check + insert run in ONE transaction under a transaction-scoped advisory lock on
 *      (canonical type, entity, statute) — the same lock the AI auto-map takes — with the pending AI rows locked
 *      FOR UPDATE, so a concurrent manual add or sign-off cannot interleave;
 *   3. the entity must exist and lie inside the caller's jurisdiction (FR-008 data scope); otherwise 404.
 */
import type { PoolClient } from "pg";
import { getClient } from "../db";
import { scopeSlot, type DataScope } from "../scope-filter";

interface LegalEntityType {
  canonical: string;
  aliases: readonly string[];
  table: string;
  idCol: string;
}

/** Entity types a legal mapping may reference (canonical first); aliases are those ai_gate_entity_unit() resolves. */
export const LEGAL_ENTITY_TYPES: readonly LegalEntityType[] = [
  { canonical: "dopams_alert", aliases: ["dopams_alert", "alert", "alerts"], table: "alert", idCol: "alert_id" },
  { canonical: "dopams_lead", aliases: ["dopams_lead", "lead", "leads"], table: "lead", idCol: "lead_id" },
  { canonical: "dopams_case", aliases: ["dopams_case", "case", "cases"], table: "dopams_case", idCol: "case_id" },
  { canonical: "dopams_subject", aliases: ["dopams_subject", "subject", "subjects", "profile", "profiles"], table: "subject_profile", idCol: "subject_id" },
  { canonical: "interrogation", aliases: ["interrogation"], table: "interrogation", idCol: "interrogation_id" },
  { canonical: "evidence", aliases: ["evidence"], table: "evidence_file", idCol: "evidence_id" },
  { canonical: "memo", aliases: ["memo", "memos"], table: "memo", idCol: "memo_id" },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The canonical form of a legal-mapping entity type (case/space-insensitive), or null for an unknown type. */
export function legalEntityType(entityType: string): LegalEntityType | null {
  const t = String(entityType ?? "").trim().toLowerCase();
  return LEGAL_ENTITY_TYPES.find((e) => e.aliases.includes(t)) ?? null;
}

/** Same-entity + statute serialisation for every legal_mapping writer (manual add and AI auto-map). */
export async function lockLegalMappingKey(client: { query: (text: string, params?: unknown[]) => Promise<unknown> }, canonical: string, entityId: string, statuteId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('legal_mapping|' || $1 || '|' || $2 || '|' || $3))`, [canonical, String(entityId).toLowerCase(), String(statuteId).toLowerCase()]);
}

export type ManualMappingResult =
  | { kind: "unknown_type" }
  | { kind: "not_found" }
  | { kind: "conflict" }
  | { kind: "created"; row: Record<string, unknown> };

export async function addManualMappingGuarded(args: {
  entityType: string;
  entityId: string;
  statuteId: string;
  userId: string;
  scope: DataScope;
}): Promise<ManualMappingResult> {
  const et = legalEntityType(args.entityType);
  if (!et) return { kind: "unknown_type" };
  if (!UUID_RE.test(args.entityId) || !UUID_RE.test(args.statuteId)) return { kind: "not_found" };
  const client = await getClient();
  try {
    await client.query("BEGIN");
    await lockLegalMappingKey(client, et.canonical, args.entityId, args.statuteId);
    // the entity exists and its unit is inside the caller's scope (unmapped / unit-less entities are the state node)
    const unitExpr = `ai_gate_entity_unit('${et.canonical}', $1::uuid)`;
    const s = scopeSlot(args.scope, unitExpr, 2, `($2::uuid IS NULL OR ${unitExpr} IS NULL OR ${unitExpr} = $2::uuid)`, args.scope.mode === "legacy" ? args.scope.unitId : null);
    const found = await client.query(`SELECT 1 FROM ${et.table} WHERE ${et.idCol} = $1::uuid AND ${s.sql}`, [args.entityId, s.value]);
    if (found.rows.length === 0) {
      await client.query("ROLLBACK");
      return { kind: "not_found" };
    }
    const pending = await client.query(
      `SELECT mapping_id FROM legal_mapping
        WHERE lower(btrim(entity_type)) = ANY($1::text[]) AND entity_id::text = $2 AND statute_id::text = $3
          AND mapping_source IS DISTINCT FROM 'MANUAL' AND confirmed IS NOT TRUE AND reviewer_status IS DISTINCT FROM 'REJECTED'
        FOR UPDATE`,
      [et.aliases, args.entityId.toLowerCase(), args.statuteId.toLowerCase()],
    );
    if (pending.rows.length > 0) {
      await client.query("ROLLBACK");
      return { kind: "conflict" };
    }
    const ins = await client.query(
      `INSERT INTO legal_mapping (entity_type, entity_id, statute_id, mapping_source, confidence, confirmed, confirmed_by, confirmed_at)
       VALUES ($1, $2, $3, 'MANUAL', 100, true, $4, now()) RETURNING *`,
      [et.canonical, args.entityId, args.statuteId, args.userId],
    );
    await client.query("COMMIT");
    return { kind: "created", row: ins.rows[0] };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
