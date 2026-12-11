// D-P4-2 HTTP surface: GET /health and /ready (createApp chassis; database down is the only 503); POST
// /internal/cctns/poll and /internal/outbox/sweep only with a Google OIDC bearer for INTERNAL_OIDC_AUDIENCE (401
// otherwise), as Cloud Scheduler calls them.
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { memoryTransport, type PushTokenVerifier } from "@puda/api-core";
import { CctnsConnector } from "@puda/api-integrations";
import { buildCaseFirApp } from "../app";
import { createIngestion, type Ingestion } from "../ingestion";
import { capture, firBase, newPool, outboxKeysFor, resetCaseFir, startFakeFeed, type FakeFeed } from "./helpers";

const AUD = "https://case-fir.test.invalid";
const GOOD = "scheduler-oidc-token";
const verifyToken: PushTokenVerifier = async (token, audience) => {
  if (token !== GOOD || audience !== AUD) throw new Error("invalid token");
  return { aud: audience, email: "scheduler@test.invalid" };
};

let pool: pg.Pool;
let feed: FakeFeed;
let ing: Ingestion;
let app: FastifyInstance;

async function build(o: { audience?: string | null; transport?: boolean; dbPool?: pg.Pool } = {}) {
  ing = createIngestion({
    pool: o.dbPool ?? pool,
    connector: new CctnsConnector({ baseUrl: feed.baseUrl, clientId: feed.clientId, clientSecret: feed.clientSecret, mode: "simulator" }),
    transport: o.transport === false ? null : memoryTransport(),
    pollIntervalMs: 0,
    relayIntervalMs: 0,
    log: capture().log,
    retry: { calculateDelay: () => 10 },
  });
  app = await buildCaseFirApp({ pool: o.dbPool ?? pool, ingestion: ing, internalAudience: o.audience === undefined ? AUD : o.audience, verifyToken, logger: false });
  await app.ready();
}

beforeAll(() => {
  pool = newPool();
});
beforeEach(async () => {
  await resetCaseFir(pool);
  feed = await startFakeFeed();
});
afterEach(async () => {
  await app?.close();
  await ing?.stop();
  await feed.close();
});
afterAll(async () => {
  await pool.end();
});

describe("case-fir HTTP", () => {
  it("GET /health 200; GET /ready 200 with db up, the connector and relay state and the outbox backlog", async () => {
    await build();
    expect((await app.inject({ method: "GET", url: "/health" })).json()).toEqual({ status: "ok" });
    const r = await app.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ checks: { db: "up" }, outbox_backlog: 0 });
  });

  it("GET /ready 503 when the database is unreachable (the only 503)", async () => {
    const dead = new pg.Pool({ connectionString: "postgres://case_fir:x@127.0.0.1:1/case_fir", connectionTimeoutMillis: 500 });
    dead.on("error", () => undefined);
    try {
      await build({ dbPool: dead });
      const r = await app.inject({ method: "GET", url: "/ready" });
      expect(r.statusCode).toBe(503);
      expect(r.json()).toMatchObject({ status: "down", checks: { db: "down" } });
    } finally {
      await app.close();
      await dead.end().catch(() => undefined);
    }
  });

  for (const path of ["/internal/cctns/poll", "/internal/outbox/sweep"]) {
    it(`POST ${path}: 401 without a bearer, with a bad bearer, and when no audience is configured`, async () => {
      await build();
      expect((await app.inject({ method: "POST", url: path })).statusCode).toBe(401);
      const bad = await app.inject({ method: "POST", url: path, headers: { authorization: "Bearer not-a-google-token" } });
      expect(bad.statusCode).toBe(401);
      expect(bad.json()).toMatchObject({ error: { code: "OIDC_TOKEN_INVALID" } });
      await app.close();
      await ing.stop();
      await build({ audience: null });
      expect((await app.inject({ method: "POST", url: path, headers: { authorization: `Bearer ${GOOD}` } })).statusCode).toBe(401);
    });
  }

  it("POST /internal/cctns/poll with a valid token runs one cycle; /internal/outbox/sweep publishes", async () => {
    await build();
    const f = firBase();
    feed.push({ fir_id: f }, { fir_id: f, record_version: 2 });
    const p = await app.inject({ method: "POST", url: "/internal/cctns/poll", headers: { authorization: `Bearer ${GOOD}` } });
    expect(p.statusCode).toBe(200);
    expect(p.json()).toMatchObject({ connector: "cctns", status: { state: "IDLE", cursor: "2" } });
    expect(await outboxKeysFor(pool, f)).toEqual([`${f}:1`, `${f}:2`]);
    const s = await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: `Bearer ${GOOD}` } });
    expect(s.statusCode).toBe(200);
    expect(s.json()).toEqual({ published: 2, failed: 0 });
    expect(Number((await pool.query("SELECT count(*) n FROM case_fir.event_outbox WHERE published_at IS NULL")).rows[0].n)).toBe(0);
  });

  it("POST /internal/outbox/sweep answers 503 RELAY_DISABLED when EVENT_TRANSPORT is unset", async () => {
    await build({ transport: false });
    const s = await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: `Bearer ${GOOD}` } });
    expect(s.statusCode).toBe(503);
    expect(s.json()).toMatchObject({ error: { code: "RELAY_DISABLED" } });
  });
});
