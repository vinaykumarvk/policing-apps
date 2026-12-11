// Entity resolution (ADR-006 D-P5-3, OD-1, OD-2). All writes run inside one transaction per observation or decision,
// serialised by a transaction-level advisory lock, so candidate recomputation always sees a consistent registry.
//
//   observation  applied only when record_version is higher than stored (else acknowledged and ignored). A new active
//                record becomes its own entity (version 1, entity.resolved.v1 deterministic, confidence 1). A withdrawn
//                record leaves its entity (version + 1 and a resolved event when members remain, else retired with no
//                event); its entity's open candidates are superseded.
//   candidates   proposals only — nothing ever merges without an officer's accept (OD-1). Between two distinct
//                unmerged entities of the same type and fingerprint key:
//                  strong  a shared phone / national_id / handle fingerprint, score 0.9, basis = the shared kinds;
//                  weak    otherwise the same name_key and age bands at most 5 apart, score 0.5, basis ["name_age"].
//                A pair an officer rejected (or whose merge was reverted) is proposed again only when it shares a
//                fingerprint it did not share before. Opening publishes entity.linked.v1 active (link_id =
//                candidate_id); closing (accepted, rejected, superseded) publishes the next link_version retracted.
//   accept       survivor = the earlier-created entity (tie: the lower uuid); members move; survivor version + 1 →
//                entity.resolved.v1 manual (confidence = score, merged_entity_ids [merged]); merged_into set; audit
//                entity.merge (actor = the officer); the merged entity's open candidates are superseded and the
//                survivor's recomputed.
//   reject       the candidate closes; audit entity.candidate.reject.
//   revert       the merged entity gets its original members back; both versions + 1 with a resolved event each;
//                audit entity.merge.revert.
// The registry compares fingerprints; it never computes one and never stores or returns a raw value.
import { randomUUID } from "node:crypto";
import type { Queryable } from "@puda/api-core";
import { emitLinked, emitResolved, writeAudit, type ActorContext, type SourceRef } from "./events";
import { recordVisible, translateNodes, type StationPaths } from "./scope";

/** Serialises every registry write (observation apply, accept, reject, revert). */
const REGISTRY_LOCK_KEY = 5_030_001;

export const STRONG_SCORE = 0.9;
export const WEAK_SCORE = 0.5;
export const STRONG_KINDS = ["phone", "national_id", "handle"] as const;
type StrongKind = (typeof STRONG_KINDS)[number];
const FP_COLUMN: Record<StrongKind, "phone_fps" | "national_id_fps" | "handle_fps"> = { phone: "phone_fps", national_id: "national_id_fps", handle: "handle_fps" };

export interface ObservedData {
  source_key: string;
  source_ref: SourceRef;
  record_version: number;
  entity_type: string;
  status: "active" | "withdrawn";
  fingerprints: { phone: string[]; national_id: string[]; handle: string[]; name_key: string | null; age_band: number | null };
  fingerprint_key_id: string;
  context_refs?: SourceRef[];
}

/** An active member's comparison profile (fingerprints never leave this module). */
interface Member {
  source_key: string;
  service: string;
  record_id: string;
  entity_id: string;
  fingerprint_key_id: string;
  phone_fps: string[];
  national_id_fps: string[];
  handle_fps: string[];
  name_key: string | null;
  age_band: number | null;
  scope_paths: string[];
}

interface CandidateRow {
  candidate_id: string;
  entity_a: string;
  entity_b: string;
  status: "open" | "accepted" | "rejected" | "superseded";
  score: string;
  basis: string[];
  shared: string[];
  basis_refs: SourceRef[];
  link_version: number;
  a_keys: string[] | null;
  b_keys: string[] | null;
}

interface Match {
  score: number;
  basis: string[];
  shared: string[];
  basisRefs: SourceRef[];
}

export class RegistryError extends Error {
  constructor(
    readonly statusCode: 404 | 409,
    readonly code: "ENTITY_NOT_FOUND" | "CANDIDATE_NOT_FOUND" | "MERGE_NOT_FOUND" | "CANDIDATE_NOT_OPEN" | "MERGE_ALREADY_REVERTED",
    message: string,
  ) {
    super(message);
  }
}

