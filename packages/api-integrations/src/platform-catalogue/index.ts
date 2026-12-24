// ADR-006 D4 service catalogue (phase P0-02) and D5 event catalogue (phase P0-03): typed loaders, schema validation
// and catalogue invariants. Data: ./services.json, ./events.json; schemas: ./schemas/ (Ajv 2020-12, strict).
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { validateFirEvent } from "../connectors/cctns-event";
import servicesJson from "./services.json";
import servicesSchema from "./schemas/services.schema.json";
import eventsJson from "./events.json";
import eventsSchema from "./schemas/events.schema.json";
import envelopeSchema from "./schemas/platform.event-envelope.v1.json";
import entityObservedSchema from "./schemas/topics/entity.observed.v1.json";
import entityResolvedSchema from "./schemas/topics/entity.resolved.v1.json";
import entityLinkedSchema from "./schemas/topics/entity.linked.v1.json";
import evidenceRegisteredSchema from "./schemas/topics/evidence.registered.v1.json";
import evidenceCustodySchema from "./schemas/topics/evidence.custody.v1.json";
import forensicFindingSchema from "./schemas/topics/forensic.finding.v1.json";
import socialPostFlaggedSchema from "./schemas/topics/social.post.flagged.v1.json";
import alertRaisedSchema from "./schemas/topics/alert.raised.v1.json";
import auditEventSchema from "./schemas/topics/audit.event.v1.json";
import cctnsFirSchema from "./schemas/topics/cctns.fir.v1.json";

export type PlatformServiceTier = "platform" | "core" | "domain" | "read";
export type PlatformServiceLanguage = "ts" | "python";
export type PlatformServiceOriginKind = "repo-path" | "external-repo" | "new";

export const PLATFORM_SERVICE_IDS = [
  "identity-postings",
  "audit-ledger",
  "ai-gateway",
  "notifications",
  "documents-ocr",
  "case-fir",
  "entity-registry",
  "evidence",
  "search",
  "dopams",
  "social-media",
  "forensic",
  "kavach",
  "iqw",
  "knowledge",
  "raise112",
  "read-models",
] as const;
export type PlatformServiceId = (typeof PLATFORM_SERVICE_IDS)[number];

/** ADR-006 D4 rule of thumb: about 8 to 12 deployable units. */
export const DEPLOYABLE_UNIT_RANGE = { min: 8, max: 12 } as const;

export interface PlatformServiceOrigin {
  kind: PlatformServiceOriginKind;
  /** Primary origin: repo-relative path (repo-path) or repository name (external-repo). */
  ref?: string;
  /** Further repo-relative paths folded into the service (for external-repo: in-repo adapters). */
  refs?: string[];
  /** Kind new: where the capability is carved out from today. */
  from?: string;
}

export interface PlatformService {
  id: PlatformServiceId;
  name: string;
  tier: PlatformServiceTier;
  owns: string[];
  origin: PlatformServiceOrigin;
  language: PlatformServiceLanguage;
  deployable_unit: string;
  introduced_in_phase: number;
  notes?: string;
}

export interface DeployableUnit {
  id: string;
  rationale: string;
}

export interface CatalogueExclusion {
  path: string;
  category: "frontend" | "non-platform-backend" | "test-double";
  reason: string;
}

export interface ServiceCatalogue {
  catalogue: "adr006.services";
  notes: string[];
  deployable_units: DeployableUnit[];
  services: PlatformService[];
  excluded: CatalogueExclusion[];
}

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);
const validateSchema = ajv.compile<ServiceCatalogue>(servicesSchema);

/** All origin paths of a service: ref plus refs. */
export function serviceOriginRefs(s: Pick<PlatformService, "origin">): string[] {
  return [...(s.origin.ref !== undefined ? [s.origin.ref] : []), ...(s.origin.refs ?? [])];
}

