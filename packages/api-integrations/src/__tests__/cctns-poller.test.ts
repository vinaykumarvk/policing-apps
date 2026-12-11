// LLD FR-009 tests TC-009-14..17, 20, 21 (SM-CONNECTOR-CURSOR) with an in-memory outbox sink (ADR-006 P4-02: the
// poller writes to case-fir's outbox, not to Kafka), a stub pg pool that records SQL, a recorded sleep (instead of
// timers) and the real connector over a mocked fetchImpl where HTTP matters.
// AT-FR009-05 (page order, one transaction per page with the cursor advance, resume), AT-FR009-14 (2×503 then success;
// outage → dead letter).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCursorPoller, CCTNS_POLLER_LOCK_KEY, type CursorPollerDeps, type CursorPollerSink } from "../connectors/cctns-poller";
import { CctnsConnector, CctnsHttpError, type CctnsChange, type CctnsChangesPage } from "../connectors/cctns-connector";
import { createRetryHandler } from "../connectors/retry";
import type { ConnectorItem } from "../connectors/types";
import { validatePlatformEvent } from "../platform-catalogue";
import page1 from "./fixtures/cctns/changes-page-1.json";
import page2 from "./fixtures/cctns/changes-page-2.json";
import pageEmpty from "./fixtures/cctns/changes-page-empty.json";
import pageBad from "./fixtures/cctns/changes-page-bad.json";
import faults from "./fixtures/cctns/fault-profile.json";

const SCHEMA = "case_fir";

interface Sql {
  text: string;
  params: unknown[];
  rowCount: number;
}

function fakeDb(opts: { cursor?: string; mode?: string; lock?: boolean } = {}) {
  const st = { cursor: opts.cursor ?? null as string | null, mode: opts.mode ?? "simulator", lockHeld: false, inTx: false, committed: 0, rolledBack: 0 };
  let pendingCursor: string | null = null;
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
      } else if (text === "BEGIN") {
        st.inTx = true;
        pendingCursor = null;
      } else if (text === "COMMIT") {
        st.inTx = false;
        st.committed++;
        if (pendingCursor !== null) st.cursor = pendingCursor;
      } else if (text === "ROLLBACK") {
        st.inTx = false;
        st.rolledBack++;
        pendingCursor = null;
      } else if (text.startsWith(`INSERT INTO ${SCHEMA}.connector_cursor`)) {
        if (st.cursor === null) {
          st.cursor = "0";
          st.mode = String(params[0]);
          rowCount = 1;
        }
      } else if (text.startsWith("SELECT mode, cursor_value")) {
        expect(text).toContain(`${SCHEMA}.connector_cursor`);
        rows = [{ mode: st.mode, cursor_value: st.cursor }];
      } else if (text.includes("SET cursor_value")) {
        expect(st.inTx).toBe(true); // the cursor only moves inside the page transaction
        const v = BigInt(String(params[0]));
        if (v > BigInt(st.cursor ?? "0")) {
          pendingCursor = v.toString();
          rowCount = 1;
        }
      } else if (text.startsWith(`UPDATE ${SCHEMA}.connector_cursor SET updated_at`)) {
        rowCount = 1;
      }
      sql.push({ text, params, rowCount });
      return { rows, rowCount };
    },
  };
  const pool = { connect: async () => client, query: client.query } as unknown as CursorPollerDeps["pool"];
  return { st, sql, pool };
}

interface Ev {
  event_key: string;
  data: CctnsChange & { source: { connector: string; mode: string } };
}

/** In-memory outbox: prepare builds + validates a catalogue envelope; enqueue stores new (topic, event_key) only. */
function fakeOutbox(o: { failEnqueue?: number } = {}) {
  const rows: Ev[] = [];
  const keys = new Set<string>();
  const batches: Array<{ keys: string[]; inTx: boolean }> = [];
  let failures = o.failEnqueue ?? 0;
  const sink: CursorPollerSink<Ev> = {
    prepare(change, mode) {
      const env = {
        event_id: randomUUID(),
        event_key: `${change.fir_id}:${change.record_version}`,
        schema: "cctns.fir.v1",
        occurred_at: new Date().toISOString(),
        producer: "case-fir",
        correlation_id: randomUUID().replace(/-/g, ""),
        actor: { sub: "case-fir", kind: "service" },
        scope: { tenant: "ap-police", nodes: [`ps:${change.ps_cd}`] },
        data_classification: "synthetic",
        data: { ...change, source: { connector: "cctns", mode } },
      };
      const v = validatePlatformEvent("cctns.fir.v1", env);
      if (!v.ok) throw Object.assign(new Error("event contract violation"), { errors: v.errors });
      return env as unknown as Ev;
    },
    async enqueue(client, items) {
      const inTx = (await client.query("SELECT 'in-tx'")) !== undefined;
      if (failures > 0) {
        failures--;
        throw Object.assign(new Error("connection terminated"), { code: "57P01" });
      }
      let n = 0;
      for (const e of items) {
        if (keys.has(e.event_key)) continue;
        keys.add(e.event_key);
        rows.push(e);
        n++;
      }
      batches.push({ keys: items.map((i) => i.event_key), inTx });
      return n;
    },
  };
  return { sink, rows, batches };
}

