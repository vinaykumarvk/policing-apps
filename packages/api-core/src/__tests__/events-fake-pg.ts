// In-memory stand-in for pg.Pool that understands exactly the event-chassis SQL (outbox, relay, consumer) plus a
// side_effect table handlers write to. Transactions snapshot the whole store on BEGIN and restore it on ROLLBACK
// (tests run one transaction at a time). The real-Postgres behaviour is covered by events-postgres.test.ts and the
// P4-01 oracle probe.
export interface OutboxRow {
  id: number;
  event_id: string;
  topic: string;
  event_key: string;
  ordering_key: string;
  envelope: Record<string, unknown>;
  created_at: Date;
  published_at: Date | null;
  attempts: number;
  last_error: string | null;
  trace_context: Record<string, string> | null;
}
export interface ConsumedRow { consumer: string; topic: string; event_key: string; event_id: string; consumed_at: Date }

export interface FakeStore {
  outbox: OutboxRow[];
  consumed: ConsumedRow[];
  side: Map<string, number>;
  seq: number;
}

type Result = { rows: Record<string, unknown>[]; rowCount: number };
const res = (rows: Record<string, unknown>[] = [], rowCount = rows.length): Result => ({ rows, rowCount });
const clone = (s: FakeStore): FakeStore => ({
  outbox: s.outbox.map((r) => ({ ...r })),
  consumed: s.consumed.map((r) => ({ ...r })),
  side: new Map(s.side),
  seq: s.seq,
});

export interface FakePool {
  store: FakeStore;
  statements: string[];
  /** When set, pool.connect() rejects with it. */
  connectError: Error | null;
  connect(): Promise<FakeClient>;
  query(sql: string, params?: unknown[]): Promise<Result>;
}
export interface FakeClient {
  query(sql: string, params?: unknown[]): Promise<Result>;
  release(): void;
}

export function fakePool(): FakePool {
  const pool: FakePool = {
    store: { outbox: [], consumed: [], side: new Map(), seq: 0 },
    statements: [],
    connectError: null,
    async connect() {
      if (pool.connectError) throw pool.connectError;
      let snapshot: FakeStore | null = null;
      return {
        async query(sql: string, params: unknown[] = []) {
          const t = sql.trim();
          if (t === "BEGIN") { snapshot = clone(pool.store); return res(); }
          if (t === "COMMIT") { snapshot = null; return res(); }
          if (t === "ROLLBACK") { if (snapshot) pool.store = snapshot; snapshot = null; return res(); }
          return exec(pool, t, params);
        },
        release() {},
      };
    },
    async query(sql, params = []) { return exec(pool, sql.trim(), params); },
  };
  return pool;
}

function exec(pool: FakePool, sql: string, p: unknown[]): Result {
  pool.statements.push(sql);
  const s = pool.store;
  const one = sql.replace(/\s+/g, " ");
  if (one.startsWith("SELECT pg_try_advisory_xact_lock")) return res([{ ok: true }]);
  if (/^INSERT INTO "\w+"\.event_outbox/.test(one)) {
    const [event_id, topic, event_key, ordering_key, envelope, trace_context] = p as Array<string | null>;
    if (s.outbox.some((r) => r.topic === topic && r.event_key === event_key)) return res([], 0);
    if (s.outbox.some((r) => r.event_id === event_id)) throw new Error("duplicate key value violates unique constraint event_outbox_event_id_key");
    s.outbox.push({
      id: ++s.seq, event_id: event_id!, topic: topic!, event_key: event_key!, ordering_key: ordering_key!, envelope: JSON.parse(envelope!),
      created_at: new Date(), published_at: null, attempts: 0, last_error: null, trace_context: trace_context ? JSON.parse(trace_context) : null,
    });
    return res([], 1);
  }
  if (/^SELECT o\.id, o\.topic/.test(one)) {
    const [limit, max] = p as number[];
    const rows = s.outbox
      .filter((o) => o.published_at === null && o.attempts < max)
      .filter((o) => !s.outbox.some((h) => h.published_at === null && h.attempts >= max && h.topic === o.topic && h.ordering_key === o.ordering_key && h.id < o.id))
      .sort((a, b) => a.id - b.id)
      .slice(0, limit)
      .map((o) => ({ id: String(o.id), topic: o.topic, event_key: o.event_key, ordering_key: o.ordering_key, envelope: o.envelope, attempts: o.attempts, trace_context: o.trace_context }));
    return res(rows);
  }
  if (/^UPDATE "\w+"\.event_outbox SET published_at = now\(\)/.test(one)) {
    const r = s.outbox.find((o) => o.id === Number(p[0]));
    if (r) r.published_at = new Date();
    return res([], r ? 1 : 0);
  }
  if (/^UPDATE "\w+"\.event_outbox SET attempts = attempts \+ 1/.test(one)) {
    const r = s.outbox.find((o) => o.id === Number(p[0]));
    if (r) { r.attempts++; r.last_error = String(p[1]); }
    return res([], r ? 1 : 0);
  }
  if (/^INSERT INTO "\w+"\.event_consumed/.test(one)) {
    const [consumer, topic, event_key, event_id] = p as string[];
    if (s.consumed.some((r) => r.consumer === consumer && r.topic === topic && r.event_key === event_key)) return res([], 0);
    s.consumed.push({ consumer, topic, event_key, event_id, consumed_at: new Date() });
    return res([], 1);
  }
  if (one.startsWith("SIDE_EFFECT")) {
    const k = String(p[0]);
    s.side.set(k, (s.side.get(k) ?? 0) + 1);
    return res([], 1);
  }
  throw new Error(`fake-pg: unsupported SQL: ${one.slice(0, 120)}`);
}

/** Runs fn in a transaction on one fake client; commit=false rolls back. */
export async function inTx<T>(pool: FakePool, fn: (c: FakeClient) => Promise<T>, commit = true): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await fn(c);
    await c.query(commit ? "COMMIT" : "ROLLBACK");
    return r;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