/** Catalogue invariants the JSON Schema cannot express. Returns human-readable violations (empty = ok). */
export function catalogueInvariantViolations(doc: ServiceCatalogue): string[] {
  const errors: string[] = [];
  const ids = doc.services.map((s) => s.id);
  if (new Set(ids).size !== ids.length) errors.push("service ids are not unique");
  for (const id of PLATFORM_SERVICE_IDS) if (!ids.includes(id)) errors.push(`missing ADR-006 service ${id}`);
  for (const id of ids) if (!(PLATFORM_SERVICE_IDS as readonly string[]).includes(id)) errors.push(`unknown service ${id}`);

  const owner = new Map<string, string>();
  for (const s of doc.services) {
    for (const e of s.owns) {
      const prev = owner.get(e);
      if (prev !== undefined) errors.push(`entity ${e} owned by ${prev} and ${s.id}`);
      else owner.set(e, s.id);
    }
  }

  const declared = new Set(doc.deployable_units.map((u) => u.id));
  if (declared.size !== doc.deployable_units.length) errors.push("deployable unit ids are not unique");
  const used = new Set(doc.services.map((s) => s.deployable_unit));
  for (const u of used) if (!declared.has(u)) errors.push(`deployable unit ${u} used but not declared`);
  for (const u of declared) if (!used.has(u)) errors.push(`deployable unit ${u} declared but unused`);
  if (used.size < DEPLOYABLE_UNIT_RANGE.min || used.size > DEPLOYABLE_UNIT_RANGE.max) {
    errors.push(`deployable units ${used.size} outside ${DEPLOYABLE_UNIT_RANGE.min}..${DEPLOYABLE_UNIT_RANGE.max}`);
  }

  for (const s of doc.services) {
    if (s.origin.kind === "new" && serviceOriginRefs(s).length > 0) errors.push(`${s.id}: origin kind new must not carry ref/refs`);
  }
  const excluded = doc.excluded.map((e) => e.path);
  if (new Set(excluded).size !== excluded.length) errors.push("excluded paths are not unique");
  const mapped = new Set(doc.services.flatMap(serviceOriginRefs));
  for (const p of excluded) if (mapped.has(p)) errors.push(`${p} is both mapped and excluded`);
  return errors;
}

export function validateServiceCatalogue(v: unknown): { ok: true; catalogue: ServiceCatalogue } | { ok: false; errors: string } {
  if (!validateSchema(v)) return { ok: false, errors: ajv.errorsText(validateSchema.errors, { separator: "; " }) };
  const violations = catalogueInvariantViolations(v);
  if (violations.length > 0) return { ok: false, errors: violations.join("; ") };
  return { ok: true, catalogue: v };
}

let cached: ServiceCatalogue | undefined;

/** The checked-in ADR-006 service catalogue, validated on first load. Throws if the data is invalid. */
export function loadServiceCatalogue(): ServiceCatalogue {
  if (cached) return cached;
  const r = validateServiceCatalogue(servicesJson);
  if (!r.ok) throw new Error(`platform-catalogue/services.json invalid: ${r.errors}`);
  cached = r.catalogue;
  return cached;
}

export function getPlatformService(id: PlatformServiceId): PlatformService {
  const s = loadServiceCatalogue().services.find((x) => x.id === id);
  if (!s) throw new Error(`unknown platform service ${id}`);
  return s;
}

/** Entity -> owning service id (D6 single-owner invariant). */
export function entityOwners(): Record<string, PlatformServiceId> {
  const out: Record<string, PlatformServiceId> = {};
  for (const s of loadServiceCatalogue().services) for (const e of s.owns) out[e] = s.id;
  return out;
}

export { servicesSchema as SERVICES_SCHEMA };

// ---------------------------------------------------------------------------------------------------------------------
// ADR-006 D5 event catalogue (phase P0-03): events.json + platform envelope + one payload schema per platform topic.
// Legacy-envelope topics reference connectors/schemas/cctns.fir.v1.json and are validated by validateFirEvent (cctns.fir.v1 moved onto the platform envelope in amendment 1.3.0; the legacy path stays for the kavach connector until it is retired).