const MEMBER_COLS = `o.source_key, o.service, o.record_id, m.entity_id, o.fingerprint_key_id, o.phone_fps, o.national_id_fps,
  o.handle_fps, o.name_key, o.age_band, o.scope_paths`;

export async function lockRegistry(client: Queryable): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock($1)", [REGISTRY_LOCK_KEY]);
}

const refOf = (m: { service: string; record_id: string }): SourceRef => ({ service: m.service, record_id: m.record_id });
const pairOf = (x: string, y: string): [string, string] => (x < y ? [x, y] : [y, x]);

async function membersOf(client: Queryable, entityIds: string[]): Promise<Member[]> {
  if (entityIds.length === 0) return [];
  const r = await client.query<Member>(
    `SELECT ${MEMBER_COLS} FROM entity_registry.entity_member m JOIN entity_registry.observation o USING (source_key)
     WHERE m.entity_id = ANY($1::uuid[]) ORDER BY m.joined_at, o.source_key`,
    [entityIds],
  );
  return r.rows;
}

/** Compares two entities' active members (same fingerprint key only). null: nothing in common. */
function matchMembers(as: Member[], bs: Member[]): Match | null {
  const strong = new Set<StrongKind>();
  const shared = new Set<string>();
  let strongRefs: SourceRef[] | null = null;
  let weakRefs: SourceRef[] | null = null;
  for (const a of as)
    for (const b of bs) {
      if (a.fingerprint_key_id !== b.fingerprint_key_id) continue;
      for (const kind of STRONG_KINDS) {
        const bset = new Set(b[FP_COLUMN[kind]]);
        for (const v of a[FP_COLUMN[kind]])
          if (bset.has(v)) {
            strong.add(kind);
            shared.add(`${kind}:${v}`);
            strongRefs ??= [refOf(a), refOf(b)];
          }
      }
      if (a.name_key && a.name_key === b.name_key && a.age_band !== null && b.age_band !== null && Math.abs(a.age_band - b.age_band) <= 5) {
        shared.add(`name_age:${a.name_key}`);
        weakRefs ??= [refOf(a), refOf(b)];
      }
    }
  if (strong.size > 0) return { score: STRONG_SCORE, basis: STRONG_KINDS.filter((k) => strong.has(k)), shared: [...shared].sort(), basisRefs: strongRefs! };
  if (weakRefs) return { score: WEAK_SCORE, basis: ["name_age"], shared: [...shared].sort(), basisRefs: weakRefs };
  return null;
}

async function entityRow(client: Queryable, id: string, lock = false) {
  const r = await client.query<{ entity_id: string; entity_type: string; version: number; merged_into: string | null; retired_at: Date | null; created_at: Date }>(
    `SELECT entity_id, entity_type, version, merged_into, retired_at, created_at FROM entity_registry.entity WHERE entity_id = $1${lock ? " FOR UPDATE" : ""}`,
    [id],
  );
  return r.rows[0] ?? null;
}

/** version + 1 and an entity.resolved.v1 listing the current members. Returns the new version. */
async function bumpAndResolve(
  client: Queryable,
  entityId: string,
  method: "deterministic" | "manual",
  confidence: number,
  ctx: ActorContext,
  mergedEntityIds?: string[],
): Promise<number> {
  const r = await client.query<{ version: number; entity_type: string }>(
    `UPDATE entity_registry.entity SET version = version + 1, updated_at = clock_timestamp() WHERE entity_id = $1 RETURNING version, entity_type`,
    [entityId],
  );
  const members = await membersOf(client, [entityId]);
  await emitResolved(
    client,
    {
      entityId,
      version: r.rows[0].version,
      entityType: r.rows[0].entity_type,
      method,
      confidence,
      sourceRefs: members.map(refOf),
      mergedEntityIds,
      paths: members.flatMap((m) => m.scope_paths),
    },
    ctx,
  );
  return r.rows[0].version;
}

async function candidatePaths(client: Queryable, a: string, b: string): Promise<string[]> {
  return (await membersOf(client, [a, b])).flatMap((m) => m.scope_paths);
}

