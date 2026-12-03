// LLD FR-009 tests TC-009-14..17, 20, 21 (SM-CONNECTOR-CURSOR) with a fake kafkajs producer, a stub pg pool that
// records SQL, a recorded sleep (instead of timers) and the real connector over a mocked fetchImpl where HTTP matters.
// AT-FR009-05 (page order, cursor after each page, resume), AT-FR009-14 (2×503 then success; outage → dead letter).
import { describe, expect, it } from "vitest";
import { createCursorPoller, CCTNS_POLLER_LOCK_KEY, type CursorPollerDeps } from "../connectors/cctns-poller";
import { CctnsConnector, CctnsHttpError, type CctnsChange, type CctnsChangesPage } from "../connectors/cctns-connector";
import { createRetryHandler } from "../connectors/retry";
import type { ConnectorItem } from "../connectors/types";
import page1 from "./fixtures/cctns/changes-page-1.json";
import page2 from "./fixtures/cctns/changes-page-2.json";
import pageEmpty from "./fixtures/cctns/changes-page-empty.json";
import pageBad from "./fixtures/cctns/changes-page-bad.json";
import faults from "./fixtures/cctns/fault-profile.json";

interface Sql {
  text: string;
  params: unknown[];
  rowCount: number;
}

function fakeDb(opts: { cursor?: string; mode?: string; lock?: boolean } = {}) {
  const st = { cursor: opts.cursor ?? null, mode: opts.mode ?? "simulator", lockHeld: false };
  const sql: Sql[] = [];
  const client = {
    on: () => undefined,
    release: () => undefined,
    async query(text: string, params: unknown[] = []) {
      let rows: unknown[] = [];
      let rowCount = 0;
      if (text.includes("pg_try_advisory_lock")) {
        expect(params[0]).toBe(CCTNS_POLLER_LOCK_KEY);
        const ok = opts.lock !== false;
        st.lockHeld = ok;
        rows = [{ ok }];
      } else if (text.startsWith("INSERT INTO kavach.connector_cursor")) {
        if (st.cursor === null) {
          st.cursor = "0";
          st.mode = String(params[0]);
          rowCount = 1;
        }
      } else if (text.startsWith("SELECT mode, cursor_value")) {
        rows = [{ mode: st.mode, cursor_value: st.cursor }];
      } else if (text.includes("SET cursor_value")) {
        const v = BigInt(String(params[0]));
        if (v > BigInt(st.cursor ?? "0")) {
          st.cursor = v.toString();
          rowCount = 1;
        }
      } else if (text.startsWith("UPDATE kavach.connector_cursor SET updated_at")) {
        rowCount = 1;
      }
      sql.push({ text, params, rowCount });
      return { rows, rowCount };
    },
  };
  const pool = { connect: async () => client, query: client.query } as unknown as CursorPollerDeps["pool"];
  return { st, sql, pool };
}

function fakeProducer(failTimes = 0) {
  const sent: Array<{ topic: string; acks?: number; messages: Array<{ key: string; value: string; headers: Record<string, string> }> }> = [];
  let calls = 0;
  return {
    sent,
    get calls() {
      return calls;
    },
    producer: {
      async send(r: (typeof sent)[number]) {
        calls++;
        if (calls <= failTimes) throw new Error("KafkaJSNumberOfRetriesExceeded: broker down");
        sent.push(r);
        return [];
      },
    } as unknown as CursorPollerDeps["producer"],
  };
}

function deps(over: Partial<CursorPollerDeps> & { pages?: CctnsChangesPage[] }) {
  const sleeps: number[] = [];
  const dead: Array<{ item: ConnectorItem; error: string; name: string }> = [];
  const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
  const calls: bigint[] = [];
  let i = 0;
  const pages = over.pages ?? [];
  const d: CursorPollerDeps = {
    connector: {
      mode: "simulator",
      async listChanges(after: bigint) {
        calls.push(after);
        const p = pages[Math.min(i, pages.length - 1)];
        i++;
        return p;
      },
    },
    producer: fakeProducer().producer,
    pool: fakeDb().pool,
    deadLetter: { enqueue: async (item, error, name) => void dead.push({ item, error, name }) },
    retry: createRetryHandler({ maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30000, jitterFactor: 0.5 }),
    intervalMs: 5000,
    log: {
      info: (message, fields) => void logs.push({ level: "info", message, fields }),
      warn: (message, fields) => void logs.push({ level: "warn", message, fields }),
      error: (message, fields) => void logs.push({ level: "error", message, fields }),
    },
    sleep: async (ms) => void sleeps.push(ms),
    ...over,
  };
  return { d, sleeps, dead, logs, calls };
}