export const PLATFORM_TOPICS = [
  "cctns.fir.v1",
  "entity.observed.v1",
  "entity.resolved.v1",
  "entity.linked.v1",
  "evidence.registered.v1",
  "evidence.custody.v1",
  "forensic.finding.v1",
  "social.post.flagged.v1",
  "alert.raised.v1",
  "audit.event.v1",
] as const;
export type PlatformTopic = (typeof PLATFORM_TOPICS)[number];
export const TOPIC_NAME_PATTERN = /^[a-z]+(\.[a-z_]+)+\.v[0-9]+$/;
export const LEGACY_FIR_SCHEMA_REF = "../connectors/schemas/cctns.fir.v1.json";

export type EventEnvelopeKind = "platform" | "legacy";
export type RetentionClassId = "audit" | "replay" | "standard";

export interface RetentionClass {
  id: RetentionClassId;
  kafka_retention_days: number;
  rationale: string;
}

export interface EventTopic {
  topic: PlatformTopic;
  description: string;
  producers: PlatformServiceId[];
  consumers: PlatformServiceId[];
  /** Relative to platform-catalogue/. */
  schema_ref: string;
  envelope: EventEnvelopeKind;
  migrate_in_phase?: number;
  /** Dotted path of the Kafka message key field. */
  key: string;
  retention: RetentionClassId;
  dlq: string;
}

export interface EventCatalogue {
  catalogue: "adr006.events";
  envelope_ref: string;
  notes: string[];
  retention_classes: RetentionClass[];
  topics: EventTopic[];
}

export interface PlatformEventEnvelope<D = Record<string, unknown>> {
  event_id: string;
  event_key: string;
  schema: string;
  occurred_at: string;
  producer: PlatformServiceId;
  correlation_id: string;
  causation_id?: string;
  actor: { sub: string; kind: "user" | "service" };
  scope: { tenant: string; nodes: string[] };
  data_classification?: "synthetic" | "restricted";
  data: D;
}

const ENVELOPE_REF = "schemas/platform.event-envelope.v1.json";

/** Payload schemas of the platform-envelope topics, keyed by their schema_ref. */
const TOPIC_SCHEMAS: Record<string, object> = {
  "schemas/topics/entity.observed.v1.json": entityObservedSchema,
  "schemas/topics/entity.resolved.v1.json": entityResolvedSchema,
  "schemas/topics/entity.linked.v1.json": entityLinkedSchema,
  "schemas/topics/evidence.registered.v1.json": evidenceRegisteredSchema,
  "schemas/topics/evidence.custody.v1.json": evidenceCustodySchema,
  "schemas/topics/forensic.finding.v1.json": forensicFindingSchema,
  "schemas/topics/social.post.flagged.v1.json": socialPostFlaggedSchema,
  "schemas/topics/alert.raised.v1.json": alertRaisedSchema,
  "schemas/topics/audit.event.v1.json": auditEventSchema,
  "schemas/topics/cctns.fir.v1.json": cctnsFirSchema,
};

const eventsAjv = new Ajv2020({ strict: true, allErrors: true });
addFormats(eventsAjv);
const validateEventsSchema = eventsAjv.compile<EventCatalogue>(eventsSchema);
const validateEnvelope = eventsAjv.compile<PlatformEventEnvelope>(envelopeSchema);
const payloadValidators: Record<string, ValidateFunction> = Object.fromEntries(
  Object.entries(TOPIC_SCHEMAS).map(([ref, s]) => [ref, eventsAjv.compile(s)]),
);

