// entity.observed.v1 for social-media actors (ADR-006 D-P5-2). Every actor_account write path that touches its
// identity (create / upsert, handles change, cross-platform link, deactivate) calls enqueueActorObservation on its own
// transaction client after the write: the current row is read on that client, fingerprinted by the api-core chassis
// (handles[] + display_name or canonical_name) and enqueued into public.event_outbox, so the observation commits or
// rolls back with the write. record_version = nextval('public.entity_observation_seq') (migration 076), status withdrawn when is_active is false, scope ["ap"] (actors have no unit). With no ENTITY_FINGERPRINT_KEY/_ID
// (fingerprinterFromEnv → null) one "entity observations disabled" line is logged and nothing is emitted.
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

export const SM_SERVICE = "social-media";
export const TENANT = "ap-police";
export const ACTOR_SCOPE_NODES = ["ap"];
export const ENTITY_OBSERVED_TOPICS: readonly string[] = [ENTITY_OBSERVED_TOPIC, `${ENTITY_OBSERVED_TOPIC}.dlq`];
const SM_EVENT_SCHEMA = "public";

let fingerprinter: Fingerprinter | null | undefined;

/** Reads ENTITY_FINGERPRINT_KEY/_ID once (throws on a half or invalid configuration); logs the disabled line once. */
export function initEntityObservations(env: Record<string, string | undefined> = process.env): Fingerprinter | null {
  fingerprinter = fingerprinterFromEnv(env);
  if (!fingerprinter) logInfo("entity observations disabled", { producer: SM_SERVICE, reason: "ENTITY_FINGERPRINT_KEY and ENTITY_FINGERPRINT_KEY_ID are not set" });
  return fingerprinter;
}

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

export interface ActorIdentifierRow {
  actor_id: string;
  handles: unknown;
  display_name: string | null;
  canonical_name: string | null;
  is_active: boolean | null;
}

export const ACTOR_IDENTIFIER_SELECT = "SELECT actor_id::text AS actor_id, handles, display_name, canonical_name, is_active FROM actor_account";

function handlesOf(v: unknown): Array<{ platform: unknown; handle: unknown }> {
  const arr = Array.isArray(v) ? v : [];
  return arr.filter((h): h is Record<string, unknown> => !!h && typeof h === "object").map((h) => ({ platform: h.platform, handle: h.handle }));
}

export interface ObservationContext {
  actorSub?: string | null;
  correlationId?: string | null;
}

const CORRELATION = /^[A-Za-z0-9-]{16,64}$/;
const ACTOR_SUB = /^[A-Za-z0-9._:@-]{1,128}$/;

/** Builds the observation of one actor row at `recordVersion` (no I/O). */
export function actorObservation(fp: Fingerprinter, row: ActorIdentifierRow, recordVersion: number, ctx: ObservationContext = {}): PlatformEventEnvelope<EntityObservedData> {
  const sub = ctx.actorSub && ACTOR_SUB.test(ctx.actorSub) ? ctx.actorSub : null;
  return buildObservationEnvelope({
    producer: SM_SERVICE,
    sourceRef: { service: SM_SERVICE, record_id: `actor:${row.actor_id}` },
    recordVersion,
    entityType: "person",
    status: row.is_active === false ? "withdrawn" : "active",
    fingerprints: fp.fingerprints({ handles: handlesOf(row.handles), name: row.display_name || row.canonical_name }),
    keyId: fp.keyId,
    scope: { tenant: TENANT, nodes: [...ACTOR_SCOPE_NODES] },
    correlationId: ctx.correlationId && CORRELATION.test(ctx.correlationId) ? ctx.correlationId : randomBytes(16).toString("hex"),
    actor: sub ? { sub, kind: "user" } : { sub: SM_SERVICE, kind: "service" },
  });
}

/**
 * Enqueues entity.observed.v1 for the actor's current row on `client` (the write's transaction). record_version =
 * nextval('public.entity_observation_seq'). Returns the version, or null when disabled or the actor does not exist.
 */
export async function enqueueActorObservation(client: Queryable, actorId: string, ctx: ObservationContext = {}): Promise<number | null> {
  const fp = entityFingerprinter();
  if (!fp) return null;
  const r = await client.query(`${ACTOR_IDENTIFIER_SELECT} WHERE actor_id = $1`, [actorId]);
  if (!r.rowCount) return null;
  const v = await client.query("SELECT nextval('public.entity_observation_seq')::bigint AS v");
  const version = Number(v.rows[0].v);
  await enqueueEvent(client, actorObservation(fp, r.rows[0] as ActorIdentifierRow, version, ctx), { schema: SM_EVENT_SCHEMA });
  return version;
}
