// TS-FR011-INT-01 alert part (lld/FR-011-tests.md TC-015, TC-038..TC-049, TC-052 alert rows; AT-FR011-05..08 with the
// AMB-16 recipients of acceptance amendment A-12; D-7..D-11). Real throwaway kavach DB: rules through the API (kavach_api),
// events + hook + jobs as the worker login (kavach_worker) — the same transaction boundary as the FR-009 consumer.
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cellToParent, latLngToCell } from "h3-js";
import type { CctnsFirDetail } from "@puda/api-integrations";
import { buildFirEvent } from "@puda/api-integrations";
import { createAlertRuleHook, alertRuleHook } from "../alerts/rule-hook";
import { sweepRules } from "../alerts/rule-sweep-job";
import { raiseAnomalyAlerts } from "../alerts/anomaly-alerts-job";
import { alertAutoCloseDays, autoCloseAlerts } from "../alerts/auto-close-job";
import type { FirEventRow } from "../events/alert-hook";
import { createEventProcessor } from "../events/fir-consumer";
import { addDays, istWeekStart } from "../geo/time";
import {
  CI_GNT1A, DAY, GNT, GNT1, HOUR, KRS, KRS_PS, KRS_PS_CD, PS1, PS1_CD, PS17_CD, PS9, PS9_CD, RANGE, as, auditRow, buildFr011App, insertFirEvent, loadReference, newModelVersion,
  nextFirId, officer, owner as ownerPool, refreshKpi, resetFr011, workerPool, type FirInput, type Officer,
} from "./fixtures/fr011";
import { invariantViolations } from "./fixtures/invariants";

let db: pg.Pool;
let worker: pg.Pool;
let app: FastifyInstance;
let sdpo: Officer;
let sp: Officer;

beforeAll(async () => {
  db = ownerPool();
  worker = workerPool();
  await loadReference(db);
  app = await buildFr011App();
  sdpo = await officer(app, "sdpo", GNT1, "sdpo_gnt1");
  sp = await officer(app, "sp", GNT, "sp_gnt");
});
afterAll(async () => {
  await app?.close();
  await worker?.end();
  await db?.end();
  vi.unstubAllEnvs();
});
beforeEach(async () => resetFr011(db));
afterEach(async () => expect(await invariantViolations(db)).toEqual({}));