/** Closes a candidate (snapshotting both sides' members) and publishes its retracted link. */
async function closeCandidate(
  client: Queryable,
  c: CandidateRow,
  status: "accepted" | "rejected" | "superseded",
  ctx: ActorContext,
  decision?: { by: string; reason: string },
): Promise<void> {
  const members = await membersOf(client, [c.entity_a, c.entity_b]);
  const aKeys = members.filter((m) => m.entity_id === c.entity_a).map((m) => m.source_key);
  const bKeys = members.filter((m) => m.entity_id === c.entity_b).map((m) => m.source_key);
  const r = await client.query<{ link_version: number }>(
    `UPDATE entity_registry.merge_candidate SET status = $2, closed_at = clock_timestamp(), closed_by = $3, close_reason = $4,
       a_keys = $5, b_keys = $6, link_version = link_version + 1
     WHERE candidate_id = $1 AND status = 'open' RETURNING link_version`,
    [c.candidate_id, status, decision?.by ?? null, decision?.reason ?? null, aKeys, bKeys],
  );
  if (r.rowCount === 0) return;
  await emitLinked(
    client,
    {
      linkId: c.candidate_id,
      linkVersion: r.rows[0].link_version,
      from: c.entity_a,
      to: c.entity_b,
      status: "retracted",
      confidence: Number(c.score),
      basisRefs: c.basis_refs,
      paths: members.flatMap((m) => m.scope_paths),
    },
    ctx,
  );
}

async function openCandidatesOf(client: Queryable, entityId: string): Promise<CandidateRow[]> {
  const r = await client.query<CandidateRow>(
    `SELECT * FROM entity_registry.merge_candidate WHERE status = 'open' AND (entity_a = $1 OR entity_b = $1) ORDER BY created_at`,
    [entityId],
  );
  return r.rows;
}

async function supersedeOpen(client: Queryable, entityId: string, ctx: ActorContext): Promise<void> {
  for (const c of await openCandidatesOf(client, entityId)) await closeCandidate(client, c, "superseded", ctx);
}

/** Everything the pair was ruled out with (rejects and reverted merges). */
async function suppressedShared(client: Queryable, x: string, y: string): Promise<Set<string>> {
  const [lo, hi] = pairOf(x, y);
  const r = await client.query<{ v: string }>(
    `SELECT DISTINCT unnest(shared) AS v FROM entity_registry.pair_suppression WHERE entity_lo = $1 AND entity_hi = $2`,
    [lo, hi],
  );
  return new Set(r.rows.map((x) => x.v));
}

/**
 * Recomputes every candidate of `entityId`: opens new ones, rescores open ones and supersedes those that no longer
 * match. A merged or retired entity only loses its open candidates.
 */