const P1 = page1 as CctnsChangesPage;
const P2 = page2 as CctnsChangesPage;
const PE = pageEmpty as CctnsChangesPage;

describe("cursor poller (SM-CONNECTOR-CURSOR)", () => {
  it("TC-009-14 / AT-FR009-05: pages 1, 2, empty → published in change_seq order, cursor UPDATE after each page", async () => {
    const db = fakeDb();
    const prod = fakeProducer();
    const t = deps({ pages: [P1, P2, PE], pool: db.pool, producer: prod.producer });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    const keys = prod.sent.flatMap((s) => s.messages.map((m) => m.key));
    expect(keys).toEqual(["104231:1", "104232:1", "104231:2", "104233:1", "104233:2"]);
    expect(prod.sent.every((s) => s.topic === "cctns.fir.v1" && s.acks === -1)).toBe(true);
    expect(prod.sent[0].messages[0].headers).toEqual({ "content-type": "application/json", schema: "cctns.fir.v1", producer: "cctns-connector" });
    const seqs = prod.sent.flatMap((s) => s.messages.map((m) => JSON.parse(m.value).change_seq as number));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // the cursor UPDATE follows each page's send, with that page's next_after
    const order = db.sql.filter((s) => s.text.includes("SET cursor_value")).map((s) => s.params[0]);
    expect(order).toEqual(["3", "5"]);
    expect(t.calls).toEqual([0n, 3n]); // page 2 continues at the cursor (no re-scan inside a cycle)
    expect(p.status()).toMatchObject({ state: "IDLE", cursor: "5", lastErrorCode: null });
    // next cycle: re-scan from max(0, cursor − 1000) = 0, empty page → heartbeat only, nothing published
    await p.runOnce();
    expect(t.calls[2]).toBe(0n);
    expect(prod.sent).toHaveLength(2);
    expect(db.sql.at(-1)?.text).toMatch(/SET updated_at = now\(\)/);
  });

  it("AT-FR009-05: restart after page 1 resumes after page 1's last change_seq; re-sent keys are de-duplicated downstream by key", async () => {
    const db = fakeDb();
    const first = fakeProducer();
    const a = deps({ pages: [{ ...P1, has_more: false }], pool: db.pool, producer: first.producer });
    await createCursorPoller(a.d).runOnce();
    expect(db.st.cursor).toBe("3");
    // "restart": a new poller instance (empty LRU) on the same cursor row
    const second = fakeProducer();
    const b = deps({ pages: [{ items: [...P1.items, ...P2.items], next_after: 5, has_more: false }], pool: db.pool, producer: second.producer });
    const p = createCursorPoller(b.d);
    await p.runOnce();
    expect(b.calls[0]).toBe(0n); // max(0, 3 − 1000)
    expect(db.st.cursor).toBe("5");
    const all = [...first.sent, ...second.sent].flatMap((s) => s.messages.map((m) => m.key));
    expect(new Set(all)).toEqual(new Set(["104231:1", "104232:1", "104231:2", "104233:1", "104233:2"]));
  });

  it("TC-009-15: send rejects 4× → no cursor UPDATE, dead letter cctns-publish at the first change_seq, DEGRADED", async () => {
    const db = fakeDb();
    const prod = fakeProducer(4);
    const t = deps({ pages: [P1], pool: db.pool, producer: prod.producer });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(prod.calls).toBe(4);
    expect(db.sql.some((s) => s.text.includes("SET cursor_value"))).toBe(false);
    expect(db.st.cursor).toBe("0");
    expect(t.dead).toHaveLength(1);
    expect(t.dead[0].item).toMatchObject({ externalId: "1", source: "cctns-publish" });
    expect(t.dead[0].error).toMatch(/^KAFKA_UNAVAILABLE/);
    expect(t.dead[0].name).toBe("cctns");
    expect(p.status()).toMatchObject({ state: "DEGRADED", lastErrorCode: "KAFKA_UNAVAILABLE", cursor: "0" });
    expect(t.logs.some((l) => l.message === "CONNECTOR_DEAD_LETTERED" && l.fields?.error_code === "KAFKA_UNAVAILABLE")).toBe(true);
    expect(t.sleeps).toHaveLength(3); // 4 attempts, backoff between them
  });

  it("TC-009-15: the next tick after DEGRADED is scheduled ≥ 30 s later (T-CC-09)", async () => {
    const db = fakeDb();
    const t = deps({ pages: [P1], pool: db.pool, producer: fakeProducer(1000).producer, intervalMs: 1000 });
    const timers: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms: number) => {
      timers.push(ms);
      return realSetTimeout(() => undefined, 0);
    }) as unknown as typeof setTimeout;
    const p = createCursorPoller(t.d);
    try {
      await p.start();
      for (let i = 0; i < 50 && timers.length === 0; i++) await new Promise((r) => setImmediate(r));
    } finally {
      (globalThis as { setTimeout: unknown }).setTimeout = realSetTimeout;
      await p.stop();
    }
    expect(p.status().lastErrorCode).toBe("KAFKA_UNAVAILABLE");
    expect(timers[0]).toBeGreaterThanOrEqual(30000);
  });

  it("TC-009-16 / FX-009-03: /changes 503, 503, 200 → 3 calls with calculateDelay backoff ≥ Retry-After, one publish, no dead letter", async () => {
    const statuses = faults.transient;
    let n = 0;
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/oauth/token")) return new Response(JSON.stringify({ access_token: "t", token_type: "Bearer", expires_in: 900 }), { status: 200 });
      const s = statuses[Math.min(n++, statuses.length - 1)];
      if (s.status === 200) return new Response(JSON.stringify({ ...P1, has_more: false }), { status: 200 });
      return new Response(JSON.stringify({ error: s.error, message: "x" }), { status: s.status, headers: { "Retry-After": String(s.retry_after) } });
    }) as unknown as typeof fetch;
    const connector = new CctnsConnector({ baseUrl: "http://sim.test/cctns/v1", clientId: "kavach-connector", clientSecret: "s".repeat(32), mode: "simulator", fetchImpl });
    const prod = fakeProducer();
    const t = deps({ connector, producer: prod.producer, pool: fakeDb().pool });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(n).toBe(3);
    expect(t.sleeps).toHaveLength(2);
    expect(t.sleeps[0]).toBeGreaterThanOrEqual(1000);
    expect(t.sleeps[0]).toBeLessThanOrEqual(1500);
    expect(t.sleeps[1]).toBeGreaterThanOrEqual(2000); // increasing delay (exponential, calculateDelay)
    expect(t.sleeps[1]).toBeLessThanOrEqual(3000);
    expect(prod.sent).toHaveLength(1);
    expect(t.dead).toHaveLength(0);
    expect(p.status().state).toBe("IDLE");
  });

  it("TC-009-17 / FX-009-04: /changes always 503 → 4 attempts, dead letter cctns-changes at after+1, DEGRADED", async () => {
    const db = fakeDb({ cursor: "1500" });
    let n = 0;
    const t = deps({
      pool: db.pool,
      connector: {
        mode: "simulator",
        async listChanges() {
          n++;
          throw new CctnsHttpError(503, "CCTNS_UNAVAILABLE", "x", faults.outage[0].retry_after);
        },
      },
    });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(n).toBe(4);
    expect(t.sleeps.every((s) => s >= 5000)).toBe(true); // Retry-After honoured
    expect(t.dead).toHaveLength(1);
    expect(t.dead[0].item).toMatchObject({ externalId: "501", source: "cctns-changes" }); // after = 1500 − 1000
    expect(t.dead[0].error).toMatch(/^CCTNS_UNAVAILABLE/);
    expect(p.status()).toMatchObject({ state: "DEGRADED", lastErrorCode: "CCTNS_UNAVAILABLE", cursor: "1500" });
  });

  it("TC-009-20: a page whose next_after is below the stored cursor never moves the cursor back", async () => {
    const db = fakeDb({ cursor: "5000" });
    const stale: CctnsChangesPage = { items: [{ ...(P1.items[0] as CctnsChange), change_seq: 4100 }], next_after: 4100, has_more: false };
    const t = deps({ pages: [stale], pool: db.pool });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    const upd = db.sql.find((s) => s.text.includes("SET cursor_value"));
    expect(upd?.params[0]).toBe("4100");
    expect(upd?.rowCount).toBe(0);
    expect(db.st.cursor).toBe("5000");
    expect(p.status().cursor).toBe("5000");
  });

  it("TC-009-21: re-scan window publishes only keys not already published", async () => {
    const db = fakeDb({ cursor: "4000" });
    const mk = (seq: number): CctnsChange => ({ change_seq: seq, fir_id: seq, ps_cd: "PS0412", fir_reg_num: null, record_version: 1, change_type: "INSERT", changed_at: "2026-11-30T10:15:00.000Z" });
    const first: CctnsChangesPage = { items: Array.from({ length: 1000 }, (_, k) => mk(4001 + k)), next_after: 5000, has_more: false };
    const prod = fakeProducer();
    const t = deps({ pages: [first], pool: db.pool, producer: prod.producer, pageLimit: 2000 });
    const p = createCursorPoller(t.d);
    await p.runOnce(); // LRU now holds 4001..5000
    expect(p.status().cursor).toBe("5000");
    const rescan: CctnsChangesPage = { items: Array.from({ length: 1010 }, (_, k) => mk(4001 + k)), next_after: 5010, has_more: false };
    // second cycle on the SAME poller (its LRU holds 4001..5000): the deps object is read per call
    const prod2 = fakeProducer();
    let asked: bigint | null = null;
    t.d.connector = { mode: "simulator", listChanges: async (after) => ((asked = after), rescan) };
    t.d.producer = prod2.producer;
    await p.runOnce();
    expect(asked).toBe(4000n); // cursor 5000 − 1000
    const keys = prod2.sent.flatMap((s) => s.messages.map((m) => m.key));
    expect(keys).toEqual(Array.from({ length: 10 }, (_, k) => `${5001 + k}:1`));
    expect(prod.sent.flatMap((s) => s.messages)).toHaveLength(1000);
    expect(p.status().cursor).toBe("5010");
  });

  it("STANDBY: lock held elsewhere → no /changes call (forbidden: two instances polling)", async () => {
    const db = fakeDb({ lock: false });
    const t = deps({ pages: [P1], pool: db.pool });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(t.calls).toHaveLength(0);
    expect(p.status()).toMatchObject({ state: "STANDBY", standbyReason: "lock" });
  });

  it("D-9.7: cursor row of the other mode → STANDBY with CONNECTOR_MODE_MISMATCH, lock released, no /changes call", async () => {
    const db = fakeDb({ cursor: "10", mode: "real" });
    const t = deps({ pages: [P1], pool: db.pool });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(t.calls).toHaveLength(0);
    expect(p.status()).toMatchObject({ state: "STANDBY", standbyReason: "mode", lastErrorCode: "CONNECTOR_MODE_MISMATCH" });
    expect(db.sql.some((s) => s.text.includes("pg_advisory_unlock"))).toBe(true);
  });

  it("schema-invalid change (AT-FR009-06 fixture) is never published; page not passed; dead letter VALIDATION_ERROR", async () => {
    const db = fakeDb();
    const prod = fakeProducer();
    const t = deps({ pages: [pageBad as unknown as CctnsChangesPage], pool: db.pool, producer: prod.producer });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(prod.calls).toBe(0);
    expect(db.st.cursor).toBe("0");
    expect(t.dead[0].item).toMatchObject({ source: "cctns-publish", externalId: "6" });
    expect(t.dead[0].error).toMatch(/^VALIDATION_ERROR/);
    expect(p.status().state).toBe("DEGRADED");
  });
});