/** One consumer-like store transaction as the worker: fir_event insert + the FR-011 hook (D-10). */
async function storeWithHook(f: FirInput, hook = alertRuleHook): Promise<number> {
  const c = await worker.connect();
  try {
    await c.query("BEGIN");
    const firId = await insertFirEvent(c, f);
    const lon = f.precision === "NONE" ? null : f.lon ?? 80.31;
    const lat = f.precision === "NONE" ? null : f.lat ?? 16.19;
    const row: FirEventRow = {
      fir_id: firId, record_version: f.version ?? 1, registered_at_utc: f.registeredAt, occurred_at_utc: f.registeredAt, ps_cd: f.psCd ?? PS1_CD,
      node_path: f.node ?? PS1, crime_head_cd: f.head ?? "PRP_THF", lon, lat, geo_precision: f.precision ?? "OCCURRENCE",
      fir_status_cd: "UI", final_report_at_utc: null, arrest_at_utc: [], h3_r7: null, h3_r8: null,
    };
    await hook.onFirEvent(c, row);
    await c.query("COMMIT");
    return firId;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

async function createRule(who: Officer, over: Record<string, unknown> = {}): Promise<string> {
  const r = await as(app, who, "POST", "/api/v1/alert-rules", { name: "Theft in GNT1", nodePath: GNT1, crimeHeads: ["PRP_THF"], windowMinutes: 1440, threshold: 5, ...over });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().ruleId;
}

const alerts = async (where = "true", params: unknown[] = []) => (await db.query(`SELECT * FROM kavach.alert WHERE ${where} ORDER BY raised_at`, params)).rows;
const ago = (ms: number) => new Date(Date.now() - ms);

describe("rule evaluation by the consumer hook (TC-038..TC-040, AT-FR011-05, D-7, D-8)", () => {
  it("TC-038 fires exactly once at the threshold with the IST-aligned 24 h bucket", async () => {
    const ruleId = await createRule(sdpo);
    for (let i = 0; i < 4; i++) await storeWithHook({ registeredAt: ago(HOUR) });
    await storeWithHook({ registeredAt: ago(HOUR), head: "PRP_BUR" });
    await storeWithHook({ registeredAt: ago(HOUR), node: KRS_PS, psCd: KRS_PS_CD, lon: 81.1, lat: 16.2 });
    await storeWithHook({ registeredAt: ago(25 * HOUR) });
    expect(await alerts()).toHaveLength(0);
    await storeWithHook({ registeredAt: ago(60_000) });
    const a = await alerts();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ source: "RULE", rule_id: ruleId, observed_count: 5, node_path: GNT1, status: "OPEN", crime_head_cd: "PRP_THF" });
    const istMidnight = Math.floor((Date.now() + 19_800_000) / DAY) * DAY - 19_800_000;
    expect(new Date(a[0].window_from).getTime()).toBe(istMidnight);
    expect(new Date(a[0].window_to).getTime() - new Date(a[0].window_from).getTime()).toBe(DAY);
  });

  it("TC-039 a top-level head rule counts its leaves; TC-040 one alert per bucket", async () => {
    await createRule(sdpo, { crimeHeads: ["PRP"], threshold: 2 });
    await storeWithHook({ registeredAt: ago(HOUR), head: "PRP_THF" });
    await storeWithHook({ registeredAt: ago(HOUR), head: "PRP_BUR" });
    expect((await alerts())[0]).toMatchObject({ observed_count: 2, crime_head_cd: "PRP" });
    for (let i = 0; i < 3; i++) await storeWithHook({ registeredAt: ago(HOUR) });
    expect(await alerts()).toHaveLength(1);
  });

  it("custom polygon: only FIRs inside count; NONE events match rules without a polygon only", async () => {
    await createRule(sdpo, { threshold: 2, areaGeom: { type: "Polygon", coordinates: [[[80.3, 16.18], [80.32, 16.18], [80.32, 16.2], [80.3, 16.2], [80.3, 16.18]]] } });
    await storeWithHook({ registeredAt: ago(HOUR), lon: 80.31, lat: 16.19 });
    await storeWithHook({ registeredAt: ago(HOUR), lon: 80.38, lat: 16.25 });
    await storeWithHook({ registeredAt: ago(HOUR), precision: "NONE" });
    expect(await alerts()).toHaveLength(0);
    await storeWithHook({ registeredAt: ago(HOUR), lon: 80.315, lat: 16.185 });
    expect((await alerts())[0].observed_count).toBe(2);
  });
});

