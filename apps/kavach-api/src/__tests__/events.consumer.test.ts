// TS-FR009-INT-01 — enrichment consumer (SM-EVENT-PROCESSING) on real Kafka + kavach DB (as kavach_worker) + the
// CCTNS simulator: TC-009-29..32, 34, 35, 38, 39, 53; AT-FR009-04, -09 (store part), -12. ADR-006 D-P4-2: the consumer
// reads the platform envelope (api-core consumer base, consumer kavach-fir, idempotency in kavach.event_consumed); the
// events come from the case-fir stand-in upstream (helpers/events.ts) or are published by the test itself.
import { randomBytes } from "node:crypto";
import type { Kafka, Producer } from "kafkajs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { memoryTransport, validatePlatformEvent } from "@puda/api-core";
import { PUBLIC_ROUTES } from "../auth/session";
import { FIR_PUSH_PATH } from "../events/fir-consumer";
import { buildFirPushConsumer } from "../worker";
import {
  assertInvariants,
  firEnvelopeOf,
  firMessage,
  freshSimDb,
  kavachUrls,
  pickStation,
  plainProducer,
  q,
  readTopic,
  readTopicKeys,
  requireEventsEnv,
  resetKavach,
  resetTopics,
  simInsertFir,
  simUpdateFir,
  startPipeline,
  startSim,
  testKafka,
  waitFor,
  FIR_DLQ_TOPIC,
  FIR_TOPIC,
  type Pipeline,
  type SimHandle,
} from "./helpers/events";
import type { AlertRuleHook } from "../events/alert-hook";

let kafka: Kafka;
let sim: SimHandle;
let simDb: Awaited<ReturnType<typeof freshSimDb>>;
let pipe: Pipeline;
let producer: Producer;
const hookCalls: Array<{ fir_id: number; record_version: number }> = [];
let failHookOnce = new Set<number>();
const hook: AlertRuleHook = {
  async onFirEvent(_c, row) {
    if (failHookOnce.has(row.fir_id)) {
      failHookOnce.delete(row.fir_id);
      throw new Error("injected hook failure");
    }
    hookCalls.push({ fir_id: row.fir_id, record_version: row.record_version });
  },
};
const W = kavachUrls;

async function fe(firId: number) {
  return q<{ record_version: number; registered_at_utc: Date; occurred_at_utc: Date | null; node_path: string; geo_precision: string; lon: number | null; lat: number | null; ps_cd: string }>(
    W().worker,
    `SELECT record_version, registered_at_utc, occurred_at_utc, node_path::text AS node_path, geo_precision, ps_cd,
            ST_X(geom) AS lon, ST_Y(geom) AS lat FROM analytics.fir_event WHERE fir_id = $1 ORDER BY record_version`,
    [firId],
  );
}
async function consumed(prefix: number) {
  return (
    await q<{ event_key: string }>(W().worker, "SELECT event_key FROM kavach.event_consumed WHERE consumer = 'kavach-fir' AND event_key LIKE $1 ORDER BY event_key", [`${prefix}:%`])
  ).map((r) => r.event_key);
}
function eventKeyOf(value: string): string | null {
  try {
    return (JSON.parse(value) as { event_key?: string }).event_key ?? null;
  } catch {
    return null;
  }
}
/** DLQ messages (value = the original envelope bytes, headers error / attempts / consumer) of one event_key. */
async function dlqFor(eventKey: string) {
  return (await readTopic(kafka, FIR_DLQ_TOPIC)).filter((m) => eventKeyOf(m.value) === eventKey);
}

beforeAll(async () => {
  requireEventsEnv();
  kafka = testKafka();
  await resetTopics(kafka);
  await resetKavach();
  simDb = await freshSimDb("consumer");
  sim = await startSim(simDb.api);
  pipe = await startPipeline({ kafka, sim, simApiUrl: simDb.api, groupId: `kavach-enrichment-t-${randomBytes(4).toString("hex")}`, alertHook: hook, retryDelay: () => 200 });
  producer = await plainProducer(kafka);
}, 240_000);

afterAll(async () => {
  await producer?.disconnect().catch(() => undefined);
  await pipe?.stop();
  await sim?.close();
});