export async function recomputeCandidates(client: Queryable, entityId: string, ctx: ActorContext): Promise<void> {
  const e = await entityRow(client, entityId);
  if (!e) return;
  if (e.merged_into || e.retired_at) {
    await supersedeOpen(client, entityId, ctx);
    return;
  }
  const own = await membersOf(client, [entityId]);
  const open = await openCandidatesOf(client, entityId);
  const others = new Map<string, Member[]>();
  if (own.length > 0) {
    const r = await client.query<Member>(
      `SELECT ${MEMBER_COLS}
       FROM entity_registry.entity_member m
       JOIN entity_registry.observation o USING (source_key)
       JOIN entity_registry.entity e ON e.entity_id = m.entity_id
       WHERE m.entity_id <> $1 AND e.merged_into IS NULL AND e.retired_at IS NULL AND e.entity_type = $2
         AND o.status = 'active' AND o.fingerprint_key_id = ANY($3::text[])
         AND (o.phone_fps && $4::text[] OR o.national_id_fps && $5::text[] OR o.handle_fps && $6::text[] OR o.name_key = ANY($7::text[]))
       ORDER BY m.joined_at, o.source_key`,
      [
        entityId,
        e.entity_type,
        [...new Set(own.map((m) => m.fingerprint_key_id))],
        own.flatMap((m) => m.phone_fps),
        own.flatMap((m) => m.national_id_fps),
        own.flatMap((m) => m.handle_fps),
        own.map((m) => m.name_key).filter((k): k is string => !!k),
      ],
    );
    for (const m of r.rows) others.set(m.entity_id, [...(others.get(m.entity_id) ?? []), m]);
  }
  const openByOther = new Map(open.map((c) => [c.entity_a === entityId ? c.entity_b : c.entity_a, c]));
  const ids = [...new Set([...others.keys(), ...openByOther.keys()])].sort();
  for (const other of ids) {
    const match = own.length > 0 ? matchMembers(own, others.get(other) ?? []) : null;
    const current = openByOther.get(other);
    if (!match) {
      if (current) await closeCandidate(client, current, "superseded", ctx);
      continue;
    }
    const [a, b] = pairOf(entityId, other);
    if (current) {
      const same = Number(current.score) === match.score && current.basis.join(",") === match.basis.join(",");
      if (same) {
        if (current.shared.join(",") !== match.shared.join(","))
          await client.query(`UPDATE entity_registry.merge_candidate SET shared = $2 WHERE candidate_id = $1`, [current.candidate_id, match.shared]);
        continue;
      }
      const u = await client.query<{ link_version: number }>(
        `UPDATE entity_registry.merge_candidate SET score = $2, basis = $3, shared = $4, basis_refs = $5::jsonb, link_version = link_version + 1
         WHERE candidate_id = $1 RETURNING link_version`,
        [current.candidate_id, match.score, match.basis, match.shared, JSON.stringify(match.basisRefs)],
      );
      await emitLinked(
        client,
        { linkId: current.candidate_id, linkVersion: u.rows[0].link_version, from: a, to: b, status: "active", confidence: match.score, basisRefs: match.basisRefs, paths: await candidatePaths(client, a, b) },
        ctx,
      );
      continue;
    }
    const ruledOut = await suppressedShared(client, a, b);
    if (ruledOut.size > 0 && match.shared.every((s) => ruledOut.has(s))) continue;
    const candidateId = randomUUID();
    await client.query(
      `INSERT INTO entity_registry.merge_candidate (candidate_id, entity_a, entity_b, status, score, basis, shared, basis_refs, link_version)
       VALUES ($1, $2, $3, 'open', $4, $5, $6, $7::jsonb, 1)`,
      [candidateId, a, b, match.score, match.basis, match.shared, JSON.stringify(match.basisRefs)],
    );
    await emitLinked(
      client,
      { linkId: candidateId, linkVersion: 1, from: a, to: b, status: "active", confidence: match.score, basisRefs: match.basisRefs, paths: await candidatePaths(client, a, b) },
      ctx,
    );
  }
}

export type ApplyOutcome = "applied" | "ignored";

/** Applies one entity.observed.v1 (inside the consumer's transaction). */
export async function applyObservation(
  client: Queryable,
  data: ObservedData,
  envelope: { scope: { nodes: string[] }; correlation_id: string },
  stations: StationPaths,
): Promise<ApplyOutcome> {
  await lockRegistry(client);
  const prev = await client.query<{ record_version: string }>(
    `SELECT record_version FROM entity_registry.observation WHERE source_key = $1 FOR UPDATE`,
    [data.source_key],
  );
  if (prev.rows[0] && Number(prev.rows[0].record_version) >= data.record_version) return "ignored";
  const fp = data.fingerprints;
  await client.query(
    `INSERT INTO entity_registry.observation (source_key, service, record_id, entity_type, record_version, status, fingerprint_key_id,
       phone_fps, national_id_fps, handle_fps, name_key, age_band, scope_nodes, scope_paths, context_refs)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)
     ON CONFLICT (source_key) DO UPDATE SET entity_type = EXCLUDED.entity_type, record_version = EXCLUDED.record_version,
       status = EXCLUDED.status, fingerprint_key_id = EXCLUDED.fingerprint_key_id, phone_fps = EXCLUDED.phone_fps,
       national_id_fps = EXCLUDED.national_id_fps, handle_fps = EXCLUDED.handle_fps, name_key = EXCLUDED.name_key,
       age_band = EXCLUDED.age_band, scope_nodes = EXCLUDED.scope_nodes, scope_paths = EXCLUDED.scope_paths,
       context_refs = EXCLUDED.context_refs, updated_at = clock_timestamp()`,
    [
      data.source_key,
      data.source_ref.service,
      data.source_ref.record_id,
      data.entity_type,
      data.record_version,
      data.status,
      data.fingerprint_key_id,
      fp.phone,
      fp.national_id,
      fp.handle,
      fp.name_key,
      fp.age_band,
      envelope.scope.nodes,
      translateNodes(envelope.scope.nodes, stations),
      JSON.stringify(data.context_refs ?? []),
    ],
  );
  const ctx: ActorContext = { actor: { sub: "entity-registry", kind: "service" }, correlationId: envelope.correlation_id };
  const mem = await client.query<{ entity_id: string }>(`SELECT entity_id FROM entity_registry.entity_member WHERE source_key = $1`, [data.source_key]);
  const entityId = mem.rows[0]?.entity_id ?? null;

  if (data.status === "active") {
    if (entityId) {
      await recomputeCandidates(client, entityId, ctx);
      return "applied";
    }
    const id = randomUUID();
    await client.query(`INSERT INTO entity_registry.entity (entity_id, entity_type, version) VALUES ($1, $2, 1)`, [id, data.entity_type]);
    await client.query(`INSERT INTO entity_registry.entity_member (source_key, entity_id) VALUES ($1, $2)`, [data.source_key, id]);
    const paths = translateNodes(envelope.scope.nodes, stations);
    await emitResolved(
      client,
      { entityId: id, version: 1, entityType: data.entity_type, method: "deterministic", confidence: 1, sourceRefs: [data.source_ref], paths },
      ctx,
    );
    await recomputeCandidates(client, id, ctx);
    return "applied";
  }

  // withdrawn: the record leaves its entity
  if (!entityId) return "applied";
  await supersedeOpen(client, entityId, ctx);
  await client.query(`DELETE FROM entity_registry.entity_member WHERE source_key = $1`, [data.source_key]);
  const left = await membersOf(client, [entityId]);
  if (left.length === 0) {
    await client.query(`UPDATE entity_registry.entity SET retired_at = clock_timestamp(), updated_at = clock_timestamp() WHERE entity_id = $1`, [entityId]);
    return "applied";
  }
  await bumpAndResolve(client, entityId, "deterministic", 1, ctx);
  await recomputeCandidates(client, entityId, ctx);
  return "applied";
}

