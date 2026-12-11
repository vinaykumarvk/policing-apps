// ADR-006 D-P4-4: audit.event.v1 on the platform envelope (platform.event-envelope.v1). Every producer's central audit
// write path enqueues one audit.event.v1 per local audit row, in the same transaction as that row; the local audit
// tables and their ADR-005 hash chains stay as they are. data = {audit_id, action, outcome, resource:{type,id},
// reason_code?} — ids and classification only (no PII beyond the ids already in the audit row); actor = the request
// principal or the service; scope = the principal's jurisdiction nodes, else the service default; correlation_id =
// the request id. This module builds the envelope and normalises the values a local audit row carries into the
// catalogue patterns; each service enqueues it with enqueueEvent on its own outbox (schema).
import { createHash, randomBytes } from "node:crypto";
import type { PlatformEventEnvelope } from "./catalogue";
import { buildEnvelope } from "./envelope";
import type { Queryable } from "./outbox";

export const AUDIT_EVENT_TOPIC = "audit.event.v1" as const;
/** The topic and its DLQ (the relay ensures both exist before publishing; auto-create is off on the brokers). */
export const AUDIT_EVENT_TOPICS: readonly string[] = [AUDIT_EVENT_TOPIC, `${AUDIT_EVENT_TOPIC}.dlq`];
/** The envelope contract every produced event validates against (CF-EVENT-ENVELOPE). */
export const PLATFORM_EVENT_ENVELOPE_SCHEMA = "platform.event-envelope.v1" as const;
/** Platform tenant when the principal carries none (one state police tenant). */
export const DEFAULT_AUDIT_TENANT = "ap-police";

export type AuditEventOutcome = "success" | "denied" | "error";

export interface AuditEventData {
  audit_id: string;
  action: string;
  outcome: AuditEventOutcome;
  resource: { type: string; id: string };
  reason_code?: string;
}

/** The producing service: catalogue service id, its tenant and its default scope nodes. */
export interface AuditEventSource {
  producer: string;
  tenant?: string;
  /** scope when the principal has no jurisdiction nodes (e.g. ["ap"]) */
  defaultNodes: readonly string[];
}