describe("5-minute sweep (TC-041, AT-FR011-06) and hook isolation (TC-042, D-10)", () => {
  it("TC-041 a disabled rule raises nothing; once enabled the sweep raises it without a new event, once", async () => {
    const ruleId = await createRule(sdpo, { enabled: false });
    for (let i = 0; i < 5; i++) await storeWithHook({ registeredAt: ago(HOUR) });
    expect(await alerts()).toHaveLength(0);
    expect((await as(app, sdpo, "PATCH", `/api/v1/alert-rules/${ruleId}`, { enabled: true })).statusCode).toBe(200);
    expect(await sweepRules(worker)).toHaveLength(1);
    expect(await sweepRules(worker)).toHaveLength(0);
    expect(await alerts()).toHaveLength(1);
  });

  it("TC-042 + TC-015 a failing hook never blocks the store; the D-1 facts are written; the sweep recovers the alert", async () => {
    await createRule(sdpo, { threshold: 1 });
    const failing = createAlertRuleHook({
      candidateRules: async () => {
        throw new Error("injected evaluate failure");
      },
      logError: () => undefined,
      logInfo: () => undefined,
    });
    const firId = nextFirId();
    const istNow = new Date(Date.now() + 19_800_000 - HOUR).toISOString().slice(0, 19);
    const istDay = (d: number) => new Date(Date.now() + 19_800_000 - d * DAY).toISOString().slice(0, 19);
    const detail: CctnsFirDetail = {
      fir: { fir_id: firId, fir_reg_num: "GNT-P16-1", ps_cd: PS1_CD, fir_reg_dt: istNow, occ_from_dt: istNow, occ_lat: 16.19, occ_long: 80.31, occ_geo_prec_cd: "O", fir_status_cd: "CS", record_version: 1 },
      station: { ps_cd: PS1_CD, ps_lat: 16.188, ps_long: 80.309 },
      crime_details: { crime_head_cd: "PRP_THF" },
      persons: [],
      arrests: [{ arrest_dt: istDay(1), arrest_type_cd: "SUR" }, { arrest_dt: istDay(2), arrest_type_cd: "ARR" }],
      final_reports: [{ report_dt: istDay(0.5), report_type_cd: "CS" }, { report_dt: istDay(0.9), report_type_cd: "CS" }],
    };
    const proc = createEventProcessor({
      pool: worker,
      connector: { getFir: async () => detail },
      dlqProducer: { send: async () => [] },
      alertHook: failing,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      maxAttempts: 1,
    });
    const event = buildFirEvent({ change_seq: 1, fir_id: firId, ps_cd: PS1_CD, fir_reg_num: "GNT-P16-1", record_version: 1, change_type: "INSERT", changed_at: new Date().toISOString() }, "simulator", new Date());
    expect(await proc.process({ partition: 0, offset: "1", key: event.event_key, value: JSON.stringify(event) })).toBe("STORED");
    expect(failing.errors()).toBe(1);
    const fe = (await db.query("SELECT fir_status_cd, final_report_at_utc, arrest_at_utc, h3_r7, h3_r8 FROM analytics.fir_event WHERE fir_id = $1", [firId])).rows[0];
    expect(fe.fir_status_cd).toBe("CS");
    expect(new Date(fe.final_report_at_utc).getTime()).toBe(Date.parse(`${istDay(0.9)}+05:30`));
    expect(fe.arrest_at_utc.map((d: Date) => d.getTime())).toEqual([Date.parse(`${istDay(2)}+05:30`), Date.parse(`${istDay(1)}+05:30`)]);
    expect(fe.h3_r8).toBe(latLngToCell(16.19, 80.31, 8));
    expect(fe.h3_r7).toBe(cellToParent(fe.h3_r8, 7));
    expect((await db.query("SELECT 1 FROM kavach.consumed_event WHERE event_key = $1", [event.event_key])).rowCount).toBe(1);
    expect(await alerts()).toHaveLength(0);
    expect(await sweepRules(worker)).toHaveLength(1);
  });
});

describe("anomaly alerts (TC-043, D-11)", () => {
  it("one ANOMALY alert per flagged station-week of the serving version; no duplicates; no version → none", async () => {
    expect(await raiseAnomalyAlerts(worker, new Date())).toBe(0);
    const v = await newModelVersion(db, "anomaly_iforest");
    const w1 = addDays(istWeekStart(new Date()), -7);
    const w2 = addDays(istWeekStart(new Date()), -14);
    await db.query(
      `INSERT INTO analytics.anomaly_result (model_version_id, ps_cd, crime_head_cd, week_start, score, is_anomaly) VALUES
         ($1, $2, 'PRP', $3, 0.9, true), ($1, $4, 'BOD', $5, 0.8, true), ($1, $2, 'BOD', $3, 0.1, false)`,
      [v, PS1_CD, w1, PS17_CD, w2],
    );
    await insertFirEvent(db, { registeredAt: new Date(Date.parse(`${w1}T10:00:00+05:30`)), head: "PRP_THF" });
    await refreshKpi(db);
    expect(await raiseAnomalyAlerts(worker, new Date())).toBe(2);
    expect(await raiseAnomalyAlerts(worker, new Date())).toBe(0);
    const a = await alerts("source = 'ANOMALY' AND crime_head_cd = 'PRP'");
    expect(a[0]).toMatchObject({ node_path: PS1, rule_id: null, observed_count: 1 });
    expect(new Date(a[0].window_from).getTime()).toBe(Date.parse(`${w1}T00:00:00+05:30`));
    expect(new Date(a[0].window_to).getTime() - new Date(a[0].window_from).getTime()).toBe(7 * DAY);
  });
});

