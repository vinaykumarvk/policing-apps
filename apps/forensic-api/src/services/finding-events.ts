// forensic.finding.v1 on the platform envelope (ADR-006 D-P4-3; catalogue 1.3.0 schemas/topics/forensic.finding.v1.json).
// Replaces the dopams-sync HTTP push: when a finding enters CONFIRMED or REVIEWED, one event is written to forensic's
// outbox (public.event_outbox) on the transition's own client, so the event and the state change commit together.
// event_key <finding_id>:<row_version>; ids, case references and classification only — no title, description or
// entity values (no free text, no PII). The api-core relay (services/event-relay.ts) publishes.
import { randomBytes } from "node:crypto";
import { buildEnvelope, enqueueEvent, type PlatformEventEnvelope, type Queryable } from "@puda/api-core";

/** forensic's tables (and its outbox) live in the public schema of the forensic database. */
export const FORENSIC_EVENT_SCHEMA = "public";
export const FORENSIC_SERVICE = "forensic";
export const FINDING_TOPIC = "forensic.finding.v1";
export const FINDING_TOPICS = [FINDING_TOPIC, `${FINDING_TOPIC}.dlq`];
/** Platform tenant of every forensic event (one state police tenant). */
export const TENANT = "ap-police";
/** Review states that make a finding publishable (D-P4-3). */
export const PUBLISHABLE_FINDING_STATES: readonly string[] = ["CONFIRMED", "REVIEWED"];
/** Scope node of a case whose unit is unknown or not yet mapped to the hierarchy (FR-008 D-9). */
const UNMAPPED_NODE = "ap";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const SEVERITIES = new Set(["low", "medium", "high", "critical"]);

export interface FindingEventData {
  finding_id: string;
  case_id: string;
  case_number?: string;
  dopams_case_ref: string | null;
  finding_type: string;
  severity: "low" | "medium" | "high" | "critical";
  confidence: number | null;
  state: "CONFIRMED" | "REVIEWED";
  evidence_ids?: string[];
}

interface FindingRow {
  finding_id: string;
  case_id: string;
  finding_type: string;
  severity: string | null;
  confidence: string | number | null;
  state_id: string;
  row_version: number;
  evidence_refs: unknown;
  case_number: string | null;
  dopams_case_ref: string | null;
  node_path: string | null;
}

/** Catalogue severity (lower-cased); INFO maps to low, an empty or unknown value to the column default (medium). */
export function eventSeverity(v: string | null | undefined): FindingEventData["severity"] {
  const s = String(v ?? "").trim().toLowerCase();
  if (SEVERITIES.has(s)) return s as FindingEventData["severity"];
  if (s === "info" || s === "informational") return "low";
  return "medium";
}

/** Confidence in [0, 1], else null (the column allows up to 9.9999). */
export function eventConfidence(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

/** Evidence ids referenced by the finding (uuid strings, or objects carrying evidence_id / evidenceId / id). */
export function evidenceIds(refs: unknown): string[] {
  if (!Array.isArray(refs)) return [];
  const out = new Set<string>();
  for (const r of refs) {
    const v = typeof r === "string" ? r : r && typeof r === "object" ? ((r as Record<string, unknown>).evidence_id ?? (r as Record<string, unknown>).evidenceId ?? (r as Record<string, unknown>).id) : undefined;
    if (typeof v === "string" && UUID_RE.test(v)) out.add(v.toLowerCase());
  }
  return [...out];
}

/** Correlation id: the request id when it fits the envelope pattern, else a fresh trace-style id. */
export function correlationIdFor(requestId?: string | null): string {
  return requestId && /^[A-Za-z0-9-]{16,64}$/.test(requestId) ? requestId : randomBytes(16).toString("hex");
}

function findingEnvelope(row: FindingRow, correlationId?: string | null): PlatformEventEnvelope<FindingEventData> {
  const data: FindingEventData = {
    finding_id: row.finding_id,
    case_id: row.case_id,
    ...(row.case_number ? { case_number: row.case_number.slice(0, 64) } : {}),
    dopams_case_ref: row.dopams_case_ref ? row.dopams_case_ref.slice(0, 128) : null,
    finding_type: String(row.finding_type).slice(0, 64),
    severity: eventSeverity(row.severity),
    confidence: eventConfidence(row.confidence),
    state: row.state_id as FindingEventData["state"],
  };
  const ev = evidenceIds(row.evidence_refs);
  if (ev.length > 0) data.evidence_ids = ev;
  const node = row.node_path && NODE_RE.test(row.node_path) ? row.node_path : UNMAPPED_NODE;
  return buildEnvelope<FindingEventData>({
    topic: FINDING_TOPIC,
    producer: FORENSIC_SERVICE,
    eventKey: `${row.finding_id}:${row.row_version}`,
    data,
    actor: { sub: FORENSIC_SERVICE, kind: "service" },
    scope: { tenant: TENANT, nodes: [node] },
    correlationId: correlationIdFor(correlationId),
  });
}

const FINDING_SQL = `
  SELECT f.finding_id, f.case_id, f.finding_type, f.severity, f.confidence, f.state_id, f.row_version, f.evidence_refs,
         c.case_number, c.dopams_case_ref, ou.hierarchy_path::text AS node_path
    FROM ai_finding f
    JOIN forensic_case c ON c.case_id = f.case_id
    LEFT JOIN organization_unit ou ON ou.unit_id = c.unit_id`;

export interface EnqueuedFinding {
  findingId: string;
  eventKey: string;
  /** false: (topic, event_key) was already in the outbox */
  inserted: boolean;
}

/**
 * Enqueues forensic.finding.v1 for the finding's current row version on `client` (the caller's transaction). Returns
 * null when the finding does not exist or is not in a publishable state.
 */
export async function enqueueFindingEvent(client: Queryable, findingId: string, correlationId?: string | null): Promise<EnqueuedFinding | null> {
  const r = await client.query<FindingRow>(`${FINDING_SQL} WHERE f.finding_id = $1`, [findingId]);
  const row = r.rows[0];
  if (!row || !PUBLISHABLE_FINDING_STATES.includes(row.state_id)) return null;
  const envelope = findingEnvelope(row, correlationId);
  const inserted = await enqueueEvent(client, envelope, { schema: FORENSIC_EVENT_SCHEMA });
  return { findingId: row.finding_id, eventKey: envelope.event_key, inserted };
}

/** Enqueues the current version of every publishable finding of a case (idempotent via UNIQUE (topic, event_key)). */
export async function enqueueCaseFindings(client: Queryable, caseId: string, correlationId?: string | null): Promise<EnqueuedFinding[]> {
  const r = await client.query<FindingRow>(
    `${FINDING_SQL} WHERE f.case_id = $1 AND f.state_id = ANY($2::text[]) ORDER BY f.created_at, f.finding_id`,
    [caseId, [...PUBLISHABLE_FINDING_STATES]],
  );
  const out: EnqueuedFinding[] = [];
  for (const row of r.rows) {
    const envelope = findingEnvelope(row, correlationId);
    const inserted = await enqueueEvent(client, envelope, { schema: FORENSIC_EVENT_SCHEMA });
    out.push({ findingId: row.finding_id, eventKey: envelope.event_key, inserted });
  }
  return out;
}
