// TS-SM-01 (SM-ALERT) — every transition and every forbidden row of contracts/state-machines.yaml SM-ALERT, generated from
// the contract at test time: T-AL-01..03 through the API (recipient callers), T-AL-04/05 through the auto-close job (actor
// 'system'); forbidden rows answer ALERT_STATUS_INVALID (409) or NOT_FOUND (404, non-recipient) and leave the row unchanged.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { parse } from "yaml";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { autoCloseAlerts } from "../alerts/auto-close-job";
import { DAY, GNT, GNT1, KRS, PS1, PS9, as, buildFr011App, loadReference, officer, owner as ownerPool, resetFr011, workerPool, type Officer } from "./fixtures/fr011";
import { invariantViolations } from "./fixtures/invariants";

interface Transition {
  id: string;
  from: string;
  to: string;
  trigger: string;
  actor: string;
}
interface Forbidden {
  from: string | string[];
  to: string | string[];
  error: string;
  condition?: string;
}
const SM = (parse(readFileSync(resolve(__dirname, "../../../../docs/spec/ap-kavach/contracts/state-machines.yaml"), "utf8")) as {
  state_machines?: Array<{ id: string; transitions: Transition[]; forbidden: Forbidden[]; states: Array<{ name: string }> }>;
  machines?: Array<{ id: string; transitions: Transition[]; forbidden: Forbidden[]; states: Array<{ name: string }> }>;
});
const ALL = (SM.state_machines ?? SM.machines ?? (Object.values(SM).find(Array.isArray) as Array<{ id: string; transitions: Transition[]; forbidden: Forbidden[]; states: Array<{ name: string }> }>)) ?? [];
const ALERT = ALL.find((m) => m.id === "SM-ALERT")!;
const arr = (v: string | string[]) => (Array.isArray(v) ? v : [v]);

let db: pg.Pool;
let worker: pg.Pool;
let app: FastifyInstance;
let sdpo: Officer;
let ruleId: string;

beforeAll(async () => {
  db = ownerPool();
  worker = workerPool();
  await loadReference(db);
  app = await buildFr011App();
  sdpo = await officer(app, "sdpo", GNT1, "sdpo_gnt1");
});
afterAll(async () => {
  await app?.close();
  await worker?.end();
  await db?.end();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await resetFr011(db);
  const r = await as(app, sdpo, "POST", "/api/v1/alert-rules", { name: "SM rule", nodePath: GNT1, crimeHeads: ["PRP"], windowMinutes: 60, threshold: 1 });
  ruleId = r.json().ruleId;
});
afterEach(async () => expect(await invariantViolations(db)).toEqual({}));

let bucket = 0;
/** An alert of `ruleId` in `status`, raised `daysAgo` days ago (stamps consistent with the status). */
async function alertIn(status: string, daysAgo = 0): Promise<string> {
  bucket++;
  const raised = new Date(Date.now() - daysAgo * DAY - bucket * 60_000);
  const r = await db.query(
    `INSERT INTO kavach.alert (source, rule_id, node_path, crime_head_cd, observed_count, window_from, window_to, status, acknowledged_by, acknowledged_at, closed_by, closed_at, raised_at)
     VALUES ('RULE', $1, $2::ltree, 'PRP', 1, $3, $3::timestamptz + interval '60 minutes', $4::varchar,
             CASE WHEN $4::varchar = 'ACKNOWLEDGED' THEN 'sp_gnt' END, CASE WHEN $4::varchar = 'ACKNOWLEDGED' THEN $5::timestamptz END,
             CASE WHEN $4::varchar = 'CLOSED' THEN 'sp_gnt' END, CASE WHEN $4::varchar = 'CLOSED' THEN $5::timestamptz END, $5)
     RETURNING alert_id`,
    [ruleId, GNT1, new Date(Date.UTC(2020, 0, 1) + bucket * 3_600_000), status, raised],
  );
  return r.rows[0].alert_id;
}
const statusOf = async (id: string) => (await db.query("SELECT status, acknowledged_by, closed_by FROM kavach.alert WHERE alert_id = $1", [id])).rows[0];

describe("SM-ALERT contract shape", () => {
  it("states OPEN, ACKNOWLEDGED, CLOSED; transitions T-AL-01..05", () => {
    expect(ALERT.states.map((s) => s.name)).toEqual(["OPEN", "ACKNOWLEDGED", "CLOSED"]);
    expect(ALERT.transitions.map((t) => t.id)).toEqual(["T-AL-01", "T-AL-02", "T-AL-03", "T-AL-04", "T-AL-05"]);
  });
});

describe("SM-ALERT transitions", () => {
  for (const t of ALERT?.transitions ?? []) {
    it(`${t.id} ${t.from} → ${t.to} (${t.actor === "system" ? "system" : "recipient"})`, async () => {
      if (t.actor === "system") {
        const id = await alertIn(t.from, 8);
        const closed = await autoCloseAlerts(worker, 7);
        expect(closed.map((c) => c.alertId)).toContain(id);
        expect(await statusOf(id)).toMatchObject({ status: t.to, closed_by: "system" });
        return;
      }
      const id = await alertIn(t.from);
      const action = t.to === "ACKNOWLEDGED" ? "acknowledge" : "close";
      // T-AL-03 by an in-area SHO (AMB-16 recipient), the others by the configuring SDPO
      const who = t.id === "T-AL-03" ? await officer(app, "sho", PS1, "sho_ps1") : sdpo;
      const r = await as(app, who, "POST", `/api/v1/alerts/${id}/${action}`);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().status).toBe(t.to);
      const row = await statusOf(id);
      expect(row.status).toBe(t.to);
      if (t.to === "ACKNOWLEDGED") expect(row.acknowledged_by).toBe(who.username);
      if (t.to === "CLOSED") expect(row.closed_by).toBe(who.username);
      if (t.id === "T-AL-03") expect(row.acknowledged_by).toBeNull();
    });
  }
});

describe("SM-ALERT forbidden rows", () => {
  for (const f of ALERT?.forbidden ?? []) {
    for (const from of arr(f.from)) {
      for (const to of arr(f.to)) {
        it(`${from} → ${to}${f.condition ? ` (${f.condition.slice(0, 40)}…)` : ""} → ${f.error}`, async () => {
          const id = await alertIn(from);
          if (to === "OPEN") {
            // no route reopens an alert (SM-ALERT has no transition into OPEN)
            const r = await as(app, sdpo, "POST", `/api/v1/alerts/${id}/reopen`);
            expect(r.statusCode).toBe(404);
            expect((await statusOf(id)).status).toBe(from);
            return;
          }
          const action = to === "ACKNOWLEDGED" ? "acknowledge" : "close";
          const who = f.error === "NOT_FOUND" ? await officer(app, to === "CLOSED" ? "sho" : "sp", to === "CLOSED" ? PS9 : KRS) : sdpo;
          const r = await as(app, who, "POST", `/api/v1/alerts/${id}/${action}`);
          if (f.error === "NOT_FOUND") {
            expect([r.statusCode, r.json().error]).toEqual([404, "NOT_FOUND"]);
          } else {
            expect([r.statusCode, r.json().error]).toEqual([409, f.error]);
          }
          expect((await statusOf(id)).status).toBe(from);
        });
      }
    }
  }
  void GNT;
});
