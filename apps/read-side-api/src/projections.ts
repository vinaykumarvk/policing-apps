// Event → read model (ADR-006 D-P5-4). Each apply* runs inside the consumer transaction that marks the event consumed
// (read_side.event_consumed, idempotent by event_key), and is version-gated on top of that so a stale or replayed event
// never rolls a row back:
//   - cctns.fir.v1        → case_view (case_id "fir:<fir_id>"), highest record_version wins; search doc kind fir
//   - forensic.finding.v1 → finding_view (case "fir:<fir_id>" when fir_id is present), highest event-key version wins;
//                           search doc kind finding
//   - entity.observed.v1  → person_record (source_ref + status only, never a fingerprint) and person_case rows from
//                           context_refs, highest record_version wins
//   - entity.resolved.v1  → entity_view + entity_member, highest entity_version wins; entities named in
//                           merged_entity_ids lose their members and their search doc; search doc kind entity
//   - entity.linked.v1    → entity_link, highest link_version wins (active counts as an open candidate)
import type { Queryable } from "@puda/api-core";
import { FINDING_TOPIC, FIR_TOPIC, LINKED_TOPIC, OBSERVED_TOPIC, RESOLVED_TOPIC } from "./events";
import { translateNodes, type StationPaths } from "./scope";

export interface EnvelopeLike {
  schema: string;
  event_key: string;
  scope: { tenant: string; nodes: string[] };
  data: Record<string, unknown>;
}

export type ApplyResult = "applied" | "stale" | "ignored";

interface SourceRef {
  service: string;
  record_id: string;
}

const FIR_CASE_RE = /^fir:\d+$/;

export const caseIdOf = (firId: number | string): string => `fir:${firId}`;

const lowerTerms = (values: ReadonlyArray<string | null | undefined>): string[] =>
  [...new Set(values.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim().toLowerCase()))];

async function upsertSearchDoc(
  client: Queryable,
  d: { kind: "fir" | "finding" | "entity"; docId: string; title: string; caseId?: string | null; entityId?: string | null; terms: string[]; paths: string[] },
): Promise<void> {
  await client.query(
    `INSERT INTO read_side.search_document (kind, doc_id, title, case_id, entity_id, terms, search_text, scope_paths, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp())
     ON CONFLICT (kind, doc_id) DO UPDATE SET title = EXCLUDED.title, case_id = EXCLUDED.case_id, entity_id = EXCLUDED.entity_id,
       terms = EXCLUDED.terms, search_text = EXCLUDED.search_text, scope_paths = EXCLUDED.scope_paths, updated_at = clock_timestamp()`,
    [d.kind, d.docId, d.title, d.caseId ?? null, d.entityId ?? null, d.terms, d.terms.join(" "), d.paths],
  );
}

async function deleteSearchDoc(client: Queryable, kind: "fir" | "finding" | "entity", docId: string): Promise<void> {
  await client.query(`DELETE FROM read_side.search_document WHERE kind = $1 AND doc_id = $2`, [kind, docId]);
}

// ---------------------------------------------------------------- cctns.fir.v1
interface FirData {
  fir_id: number;
  record_version: number;
  change_seq: number;
  change_type: "INSERT" | "UPDATE";
  fir_reg_num?: string | null;
  ps_cd: string;
  changed_at: string;
}

export async function applyFir(client: Queryable, env: EnvelopeLike, stations: StationPaths): Promise<ApplyResult> {
  const d = env.data as unknown as FirData;
  const caseId = caseIdOf(d.fir_id);
  const paths = translateNodes(env.scope.nodes, stations);
  const r = await client.query(
    `INSERT INTO read_side.case_view (case_id, fir_id, fir_reg_num, ps_cd, last_change_type, record_version, change_seq, changed_at, scope_paths, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())
     ON CONFLICT (case_id) DO UPDATE SET fir_reg_num = EXCLUDED.fir_reg_num, ps_cd = EXCLUDED.ps_cd, last_change_type = EXCLUDED.last_change_type,
       record_version = EXCLUDED.record_version, change_seq = EXCLUDED.change_seq, changed_at = EXCLUDED.changed_at,
       scope_paths = EXCLUDED.scope_paths, updated_at = clock_timestamp()
     WHERE read_side.case_view.record_version < EXCLUDED.record_version
     RETURNING case_id`,
    [caseId, d.fir_id, d.fir_reg_num ?? null, d.ps_cd, d.change_type, d.record_version, d.change_seq, d.changed_at, paths],
  );
  if ((r.rowCount ?? 0) === 0) return "stale";
  await upsertSearchDoc(client, {
    kind: "fir",
    docId: caseId,
    title: d.fir_reg_num ? `FIR ${d.fir_reg_num}` : `FIR ${d.fir_id}`,
    caseId,
    terms: lowerTerms([d.fir_reg_num, String(d.fir_id), d.ps_cd, caseId]),
    paths,
  });
  return "applied";
}

