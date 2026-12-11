// ADR-006 D-P4-1 on a real Postgres (EVENTS_TEST_DATABASE_URL): outboxDdl applied twice, enqueue in the caller's
// transaction, relay FOR UPDATE SKIP LOCKED with per-key hold, consumer rollback. Without the variable the same
// behaviour is covered against the in-memory fake (events-outbox-relay / events-consumer tests).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { buildEnvelope, createEventConsumer, createOutboxRelay, enqueueEvent, memoryTransport, outboxDdl } from "../events";
import { firArgs } from "./events-fixtures";

const URL = process.env.EVENTS_TEST_DATABASE_URL ?? "";
const S = "api_core_evt_test";
const quiet = { warn() {}, error() {} };

describe.skipIf(!URL)("event chassis on Postgres (EVENTS_TEST_DATABASE_URL)", () => {
  let pool: Pool;
  const tx = async <T>(fn: (c: import("pg").PoolClient) => Promise<T>, commit = true) => {
    const c = await pool.connect();
    try { await c.query("BEGIN"); const r = await fn(c); await c.query(commit ? "COMMIT" : "ROLLBACK"); return r; } finally { c.release(); }
  };
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 4 });
    await pool.query(`DROP SCHEMA IF EXISTS ${S} CASCADE; CREATE SCHEMA ${S}; CREATE TABLE ${S}.side_effect (event_key text PRIMARY KEY)`);
    await pool.query(outboxDdl(S));
    await pool.query(outboxDdl(S));
  });
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`); await pool.end(); });

  it("enqueue + relay: rollback leaves nothing, dedup on (topic, event_key), per-key hold then recovery", async () => {
    await tx((c) => enqueueEvent(c, buildEnvelope(firArgs(920001)), { schema: S }), false);
    expect((await pool.query(`SELECT count(*)::int n FROM ${S}.event_outbox`)).rows[0].n).toBe(0);
    for (const [id, v] of [[920001, 1], [920001, 2], [920002, 1]]) expect(await tx((c) => enqueueEvent(c, buildEnvelope(firArgs(id, v)), { schema: S }))).toBe(true);
    expect(await tx((c) => enqueueEvent(c, buildEnvelope(firArgs(920002, 1)), { schema: S }))).toBe(false);
    const t = memoryTransport({ fail: (_t, m) => (m.orderingKey === "920001" ? "down" : undefined) });
    const relay = createOutboxRelay({ pool, transport: t, schema: S, logger: quiet });
    expect(await relay.sweep()).toEqual({ published: 1, failed: 1 });
    const rows = (await pool.query(`SELECT event_key, ordering_key, published_at IS NOT NULL p, attempts, last_error FROM ${S}.event_outbox ORDER BY id`)).rows;
    expect(rows).toEqual([
      { event_key: "920001:1", ordering_key: "920001", p: false, attempts: 1, last_error: "down" },
      { event_key: "920001:2", ordering_key: "920001", p: false, attempts: 0, last_error: null },
      { event_key: "920002:1", ordering_key: "920002", p: true, attempts: 0, last_error: null },
    ]);
    t.setFailure(null);
    expect(await relay.sweep()).toEqual({ published: 2, failed: 0 });
    expect(t.published.map((m) => JSON.parse(m.value.toString()).event_key)).toEqual(["920002:1", "920001:1", "920001:2"]);
  });

  it("consumer: processed, duplicate, rolled-back failures dead-lettered and not marked consumed", async () => {
    const dlq = memoryTransport();
    let fail = false;
    const c = createEventConsumer({ consumer: "pg-test", pool, schema: S, dlq, maxAttempts: 2, retryDelayMs: 0, logger: quiet,
      async handle(e, client) { await client.query(`INSERT INTO ${S}.side_effect VALUES ($1)`, [e.event_key]); if (fail) throw new Error("x"); } });
    const e = buildEnvelope(firArgs(930001));
    expect(await c.handleMessage(e)).toBe("processed");
    expect(await c.handleMessage(e)).toBe("duplicate");
    fail = true;
    expect(await c.handleMessage(buildEnvelope(firArgs(930002)))).toBe("dead-lettered");
    expect((await pool.query(`SELECT event_key FROM ${S}.side_effect ORDER BY 1`)).rows).toEqual([{ event_key: "930001:1" }]);
    expect((await pool.query(`SELECT event_key FROM ${S}.event_consumed ORDER BY 1`)).rows).toEqual([{ event_key: "930001:1" }]);
    expect(dlq.published.map((m) => m.headers.attempts)).toEqual(["2"]);
  });
});