// ---------------------------------------------------------------- reads (scoped)

export interface RecordView {
  service: string;
  record_id: string;
  status: string;
}

export interface EntityView {
  entity_id: string;
  entity_type: string;
  version: number;
  merged_into: string | null;
  records: RecordView[];
  merges: Array<{ merge_id: string; survivor_entity_id: string; merged_entity_id: string; decided_at: string; reverted_at: string | null }>;
}

/** Follows merged_into to the entity that holds the members now. */
async function holderOf(client: Queryable, entityId: string): Promise<string> {
  let id = entityId;
  for (let i = 0; i < 64; i++) {
    const r = await client.query<{ merged_into: string | null }>(`SELECT merged_into FROM entity_registry.entity WHERE entity_id = $1`, [id]);
    const next = r.rows[0]?.merged_into ?? null;
    if (!next) return id;
    id = next;
  }
  return id;
}

/** Visible when one of the holder's active members is within the token's scope. */
async function entityVisible(client: Queryable, entityId: string, scope: string[]): Promise<boolean> {
  const holder = await holderOf(client, entityId);
  return (await membersOf(client, [holder])).some((m) => recordVisible(m.scope_paths, scope));
}

export async function getEntity(client: Queryable, entityId: string, scope: string[]): Promise<EntityView | null> {
  const e = await entityRow(client, entityId);
  if (!e || e.retired_at) return null;
  if (!(await entityVisible(client, entityId, scope))) return null;
  const members = e.merged_into ? [] : await membersOf(client, [entityId]);
  const merges = await client.query<{ merge_id: string; survivor_entity_id: string; merged_entity_id: string; decided_at: Date; reverted_at: Date | null }>(
    `SELECT merge_id, survivor_entity_id, merged_entity_id, decided_at, reverted_at FROM entity_registry.merge_record
     WHERE survivor_entity_id = $1 OR merged_entity_id = $1 ORDER BY decided_at, merge_id`,
    [entityId],
  );
  return {
    entity_id: e.entity_id,
    entity_type: e.entity_type,
    version: e.version,
    merged_into: e.merged_into,
    records: members.filter((m) => recordVisible(m.scope_paths, scope)).map((m) => ({ service: m.service, record_id: m.record_id, status: "active" })),
    merges: merges.rows.map((m) => ({
      merge_id: m.merge_id,
      survivor_entity_id: m.survivor_entity_id,
      merged_entity_id: m.merged_entity_id,
      decided_at: new Date(m.decided_at).toISOString(),
      reverted_at: m.reverted_at ? new Date(m.reverted_at).toISOString() : null,
    })),
  };
}

