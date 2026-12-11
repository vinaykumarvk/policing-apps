/**
 * ADR-006 D-P4-3 (P4-03): dopams consumes forensic.finding.v1 (consumer dopams-forensic-finding) into
 * forensic_finding_link and serves it read-only at GET /api/v1/cases/:id/forensic-findings.
 * Covers: consume, duplicate, update by row_version (an older version never overwrites), dead-letter of an invalid
 * envelope, the read route (case scope incl. denial), the Pub/Sub push route and — with KAFKA_BROKERS — the Kafka runner.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildEnvelope, kafkaTransport, memoryTransport, type PlatformEventEnvelope } from "@puda/api-core";
import { buildApp } from "../app";
import { pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { authInject, buildTestApp, getAuthToken, tokenFor } from "../test-helpers";
import {
  FINDING_CONSUMER,
  FINDING_PUSH_PATH,
  FINDING_TOPIC,
  createForensicFindingConsumer,
  rowVersionOf,
  startForensicFindingKafkaRunner,
} from "../events/forensic-finding-consumer";

let app: FastifyInstance;
let token: string;
const suffix = Date.now().toString(36);

beforeAll(async () => {
  app = await buildTestApp();
  if (DB_READY) token = await getAuthToken(app, "admin");
});

afterAll(async () => {
  await app?.close();
});

/** A dopams case (optionally on a unit with a hierarchy path); returns its id and case_number. */
async function newCase(unitPath?: string): Promise<{ caseId: string; caseNumber: string }> {
  let unitId: string | null = null;
  if (unitPath) {
    const code = `P403-${suffix}-${randomUUID().slice(0, 8)}`;
    unitId = (await query(`INSERT INTO organization_unit (name, code, hierarchy_path) VALUES ($1, $1, $2::ltree) RETURNING unit_id`, [code, unitPath])).rows[0].unit_id;
  }
  const caseNumber = `DOP-P403-${suffix}-${randomUUID().slice(0, 8)}`;
  const caseId = (await query(`INSERT INTO dopams_case (case_number, title, unit_id) VALUES ($1, 'P4-03 case', $2) RETURNING case_id`, [caseNumber, unitId])).rows[0].case_id;
  return { caseId, caseNumber };
}

function findingEvent(o: { findingId: string; rowVersion: number; ref: string | null; state?: "CONFIRMED" | "REVIEWED"; severity?: string }): PlatformEventEnvelope {
  return buildEnvelope({
    topic: FINDING_TOPIC,
    producer: "forensic",
    eventKey: `${o.findingId}:${o.rowVersion}`,
    data: {
      finding_id: o.findingId,
      case_id: randomUUID(),
      case_number: "FC-2026-0042",
      dopams_case_ref: o.ref,
      finding_type: "contact_link",
      severity: o.severity ?? "high",
      confidence: 0.77,
      state: o.state ?? "CONFIRMED",
    },
    actor: { sub: "forensic", kind: "service" },
    scope: { tenant: "ap-police", nodes: ["ap"] },
    correlationId: randomUUID(),
    dataClassification: "synthetic",
  });
}

const linkRow = async (findingId: string) =>
  (await query(`SELECT * FROM forensic_finding_link WHERE finding_id = $1`, [findingId])).rows[0];
const consumedCount = async (eventKey: string) =>
  (await query(`SELECT count(*)::int AS n FROM event_consumed WHERE consumer = $1 AND topic = $2 AND event_key = $3`, [FINDING_CONSUMER, FINDING_TOPIC, eventKey])).rows[0].n;

