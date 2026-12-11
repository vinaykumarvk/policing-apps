// ADR-006 P4-04 (D-P4-4): every kavach.audit_event row is mirrored by one audit.event.v1 platform envelope in
// kavach.event_outbox, written in the same transaction (rolled back together); the api-core relay publishes it; POST
// /internal/outbox/sweep is OIDC-guarded (INTERNAL_OIDC_AUDIENCE) and not behind the user-token hook.
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEventId, memoryTransport, validatePlatformEvent } from "@puda/api-core";
import { buildKavachApp } from "../app";
import { createAuditWriter, txClient } from "../audit";
import { AUDIT_TOPIC } from "../events/audit-events";
import { startOutboxRelay, stopOutboxRelay, sweepOutbox } from "../events/outbox-relay";
import { accessCookie, testConfig, testDb, testJwks } from "./helpers";

const AUDIENCE = "https://kavach.test/internal";
let app: FastifyInstance;
let api: pg.Pool;
let owner: pg.Pool;

beforeAll(async () => {
  app = await buildKavachApp(testConfig(), {
    logger: false,
    rateLimitNamespace: randomBytes(8).toString("hex"),
    jwks: await testJwks(),
    outboxSweep: {
      audience: AUDIENCE,
      verifyToken: async (token, audience) => {
        if (token !== "good-oidc" || audience !== AUDIENCE) throw new Error("invalid");
        return {};
      },
    },
  });
  await app.ready();
  api = new pg.Pool({ connectionString: testDb().apiUrl, max: 3 });
  owner = new pg.Pool({ connectionString: testDb().migratorUrl, max: 2 });
});
afterAll(async () => {
  await stopOutboxRelay();
  await app?.close();
  await api?.end();
  await owner?.end();
});

async function eventuallyRow<T>(sql: string, params: unknown[]): Promise<T | undefined> {
  for (let i = 0; i < 100; i++) {
    const r = await owner.query(sql, params);
    if (r.rows[0]) return r.rows[0] as T;
    await new Promise((res) => setTimeout(res, 20));
  }
  return undefined;
}

const outboxOf = (auditId: string | number) =>
  owner.query("SELECT topic, event_key, ordering_key, envelope FROM kavach.event_outbox WHERE topic = $1 AND event_key = $2", [
    AUDIT_TOPIC,
    auditEventId("kavach", String(auditId)),
  ]);