describe("TS-FR009-INT-01 enrichment consumer", () => {
  it("TC-009-29 / AC-009-3 / AT-FR009-12: an inserted FIR is stored within 30 s with UTC time, station path and geom", async () => {
    const st = await pickStation(simDb.api);
    const t0 = Date.now();
    const f = await simInsertFir(simDb.api, { station: st, occ: { lat: 16.5062, lon: 80.648 }, regDtIst: "2026-11-30 15:45:00", occFromIst: "2026-11-30 14:00:00" });
    const rows = await waitFor(async () => {
      const r = await fe(f.firId);
      return r.length ? r : null;
    }, 30_000, "fir_event row");
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(rows).toHaveLength(1);
    expect(rows[0].record_version).toBe(f.version);
    expect(new Date(rows[0].registered_at_utc).toISOString()).toBe("2026-11-30T10:15:00.000Z");
    expect(new Date(rows[0].occurred_at_utc as Date).toISOString()).toBe("2026-11-30T08:30:00.000Z");
    expect(rows[0].geo_precision).toBe("OCCURRENCE");
    expect([rows[0].lon, rows[0].lat]).toEqual([80.648, 16.5062]);
    const scope = await q<{ node_path: string }>(W().worker, "SELECT node_path::text AS node_path FROM kavach.station_scope WHERE ps_cd = $1", [st.ps_cd]);
    expect(rows[0].node_path).toBe(scope[0].node_path);
    expect(await consumed(f.firId)).toEqual([`${f.firId}:${f.version}`]);
    expect(pipe.logs.some((l) => l.message === "METRIC" && l.fields?.metric === "kavach_fir_event_stored" && l.fields?.event_key === `${f.firId}:${f.version}`)).toBe(true);
  });

  it("AT-FR009-09: OCCURRENCE / STATION / NONE samples; occurred 2026-03-10 01:30 IST → 2026-03-09T20:00:00Z; NONE stored, not dropped", async () => {
    const withCoords = await pickStation(simDb.api, true, 3);
    const noCoords = await pickStation(simDb.api, false);
    const a = await simInsertFir(simDb.api, { station: withCoords, occ: { lat: 16.3, lon: 80.4 }, occFromIst: "2026-03-10 01:30:00" });
    const b = await simInsertFir(simDb.api, { station: withCoords, geoPrec: "S", occFromIst: "2026-03-10 01:30:00" });
    const c = await simInsertFir(simDb.api, { station: noCoords, geoPrec: "N", occFromIst: "2026-03-10 01:30:00" });
    const [ra, rb, rc] = await Promise.all([a, b, c].map((f) => waitFor(async () => ((await fe(f.firId)).length ? fe(f.firId) : null), 30_000, `fir ${f.firId}`)));
    expect(ra[0]).toMatchObject({ geo_precision: "OCCURRENCE", lon: 80.4, lat: 16.3 });
    expect(rb[0]).toMatchObject({ geo_precision: "STATION", lon: withCoords.ps_long, lat: withCoords.ps_lat });
    expect(rc[0]).toMatchObject({ geo_precision: "NONE", lon: null, lat: null });
    for (const r of [ra, rb, rc]) expect(new Date(r[0].occurred_at_utc as Date).toISOString()).toBe("2026-03-09T20:00:00.000Z");
    expect(pipe.logs.some((l) => l.message === "GEO_UNRESOLVED" && l.fields?.fir_id === c.firId)).toBe(true);
  });

  it("AT-FR009-04 (consumer side): 5 inserts + 1 update → 6 catalogue-valid envelopes, Kafka key fir_id, unique event_keys, all consumed", async () => {
    const firs = [];
    for (let i = 0; i < 5; i++) firs.push(await simInsertFir(simDb.api));
    const v2 = await simUpdateFir(simDb.api, firs[0].firId);
    const expected = [...firs.map((f) => `${f.firId}:${f.version}`), `${firs[0].firId}:${v2}`];
    const msgs = await waitFor(async () => {
      const all = await readTopic(kafka, FIR_TOPIC);
      return expected.every((k) => all.some((m) => eventKeyOf(m.value) === k)) ? all : null;
    }, 30_000, "6 messages");
    const mine = msgs.filter((m) => expected.includes(eventKeyOf(m.value) ?? ""));
    expect(mine).toHaveLength(6);
    expect(new Set(mine.map((m) => eventKeyOf(m.value))).size).toBe(6);
    for (const m of mine) {
      const env = validatePlatformEvent(FIR_TOPIC, JSON.parse(m.value));
      expect(env.event_key).toMatch(/^[0-9]+:[0-9]+$/);
      expect(m.key).toBe(String((env.data as { fir_id: number }).fir_id));
    }
    // all versions of one FIR on one partition (D-9.3)
    const p0 = mine.filter((m) => m.key === String(firs[0].firId)).map((m) => m.partition);
    expect(new Set(p0).size).toBe(1);
    for (const f of firs) await waitFor(async () => (await consumed(f.firId)).length >= 1, 30_000, "consumed");
    await waitFor(async () => (await consumed(firs[0].firId)).length === 2, 30_000, "both versions consumed");
  });

  it("TC-009-30: the same envelope published twice → one fir_event, one event_consumed key, duplicate metric for each copy", async () => {
    const f = await simInsertFir(simDb.api);
    await waitFor(async () => (await consumed(f.firId)).length === 1, 30_000, "first store");
    const ev = firEnvelopeOf({ change_seq: 1, fir_id: f.firId, ps_cd: f.psCd, fir_reg_num: f.regNum, record_version: f.version, change_type: "INSERT", changed_at: new Date().toISOString() });
    const key = ev.event_key;
    await producer.send({ topic: FIR_TOPIC, acks: -1, messages: [firMessage(ev), firMessage(ev)] });
    await waitFor(async () => pipe.logs.filter((l) => l.fields?.metric === "kavach_fir_events_duplicate_total" && l.fields?.event_key === key).length >= 2, 30_000, "duplicates skipped");
    expect(await fe(f.firId)).toHaveLength(1);
    expect(await consumed(f.firId)).toEqual([key]);
  });

  it("TC-009-31: the same event_key on partitions 0, 1 and 2 → exactly one event_consumed row, no error", async () => {
    const f = await simInsertFir(simDb.api, { withCrimeDetails: true });
    // wait for the upstream's own event, then race copies of a NEW version's envelope on three partitions
    await waitFor(async () => (await consumed(f.firId)).length === 1, 30_000, "first store");
    const v2 = await simUpdateFir(simDb.api, f.firId);
    const ev = firEnvelopeOf({ change_seq: 1, fir_id: f.firId, ps_cd: f.psCd, fir_reg_num: f.regNum, record_version: v2, change_type: "UPDATE", changed_at: new Date().toISOString() });
    await producer.send({ topic: FIR_TOPIC, acks: -1, messages: [0, 1, 2].map((partition) => firMessage(ev, partition)) });
    await waitFor(async () => (await consumed(f.firId)).includes(ev.event_key), 30_000, "v2 consumed");
    await new Promise((r) => setTimeout(r, 2000));
    const rows = await q<{ n: string }>(W().worker, "SELECT count(*) AS n FROM kavach.event_consumed WHERE consumer = 'kavach-fir' AND event_key = $1", [ev.event_key]);
    expect(Number(rows[0].n)).toBe(1);
    expect(pipe.logs.filter((l) => l.level === "error" && l.fields?.event_key === ev.event_key)).toHaveLength(0);
  });

  it("TC-009-32 / D-9.5: FIR updated before the consumer runs → v1 event stores the current content; fir_current = v2", async () => {
    const pausedHook = failHookOnce; // no-op reference
    void pausedHook;
    const c = await (await import("./helpers/events")).simOpenTxn(simDb.api);
    // insert + update in ONE transaction: two outbox rows (v1, v2) committed together, so v1's event sees v2
    const f = await simInsertFir(simDb.api, {}, c);
    await c.query("UPDATE cctns.t_fir_registration SET fir_status_cd = 'CS' WHERE fir_id = $1", [f.firId]);
    await c.query("COMMIT");
    await c.end();
    await waitFor(async () => (await consumed(f.firId)).length === 2, 30_000, "both keys consumed");
    expect(await consumed(f.firId)).toEqual([`${f.firId}:${f.version}`, `${f.firId}:${f.version + 1}`]);
    const rows = await fe(f.firId);
    expect(rows.map((r) => r.record_version)).toEqual([f.version + 1]); // v1 event stored v2 content under version 2
    const cur = await q<{ record_version: number }>(W().api, "SELECT record_version FROM analytics.fir_current WHERE fir_id = $1", [f.firId]);
    expect(cur[0].record_version).toBe(f.version + 1);
  });

  it("TC-009-34 / AT-FR009-06 (consumer side) / FX-009-09: envelope failing the catalogue schema → DLQ at once (handler never ran), raw bytes kept; VALIDATION_ERROR logged; later messages still processed", async () => {
    const marker = `bad-${randomBytes(3).toString("hex")}`;
    const raw = JSON.stringify({ schema: FIR_TOPIC, event_key: marker, data: { fir_id: "x" } });
    await producer.send({ topic: FIR_TOPIC, acks: -1, messages: [{ key: "0", value: raw }] });
    const recs = await waitFor(async () => {
      const r = await dlqFor(marker);
      return r.length ? r : null;
    }, 30_000, "DLQ record");
    expect(recs[0].value).toBe(raw);
    expect(recs[0].headers).toMatchObject({ consumer: "kavach-fir", attempts: "0" });
    expect(recs[0].headers.error).toBeTruthy();
    expect(pipe.logs.some((l) => l.message === "EVENT_ENRICHMENT_FAILED" && l.fields?.event_key === marker && l.fields?.error_code === "VALIDATION_ERROR")).toBe(true);
    const f = await simInsertFir(simDb.api);
    await waitFor(async () => (await consumed(f.firId)).length === 1, 30_000, "following message processed");
  });

  it("TC-009-35: event for an unknown FIR → 1 attempt, DLQ CCTNS_NOT_FOUND", async () => {
    const ev = firEnvelopeOf({ change_seq: 1, fir_id: 999999999, ps_cd: "28130001", fir_reg_num: null, record_version: 1, change_type: "INSERT", changed_at: new Date().toISOString() });
    await producer.send({ topic: FIR_TOPIC, acks: -1, messages: [firMessage(ev)] });
    const recs = await waitFor(async () => {
      const r = await dlqFor(ev.event_key);
      return r.length ? r : null;
    }, 30_000, "DLQ record");
    expect(recs[0].key).toBe("999999999");
    expect(recs[0].headers).toMatchObject({ consumer: "kavach-fir", attempts: "1", producer: "case-fir", event_id: ev.event_id });
    expect(recs[0].headers.error).toMatch(/^CCTNS_NOT_FOUND/);
    expect(await consumed(999999999)).toEqual([]);
  });

  it("TC-009-38: alert hook throws once → nothing from the failed attempt, second attempt stores both rows", async () => {
    const st = await pickStation(simDb.api, true, 5);
    const c = await (await import("./helpers/events")).simOpenTxn(simDb.api);
    const f = await simInsertFir(simDb.api, { station: st }, c);
    failHookOnce = new Set([f.firId]);
    await c.query("COMMIT");
    await c.end();
    await waitFor(async () => (await consumed(f.firId)).length === 1, 30_000, "stored after retry");
    expect(await fe(f.firId)).toHaveLength(1);
    expect(failHookOnce.has(f.firId)).toBe(false); // the hook did throw once
    expect(pipe.logs.some((l) => l.message === "fir event retry" && l.fields?.event_key === `${f.firId}:${f.version}`)).toBe(true);
    expect(hookCalls.filter((h) => h.fir_id === f.firId)).toHaveLength(1);
  });

  it("TC-009-39: alert hook runs only for a newly inserted fir_event row (same version stored via two keys)", async () => {
    const c = await (await import("./helpers/events")).simOpenTxn(simDb.api);
    const f = await simInsertFir(simDb.api, {}, c);
    await c.query("UPDATE cctns.t_fir_registration SET fir_status_cd = 'CS' WHERE fir_id = $1", [f.firId]);
    await c.query("COMMIT");
    await c.end();
    await waitFor(async () => (await consumed(f.firId)).length === 2, 30_000, "two keys");
    expect(hookCalls.filter((h) => h.fir_id === f.firId)).toEqual([{ fir_id: f.firId, record_version: f.version + 1 }]);
  });

  it("TC-009-53: accused facts stored with the event; duplicate delivery adds none; no accused → none", async () => {
    const f = await simInsertFir(simDb.api, {
      accused: [
        { gender: "M", age: 31 },
        { gender: "F", age: 27 },
      ],
      weapon: "knife",
      occFromIst: "2026-11-29 23:30:00",
    });
    await waitFor(async () => (await consumed(f.firId)).length === 1, 30_000, "stored");
    const acc = await q<{ person_ref: string; co_accused_count: number; weapon_flag: boolean; night_flag: boolean; gender_cd: string; age_yrs: number }>(
      W().worker,
      "SELECT person_ref, co_accused_count, weapon_flag, night_flag, gender_cd, age_yrs FROM analytics.fir_accused_event WHERE fir_id = $1 AND record_version = $2 ORDER BY age_yrs DESC",
      [f.firId, f.version],
    );
    expect(acc).toHaveLength(2);
    expect(acc.map((a) => [a.gender_cd, a.age_yrs, a.co_accused_count, a.weapon_flag, a.night_flag])).toEqual([
      ["M", 31, 1, true, true],
      ["F", 27, 1, true, true],
    ]);
    // duplicate delivery of the same key
    const ev = firEnvelopeOf({ change_seq: 1, fir_id: f.firId, ps_cd: f.psCd, fir_reg_num: f.regNum, record_version: f.version, change_type: "INSERT", changed_at: new Date().toISOString() });
    await producer.send({ topic: FIR_TOPIC, acks: -1, messages: [firMessage(ev)] });
    await waitFor(async () => pipe.logs.some((l) => l.fields?.metric === "kavach_fir_events_duplicate_total" && l.fields?.event_key === ev.event_key), 30_000, "dup skipped");
    expect((await q(W().worker, "SELECT 1 FROM analytics.fir_accused_event WHERE fir_id = $1", [f.firId])).length).toBe(2);
    const none = await simInsertFir(simDb.api, { accused: [] });
    await waitFor(async () => (await consumed(none.firId)).length === 1, 30_000, "stored");
    expect((await q(W().worker, "SELECT 1 FROM analytics.fir_accused_event WHERE fir_id = $1", [none.firId])).length).toBe(0);
  });

  it("D-P4-2 api mode: EVENT_TRANSPORT=pubsub mounts the OIDC-verified cctns.fir.v1 push route (worker login); a pushed envelope is stored once; otherwise no route", async () => {
    const Fastify = (await import("fastify")).default;
    const none = Fastify();
    expect(buildFirPushConsumer(none, { env: { KAFKA_BROKERS: "127.0.0.1:1" } })).toBeNull();
    await none.close();
    expect(PUBLIC_ROUTES).toContain(FIR_PUSH_PATH); // not behind the platform user-token hook (R-P4-5)

    const app = Fastify({ logger: false });
    const pool = new Pool({ connectionString: W().worker, max: 2 });
    const push = buildFirPushConsumer(app, {
      env: {
        EVENT_TRANSPORT: "pubsub",
        INTERNAL_OIDC_AUDIENCE: "https://kavach.test.invalid",
        CONNECTOR_MODE_CCTNS: "simulator",
        CCTNS_SIM_BASE_URL: sim.baseUrl,
        CCTNS_SIM_CLIENT_ID: sim.clientId,
        CCTNS_SIM_CLIENT_SECRET: sim.clientSecret,
      },
      pool,
      dlq: memoryTransport(),
      alertHook: hook,
      verifyToken: async (token, audience) => {
        if (token !== "push-oidc-token" || audience !== "https://kavach.test.invalid") throw new Error("rejected");
        return { email: "pubsub-push@test.invalid" };
      },
    });
    try {
      expect(push?.path).toBe(FIR_PUSH_PATH);
      const f = await simInsertFir(simDb.api);
      const ev = firEnvelopeOf({ change_seq: 1, fir_id: f.firId, ps_cd: f.psCd, fir_reg_num: f.regNum, record_version: f.version, change_type: "INSERT", changed_at: new Date().toISOString() });
      const body = { message: { data: Buffer.from(JSON.stringify(ev)).toString("base64"), attributes: { schema: FIR_TOPIC }, messageId: "m-1" }, subscription: "projects/p/subscriptions/kavach-fir" };
      expect((await app.inject({ method: "POST", url: FIR_PUSH_PATH, payload: body })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: FIR_PUSH_PATH, payload: body, headers: { authorization: "Bearer not-a-google-token" } })).statusCode).toBe(401);
      const ok = await app.inject({ method: "POST", url: FIR_PUSH_PATH, payload: body, headers: { authorization: "Bearer push-oidc-token" } });
      expect(ok.statusCode).toBe(204);
      const again = await app.inject({ method: "POST", url: FIR_PUSH_PATH, payload: body, headers: { authorization: "Bearer push-oidc-token" } });
      expect(again.statusCode).toBe(204);
      await waitFor(async () => (await consumed(f.firId)).length === 1, 30_000, "stored"); // the Kafka copy is a duplicate too
      expect(await consumed(f.firId)).toEqual([ev.event_key]);
      expect(await fe(f.firId)).toHaveLength(1);
    } finally {
      await app.close();
      await push?.close();
      await pool.end();
    }
  });

  it("SQL invariants 1-8 hold", async () => {
    await new Promise((r) => setTimeout(r, 1500));
    await assertInvariants(simDb.api);
  });
});