/** One local audit row, as the event needs it. */
export interface AuditEventInput {
  /** the local row's id: a uuid is used as is; any other id (bigserial, text) maps to a stable uuid v5 per producer */
  auditId: string | number | bigint;
  /** raw action (e.g. "query.run", "CREATE", "platform.admin.user:create"); normalised to the catalogue pattern */
  action: string;
  outcome: AuditEventOutcome;
  resourceType: string;
  resourceId?: string | null;
  reasonCode?: string | null;
  /** the request principal's subject; null / empty → the service is the actor */
  actorSub?: string | null;
  /** the principal's jurisdiction nodes; empty → the service default */
  scopeNodes?: readonly string[] | null;
  tenant?: string | null;
  /** the request id; used when it fits the envelope pattern, else a fresh trace-style id */
  correlationId?: string | null;
  occurredAt?: Date | string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const TENANT_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const CORRELATION_RE = /^[A-Za-z0-9-]{16,64}$/;
const REASON_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
// RFC 4122 namespace for audit ids that are not uuids (uuid v5 of "<producer>:<id>").
const AUDIT_ID_NAMESPACE = Buffer.from("6f1d4a52c0a94e0b9a7f3d2b8c1e5a90", "hex");

/** A uuid audit id as is (lower-cased); any other id → uuid v5 of "<producer>:<id>" (stable across retries). */
export function auditEventId(producer: string, id: string | number | bigint): string {
  const s = String(id);
  if (UUID_RE.test(s)) return s.toLowerCase();
  const h = createHash("sha1").update(AUDIT_ID_NAMESPACE).update(`${producer}:${s}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

const slug = (v: string): string =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");

/** resource.type: ^[a-z][a-z0-9]*(_[a-z0-9]+)*$ ("ai-outputs" → "ai_outputs"; empty → "unknown"). */
export function auditResourceType(raw: string | null | undefined): string {
  const s = slug(String(raw ?? ""));
  if (!s) return "unknown";
  return /^[a-z]/.test(s) ? s.slice(0, 64).replace(/_$/, "") : `r_${s}`.slice(0, 64).replace(/_$/, "");
}

/** resource.id: ^[A-Za-z0-9._:-]+$, at most 128 characters (empty → "none"). */
export function auditResourceId(raw: string | null | undefined): string {
  const s = String(raw ?? "")
    .replace(/[^A-Za-z0-9._:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 128);
  return s || "none";
}

/**
 * action: ^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$, at most 96 characters. Dots separate segments; any other separator
 * becomes "_"; a single-segment action is qualified by the resource type ("CREATE" on "cases" → "cases.create").
 */
export function auditAction(raw: string, resourceType?: string | null): string {
  let parts = String(raw ?? "")
    .split(".")
    .map(slug)
    .filter(Boolean);
  if (parts.length === 0) parts = ["action"];
  if (parts.length === 1) parts.unshift(auditResourceType(resourceType ?? "audit"));
  if (!/^[a-z]/.test(parts[0])) parts[0] = `a_${parts[0]}`;
  let out = parts.join(".");
  if (out.length > 96) {
    out = out.slice(0, 96).replace(/[._]+$/, "");
    if (!out.includes(".")) out = `${parts[0].slice(0, 40)}.${parts[parts.length - 1].slice(0, 40)}`;
  }
  return out;
}

/** Status code → outcome: 2xx/3xx success; 401, 403, 429 denied; anything else error. */
export function auditOutcomeOfStatus(statusCode: number | null | undefined): AuditEventOutcome {
  const s = Number(statusCode ?? 0);
  if (s >= 200 && s < 400) return "success";
  if (s === 401 || s === 403 || s === 429) return "denied";
  return "error";
}

/** The request id when it fits the envelope's correlation_id pattern, else a fresh 32-hex trace-style id. */
export function auditCorrelationId(requestId?: string | null): string {
  return requestId && CORRELATION_RE.test(requestId) ? requestId : randomBytes(16).toString("hex");
}

/** A request principal (api-core AuthPayload or a similar session shape) as actor / scope / tenant. */
export interface AuditPrincipalLike {
  userId?: string | null;
  username?: string | null;
  scopePaths?: readonly string[] | null;
  platformScope?: { tenant?: string | null; nodes?: readonly string[] | null } | null;
  tenant?: string | null;
}

/** actorSub / scopeNodes / tenant of a request principal (undefined → the service acts with its default scope). */
export function auditPrincipal(p: AuditPrincipalLike | null | undefined): Pick<AuditEventInput, "actorSub" | "scopeNodes" | "tenant"> {
  if (!p) return { actorSub: null, scopeNodes: null, tenant: null };
  const id = p.userId && p.userId !== ZERO_UUID ? p.userId : null;
  return {
    actorSub: id ?? p.username ?? null,
    scopeNodes: (p.platformScope?.nodes && p.platformScope.nodes.length ? p.platformScope.nodes : p.scopePaths) ?? null,
    tenant: p.platformScope?.tenant ?? p.tenant ?? null,
  };
}

function scopeOf(source: AuditEventSource, input: AuditEventInput): { tenant: string; nodes: string[] } {
  const nodes = [...new Set((input.scopeNodes ?? []).map(String).filter((n) => n.length <= 64 && NODE_RE.test(n)))];
  const tenant = [input.tenant, source.tenant, DEFAULT_AUDIT_TENANT].find((t): t is string => typeof t === "string" && TENANT_RE.test(t)) ?? DEFAULT_AUDIT_TENANT;
  return { tenant, nodes: nodes.length > 0 ? nodes : [...source.defaultNodes] };
}

function actorOf(source: AuditEventSource, input: AuditEventInput): { sub: string; kind: "user" | "service" } {
  const sub = String(input.actorSub ?? "")
    .replace(/[^A-Za-z0-9._:@-]+/g, "_")
    .slice(0, 128);
  return sub && sub !== "anonymous" && sub !== "system" ? { sub, kind: "user" } : { sub: source.producer, kind: "service" };
}

/** The audit.event.v1 platform envelope for one local audit row (validated by buildEnvelope; event_key = audit_id). */
export function buildAuditEnvelope(source: AuditEventSource, input: AuditEventInput): PlatformEventEnvelope<AuditEventData> {
  const auditId = auditEventId(source.producer, input.auditId);
  const resourceType = auditResourceType(input.resourceType);
  const data: AuditEventData = {
    audit_id: auditId,
    action: auditAction(input.action, resourceType),
    outcome: input.outcome,
    resource: { type: resourceType, id: auditResourceId(input.resourceId) },
  };
  const reason = input.reasonCode ? String(input.reasonCode).toUpperCase().replace(/[^A-Z0-9_]+/g, "_").slice(0, 64) : "";
  if (REASON_RE.test(reason)) data.reason_code = reason;
  return buildEnvelope<AuditEventData>({
    topic: AUDIT_EVENT_TOPIC,
    producer: source.producer,
    eventKey: auditId,
    data,
    actor: actorOf(source, input),
    scope: scopeOf(source, input),
    correlationId: auditCorrelationId(input.correlationId),
    ...(input.occurredAt !== undefined ? { occurredAt: input.occurredAt } : {}),
  });
}

/** A pool (connect) or a client (release) the audit row and its event share. */
// connect / release are loose so both a pg Pool (connect(): Promise<PoolClient>) and a pg PoolClient (whose own
// connect() resolves void) are accepted; a value with release() is always treated as a client.
export type AuditDb = Queryable & { connect?: (...args: any[]) => Promise<any>; release?: (...args: any[]) => void };

/**
 * Runs `fn` so that everything it writes commits or rolls back together:
 *  - a pool → its own client, BEGIN … COMMIT (ROLLBACK on a throw);
 *  - a client inside the caller's transaction → a SAVEPOINT (the caller's COMMIT / ROLLBACK decides);
 *  - a client outside any transaction → BEGIN … COMMIT on that client.
 * A throw from `fn` propagates after the rollback.
 */
export async function inAuditTransaction<T>(db: AuditDb, fn: (client: Queryable) => Promise<T>): Promise<T> {
  if (typeof db.release !== "function" && typeof db.connect === "function") {
    const client = (await db.connect()) as Queryable & { release(err?: unknown): void };
    try {
      await client.query("BEGIN");
      const r = await fn(client);
      await client.query("COMMIT");
      return r;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  let savepoint = true;
  try {
    await db.query("SAVEPOINT puda_audit_event");
  } catch (e) {
    // 25P01 no_active_sql_transaction: a bare client — make it a transaction of its own
    if ((e as { code?: string })?.code !== "25P01") throw e;
    savepoint = false;
  }
  if (!savepoint) {
    await db.query("BEGIN");
    try {
      const r = await fn(db);
      await db.query("COMMIT");
      return r;
    } catch (e) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw e;
    }
  }
  try {
    const r = await fn(db);
    await db.query("RELEASE SAVEPOINT puda_audit_event");
    return r;
  } catch (e) {
    await db.query("ROLLBACK TO SAVEPOINT puda_audit_event").catch(() => undefined);
    throw e;
  }
}
