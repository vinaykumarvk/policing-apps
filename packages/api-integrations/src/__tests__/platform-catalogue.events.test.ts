// ADR-006 P0-03 event catalogue: events.json schema + invariants, envelope and per-topic payload schemas (Ajv2020
// strict + ajv-formats), producer/consumer bindings to services.json ids, valid/invalid examples, and cctns.fir.v1 on
// the platform envelope since amendment 1.3.0 (the connectors' legacy schema stays for the kavach connector until P4).
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import eventsJson from "../platform-catalogue/events.json";
import eventsSchema from "../platform-catalogue/schemas/events.schema.json";
import envelopeSchema from "../platform-catalogue/schemas/platform.event-envelope.v1.json";
import firSchemaFromConnectors from "../connectors/schemas/cctns.fir.v1.json";
import { buildFirEvent, FIR_DLQ_TOPIC, FIR_TOPIC, validateFirEvent } from "../connectors/cctns-event";
import type { CctnsChange } from "../connectors/cctns-connector";
import {
  eventCatalogueInvariantViolations,
  getEventTopic,
  loadEventCatalogue,
  loadServiceCatalogue,
  PLATFORM_SERVICE_IDS,
  PLATFORM_TOPICS,
  TOPIC_NAME_PATTERN,
  validateEventCatalogue,
  validatePlatformEvent,
  type EventCatalogue,
  type PlatformEventEnvelope,
  type PlatformTopic,
} from "../platform-catalogue";
import * as pkg from "../index";

const CAT_DIR = path.resolve(__dirname, "../platform-catalogue");
const readJson = (p: string): unknown => JSON.parse(readFileSync(p, "utf8"));
const clone = (): EventCatalogue => structuredClone(eventsJson) as EventCatalogue;
const newAjv = () => {
  const a = new Ajv2020({ strict: true, allErrors: true });
  addFormats(a);
  return a;
};
const platformTopics = () => loadEventCatalogue().topics.filter((t) => t.envelope === "platform");
const example = (topic: string, kind: "valid" | "invalid") =>
  readJson(path.join(CAT_DIR, "examples", `${topic}.${kind}.json`)) as PlatformEventEnvelope;