/** The entity a visible source record belongs to now (a merged entity resolves to its survivor). */
export async function getEntityBySource(client: Queryable, service: string, recordId: string, scope: string[]): Promise<EntityView | null> {
  const r = await client.query<{ entity_id: string; scope_paths: string[] }>(
    `SELECT m.entity_id, o.scope_paths FROM entity_registry.observation o JOIN entity_registry.entity_member m USING (source_key)
     WHERE o.service = $1 AND o.record_id = $2 AND o.status = 'active'`,
    [service, recordId],
  );
  const row = r.rows[0];
  if (!row || !recordVisible(row.scope_paths, scope)) return null;
  return getEntity(client, await holderOf(client, row.entity_id), scope);
}

export interface CandidateView {
  candidate_id: string;
  status: string;
  score: number;
  basis: string[];
  entity_a: string;
  entity_b: string;
  records_a: SourceRef[];
  records_b: SourceRef[];
}

interface SideRecord {
  source_key: string;
  service: string;
  record_id: string;
  scope_paths: string[];
}

/** Side members of candidates: live members while open, the closing snapshot afterwards. */
async function candidateSides(client: Queryable, cs: CandidateRow[]): Promise<Map<string, { a: SideRecord[]; b: SideRecord[] }>> {
  const live = cs.filter((c) => c.status === "open").flatMap((c) => [c.entity_a, c.entity_b]);
  const snapKeys = cs.filter((c) => c.status !== "open").flatMap((c) => [...(c.a_keys ?? []), ...(c.b_keys ?? [])]);
  const byEntity = new Map<string, SideRecord[]>();
  for (const m of await membersOf(client, [...new Set(live)])) byEntity.set(m.entity_id, [...(byEntity.get(m.entity_id) ?? []), m]);
  const byKey = new Map<string, SideRecord>();
  if (snapKeys.length > 0) {
    const r = await client.query<SideRecord>(
      `SELECT source_key, service, record_id, scope_paths FROM entity_registry.observation WHERE source_key = ANY($1::text[])`,
      [[...new Set(snapKeys)]],
    );
    for (const x of r.rows) byKey.set(x.source_key, x);
  }
  const out = new Map<string, { a: SideRecord[]; b: SideRecord[] }>();
  for (const c of cs) {
    if (c.status === "open") out.set(c.candidate_id, { a: byEntity.get(c.entity_a) ?? [], b: byEntity.get(c.entity_b) ?? [] });
    else {
      const pick = (keys: string[] | null) => (keys ?? []).map((k) => byKey.get(k)).filter((x): x is SideRecord => !!x);
      out.set(c.candidate_id, { a: pick(c.a_keys), b: pick(c.b_keys) });
    }
  }
  return out;
}

function candidateView(c: CandidateRow, a: SideRecord[], b: SideRecord[]): CandidateView {
  return { candidate_id: c.candidate_id, status: c.status, score: Number(c.score), basis: c.basis, entity_a: c.entity_a, entity_b: c.entity_b, records_a: a.map(refOf), records_b: b.map(refOf) };
}

/** Visible sides (each keeps only its visible records); null when either side has none. */
function visibleSides(s: { a: SideRecord[]; b: SideRecord[] }, scope: string[]): { a: SideRecord[]; b: SideRecord[] } | null {
  const a = s.a.filter((x) => recordVisible(x.scope_paths, scope));
  const b = s.b.filter((x) => recordVisible(x.scope_paths, scope));
  return a.length > 0 && b.length > 0 ? { a, b } : null;
}