describe("recipients, acknowledge, close (TC-044..TC-047, AT-FR011-07 amended by A-12, AT-FR011-08)", () => {
  async function openAlertAtGnt1(): Promise<string> {
    const ruleId = await createRule(sdpo, { threshold: 1 });
    await storeWithHook({ registeredAt: ago(HOUR) });
    const a = await alerts("rule_id = $1", [ruleId]);
    return a[0].alert_id;
  }

  it("TC-044 listed for SDPO GNT1, SP, IG, DGP, CI GNT1A and SHO PS1; not for SP Krishna or SHO PS9", async () => {
    const id = await openAlertAtGnt1();
    const see: Array<[string, string, boolean]> = [
      ["sdpo", GNT1, true], ["sp", GNT, true], ["range_ig", RANGE, true], ["dgp", "ap", true], ["ci", CI_GNT1A, true], ["sho", PS1, true],
      ["sp", KRS, false], ["sho", PS9, false],
    ];
    for (const [role, path, listed] of see) {
      const r = await as(app, await officer(app, role, path), "GET", "/api/v1/alerts?status=OPEN");
      expect(r.statusCode).toBe(200);
      expect([role, path, r.json().items.some((x: { alertId: string }) => x.alertId === id)]).toEqual([role, path, listed]);
    }
  });

  it("TC-045 acknowledge: 200 with who/when + audit; second acknowledge 409 (first stays); non-recipient 404", async () => {
    const id = await openAlertAtGnt1();
    let r = await as(app, sdpo, "POST", `/api/v1/alerts/${id}/acknowledge`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ status: "ACKNOWLEDGED", acknowledgedBy: "sdpo_gnt1" });
    expect(r.json().acknowledgedAt).toBeTruthy();
    r = await as(app, sp, "POST", `/api/v1/alerts/${id}/acknowledge`);
    expect([r.statusCode, r.json().error]).toEqual([409, "ALERT_STATUS_INVALID"]);
    expect((await alerts("alert_id = $1", [id]))[0].acknowledged_by).toBe("sdpo_gnt1");
    r = await as(app, await officer(app, "sho", PS9), "POST", `/api/v1/alerts/${id}/acknowledge`);
    expect([r.statusCode, r.json().error]).toEqual([404, "NOT_FOUND"]);
    const audit = await auditRow(db, "SELECT actor_user_id, outcome, detail FROM kavach.audit_event WHERE action = 'alert.acknowledge' AND actor_user_id = 'sdpo_gnt1' AND detail->>'alertId' = $1", [id]);
    expect(audit).toMatchObject({ outcome: "ALLOWED", detail: { fromStatus: "OPEN", toStatus: "ACKNOWLEDGED" } });
    // TC-052: a denied acknowledge is audited as DENIED
    const analyst = await officer(app, "analyst", GNT);
    expect((await as(app, analyst, "POST", `/api/v1/alerts/${id}/acknowledge`)).statusCode).toBe(403);
    const denied = await auditRow(db, "SELECT outcome FROM kavach.audit_event WHERE action = 'alert.acknowledge' AND actor_user_id = $1", [analyst.username]);
    expect(denied?.outcome).toBe("DENIED");
  });

  it("TC-046 close OPEN as SHO PS1 (acknowledged_by stays null); close ACKNOWLEDGED as SP; close CLOSED → 409", async () => {
    const a1 = await openAlertAtGnt1();
    const sho = await officer(app, "sho", PS1, "sho_ps1");
    let r = await as(app, sho, "POST", `/api/v1/alerts/${a1}/close`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ status: "CLOSED", acknowledgedBy: null, closedBy: "sho_ps1" });
    r = await as(app, sp, "POST", `/api/v1/alerts/${a1}/close`);
    expect([r.statusCode, r.json().error]).toEqual([409, "ALERT_STATUS_INVALID"]);
    await resetFr011(db);
    const a2 = await openAlertAtGnt1();
    expect((await as(app, sdpo, "POST", `/api/v1/alerts/${a2}/acknowledge`)).statusCode).toBe(200);
    r = await as(app, sp, "POST", `/api/v1/alerts/${a2}/close`);
    expect(r.json()).toMatchObject({ status: "CLOSED", acknowledgedBy: "sdpo_gnt1", closedBy: "sp_gnt" });
    const audit = await auditRow(db, "SELECT detail FROM kavach.audit_event WHERE action = 'alert.close' AND actor_user_id = 'sp_gnt' AND outcome = 'ALLOWED' AND detail->>'alertId' = $1", [a2]);
    expect(audit?.detail).toMatchObject({ fromStatus: "ACKNOWLEDGED", toStatus: "CLOSED" });
  });

  it("TC-047 forbidden: acknowledge CLOSED / ACKNOWLEDGED → 409; no reopen route", async () => {
    const id = await openAlertAtGnt1();
    expect((await as(app, sdpo, "POST", `/api/v1/alerts/${id}/acknowledge`)).statusCode).toBe(200);
    expect((await as(app, sdpo, "POST", `/api/v1/alerts/${id}/acknowledge`)).json().error).toBe("ALERT_STATUS_INVALID");
    expect((await as(app, sdpo, "POST", `/api/v1/alerts/${id}/close`)).statusCode).toBe(200);
    const r = await as(app, sdpo, "POST", `/api/v1/alerts/${id}/acknowledge`);
    expect([r.statusCode, r.json().error]).toEqual([409, "ALERT_STATUS_INVALID"]);
    expect((await as(app, sdpo, "POST", `/api/v1/alerts/${id}/reopen`)).statusCode).toBe(404);
  });
});

