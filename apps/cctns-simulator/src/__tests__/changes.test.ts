/**
 * FR-003-tests TC-024..TC-030 + SQL invariants (changed-since feed, safe watermark, advisory lock; AT-FR003-05).
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runInject } from "../../scripts/inject";
import { DbUrls, freshDb, q, testServer, tokenFor } from "./helpers";

let db: DbUrls;
let app: Awaited<ReturnType<typeof testServer>>;
let full = "";
let psCd = "";
let personId = 0;
const changes = async (after: number | string, limit?: number) => {
  const r = await app.inject({ method: "GET", url: `/cctns/v1/changes?after=${after}${limit !== undefined ? `&limit=${limit}` : ""}`, headers: { authorization: `Bearer ${full}` } });
  return r;
};
async function drain(from: number): Promise<{ items: any[]; last: number }> {
  const items: any[] = [];
  let after = from;
  for (;;) {
    const b = (await changes(after, 1000)).json();
    items.push(...b.items);
    after = b.next_after;
    if (!b.has_more) return { items, last: after };
  }
}
const client = async () => {
  const c = new pg.Client({ connectionString: db.api });
  await c.connect();
  return c;
};
const insertFir = (c: pg.Client, n: number) =>
  c.query("INSERT INTO cctns.t_fir_registration (fir_reg_num, ps_cd, fir_reg_dt, complainant_id) VALUES ($1, $2, now() AT TIME ZONE 'Asia/Kolkata', $3) RETURNING fir_id", [`${psCd}/2026/${80000 + n}`, psCd, personId]);

beforeAll(async () => {
  db = await freshDb("changes", { load1k: true });
  app = await testServer(db.api);
  full = await tokenFor(app, "kavach-connector");
  psCd = (await q(db.migrator, "SELECT ps_cd FROM cctns.m_police_station ORDER BY ps_cd LIMIT 1"))[0].ps_cd;
  personId = Number((await q(db.migrator, "SELECT min(person_id) AS p FROM cctns.t_person"))[0].p);
});
afterAll(async () => {
  await app?.close();
});

describe("GET /cctns/v1/changes (cctnsListChanges)", () => {
  it("TC-024 after=0&limit=100: ascending change_seq, next_after = last, has_more, ps_cd/fir_reg_num, watermark >= next_after", async () => {
    const r = await changes(0, 100);
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.items).toHaveLength(100);
    const seqs = b.items.map((x: any) => x.change_seq);
    expect([...seqs].sort((x: number, y: number) => x - y)).toEqual(seqs);
    expect(new Set(seqs).size).toBe(100);
    expect(b.next_after).toBe(seqs[99]);
    expect(b.has_more).toBe(true);
    for (const x of b.items) {
      expect(x.ps_cd).toMatch(/^28\d{6}$/);
      expect(x.fir_reg_num).toMatch(/^28\d{6}\/\d{4}\/\d{5}$/);
      expect(x.changed_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
    expect(b.watermark).toBeGreaterThanOrEqual(b.next_after);
  });

  it("TC-025 paging to the end: union = all outbox rows; final has_more=false; empty page returns next_after = after", async () => {
    const { items, last } = await drain(0);
    const all = await q(db.migrator, "SELECT change_seq FROM cctns_outbox.fir_change ORDER BY change_seq");
    expect(items.map((x) => x.change_seq)).toEqual(all.map((a) => Number(a.change_seq)));
    const e = (await changes(last)).json();
    expect(e).toMatchObject({ items: [], next_after: last, has_more: false });
  });

  it.each(["-1", "abc", "1.5", "", "99999999999999999999"])("TC-026 after=%s -> 400 CCTNS_CURSOR_INVALID", async (a) => {
    const r = await changes(a);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("CCTNS_CURSOR_INVALID");
  });

  it("TC-026 after beyond the max change_seq -> CCTNS_CURSOR_INVALID; limit 0 / 1001 -> VALIDATION_ERROR", async () => {
    const max = Number((await q(db.migrator, "SELECT max(change_seq) AS m FROM cctns_outbox.fir_change"))[0].m);
    expect((await changes(max + 1)).json().error).toBe("CCTNS_CURSOR_INVALID");
    for (const l of [0, 1001]) {
      const r = await changes(0, l);
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe("VALIDATION_ERROR");
    }
  });

  it("TC-027 / AT-FR003-05 injected inserts, updates and rollbacks: every COMMITTED (fir, version) exactly once; no ROLLED_BACK FIR", async () => {
    const { last } = await drain(0);
    const lines: string[] = [];
    await runInject(db.api, { count: 10, perMinute: 600, updateRatio: 0.2, rollbackRatio: 0.5, seed: 9 }, (l) => lines.push(l));
    const { items } = await drain(last);
    const committed = lines.filter((l) => l.startsWith("COMMITTED")).map((l) => l.split(" ").slice(1).join(":"));
    const rolled = lines.filter((l) => l.startsWith("ROLLED_BACK")).map((l) => l.split(" ")[1]);
    expect(rolled.length, lines.join("\n")).toBeGreaterThan(0);
    const seen = items.map((x) => `${x.fir_id}:${x.record_version}`);
    for (const k of committed) expect(seen.filter((s) => s === k), k).toHaveLength(1);
    expect(items.filter((x) => rolled.includes(x.fir_reg_num))).toEqual([]);
    // every change after the cursor belongs to a committed FIR, versions contiguous per FIR
    const firs = new Set(committed.map((k) => k.split(":")[0]));
    expect(items.filter((x) => !firs.has(String(x.fir_id)))).toEqual([]);
  });

  it("TC-028 late commit not skipped (D-5): A takes an xid first, B commits X, A inserts Y and stays open", async () => {
    const pre = (await drain(0)).last;
    const A = await client();
    const B = await client();
    try {
      await A.query("BEGIN");
      await A.query("INSERT INTO cctns.t_person (name_en, name_te, gender_cd) VALUES ('Kotha Ravi', 'కొత్త రవి', 'M')"); // A gets its xid first
      await B.query("BEGIN");
      const x = Number((await insertFir(B, 1)).rows[0].fir_id);
      await B.query("COMMIT"); // releases the advisory lock
      const y = Number((await insertFir(A, 2)).rows[0].fir_id); // A now holds the lock, uncommitted
      const p1 = (await changes(pre, 1000)).json();
      expect(p1.items.map((i: any) => i.fir_id)).not.toContain(x);
      expect(p1.items.map((i: any) => i.fir_id)).not.toContain(y);
      expect(p1.next_after).toBe(pre);
      await A.query("COMMIT");
      const p2 = (await changes(p1.next_after, 1000)).json();
      const got = p2.items.map((i: any) => i.fir_id);
      expect(got).toEqual([x, y]);
      expect(p2.items[0].change_seq).toBeLessThan(p2.items[1].change_seq);
    } finally {
      await A.query("ROLLBACK").catch(() => undefined);
      await A.end();
      await B.end();
    }
  });

  it("TC-029 the watermark excludes an in-flight transaction", async () => {
    const A = await client();
    try {
      await A.query("BEGIN");
      const fir = Number((await insertFir(A, 3)).rows[0].fir_id);
      const seq = Number((await A.query("SELECT change_seq FROM cctns_outbox.fir_change WHERE fir_id = $1", [fir])).rows[0].change_seq);
      const b = (await changes(0, 1000)).json();
      const { items } = await drain(0);
      expect(items.map((i) => i.fir_id)).not.toContain(fir);
      expect(b.watermark).toBeLessThan(seq);
      await A.query("COMMIT");
    } finally {
      await A.query("ROLLBACK").catch(() => undefined);
      await A.end();
    }
  });

  it("TC-030 the advisory lock 7300201 serialises outbox writers: the second insert waits until the first commits", async () => {
    const A = await client();
    const B = await client();
    const W = await client();
    try {
      await A.query("BEGIN");
      await insertFir(A, 4);
      await B.query("BEGIN");
      const bp = insertFir(B, 5).then(() => Date.now());
      let waiting = false;
      for (let i = 0; i < 50 && !waiting; i++) {
        const r = await W.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = 7300201 AND NOT granted");
        waiting = r.rows[0].n > 0;
        if (!waiting) await new Promise((res) => setTimeout(res, 20));
      }
      expect(waiting).toBe(true);
      const committedAt = Date.now();
      await A.query("COMMIT");
      const doneAt = await bp;
      expect(doneAt).toBeGreaterThanOrEqual(committedAt);
      await B.query("COMMIT");
    } finally {
      await A.query("ROLLBACK").catch(() => undefined);
      await B.query("ROLLBACK").catch(() => undefined);
      await A.end();
      await B.end();
      await W.end();
    }
  });

  it("FR-003 SQL invariants (each 0 rows)", async () => {
    for (const sql of [
      "SELECT change_seq FROM cctns_outbox.fir_change WHERE txid IS NULL",
      "SELECT client_id FROM cctns_api.oauth_client WHERE NOT (scopes <@ ARRAY['cctns.fir.read','cctns.person.read','cctns.changes.read','cctns.person.identifiers.read'])",
      "SELECT o.change_seq FROM cctns_outbox.fir_change o LEFT JOIN cctns.t_fir_registration f USING (fir_id) WHERE f.fir_id IS NULL",
      "SELECT fir_id FROM cctns_outbox.fir_change GROUP BY fir_id HAVING max(record_version) <> count(*) OR min(record_version) <> 1",
    ])
      expect(await q(db.migrator, sql), sql).toEqual([]);
  });
});