// ---------------------------------------------------------------- forensic.finding.v1
interface FindingData {
  finding_id: string;
  case_id: string;
  case_number?: string;
  dopams_case_ref?: string | null;
  fir_id?: number;
  finding_type: string;
  severity: string;
  state: string;
}

/** The numeric suffix of "<finding_id>:<row_version>" (0 when the key carries none). */
export function keyVersion(eventKey: string): number {
  const m = /:(\d{1,9})$/.exec(eventKey);
  return m ? Number(m[1]) : 0;
}

export async function applyFinding(client: Queryable, env: EnvelopeLike, stations: StationPaths): Promise<ApplyResult> {
  const d = env.data as unknown as FindingData;
  const version = keyVersion(env.event_key);
  const caseId = typeof d.fir_id === "number" ? caseIdOf(d.fir_id) : null;
  const paths = translateNodes(env.scope.nodes, stations);
  const r = await client.query(
    `INSERT INTO read_side.finding_view (finding_id, finding_version, case_id, fir_id, forensic_case_id, case_number, dopams_case_ref, finding_type, severity, state, scope_paths, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, clock_timestamp())
     ON CONFLICT (finding_id) DO UPDATE SET finding_version = EXCLUDED.finding_version, case_id = EXCLUDED.case_id, fir_id = EXCLUDED.fir_id,
       forensic_case_id = EXCLUDED.forensic_case_id, case_number = EXCLUDED.case_number, dopams_case_ref = EXCLUDED.dopams_case_ref,
       finding_type = EXCLUDED.finding_type, severity = EXCLUDED.severity, state = EXCLUDED.state, scope_paths = EXCLUDED.scope_paths,
       updated_at = clock_timestamp()
     WHERE read_side.finding_view.finding_version < EXCLUDED.finding_version
     RETURNING finding_id`,
    [d.finding_id, version, caseId, d.fir_id ?? null, d.case_id, d.case_number ?? null, d.dopams_case_ref ?? null, d.finding_type, d.severity, d.state, paths],
  );
  if ((r.rowCount ?? 0) === 0) return "stale";
  await upsertSearchDoc(client, {
    kind: "finding",
    docId: d.finding_id,
    title: d.case_number ? `${d.finding_type} · ${d.case_number}` : d.finding_type,
    caseId,
    terms: lowerTerms([d.case_number, d.finding_type]),
    paths,
  });
  return "applied";
}

// ---------------------------------------------------------------- entity.observed.v1
interface ObservedData {
  source_key: string;
  source_ref: SourceRef;
  record_version: number;
  status: "active" | "withdrawn";
  context_refs?: SourceRef[];
}

/** Case ids a record's context refs point at (case-fir "fir:<fir_id>"; other services' refs are not cases here). */
export function caseIdsOf(refs: readonly SourceRef[] | undefined): string[] {
  return [...new Set((refs ?? []).filter((r) => r?.service === "case-fir" && FIR_CASE_RE.test(String(r.record_id))).map((r) => r.record_id))].sort();
}

export async function applyObserved(client: Queryable, env: EnvelopeLike, stations: StationPaths): Promise<ApplyResult> {
  // Only these four fields are read; fingerprints and the key id are never touched (G-P5-008).
  const d = env.data as unknown as ObservedData;
  const paths = translateNodes(env.scope.nodes, stations);
  const r = await client.query(
    `INSERT INTO read_side.person_record (source_key, service, record_id, record_version, status, scope_paths, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
     ON CONFLICT (source_key) DO UPDATE SET record_version = EXCLUDED.record_version, status = EXCLUDED.status,
       scope_paths = EXCLUDED.scope_paths, updated_at = clock_timestamp()
     WHERE read_side.person_record.record_version < EXCLUDED.record_version
     RETURNING source_key`,
    [d.source_key, d.source_ref.service, d.source_ref.record_id, d.record_version, d.status, paths],
  );
  if ((r.rowCount ?? 0) === 0) return "stale";
  await client.query(`DELETE FROM read_side.person_case WHERE source_key = $1`, [d.source_key]);
  const cases = caseIdsOf(d.context_refs);
  if (cases.length > 0) {
    await client.query(
      `INSERT INTO read_side.person_case (source_key, case_id) SELECT $1, c FROM unnest($2::text[]) AS c ON CONFLICT DO NOTHING`,
      [d.source_key, cases],
    );
  }
  return "applied";
}

// ---------------------------------------------------------------- entity.resolved.v1
interface ResolvedData {
  entity_id: string;
  entity_version: number;
  entity_type: string;
  resolution_method: string;
  source_refs: SourceRef[];
  merged_entity_ids?: string[];
}

async function replaceMembers(client: Queryable, entityId: string, refs: readonly SourceRef[]): Promise<void> {
  await client.query(`DELETE FROM read_side.entity_member WHERE entity_id = $1`, [entityId]);
  const uniq = [...new Map(refs.map((r) => [`${r.service}\u0000${r.record_id}`, r])).values()];
  if (uniq.length === 0) return;
  await client.query(
    `INSERT INTO read_side.entity_member (entity_id, service, record_id)
     SELECT $1, s, r FROM unnest($2::text[], $3::text[]) AS m(s, r) ON CONFLICT DO NOTHING`,
    [entityId, uniq.map((r) => r.service), uniq.map((r) => r.record_id)],
  );
}