describe("auto-close (TC-048, T-AL-04 / T-AL-05)", () => {
  it("closes OPEN and ACKNOWLEDGED alerts idle for 7 days as 'system' with an audit row each; recent activity keeps one open", async () => {
    const ruleId = await createRule(sdpo, { threshold: 1, windowMinutes: 60 });
    const mk = async (raisedDaysAgo: number, status: string, bucket: number) => {
      const r = await db.query(
        `INSERT INTO kavach.alert (source, rule_id, node_path, crime_head_cd, observed_count, window_from, window_to, status, acknowledged_by, acknowledged_at, raised_at)
         VALUES ('RULE', $1, $2::ltree, 'PRP_THF', 1, $3, $3::timestamptz + interval '60 minutes', $4, $5, $6, $7) RETURNING alert_id`,
        [ruleId, GNT1, ago(raisedDaysAgo * DAY + bucket * HOUR), status, status === "ACKNOWLEDGED" ? "sdpo_gnt1" : null, status === "ACKNOWLEDGED" ? ago(8 * DAY) : null, ago(raisedDaysAgo * DAY)],
      );
      return r.rows[0].alert_id as string;
    };
    const idle = await mk(8, "OPEN", 1);
    const idleAck = await mk(8, "ACKNOWLEDGED", 2);
    const active = await mk(8, "OPEN", 3);
    // a matching event 2 days ago keeps every alert of this rule active … except that it must be after raised_at: all three
    // were raised 8 days ago, so give the "active" one its own rule area via a second rule
    const other = await createRule(sp, { nodePath: GNT, crimeHeads: ["BOD"], threshold: 1, windowMinutes: 60 });
    await db.query("UPDATE kavach.alert SET rule_id = $1, node_path = $2::ltree, crime_head_cd = 'BOD' WHERE alert_id = $3", [other, GNT, active]);
    await insertFirEvent(db, { registeredAt: ago(2 * DAY), head: "BOD_MUR", node: PS9, psCd: PS9_CD });
    const closed = await autoCloseAlerts(worker, alertAutoCloseDays({}));
    expect(closed.map((c) => c.alertId).sort()).toEqual([idle, idleAck].sort());
    const rows = await alerts();
    expect(rows.find((x) => x.alert_id === idle)).toMatchObject({ status: "CLOSED", closed_by: "system" });
    expect(rows.find((x) => x.alert_id === idleAck)).toMatchObject({ status: "CLOSED", closed_by: "system", acknowledged_by: "sdpo_gnt1" });
    expect(rows.find((x) => x.alert_id === active)).toMatchObject({ status: "OPEN" });
    const audit = await db.query("SELECT actor_user_id, outcome, resource FROM kavach.audit_event WHERE action = 'alert.auto_close' AND resource = ANY ($1)", [[`alert:${idle}`, `alert:${idleAck}`]]);
    expect(audit.rows).toHaveLength(2);
    for (const a of audit.rows) expect(a).toMatchObject({ actor_user_id: "system", outcome: "ALLOWED" });
    expect(() => alertAutoCloseDays({ ALERT_AUTO_CLOSE_DAYS: "0" })).toThrow(/FATAL: ALERT_AUTO_CLOSE_DAYS/);
    expect(alertAutoCloseDays({ ALERT_AUTO_CLOSE_DAYS: "14" })).toBe(14);
  });
});