export async function listCandidates(
  client: Queryable,
  q: { status: "open" | "accepted" | "rejected"; basis: "strong" | "weak" | "all"; limit: number },
  scope: string[],
): Promise<CandidateView[]> {
  const out: CandidateView[] = [];
  if (scope.length === 0) return out;
  const basisSql = q.basis === "strong" ? ` AND basis <> ARRAY['name_age']::text[]` : q.basis === "weak" ? ` AND basis = ARRAY['name_age']::text[]` : "";
  const page = 500;
  for (let offset = 0; out.length < q.limit; offset += page) {
    const r = await client.query<CandidateRow>(
      `SELECT * FROM entity_registry.merge_candidate WHERE status = $1${basisSql} ORDER BY created_at, candidate_id LIMIT $2 OFFSET $3`,
      [q.status, page, offset],
    );
    const sides = await candidateSides(client, r.rows);
    for (const c of r.rows) {
      const v = visibleSides(sides.get(c.candidate_id)!, scope);
      if (v) out.push(candidateView(c, v.a, v.b));
      if (out.length >= q.limit) break;
    }
    if (r.rows.length < page) break;
  }
  return out;
}

/** A candidate the caller can see (both sides), locked for a decision; else 404. */
async function visibleCandidateForUpdate(client: Queryable, candidateId: string, scope: string[]): Promise<CandidateRow> {
  const r = await client.query<CandidateRow>(`SELECT * FROM entity_registry.merge_candidate WHERE candidate_id = $1 FOR UPDATE`, [candidateId]);
  const c = r.rows[0];
  if (!c) throw new RegistryError(404, "CANDIDATE_NOT_FOUND", "Candidate not found");
  const sides = (await candidateSides(client, [c])).get(c.candidate_id)!;
  if (!visibleSides(sides, scope)) throw new RegistryError(404, "CANDIDATE_NOT_FOUND", "Candidate not found");
  return c;
}

export interface Officer {
  sub: string;
  scope: string[];
  scopeNodes: string[];
  correlationId: string;
}

const officerCtx = (o: Officer): ActorContext => ({ actor: { sub: o.sub, kind: "user" }, correlationId: o.correlationId, scopeNodes: o.scopeNodes });