function deps(over: Partial<CursorPollerDeps> & { pages?: CctnsChangesPage[] }) {
  const sleeps: number[] = [];
  const dead: Array<{ item: ConnectorItem; error: string; name: string }> = [];
  const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
  const calls: bigint[] = [];
  let kicks = 0;
  let i = 0;
  const pages = over.pages ?? [];
  const { pages: _p, ...rest } = over;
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
    schema: SCHEMA,
    sink: fakeOutbox().sink,
    afterCommit: () => void kicks++,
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
    ...rest,
  };
  return { d, sleeps, dead, logs, calls, kicks: () => kicks };
}

const P1 = page1 as CctnsChangesPage;
const P2 = page2 as CctnsChangesPage;
const PE = pageEmpty as CctnsChangesPage;

describe("cursor poller (SM-CONNECTOR-CURSOR) with an outbox sink", () => {
  it("TC-009-14 / AT-FR009-05: pages 1, 2, empty → enqueued in change_seq order, one transaction per page with the cursor UPDATE, relay kicked", async () => {
    const db = fakeDb();
    const out = fakeOutbox();
    const t = deps({ pages: [P1, P2, PE], pool: db.pool, sink: out.sink });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(out.rows.map((r) => r.event_key)).toEqual(["104231:1", "104232:1", "104231:2", "104233:1", "104233:2"]);
    const seqs = out.rows.map((r) => r.data.change_seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(out.rows[0].data.source).toEqual({ connector: "cctns", mode: "simulator" });
    // each page: BEGIN → enqueue → cursor UPDATE → dead-letter cleanup → COMMIT
    const tx = db.sql.map((s) => s.text).filter((x) => x === "BEGIN" || x === "COMMIT" || x.includes("SET cursor_value") || x === "SELECT 'in-tx'");
    expect(tx).toEqual(["BEGIN", "SELECT 'in-tx'", expect.stringContaining("SET cursor_value"), "COMMIT", "BEGIN", "SELECT 'in-tx'", expect.stringContaining("SET cursor_value"), "COMMIT"]);
    const order = db.sql.filter((s) => s.text.includes("SET cursor_value")).map((s) => s.params[0]);
    expect(order).toEqual(["3", "5"]);
    expect(db.st.committed).toBe(2);
    expect(t.kicks()).toBe(2);
    expect(t.calls).toEqual([0n, 3n]); // page 2 continues at the cursor (no re-scan inside a cycle)
    expect(p.status()).toMatchObject({ state: "IDLE", cursor: "5", lastErrorCode: null });
    // next cycle: re-scan from max(0, cursor − 1000) = 0, empty page → heartbeat only, nothing enqueued
    await p.runOnce();
    expect(t.calls[2]).toBe(0n);
    expect(out.rows).toHaveLength(5);
    expect(t.kicks()).toBe(2);
    expect(db.sql.at(-1)?.text).toMatch(/SET updated_at = now\(\)/);
  });

  it("AT-FR009-05: restart after page 1 resumes after page 1's last change_seq; re-scanned keys are de-duplicated by the outbox", async () => {
    const db = fakeDb();
    const out = fakeOutbox();
    const a = deps({ pages: [{ ...P1, has_more: false }], pool: db.pool, sink: out.sink });
    await createCursorPoller(a.d).runOnce();
    expect(db.st.cursor).toBe("3");
    // "restart": a new poller instance on the same cursor row and the same outbox
    const b = deps({ pages: [{ items: [...P1.items, ...P2.items], next_after: 5, has_more: false }], pool: db.pool, sink: out.sink });
    const p = createCursorPoller(b.d);
    await p.runOnce();
    expect(b.calls[0]).toBe(0n); // max(0, 3 − 1000)
    expect(db.st.cursor).toBe("5");
    expect(out.rows.map((r) => r.event_key)).toEqual(["104231:1", "104232:1", "104231:2", "104233:1", "104233:2"]);
    expect(b.kicks()).toBe(1);
  });

  it("a failing outbox write rolls the page back: cursor not advanced, lock dropped, the next cycle enqueues the page once", async () => {
    const db = fakeDb();
    const out = fakeOutbox({ failEnqueue: 1 });
    const t = deps({ pages: [{ ...P1, has_more: false }], pool: db.pool, sink: out.sink });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(db.st.rolledBack).toBe(1);
    expect(db.st.cursor).toBe("0");
    expect(out.rows).toHaveLength(0);
    expect(t.kicks()).toBe(0);
    expect(p.status()).toMatchObject({ state: "STANDBY", lastErrorCode: "INTERNAL_ERROR" });
    expect(t.logs.some((l) => l.message === "cctns connector cycle failed")).toBe(true);
    await p.runOnce();
    expect(db.st.cursor).toBe("3");
    expect(out.rows.map((r) => r.event_key)).toEqual(["104231:1", "104232:1", "104231:2"]);
    expect(p.status()).toMatchObject({ state: "IDLE", lastErrorCode: null });
  });

  it("D-P5-2: sink.fetch runs per change before the page transaction and its result reaches prepare", async () => {
    const db = fakeDb();
    const out = fakeOutbox();
    const seen: Array<{ key: string; inTx: boolean; detail?: unknown }> = [];
    const sink: CursorPollerSink<Ev, string> = {
      async fetch(change) {
        seen.push({ key: `${change.fir_id}:${change.record_version}`, inTx: db.st.inTx });
        return `detail-${change.change_seq}`;
      },
      prepare(change, mode, detail) {
        seen.find((s) => s.key === `${change.fir_id}:${change.record_version}` && s.detail === undefined)!.detail = detail;
        return out.sink.prepare(change, mode);
      },
      enqueue: (c, items) => out.sink.enqueue(c, items),
    };
    const t = deps({ pages: [{ ...P1, has_more: false }], pool: db.pool, sink });
    await createCursorPoller(t.d).runOnce();
    expect(seen.map((s) => s.key)).toEqual(["104231:1", "104232:1", "104231:2"]);
    expect(seen.every((s) => s.inTx === false)).toBe(true);
    expect(seen.map((s) => s.detail)).toEqual(P1.items.map((c) => `detail-${c.change_seq}`));
    expect(db.st.cursor).toBe("3");
    expect(out.rows).toHaveLength(3);
  });

  it("D-P5-2: a failing sink.fetch fails the poll after the retry budget: nothing enqueued, cursor stays, dead letter, DEGRADED", async () => {
    const db = fakeDb();
    const out = fakeOutbox();
    let n = 0;
    const sink: CursorPollerSink<Ev, never> = {
      async fetch() {
        n++;
        throw new CctnsHttpError(503, "CCTNS_UNAVAILABLE", "CCTNS /firs/{id} failed: HTTP 503 CCTNS_UNAVAILABLE");
      },
      prepare: (change, mode) => out.sink.prepare(change, mode),
      enqueue: (c, items) => out.sink.enqueue(c, items),
    };
    const t = deps({ pages: [{ ...P1, has_more: false }], pool: db.pool, sink });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(n).toBe(4);
    expect(db.st.committed).toBe(0);
    expect(db.st.cursor).toBe("0");
    expect(out.rows).toHaveLength(0);
    expect(t.dead).toHaveLength(1);
    expect(t.dead[0].item).toMatchObject({ externalId: String(P1.items[0].change_seq), source: "cctns-changes" });
    expect(p.status()).toMatchObject({ state: "DEGRADED", lastErrorCode: "CCTNS_UNAVAILABLE", cursor: "0" });
  });

  it("TC-009-15: the next tick after DEGRADED is scheduled ≥ 30 s later (T-CC-09)", async () => {
    const db = fakeDb();
    const t = deps({
      pool: db.pool,
      intervalMs: 1000,
      connector: { mode: "simulator", listChanges: async () => { throw new CctnsHttpError(503, "CCTNS_UNAVAILABLE", "x"); } },
    });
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
    expect(p.status().lastErrorCode).toBe("CCTNS_UNAVAILABLE");
    expect(timers[0]).toBeGreaterThanOrEqual(30000);
  });

  it("TC-009-16 / FX-009-03: /changes 503, 503, 200 → 3 calls with calculateDelay backoff ≥ Retry-After, one page enqueued, no dead letter", async () => {
    const statuses = faults.transient;
    let n = 0;
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/oauth/token")) return new Response(JSON.stringify({ access_token: "t", token_type: "Bearer", expires_in: 900 }), { status: 200 });
      const s = statuses[Math.min(n++, statuses.length - 1)];
      if (s.status === 200) return new Response(JSON.stringify({ ...P1, has_more: false }), { status: 200 });
      return new Response(JSON.stringify({ error: s.error, message: "x" }), { status: s.status, headers: { "Retry-After": String(s.retry_after) } });
    }) as unknown as typeof fetch;
    const connector = new CctnsConnector({ baseUrl: "http://sim.test/cctns/v1", clientId: "case-fir-connector", clientSecret: "s".repeat(32), mode: "simulator", fetchImpl });
    const out = fakeOutbox();
    const t = deps({ connector, sink: out.sink, pool: fakeDb().pool });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(n).toBe(3);
    expect(t.sleeps).toHaveLength(2);
    expect(t.sleeps[0]).toBeGreaterThanOrEqual(1000);
    expect(t.sleeps[0]).toBeLessThanOrEqual(1500);
    expect(t.sleeps[1]).toBeGreaterThanOrEqual(2000); // increasing delay (exponential, calculateDelay)
    expect(t.sleeps[1]).toBeLessThanOrEqual(3000);
    expect(out.batches).toHaveLength(1);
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
    expect(t.dead[0].name).toBe("cctns");
    expect(p.status()).toMatchObject({ state: "DEGRADED", lastErrorCode: "CCTNS_UNAVAILABLE", cursor: "1500" });
    expect(t.logs.some((l) => l.message === "CONNECTOR_DEAD_LETTERED" && l.fields?.error_code === "CCTNS_UNAVAILABLE")).toBe(true);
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

  it("TC-009-21: re-scan window enqueues only keys not already in the outbox", async () => {
    const db = fakeDb({ cursor: "4000" });
    const mk = (seq: number): CctnsChange => ({ change_seq: seq, fir_id: seq, ps_cd: "PS0412", fir_reg_num: null, record_version: 1, change_type: "INSERT", changed_at: "2026-11-30T10:15:00.000Z" });
    const first: CctnsChangesPage = { items: Array.from({ length: 1000 }, (_, k) => mk(4001 + k)), next_after: 5000, has_more: false };
    const out = fakeOutbox();
    const t = deps({ pages: [first], pool: db.pool, sink: out.sink, pageLimit: 2000 });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(p.status().cursor).toBe("5000");
    const rescan: CctnsChangesPage = { items: Array.from({ length: 1010 }, (_, k) => mk(4001 + k)), next_after: 5010, has_more: false };
    let asked: bigint | null = null;
    t.d.connector = { mode: "simulator", listChanges: async (after) => ((asked = after), rescan) };
    await p.runOnce();
    expect(asked).toBe(4000n); // cursor 5000 − 1000
    expect(out.rows).toHaveLength(1010);
    expect(out.rows.slice(1000).map((r) => r.event_key)).toEqual(Array.from({ length: 10 }, (_, k) => `${5001 + k}:1`));
    expect(t.logs.filter((l) => l.fields?.metric === "kavach_connector_poll").at(-1)?.fields).toMatchObject({ items: 1010, published: 10 });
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

  it("schema-invalid change (AT-FR009-06 fixture) is never enqueued; page not passed; dead letter VALIDATION_ERROR", async () => {
    const db = fakeDb();
    const out = fakeOutbox();
    const t = deps({ pages: [pageBad as unknown as CctnsChangesPage], pool: db.pool, sink: out.sink });
    const p = createCursorPoller(t.d);
    await p.runOnce();
    expect(out.batches).toHaveLength(0);
    expect(db.sql.some((s) => s.text === "BEGIN")).toBe(false);
    expect(db.st.cursor).toBe("0");
    expect(t.dead[0].item).toMatchObject({ source: "cctns-publish", externalId: "6" });
    expect(t.dead[0].error).toMatch(/^VALIDATION_ERROR/);
    expect(p.status().state).toBe("DEGRADED");
  });

  it("rejects a schema name that is not a plain identifier", () => {
    expect(() => createCursorPoller(deps({ schema: "case_fir; DROP" }).d)).toThrow(/invalid cursor schema/);
  });
});