describe("audit.event.v1 per kavach.audit_event row (D-P4-4)", () => {
  it("an audited request leaves its audit row and one audit.event.v1 outbox row (user actor, scope, request id)", async () => {
    const requestId = randomUUID();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/alerts/${randomUUID()}/close`,
      headers: { cookie: await accessCookie({ user_id: "p404_auditor", roles: ["SP"], scopePaths: ["ap.rng_guntur"] }), "x-request-id": requestId },
      payload: {},
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(200);
    const row = await eventuallyRow<{ audit_id: string; outcome: string; actor_user_id: string }>(
      "SELECT audit_id::text, outcome, actor_user_id FROM kavach.audit_event WHERE request_id = $1 AND action = 'alert.close'",
      [requestId],
    );
    expect(row).toBeDefined();
    expect(row!.actor_user_id).toBe("p404_auditor");
    const ob = await outboxOf(row!.audit_id);
    expect(ob.rows).toHaveLength(1);
    const env = ob.rows[0].envelope;
    expect(validatePlatformEvent(AUDIT_TOPIC, env)).toBeTruthy();
    expect(env).toMatchObject({
      schema: "audit.event.v1",
      producer: "kavach",
      event_key: auditEventId("kavach", row!.audit_id),
      correlation_id: requestId,
      actor: { sub: "p404_auditor", kind: "user" },
      scope: { tenant: "ap-police", nodes: ["ap.rng_guntur"] },
      data: {
        audit_id: auditEventId("kavach", row!.audit_id),
        action: "alert.close",
        outcome: { ALLOWED: "success", DENIED: "denied", ERROR: "error" }[row!.outcome],
        resource: { type: "endpoint" },
      },
    });
    expect(Object.keys(env.data).sort()).toEqual(["action", "audit_id", "outcome", "resource"]); // no detail, no PII
    expect(ob.rows[0].ordering_key).toBe(env.data.audit_id);
  });

  it("an unauthenticated audited request is a denial by the service actor with the service default scope", async () => {
    const requestId = randomUUID();
    await app.inject({ method: "POST", url: `/api/v1/alerts/${randomUUID()}/close`, headers: { "x-request-id": requestId }, payload: {} });
    const row = await eventuallyRow<{ audit_id: string }>("SELECT audit_id::text FROM kavach.audit_event WHERE request_id = $1", [requestId]);
    expect(row).toBeDefined();
    const env = (await outboxOf(row!.audit_id)).rows[0]?.envelope;
    expect(env).toMatchObject({ actor: { sub: "kavach", kind: "service" }, scope: { nodes: ["ap"] }, data: { outcome: "denied" } });
  });

  it("the writer inside a rolled-back transaction leaves neither the audit row nor the outbox row", async () => {
    const requestId = `rollback-${randomUUID()}`;
    const c = await api.connect();
    try {
      await c.query("BEGIN");
      await createAuditWriter(txClient(c))({ actorUserId: "system:test", action: "evaluation.abort", resource: `evaluation_run:${randomUUID()}`, scopePaths: [], outcome: "ALLOWED", requestId });
      const inside = await c.query("SELECT audit_id::text FROM kavach.audit_event WHERE request_id = $1", [requestId]);
      expect(inside.rows).toHaveLength(1);
      const ob = await c.query("SELECT 1 FROM kavach.event_outbox WHERE topic = $1 AND event_key = $2", [AUDIT_TOPIC, auditEventId("kavach", inside.rows[0].audit_id)]);
      expect(ob.rows).toHaveLength(1); // same transaction
      await c.query("ROLLBACK");
      const after = await owner.query("SELECT 1 FROM kavach.audit_event WHERE request_id = $1", [requestId]);
      expect(after.rows).toHaveLength(0);
      expect((await outboxOf(inside.rows[0].audit_id)).rows).toHaveLength(0);
    } finally {
      c.release();
    }
  });

  it("the writer on a pool commits both rows together", async () => {
    const requestId = `pool-${randomUUID()}`;
    await createAuditWriter(api)({ actorUserId: "system:test", action: "evaluation.abort", resource: `evaluation_run:${randomUUID()}`, scopePaths: ["ap.rng_guntur"], outcome: "ERROR", requestId });
    const row = await eventuallyRow<{ audit_id: string }>("SELECT audit_id::text FROM kavach.audit_event WHERE request_id = $1", [requestId]);
    const env = (await outboxOf(row!.audit_id)).rows[0]?.envelope;
    expect(env).toMatchObject({ actor: { kind: "service", sub: "kavach" }, data: { action: "evaluation.abort", outcome: "error", resource: { type: "evaluation_run" } } });
  });

  it("in any one snapshot every committed kavach.audit_event row has exactly its audit.event.v1 (all write paths)", async () => {
    // one statement = one snapshot: rows committed by any path (hook, jobs incl. alert auto-close, sign-off) so far
    const r = await owner.query(
      `SELECT (SELECT coalesce(array_agg(audit_id::text), '{}') FROM kavach.audit_event) AS audits,
              (SELECT coalesce(array_agg(event_key), '{}') FROM kavach.event_outbox WHERE topic = $1) AS keys`,
      [AUDIT_TOPIC],
    );
    const keys = new Set<string>(r.rows[0].keys);
    const audits: string[] = r.rows[0].audits;
    expect(audits.length).toBeGreaterThan(0);
    expect(audits.filter((id) => !keys.has(auditEventId("kavach", id)))).toEqual([]);
    expect(keys.size).toBe(audits.length);
  });
});

describe("relay and POST /internal/outbox/sweep (D-P4-4)", () => {
  it("401 without or with a bad OIDC bearer (not a user-token 401); 503 while the relay is disabled", async () => {
    const none = await app.inject({ method: "POST", url: "/internal/outbox/sweep" });
    expect(none.statusCode).toBe(401);
    expect(none.json().error.code).toBe("OIDC_TOKEN_MISSING");
    const bad = await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer nope" } });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe("OIDC_TOKEN_INVALID");
    const off = await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good-oidc" } });
    expect(off.statusCode).toBe(503);
    expect(off.json().error.code).toBe("RELAY_DISABLED");
  });

  it("with a transport the sweep publishes pending audit.event.v1 rows and marks them published", async () => {
    const requestId = `relay-${randomUUID()}`;
    await createAuditWriter(api)({ actorUserId: "system:test", action: "evaluation.abort", resource: "evaluation_run:x", scopePaths: [], outcome: "ALLOWED", requestId });
    const row = await eventuallyRow<{ audit_id: string }>("SELECT audit_id::text FROM kavach.audit_event WHERE request_id = $1", [requestId]);
    const t = memoryTransport();
    startOutboxRelay({ pool: api, transport: t });
    let published = false;
    const key = auditEventId("kavach", row!.audit_id);
    for (let i = 0; i < 100 && !published; i++) {
      const res = await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good-oidc" } });
      if (res.statusCode === 200) expect(res.json()).toEqual({ published: expect.any(Number), failed: expect.any(Number) });
      published = t.published.some((m) => m.topic === AUDIT_TOPIC && m.key === key);
      if (!published) await new Promise((r) => setTimeout(r, 20));
    }
    expect(published).toBe(true);
    const ob = await owner.query("SELECT published_at FROM kavach.event_outbox WHERE topic = $1 AND event_key = $2", [AUDIT_TOPIC, key]);
    expect(ob.rows[0].published_at).not.toBeNull();
    expect(sweepOutbox).toBeTypeOf("function");
  });
});