export async function acceptCandidate(client: Queryable, candidateId: string, officer: Officer, reason: string) {
  await lockRegistry(client);
  const c = await visibleCandidateForUpdate(client, candidateId, officer.scope);
  if (c.status !== "open") throw new RegistryError(409, "CANDIDATE_NOT_OPEN", "Candidate is not open");
  const ctx = officerCtx(officer);
  const ea = (await entityRow(client, c.entity_a, true))!;
  const eb = (await entityRow(client, c.entity_b, true))!;
  const ta = new Date(ea.created_at).getTime();
  const tb = new Date(eb.created_at).getTime();
  const [survivor, merged] = ta < tb || (ta === tb && ea.entity_id < eb.entity_id) ? [ea, eb] : [eb, ea];

  await closeCandidate(client, c, "accepted", ctx, { by: officer.sub, reason });
  await supersedeOpen(client, merged.entity_id, ctx);
  const moved = await client.query<{ source_key: string }>(
    `UPDATE entity_registry.entity_member SET entity_id = $1, joined_at = clock_timestamp() WHERE entity_id = $2 RETURNING source_key`,
    [survivor.entity_id, merged.entity_id],
  );
  await client.query(`UPDATE entity_registry.entity SET merged_into = $1, updated_at = clock_timestamp() WHERE entity_id = $2`, [survivor.entity_id, merged.entity_id]);
  const score = Number(c.score);
  const version = await bumpAndResolve(client, survivor.entity_id, "manual", score, ctx, [merged.entity_id]);
  const mergeId = randomUUID();
  await client.query(
    `INSERT INTO entity_registry.merge_record (merge_id, candidate_id, survivor_entity_id, merged_entity_id, members_moved, score, decided_by, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [mergeId, c.candidate_id, survivor.entity_id, merged.entity_id, moved.rows.map((r) => r.source_key).sort(), score, officer.sub, reason],
  );
  await writeAudit(
    client,
    { action: "entity.merge", resourceType: "merge", resourceId: mergeId, detail: { candidate_id: c.candidate_id, survivor_entity_id: survivor.entity_id, merged_entity_id: merged.entity_id } },
    ctx,
  );
  await recomputeCandidates(client, survivor.entity_id, ctx);
  return { merge_id: mergeId, survivor_entity_id: survivor.entity_id, merged_entity_id: merged.entity_id, entity_version: version };
}

export async function rejectCandidate(client: Queryable, candidateId: string, officer: Officer, reason: string) {
  await lockRegistry(client);
  const c = await visibleCandidateForUpdate(client, candidateId, officer.scope);
  if (c.status !== "open") throw new RegistryError(409, "CANDIDATE_NOT_OPEN", "Candidate is not open");
  const ctx = officerCtx(officer);
  await closeCandidate(client, c, "rejected", ctx, { by: officer.sub, reason });
  await client.query(
    `INSERT INTO entity_registry.pair_suppression (entity_lo, entity_hi, shared, cause) VALUES ($1, $2, $3, 'rejected')`,
    [c.entity_a, c.entity_b, c.shared],
  );
  await writeAudit(client, { action: "entity.candidate.reject", resourceType: "candidate", resourceId: c.candidate_id, detail: { entity_a: c.entity_a, entity_b: c.entity_b } }, ctx);
  return { candidate_id: c.candidate_id, status: "rejected" as const };
}

export async function revertMerge(client: Queryable, mergeId: string, officer: Officer, reason: string) {
  await lockRegistry(client);
  const r = await client.query<{ merge_id: string; survivor_entity_id: string; merged_entity_id: string; members_moved: string[]; reverted_at: Date | null }>(
    `SELECT merge_id, survivor_entity_id, merged_entity_id, members_moved, reverted_at FROM entity_registry.merge_record WHERE merge_id = $1 FOR UPDATE`,
    [mergeId],
  );
  const m = r.rows[0];
  if (!m || !(await entityVisible(client, m.survivor_entity_id, officer.scope))) throw new RegistryError(404, "MERGE_NOT_FOUND", "Merge not found");
  if (m.reverted_at) throw new RegistryError(409, "MERGE_ALREADY_REVERTED", "Merge already reverted");
  const ctx = officerCtx(officer);
  const holder = await holderOf(client, m.survivor_entity_id);
  await entityRow(client, holder, true);
  await entityRow(client, m.merged_entity_id, true);
  await supersedeOpen(client, holder, ctx);

  const back = await client.query<{ source_key: string }>(
    `UPDATE entity_registry.entity_member SET entity_id = $1, joined_at = clock_timestamp() WHERE entity_id = $2 AND source_key = ANY($3::text[]) RETURNING source_key`,
    [m.merged_entity_id, holder, m.members_moved],
  );
  const restored = back.rows.length > 0;
  await client.query(
    `UPDATE entity_registry.entity SET merged_into = NULL, retired_at = ${restored ? "NULL" : "clock_timestamp()"}, updated_at = clock_timestamp() WHERE entity_id = $1`,
    [m.merged_entity_id],
  );
  const holderLeft = await membersOf(client, [holder]);
  if (holderLeft.length > 0) await bumpAndResolve(client, holder, "manual", 1, ctx);
  else await client.query(`UPDATE entity_registry.entity SET retired_at = clock_timestamp(), updated_at = clock_timestamp() WHERE entity_id = $1`, [holder]);
  if (restored) await bumpAndResolve(client, m.merged_entity_id, "manual", 1, ctx);
  else await client.query(`UPDATE entity_registry.entity SET version = version + 1 WHERE entity_id = $1`, [m.merged_entity_id]);

  await client.query(
    `UPDATE entity_registry.merge_record SET reverted_at = clock_timestamp(), reverted_by = $2, revert_reason = $3 WHERE merge_id = $1`,
    [mergeId, officer.sub, reason],
  );
  // the officer ruled the pair out: it is proposed again only on a fingerprint they do not share now
  const match = matchMembers(holderLeft, await membersOf(client, [m.merged_entity_id]));
  if (match) {
    const [lo, hi] = pairOf(holder, m.merged_entity_id);
    await client.query(`INSERT INTO entity_registry.pair_suppression (entity_lo, entity_hi, shared, cause) VALUES ($1, $2, $3, 'reverted')`, [lo, hi, match.shared]);
  }
  await writeAudit(
    client,
    { action: "entity.merge.revert", resourceType: "merge", resourceId: mergeId, detail: { survivor_entity_id: m.survivor_entity_id, restored_entity_id: m.merged_entity_id } },
    ctx,
  );
  await recomputeCandidates(client, holder, ctx);
  await recomputeCandidates(client, m.merged_entity_id, ctx);
  return { merge_id: mergeId, entity_ids: [m.survivor_entity_id, m.merged_entity_id] };
}
