// entity.observed.v1 for dopams subjects (ADR-006 D-P5-2). Every subject_profile write path (create, update, merge,
// unmerge) calls enqueueSubjectObservation on its own transaction client after the write: the current row is read on
// that client, its encrypted identifiers decrypted through pii-field, fingerprinted by the api-core chassis and enqueued
// into public.event_outbox — the observation commits or rolls back with the write. record_version is
// nextval('public.entity_observation_seq'); status withdrawn when is_merged; scope [hierarchy_path of the subject's unit]
// or ["ap"]. With no ENTITY_FINGERPRINT_KEY/_ID (fingerprinterFromEnv → null) one "entity observations disabled" line is
// logged and nothing is emitted. No raw value is logged, stored outside subject_profile or put into an error message.
import { randomBytes } from "node:crypto";
import {
  buildObservationEnvelope,
  enqueueEvent,
  ENTITY_OBSERVED_TOPIC,
  fingerprinterFromEnv,
  logInfo,
  type EntityObservedData,
  type Fingerprinter,
  type PlatformEventEnvelope,
  type Queryable,
} from "@puda/api-core";
import { decryptValue, isEncrypted } from "../services/pii-field";
import { DOPAMS_EVENT_SCHEMA } from "./audit-events";

export const DOPAMS_SERVICE = "dopams";
export const TENANT = "ap-police";
export const DEFAULT_SCOPE_NODE = "ap";
export const ENTITY_OBSERVED_TOPICS: readonly string[] = [ENTITY_OBSERVED_TOPIC, `${ENTITY_OBSERVED_TOPIC}.dlq`];
/** Keys of subject_profile.identifiers that hold an Aadhaar number (plaintext or enc:v1:). */
const AADHAAR_KEYS = ["aadhaar", "aadhaarHash", "aadhaar_number", "aadhaarNumber"] as const;

let fingerprinter: Fingerprinter | null | undefined;

/** Reads ENTITY_FINGERPRINT_KEY/_ID once (throws on a half or invalid configuration); logs the disabled line once. */
export function initEntityObservations(env: Record<string, string | undefined> = process.env): Fingerprinter | null {
  fingerprinter = fingerprinterFromEnv(env);
  if (!fingerprinter) logInfo("entity observations disabled", { producer: DOPAMS_SERVICE, reason: "ENTITY_FINGERPRINT_KEY and ENTITY_FINGERPRINT_KEY_ID are not set" });
  return fingerprinter;
}

/** The configured fingerprinter (initialised from process.env on first use). */
export function entityFingerprinter(): Fingerprinter | null {
  if (fingerprinter === undefined) initEntityObservations();
  return fingerprinter ?? null;
}

export function entityObservationsEnabled(): boolean {
  return entityFingerprinter() !== null;
}

/** For tests: forget the fingerprinter so a changed environment takes effect. */
export function resetEntityObservationsForTest(): void {
  fingerprinter = undefined;
}

export interface SubjectIdentifierRow {
  subject_id: string;
  full_name: string | null;
  mobile_numbers: unknown;
  social_handles: unknown;
  identifiers: unknown;
  aadhaar_hash: string | null;
  age: number | null;
  date_of_birth: string | null;
  is_merged: boolean | null;
  hierarchy_path: string | null;
}

/** The identifier columns of one subject (and its unit's hierarchy path), read on the write's client. */
export const SUBJECT_IDENTIFIER_SELECT = `
  SELECT sp.subject_id::text AS subject_id, sp.full_name, sp.mobile_numbers, sp.social_handles, sp.identifiers,
         sp.aadhaar_hash, sp.age, to_char(sp.date_of_birth, 'YYYY-MM-DD') AS date_of_birth, sp.is_merged,
         ou.hierarchy_path::text AS hierarchy_path
    FROM subject_profile sp LEFT JOIN organization_unit ou ON ou.unit_id = sp.unit_id`;

/** Plaintext of a possibly encrypted value; null when it cannot be decrypted (never logged, never thrown with the value). */
function plain(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  if (!isEncrypted(v)) return v;
  try {
    return decryptValue(v);
  } catch {
    return null;
  }
}

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** Fingerprinter input from a subject row: mobile_numbers, Aadhaar, social_handles [{platform, handle}], full_name, age / dob. */
export function subjectFingerprintInput(row: SubjectIdentifierRow) {
  const ids = row.identifiers && typeof row.identifiers === "object" && !Array.isArray(row.identifiers) ? (row.identifiers as Record<string, unknown>) : {};
  const phones = asArray(row.mobile_numbers).map((m) => (typeof m === "string" ? m : m && typeof m === "object" ? (m as Record<string, unknown>).number : null));
  const nationalIds = [plain(row.aadhaar_hash), ...AADHAAR_KEYS.map((k) => plain(ids[k]))];
  const handles = asArray(row.social_handles)
    .filter((h): h is Record<string, unknown> => !!h && typeof h === "object")
    .map((h) => ({ platform: h.platform, handle: h.handle }));
  return {
    phones,
    nationalIds,
    handles,
    name: row.full_name,
    age: typeof row.age === "number" ? row.age : undefined,
    dob: row.date_of_birth ?? undefined,
  };
}

export interface ObservationContext {
  /** the request principal's id (actor kind user); absent → the dopams service acts */
  actorSub?: string | null;
  correlationId?: string | null;
}

const CORRELATION = /^[A-Za-z0-9-]{16,64}$/;
const ACTOR_SUB = /^[A-Za-z0-9._:@-]{1,128}$/;

/** Builds the observation of one subject row at `recordVersion` (no I/O). */
export function subjectObservation(fp: Fingerprinter, row: SubjectIdentifierRow, recordVersion: number, ctx: ObservationContext = {}): PlatformEventEnvelope<EntityObservedData> {
  const sub = ctx.actorSub && ACTOR_SUB.test(ctx.actorSub) ? ctx.actorSub : null;
  const node = row.hierarchy_path && row.hierarchy_path.length <= 64 ? row.hierarchy_path : DEFAULT_SCOPE_NODE;
  return buildObservationEnvelope({
    producer: DOPAMS_SERVICE,
    sourceRef: { service: DOPAMS_SERVICE, record_id: `subject:${row.subject_id}` },
    recordVersion,
    entityType: "person",
    status: row.is_merged ? "withdrawn" : "active",
    fingerprints: fp.fingerprints(subjectFingerprintInput(row)),
    keyId: fp.keyId,
    scope: { tenant: TENANT, nodes: [node] },
    correlationId: ctx.correlationId && CORRELATION.test(ctx.correlationId) ? ctx.correlationId : randomBytes(16).toString("hex"),
    actor: sub ? { sub, kind: "user" } : { sub: DOPAMS_SERVICE, kind: "service" },
  });
}

/**
 * Enqueues entity.observed.v1 for the subject's current row on `client` (the write's transaction). Returns the
 * record_version, or null when observations are disabled or the subject does not exist.
 */
export async function enqueueSubjectObservation(client: Queryable, subjectId: string, ctx: ObservationContext = {}): Promise<number | null> {
  const fp = entityFingerprinter();
  if (!fp) return null;
  const r = await client.query(`${SUBJECT_IDENTIFIER_SELECT} WHERE sp.subject_id = $1`, [subjectId]);
  if (!r.rowCount) return null;
  const v = await client.query("SELECT nextval('public.entity_observation_seq')::bigint AS v");
  const version = Number(v.rows[0].v);
  await enqueueEvent(client, subjectObservation(fp, r.rows[0] as SubjectIdentifierRow, version, ctx), { schema: DOPAMS_EVENT_SCHEMA });
  return version;
}