describe("alert list (TC-049)", () => {
  it("keyset pages 50/50/20, filters, OUT_OF_SCOPE node filter, A-6 fields", async () => {
    const ruleId = await createRule(sdpo, { threshold: 3, windowMinutes: 15 });
    await db.query(
      `INSERT INTO kavach.alert (source, rule_id, node_path, crime_head_cd, observed_count, window_from, window_to, status, closed_by, closed_at, raised_at)
       SELECT 'RULE', $1, $2::ltree, 'PRP_THF', 3, now() - make_interval(mins => 15 * g), now() - make_interval(mins => 15 * g) + interval '15 minutes',
              CASE WHEN g % 4 = 0 THEN 'CLOSED' ELSE 'OPEN' END, CASE WHEN g % 4 = 0 THEN 'system' END, CASE WHEN g % 4 = 0 THEN now() END,
              now() - make_interval(mins => g)
         FROM generate_series(1, 120) g`,
      [ruleId, GNT1],
    );
    const p1 = (await as(app, sdpo, "GET", "/api/v1/alerts")).json();
    const p2 = (await as(app, sdpo, "GET", `/api/v1/alerts?cursor=${p1.nextCursor}`)).json();
    const p3 = (await as(app, sdpo, "GET", `/api/v1/alerts?cursor=${p2.nextCursor}`)).json();
    expect([p1.items.length, p2.items.length, p3.items.length, p3.nextCursor]).toEqual([50, 50, 20, null]);
    expect(new Set([...p1.items, ...p2.items, ...p3.items].map((x: { alertId: string }) => x.alertId)).size).toBe(120);
    expect(p1.items[0]).toMatchObject({ ruleName: "Theft in GNT1", ruleThreshold: 3, ruleWindowMinutes: 15, source: "RULE" });
    const closed = (await as(app, sdpo, "GET", "/api/v1/alerts?status=CLOSED&limit=200")).json().items;
    expect(closed).toHaveLength(30);
    expect(closed[0].closedBy).toBe("system");
    expect((await as(app, sdpo, "GET", "/api/v1/alerts?source=ANOMALY")).json().items).toHaveLength(0);
    expect((await as(app, sdpo, "GET", "/api/v1/alerts?crimeHead=PRP&limit=200")).json().items).toHaveLength(120);
    expect((await as(app, sdpo, "GET", "/api/v1/alerts?crimeHead=BOD")).json().items).toHaveLength(0);
    const from = encodeURIComponent(new Date(Date.now() - 10 * 60_000).toISOString());
    expect((await as(app, sdpo, "GET", `/api/v1/alerts?from=${from}`)).json().items.length).toBeLessThanOrEqual(10);
    expect((await as(app, sdpo, "GET", `/api/v1/alerts?nodePath=${PS1}`)).json().items).toHaveLength(0);
    const r = await as(app, sdpo, "GET", `/api/v1/alerts?nodePath=${GNT}`);
    expect([r.statusCode, r.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
  });
});