export async function applyResolved(client: Queryable, env: EnvelopeLike, stations: StationPaths): Promise<ApplyResult> {
  const d = env.data as unknown as ResolvedData;
  const id = d.entity_id.toLowerCase();
  const paths = translateNodes(env.scope.nodes, stations);
  const cur = await client.query<{ entity_version: number; merged_into: string | null; merged_self_version: number }>(
    `SELECT entity_version, merged_into, merged_self_version FROM read_side.entity_view WHERE entity_id = $1 FOR UPDATE`,
    [id],
  );
  const row = cur.rows[0];
  if (row && d.entity_version <= row.entity_version) return "stale";
  // Merged into another entity: only a later version of its own (the registry bumps it on revert) brings it back.
  const staysMerged = !!row?.merged_into && d.entity_version <= Math.max(row.merged_self_version, 1);
  await client.query(
    `INSERT INTO read_side.entity_view (entity_id, entity_version, entity_type, resolution_method, merged_into, merged_self_version, scope_paths, updated_at)
     VALUES ($1, $2, $3, $4, NULL, 0, $5, clock_timestamp())
     ON CONFLICT (entity_id) DO UPDATE SET entity_version = EXCLUDED.entity_version, entity_type = EXCLUDED.entity_type,
       resolution_method = EXCLUDED.resolution_method, scope_paths = EXCLUDED.scope_paths, updated_at = clock_timestamp(),
       merged_into = CASE WHEN $6::boolean THEN read_side.entity_view.merged_into ELSE NULL END,
       merged_self_version = CASE WHEN $6::boolean THEN read_side.entity_view.merged_self_version ELSE 0 END`,
    [id, d.entity_version, d.entity_type, d.resolution_method, paths, staysMerged],
  );
  if (staysMerged) {
    await replaceMembers(client, id, []);
    await deleteSearchDoc(client, "entity", id);
    return "applied";
  }
  await replaceMembers(client, id, d.source_refs ?? []);
  await upsertSearchDoc(client, { kind: "entity", docId: id, title: `${d.entity_type} entity ${id}`, entityId: id, terms: lowerTerms([id]), paths });

  for (const raw of d.merged_entity_ids ?? []) {
    const m = raw.toLowerCase();
    if (m === id) continue;
    await client.query(
      `INSERT INTO read_side.entity_view (entity_id, entity_version, merged_into, merged_self_version, scope_paths, updated_at)
       VALUES ($1, 0, $2, 0, $3, clock_timestamp())
       ON CONFLICT (entity_id) DO UPDATE SET merged_into = EXCLUDED.merged_into,
         merged_self_version = read_side.entity_view.entity_version, updated_at = clock_timestamp()`,
      [m, id, paths],
    );
    await replaceMembers(client, m, []);
    await deleteSearchDoc(client, "entity", m);
  }
  return "applied";
}

// ---------------------------------------------------------------- entity.linked.v1
interface LinkedData {
  link_id: string;
  link_version: number;
  from_entity_id: string;
  to_entity_id: string;
  status: "active" | "retracted";
}

export async function applyLinked(client: Queryable, env: EnvelopeLike): Promise<ApplyResult> {
  const d = env.data as unknown as LinkedData;
  const r = await client.query(
    `INSERT INTO read_side.entity_link (link_id, link_version, from_entity_id, to_entity_id, status, updated_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp())
     ON CONFLICT (link_id) DO UPDATE SET link_version = EXCLUDED.link_version, from_entity_id = EXCLUDED.from_entity_id,
       to_entity_id = EXCLUDED.to_entity_id, status = EXCLUDED.status, updated_at = clock_timestamp()
     WHERE read_side.entity_link.link_version < EXCLUDED.link_version
     RETURNING link_id`,
    [d.link_id.toLowerCase(), d.link_version, d.from_entity_id.toLowerCase(), d.to_entity_id.toLowerCase(), d.status],
  );
  return (r.rowCount ?? 0) === 0 ? "stale" : "applied";
}

/** Dispatch on the envelope's topic (schema). Unknown topics are ignored (never thrown: they would be dead-lettered). */
export async function applyEvent(client: Queryable, env: EnvelopeLike, stations: StationPaths): Promise<ApplyResult> {
  switch (env.schema) {
    case FIR_TOPIC:
      return applyFir(client, env, stations);
    case FINDING_TOPIC:
      return applyFinding(client, env, stations);
    case OBSERVED_TOPIC:
      return applyObserved(client, env, stations);
    case RESOLVED_TOPIC:
      return applyResolved(client, env, stations);
    case LINKED_TOPIC:
      return applyLinked(client, env);
    default:
      return "ignored";
  }
}