describe("forensic.finding.v1 consumer (dopams-forensic-finding)", () => {
  it("row_version comes from event_key <finding_id>:<row_version>", () => {
    expect(rowVersionOf("9d3c1c52-1111-4222-8333-000000000020:7")).toBe(7);
    expect(rowVersionOf("garbage")).toBe(0);
  });

  it.skipIf(!DB_READY)("consume → one forensic_finding_link row with the dopams case resolved by case reference", async () => {
    const dlq = memoryTransport();
    const consumer = createForensicFindingConsumer({ pool, dlq });
    const { caseId, caseNumber } = await newCase();
    const findingId = randomUUID();
    const ev = findingEvent({ findingId, rowVersion: 2, ref: caseNumber });
    expect(await consumer.handleMessage(Buffer.from(JSON.stringify(ev)), { topic: FINDING_TOPIC })).toBe("processed");
    const row = await linkRow(findingId);
    expect(row).toMatchObject({
      finding_id: findingId,
      forensic_case_id: ev.data.case_id,
      case_number: "FC-2026-0042",
      dopams_case_ref: caseNumber,
      dopams_case_id: caseId,
      finding_type: "contact_link",
      severity: "high",
      state: "CONFIRMED",
      row_version: 2,
      event_id: ev.event_id,
    });
    expect(Number(row.confidence)).toBe(0.77);
    expect(row.received_at).toBeInstanceOf(Date);
    expect(await consumedCount(ev.event_key)).toBe(1);
    expect(dlq.published).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("duplicate delivery (same event_key, even with a new event_id) → duplicate, row unchanged", async () => {
    const consumer = createForensicFindingConsumer({ pool, dlq: memoryTransport() });
    const findingId = randomUUID();
    const first = findingEvent({ findingId, rowVersion: 1, ref: null });
    expect(await consumer.handleMessage(first, { topic: FINDING_TOPIC })).toBe("processed");
    expect(await consumer.handleMessage(first, { topic: FINDING_TOPIC })).toBe("duplicate");
    const redelivered = findingEvent({ findingId, rowVersion: 1, ref: null, severity: "low" });
    expect(redelivered.event_id).not.toBe(first.event_id);
    expect(await consumer.handleMessage(JSON.stringify(redelivered), { topic: FINDING_TOPIC })).toBe("duplicate");
    const row = await linkRow(findingId);
    expect(row).toMatchObject({ event_id: first.event_id, severity: "high", row_version: 1, dopams_case_id: null });
    expect(await consumedCount(first.event_key)).toBe(1);
  });

  it.skipIf(!DB_READY)("a later row_version updates the row; an older one arriving late does not overwrite it", async () => {
    const consumer = createForensicFindingConsumer({ pool, dlq: memoryTransport() });
    const findingId = randomUUID();
    expect(await consumer.handleMessage(findingEvent({ findingId, rowVersion: 2, ref: null }), { topic: FINDING_TOPIC })).toBe("processed");
    const v3 = findingEvent({ findingId, rowVersion: 3, ref: null, state: "REVIEWED", severity: "critical" });
    expect(await consumer.handleMessage(v3, { topic: FINDING_TOPIC })).toBe("processed");
    expect(await linkRow(findingId)).toMatchObject({ row_version: 3, state: "REVIEWED", severity: "critical", event_id: v3.event_id });
    const late = findingEvent({ findingId, rowVersion: 1, ref: null, severity: "low" });
    expect(await consumer.handleMessage(late, { topic: FINDING_TOPIC })).toBe("processed");
    expect(await linkRow(findingId)).toMatchObject({ row_version: 3, severity: "critical", event_id: v3.event_id });
    expect((await query(`SELECT count(*)::int AS n FROM forensic_finding_link WHERE finding_id = $1`, [findingId])).rows[0].n).toBe(1);
  });

  it.skipIf(!DB_READY)("an envelope that breaks the catalogue schema (free text in data) is dead-lettered, nothing stored", async () => {
    const dlq = memoryTransport();
    const consumer = createForensicFindingConsumer({ pool, dlq });
    const findingId = randomUUID();
    const ev = findingEvent({ findingId, rowVersion: 1, ref: null }) as PlatformEventEnvelope & { data: Record<string, unknown> };
    const bad = { ...ev, data: { ...ev.data, title: "free text" } };
    expect(await consumer.handleMessage(bad, { topic: FINDING_TOPIC })).toBe("dead-lettered");
    expect(dlq.published.map((m) => m.topic)).toEqual([`${FINDING_TOPIC}.dlq`]);
    expect(await linkRow(findingId)).toBeUndefined();
  });
});

describe("GET /api/v1/cases/:id/forensic-findings (read-only, case scope)", () => {
  it("401 without a platform token", async () => {
    const res = await app.inject({ method: "GET", url: `/api/v1/cases/${randomUUID()}/forensic-findings` });
    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("lists the case's findings (also one that arrived before the case existed); other cases' findings are not listed", async () => {
    const consumer = createForensicFindingConsumer({ pool, dlq: memoryTransport() });
    const early = randomUUID();
    const earlyRef = `DOP-P403-${suffix}-early-${randomUUID().slice(0, 6)}`;
    expect(await consumer.handleMessage(findingEvent({ findingId: early, rowVersion: 1, ref: earlyRef }), { topic: FINDING_TOPIC })).toBe("processed");
    expect((await linkRow(early)).dopams_case_id).toBeNull();
    const caseId = (await query(`INSERT INTO dopams_case (case_number, title) VALUES ($1, 'P4-03 late case') RETURNING case_id`, [earlyRef])).rows[0].case_id;

    const { caseId: other, caseNumber: otherRef } = await newCase();
    const resolved = randomUUID();
    expect(await consumer.handleMessage(findingEvent({ findingId: resolved, rowVersion: 4, ref: earlyRef, state: "REVIEWED" }), { topic: FINDING_TOPIC })).toBe("processed");
    const elsewhere = randomUUID();
    expect(await consumer.handleMessage(findingEvent({ findingId: elsewhere, rowVersion: 1, ref: otherRef }), { topic: FINDING_TOPIC })).toBe("processed");

    // state-level scope (unmapped / unit-less cases are the state node `ap`, FR-008 D-9)
    const dgp = await tokenFor("admin", { tenant: "ap-police", nodes: ["ap"] });
    const res = await authInject(app, dgp, { method: "GET", url: `/api/v1/cases/${caseId}/forensic-findings` });
    expect(res.statusCode, res.body).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.total).toBe(2);
    expect(body.findings.map((f: { finding_id: string }) => f.finding_id).sort()).toEqual([early, resolved].sort());
    expect(body.findings.find((f: { finding_id: string }) => f.finding_id === resolved)).toMatchObject({ state: "REVIEWED", row_version: 4, severity: "high", confidence: 0.77 });

    const o = await authInject(app, dgp, { method: "GET", url: `/api/v1/cases/${other}/forensic-findings` });
    expect(JSON.parse(o.body).findings.map((f: { finding_id: string }) => f.finding_id)).toEqual([elsewhere]);

    // read-only: no write verb on the route
    const w = await authInject(app, dgp, { method: "POST", url: `/api/v1/cases/${caseId}/forensic-findings`, payload: {} });
    expect(w.statusCode).toBe(404);
  });

  it.skipIf(!DB_READY)("scope: a case outside the caller's hierarchy scope → 404 CASE_NOT_FOUND; inside → 200; unknown case → 404", async () => {
    const consumer = createForensicFindingConsumer({ pool, dlq: memoryTransport() });
    const { caseId, caseNumber } = await newCase("ap.rng_p403.dst_in");
    const findingId = randomUUID();
    expect(await consumer.handleMessage(findingEvent({ findingId, rowVersion: 1, ref: caseNumber }), { topic: FINDING_TOPIC })).toBe("processed");

    const outside = await tokenFor("admin", { tenant: "ap-police", nodes: ["ap.rng_p403.dst_out"] });
    const denied = await authInject(app, outside, { method: "GET", url: `/api/v1/cases/${caseId}/forensic-findings` });
    expect(denied.statusCode).toBe(404);
    expect(JSON.parse(denied.body).error).toBe("CASE_NOT_FOUND");
    expect(denied.body).not.toContain(findingId);
    // the same rule as GET /api/v1/cases/:id
    expect((await authInject(app, outside, { method: "GET", url: `/api/v1/cases/${caseId}` })).statusCode).toBe(404);

    const inside = await tokenFor("admin", { tenant: "ap-police", nodes: ["ap.rng_p403"] });
    const ok = await authInject(app, inside, { method: "GET", url: `/api/v1/cases/${caseId}/forensic-findings` });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(JSON.parse(ok.body).findings.map((f: { finding_id: string }) => f.finding_id)).toEqual([findingId]);

    const unknown = await authInject(app, token, { method: "GET", url: `/api/v1/cases/${randomUUID()}/forensic-findings` });
    expect(unknown.statusCode).toBe(404);
  });
});

describe("Pub/Sub push route (EVENT_TRANSPORT=pubsub)", () => {
  it.skipIf(!DB_READY)("401 without / with an invalid OIDC bearer; 204 and stored with a valid one; not behind the user-token hook", async () => {
    const dlq = memoryTransport();
    const pushApp = await buildApp(false, {
      env: { ...process.env, EVENT_TRANSPORT: "pubsub", INTERNAL_OIDC_AUDIENCE: "https://dopams.test/push", PUBSUB_PROJECT_ID: "p403-test" },
      verifyToken: async (t, aud) => {
        if (t !== "good-token" || aud !== "https://dopams.test/push") throw new Error("invalid");
        return { aud };
      },
      dlq,
    });
    try {
      const findingId = randomUUID();
      const ev = findingEvent({ findingId, rowVersion: 1, ref: null });
      const body = { message: { data: Buffer.from(JSON.stringify(ev)).toString("base64"), attributes: { schema: FINDING_TOPIC }, messageId: "1" }, subscription: "s" };
      expect((await pushApp.inject({ method: "POST", url: FINDING_PUSH_PATH, payload: body })).statusCode).toBe(401);
      expect((await pushApp.inject({ method: "POST", url: FINDING_PUSH_PATH, payload: body, headers: { authorization: "Bearer bad" } })).statusCode).toBe(401);
      const ok = await pushApp.inject({ method: "POST", url: FINDING_PUSH_PATH, payload: body, headers: { authorization: "Bearer good-token" } });
      expect(ok.statusCode, ok.body).toBe(204);
      expect(await linkRow(findingId)).toMatchObject({ row_version: 1, event_id: ev.event_id });
      const again = await pushApp.inject({ method: "POST", url: FINDING_PUSH_PATH, payload: body, headers: { authorization: "Bearer good-token" } });
      expect(again.statusCode).toBe(204);
      expect(await consumedCount(ev.event_key)).toBe(1);
    } finally {
      await pushApp.close();
    }
  });

  it("without EVENT_TRANSPORT=pubsub no push route is mounted (user-token hook answers)", async () => {
    const res = await app.inject({ method: "POST", url: FINDING_PUSH_PATH, payload: {} });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"] ?? "").not.toContain("invalid_token");
  });
});

describe("Kafka runner (EVENT_TRANSPORT=kafka, in-process)", () => {
  const brokers = (process.env.KAFKA_BROKERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  it.skipIf(!DB_READY || brokers.length === 0)("a forensic.finding.v1 published on the broker lands in forensic_finding_link", async () => {
    const runner = startForensicFindingKafkaRunner({ pool, env: { ...process.env, EVENT_TRANSPORT: "kafka", KAFKA_BROKERS: brokers.join(",") } });
    expect(runner).not.toBeNull();
    const producer = kafkaTransport({ brokers, clientId: `p403-test-${suffix}` });
    try {
      await producer.ensureTopics([FINDING_TOPIC, `${FINDING_TOPIC}.dlq`]);
      const { caseId, caseNumber } = await newCase();
      const findingId = randomUUID();
      const ev = findingEvent({ findingId, rowVersion: 5, ref: caseNumber });
      await producer.publish(FINDING_TOPIC, [{ key: findingId, orderingKey: findingId, value: Buffer.from(JSON.stringify(ev)), headers: { schema: FINDING_TOPIC, producer: "forensic", event_id: ev.event_id, correlation_id: ev.correlation_id } }]);
      let row: Record<string, unknown> | undefined;
      for (let i = 0; i < 120 && !row; i++) {
        row = await linkRow(findingId);
        if (!row) await new Promise((r) => setTimeout(r, 250));
      }
      expect(row).toMatchObject({ row_version: 5, dopams_case_id: caseId, event_id: ev.event_id });
    } finally {
      await producer.close();
      await runner?.stop();
    }
  }, 60_000);
});