describe("platform-catalogue events.json", () => {
  it("events.schema.json compiles under Ajv2020 strict and events.json validates; loader invariants hold", () => {
    const v = newAjv().compile(eventsSchema);
    expect(v(eventsJson), JSON.stringify(v.errors)).toBe(true);
    const cat = loadEventCatalogue();
    expect(eventCatalogueInvariantViolations(cat)).toEqual([]);
    expect(cat.envelope_ref).toBe("schemas/platform.event-envelope.v1.json");
  });

  it("has exactly the 10 catalogue topics (9 ADR-006 D5 + entity.observed.v1, amendment 1.4.0), unique, named per the regex, each with <topic>.dlq", () => {
    const names = loadEventCatalogue().topics.map((t) => t.topic);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual([...PLATFORM_TOPICS].sort());
    for (const t of loadEventCatalogue().topics) {
      expect(t.topic).toMatch(TOPIC_NAME_PATTERN);
      expect(t.topic).toMatch(/^[a-z]+(\.[a-z_]+)+\.v[0-9]+$/);
      expect(t.dlq).toBe(`${t.topic}.dlq`);
      expect(t.key.length).toBeGreaterThan(0);
    }
  });

  it("every producer and consumer is a services.json id; bindings follow the ADR D5 table", () => {
    const sids = new Set(loadServiceCatalogue().services.map((s) => s.id));
    for (const t of loadEventCatalogue().topics) {
      expect(t.producers.length, t.topic).toBeGreaterThan(0);
      expect(t.consumers.length, t.topic).toBeGreaterThan(0);
      for (const s of [...t.producers, ...t.consumers]) expect(sids.has(s), `${t.topic} ${s}`).toBe(true);
      expect(t.producers).toEqual([...t.producers].sort());
      expect(t.consumers).toEqual([...t.consumers].sort());
    }
    expect(getEventTopic("cctns.fir.v1")).toMatchObject({ producers: ["case-fir"] });
    expect(getEventTopic("cctns.fir.v1").consumers).toEqual(expect.arrayContaining(["kavach", "dopams", "entity-registry", "search", "read-models"]));
    for (const t of ["entity.resolved.v1", "entity.linked.v1"] as const) {
      expect(getEventTopic(t).producers).toEqual(["entity-registry"]);
      expect(getEventTopic(t).consumers).toEqual(
        expect.arrayContaining(["dopams", "social-media", "forensic", "kavach", "iqw", "knowledge", "search", "read-models"]),
      );
    }
    for (const t of ["evidence.registered.v1", "evidence.custody.v1"] as const) {
      expect(getEventTopic(t).producers).toEqual(["evidence"]);
      expect(getEventTopic(t).consumers).toEqual(["audit-ledger", "dopams", "forensic"]);
    }
    // amendment 1.4.0 (ADR-006 Phase 5): fingerprint-only observations from the three exit domains
    expect(getEventTopic("entity.observed.v1")).toMatchObject({
      producers: ["case-fir", "dopams", "social-media"], consumers: ["entity-registry", "read-models"], key: "data.source_key",
    });
    expect(getEventTopic("forensic.finding.v1")).toMatchObject({ producers: ["forensic"], consumers: ["dopams", "entity-registry", "read-models", "search"] });
    expect(getEventTopic("social.post.flagged.v1")).toMatchObject({ producers: ["social-media"], consumers: ["dopams", "entity-registry", "kavach"] });
    const domains = loadServiceCatalogue().services.filter((s) => s.tier === "domain").map((s) => s.id).sort();
    expect(getEventTopic("alert.raised.v1").producers).toEqual(domains);
    expect(getEventTopic("alert.raised.v1").consumers).toEqual(["notifications", "read-models"]);
    expect(getEventTopic("audit.event.v1").producers).toEqual(PLATFORM_SERVICE_IDS.filter((i) => i !== "audit-ledger").sort());
    expect(getEventTopic("audit.event.v1").consumers).toEqual(["audit-ledger"]);
  });

  it("envelope and every topic payload schema compile under Ajv2020 strict + ajv-formats", () => {
    expect(() => newAjv().compile(envelopeSchema)).not.toThrow();
    const env = envelopeSchema as { required: string[] };
    expect([...env.required].sort()).toEqual(
      ["event_id", "event_key", "schema", "occurred_at", "producer", "correlation_id", "actor", "scope", "data"].sort(),
    );
    for (const t of platformTopics()) {
      const s = readJson(path.join(CAT_DIR, t.schema_ref)) as { title: string };
      expect(s.title).toBe(t.topic);
      expect(() => newAjv().compile(s), t.topic).not.toThrow();
      expect(t.schema_ref).toBe(`schemas/topics/${t.topic}.json`);
      expect(t.key).toMatch(/^data\./);
    }
    // envelope producer enum is exactly the service catalogue ids
    const producerEnum = (envelopeSchema as { $defs: { serviceId: { enum: string[] } } }).$defs.serviceId.enum;
    expect([...producerEnum].sort()).toEqual([...PLATFORM_SERVICE_IDS].sort());
  });

  it("each valid example passes envelope + payload; each invalid example is rejected", () => {
    const env = newAjv().compile(envelopeSchema);
    for (const t of platformTopics()) {
      const payload = newAjv().compile(readJson(path.join(CAT_DIR, t.schema_ref)) as object);
      const good = example(t.topic, "valid");
      expect(env(good), `${t.topic} envelope ${JSON.stringify(env.errors)}`).toBe(true);
      expect(payload(good.data), `${t.topic} payload ${JSON.stringify(payload.errors)}`).toBe(true);
      expect(good.schema).toBe(t.topic);
      expect(t.producers).toContain(good.producer);
      expect(validatePlatformEvent(t.topic, good)).toEqual({ ok: true });

      const bad = example(t.topic, "invalid");
      expect(env(bad) && payload(bad.data), `${t.topic} invalid example accepted`).toBe(false);
      expect(validatePlatformEvent(t.topic, bad).ok).toBe(false);
    }
  });

  it("D6: the envelope rejects events missing correlation id, actor, scope, event_key or producer", () => {
    for (const t of platformTopics()) {
      for (const k of ["correlation_id", "scope", "actor", "event_key", "producer", "event_id", "occurred_at", "schema", "data"] as const) {
        const m = structuredClone(example(t.topic, "valid")) as unknown as Record<string, unknown>;
        delete m[k];
        expect(validatePlatformEvent(t.topic, m).ok, `${t.topic} without ${k}`).toBe(false);
      }
    }
    const good = example("audit.event.v1", "valid");
    expect(validatePlatformEvent("audit.event.v1", { ...good, scope: { tenant: "ap-police", nodes: [] } }).ok).toBe(false);
    expect(validatePlatformEvent("audit.event.v1", { ...good, actor: { sub: "x", kind: "robot" } }).ok).toBe(false);
    expect(validatePlatformEvent("audit.event.v1", { ...good, actor: { sub: "not-a-service", kind: "service" } }).ok).toBe(false);
  });

  it("validatePlatformEvent enforces schema === topic and producer bound to the topic", () => {
    const good = example("forensic.finding.v1", "valid");
    const wrongTopic = validatePlatformEvent("alert.raised.v1", good);
    expect(wrongTopic.ok).toBe(false);
    if (!wrongTopic.ok) expect(wrongTopic.errors).toMatch(/does not match topic/);
    const wrongProducer = validatePlatformEvent("forensic.finding.v1", { ...good, producer: "kavach" });
    expect(wrongProducer.ok).toBe(false);
    if (!wrongProducer.ok) expect(wrongProducer.errors).toMatch(/not a producer/);
  });

  it("cctns.fir.v1 is on the platform envelope (amendment 1.3.0): own payload schema, keyed by data.fir_id, no migrate_in_phase", () => {
    const fir = getEventTopic("cctns.fir.v1");
    expect(fir).toMatchObject({ envelope: "platform", schema_ref: "schemas/topics/cctns.fir.v1.json", key: "data.fir_id", dlq: FIR_DLQ_TOPIC });
    expect(fir.topic).toBe(FIR_TOPIC);
    expect(fir.producers).toEqual(["case-fir"]);
    for (const t of loadEventCatalogue().topics) expect(t.migrate_in_phase).toBeUndefined();
    // the connectors' legacy schema is not the catalogue payload schema (no whole-event copy)
    expect(readJson(path.join(CAT_DIR, fir.schema_ref))).not.toEqual(firSchemaFromConnectors);
  });

  it("existing cctns fixtures map onto the platform payload: legacy event fields -> envelope + data, both validate", () => {
    const fixtures = path.resolve(__dirname, "fixtures/cctns");
    let n = 0;
    for (const f of ["changes-page-1.json", "changes-page-2.json"]) {
      const page = readJson(path.join(fixtures, f)) as { items: CctnsChange[] };
      for (const c of page.items) {
        const e = buildFirEvent(c, "simulator", new Date("2026-11-30T10:15:04Z"));
        expect(validateFirEvent(e).ok).toBe(true); // the kavach connector's own event is unchanged
        const { fir_id, record_version, change_seq, change_type, fir_reg_num, ps_cd, changed_at, source } = e as unknown as Record<string, unknown>;
        const enveloped = {
          event_id: (e as unknown as { event_id: string }).event_id,
          event_key: (e as unknown as { event_key: string }).event_key,
          schema: "cctns.fir.v1",
          occurred_at: changed_at,
          producer: "case-fir",
          correlation_id: "4bf92f3577b34da6a3ce929d0e0e4736",
          actor: { sub: "case-fir", kind: "service" },
          scope: { tenant: "ap-police", nodes: [`ps:${String(ps_cd)}`] },
          data_classification: "synthetic",
          data: { fir_id, record_version, change_seq, change_type, fir_reg_num, ps_cd, changed_at, source },
        };
        expect(validatePlatformEvent("cctns.fir.v1", enveloped)).toEqual({ ok: true });
        n++;
      }
    }
    expect(n).toBeGreaterThan(0);
    expect(validatePlatformEvent("cctns.fir.v1", { schema: "cctns.fir.v1" }).ok).toBe(false);
  });

  it("rejects catalogues that break the schema or the invariants", () => {
    const badDlq = clone();
    badDlq.topics[1].dlq = "entity.resolved.v1.dead";
    expect(validateEventCatalogue(badDlq).ok).toBe(false);

    const unknownService = clone();
    (unknownService.topics[1].consumers as string[]).push("zzz-unknown");
    expect(validateEventCatalogue(unknownService).ok).toBe(false);

    const legacyWithoutPhase = clone();
    legacyWithoutPhase.topics[0].envelope = "legacy";
    legacyWithoutPhase.topics[0].schema_ref = "../connectors/schemas/cctns.fir.v1.json";
    expect(validateEventCatalogue(legacyWithoutPhase).ok).toBe(false);

    const platformWithPhase = clone();
    platformWithPhase.topics[1].migrate_in_phase = 2;
    expect(validateEventCatalogue(platformWithPhase).ok).toBe(false);

    const badName = clone();
    (badName.topics[1] as { topic: string }).topic = "Entity.Resolved";
    expect(validateEventCatalogue(badName).ok).toBe(false);

    const missingTopic = clone();
    missingTopic.topics = missingTopic.topics.filter((t) => t.topic !== "audit.event.v1");
    expect(validateEventCatalogue(missingTopic).ok).toBe(false);
    expect(eventCatalogueInvariantViolations(missingTopic)).toContain("missing ADR-006 topic audit.event.v1");

    const copiedLegacy = clone();
    copiedLegacy.topics[0].envelope = "legacy";
    copiedLegacy.topics[0].migrate_in_phase = 4;
    copiedLegacy.topics[0].schema_ref = "schemas/topics/cctns.fir.v1.json";
    expect(validateEventCatalogue(copiedLegacy).ok).toBe(false);

    const badRetention = clone();
    badRetention.retention_classes = badRetention.retention_classes.filter((c) => c.id !== "audit");
    expect(validateEventCatalogue(badRetention).ok).toBe(false);
  });

  it("is exported from the package entry without replacing existing exports; deterministic data", () => {
    expect(pkg.loadEventCatalogue).toBe(loadEventCatalogue);
    expect(pkg.validatePlatformEvent).toBe(validatePlatformEvent);
    expect(pkg.loadServiceCatalogue).toBe(loadServiceCatalogue);
    expect(pkg.FIR_TOPIC).toBe("cctns.fir.v1");
    const files = [
      "events.json",
      ...readdirSync(path.join(CAT_DIR, "schemas/topics")).map((f) => `schemas/topics/${f}`),
      ...readdirSync(path.join(CAT_DIR, "examples")).map((f) => `examples/${f}`),
    ];
    for (const f of files) expect(readFileSync(path.join(CAT_DIR, f), "utf8"), f).not.toMatch(/\/Users\/|\/home\/|[A-Z]:\\\\/);
    expect(readFileSync(path.join(CAT_DIR, "events.json"), "utf8")).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    const topics: PlatformTopic[] = [...PLATFORM_TOPICS];
    expect(readdirSync(path.join(CAT_DIR, "examples")).sort()).toEqual(
      topics.flatMap((t) => [`${t}.invalid.json`, `${t}.valid.json`]).sort(),
    );
  });
});