/** Event-catalogue invariants the JSON Schema cannot express. Returns violations (empty = ok). */
export function eventCatalogueInvariantViolations(doc: EventCatalogue): string[] {
  const errors: string[] = [];
  if (doc.envelope_ref !== ENVELOPE_REF) errors.push(`envelope_ref must be ${ENVELOPE_REF}`);
  const names = doc.topics.map((t) => t.topic);
  if (new Set(names).size !== names.length) errors.push("topic names are not unique");
  for (const t of PLATFORM_TOPICS) if (!names.includes(t)) errors.push(`missing ADR-006 topic ${t}`);
  for (const n of names) if (!(PLATFORM_TOPICS as readonly string[]).includes(n)) errors.push(`unknown topic ${n}`);
  const retention = new Set(doc.retention_classes.map((r) => r.id));
  if (retention.size !== doc.retention_classes.length) errors.push("retention class ids are not unique");
  const sorted = (a: string[]) => a.every((x, i) => i === 0 || a[i - 1] < x);
  for (const t of doc.topics) {
    if (!TOPIC_NAME_PATTERN.test(t.topic)) errors.push(`${t.topic}: name does not match ${TOPIC_NAME_PATTERN}`);
    if (t.dlq !== `${t.topic}.dlq`) errors.push(`${t.topic}: dlq must be ${t.topic}.dlq`);
    if (!retention.has(t.retention)) errors.push(`${t.topic}: retention ${t.retention} not declared`);
    if (!sorted(t.producers) || !sorted(t.consumers)) errors.push(`${t.topic}: producers/consumers must be sorted`);
    for (const s of [...t.producers, ...t.consumers]) {
      if (!(PLATFORM_SERVICE_IDS as readonly string[]).includes(s)) errors.push(`${t.topic}: ${s} is not a catalogue service`);
    }
    if (t.envelope === "legacy") {
      if (t.schema_ref !== LEGACY_FIR_SCHEMA_REF) errors.push(`${t.topic}: legacy topic must reference ${LEGACY_FIR_SCHEMA_REF}`);
    } else {
      const s = TOPIC_SCHEMAS[t.schema_ref] as { title?: string } | undefined;
      if (!s) errors.push(`${t.topic}: no payload schema registered for ${t.schema_ref}`);
      else if (s.title !== t.topic) errors.push(`${t.topic}: ${t.schema_ref} title is ${s.title}`);
      if (!t.key.startsWith("data.")) errors.push(`${t.topic}: platform key must be a data.* field`);
    }
  }
  return errors;
}

export function validateEventCatalogue(v: unknown): { ok: true; catalogue: EventCatalogue } | { ok: false; errors: string } {
  if (!validateEventsSchema(v)) return { ok: false, errors: eventsAjv.errorsText(validateEventsSchema.errors, { separator: "; " }) };
  const violations = eventCatalogueInvariantViolations(v);
  if (violations.length > 0) return { ok: false, errors: violations.join("; ") };
  return { ok: true, catalogue: v };
}

let cachedEvents: EventCatalogue | undefined;

/** The checked-in ADR-006 event catalogue, validated on first load. Throws if the data is invalid. */
export function loadEventCatalogue(): EventCatalogue {
  if (cachedEvents) return cachedEvents;
  const r = validateEventCatalogue(eventsJson);
  if (!r.ok) throw new Error(`platform-catalogue/events.json invalid: ${r.errors}`);
  cachedEvents = r.catalogue;
  return cachedEvents;
}

export function getEventTopic(topic: PlatformTopic): EventTopic {
  const t = loadEventCatalogue().topics.find((x) => x.topic === topic);
  if (!t) throw new Error(`unknown platform topic ${topic}`);
  return t;
}

/**
 * Validate one event as published on `topic`. Platform topics: envelope + payload schema, schema === topic, and the
 * producer must be bound to the topic. A legacy-envelope topic (none since amendment 1.3.0) is delegated to validateFirEvent.
 */
export function validatePlatformEvent(topic: PlatformTopic, event: unknown): { ok: true } | { ok: false; errors: string } {
  const t = getEventTopic(topic);
  if (t.envelope === "legacy") {
    const r = validateFirEvent(event);
    return r.ok ? { ok: true } : { ok: false, errors: r.errors };
  }
  if (!validateEnvelope(event)) return { ok: false, errors: `envelope: ${eventsAjv.errorsText(validateEnvelope.errors, { separator: "; " })}` };
  if (event.schema !== topic) return { ok: false, errors: `envelope: schema ${event.schema} does not match topic ${topic}` };
  if (!t.producers.includes(event.producer)) return { ok: false, errors: `envelope: ${event.producer} is not a producer of ${topic}` };
  const vp = payloadValidators[t.schema_ref];
  if (!vp(event.data)) return { ok: false, errors: `data: ${eventsAjv.errorsText(vp.errors, { separator: "; " })}` };
  return { ok: true };
}

export { eventsSchema as EVENTS_SCHEMA, envelopeSchema as PLATFORM_EVENT_ENVELOPE_SCHEMA };
