// TS-FR011-INT-01 alert-rule part (lld/FR-011-tests.md TC-036, TC-037, TC-050, TC-051, TC-052 rule rows; AT-FR011-03/04;
// SR-RULE-CONFIG). Real throwaway kavach DB; the crime-head master is a fixed in-process source.
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BOX, CI_GNT1A, GNT, GNT1, GNT2, KRS, PS1, PS9, RANGE, as, auditRow, buildFr011App, loadReference, officer, owner as ownerPool, resetFr011, type Officer } from "./fixtures/fr011";
import { invariantViolations } from "./fixtures/invariants";

let db: pg.Pool;
let app: FastifyInstance;
let sp: Officer;
let sdpo: Officer;

const rule = (over: Record<string, unknown> = {}) => ({ name: "Theft spike", nodePath: GNT1, crimeHeads: ["PRP_THF"], windowMinutes: 1440, threshold: 5, ...over });
const box = (b: readonly number[]) => ({ type: "Polygon", coordinates: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]]] });

beforeAll(async () => {
  db = ownerPool();
  await loadReference(db);
  app = await buildFr011App();
  sp = await officer(app, "sp", GNT, "sp_gnt");
  sdpo = await officer(app, "sdpo", GNT1, "sdpo_gnt1");
});
afterAll(async () => {
  await app?.close();
  await db?.end();
  vi.unstubAllEnvs();
});
beforeEach(async () => resetFr011(db));
afterEach(async () => expect(await invariantViolations(db)).toEqual({}));

describe("rule configuration roles (TC-036, AT-FR011-03)", () => {
  it("SDPO, SP, IG, DGP → 201; CI, SHO, analyst → 403 FORBIDDEN", async () => {
    const cases: Array<[string, string, number]> = [
      ["sdpo", GNT1, 201], ["sp", GNT, 201], ["range_ig", RANGE, 201], ["dgp", "ap", 201],
      ["ci", CI_GNT1A, 403], ["sho", PS1, 403], ["analyst", GNT, 403],
    ];
    for (const [role, node, want] of cases) {
      const who = await officer(app, role, node);
      const r = await as(app, who, "POST", "/api/v1/alert-rules", rule({ nodePath: node }));
      expect([role, r.statusCode], r.body).toEqual([role, want]);
      if (want === 201) expect(r.json()).toMatchObject({ nodePath: node, ownerUserId: who.username, editable: true, enabled: true, crimeHeads: ["PRP_THF"] });
      else expect(r.json().error).toBe("FORBIDDEN");
      expect((await as(app, who, "GET", "/api/v1/alert-rules")).statusCode).toBe(want === 201 ? 200 : 403);
    }
  });
});

describe("rule area within the creator's node (TC-037, AT-FR011-04)", () => {
  it("out-of-scope node 403; area path outside node 422; polygon outside 422; invalid polygon 400; unknown head 400", async () => {
    let r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ nodePath: GNT2 }));
    expect([r.statusCode, r.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ areaPath: PS9 }));
    expect([r.statusCode, r.json().error]).toEqual([422, "ALERT_RULE_AREA_OUTSIDE_NODE"]);
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ areaGeom: box([80.45, 16.1, 80.5, 16.2]) }));
    expect([r.statusCode, r.json().error]).toEqual([422, "ALERT_RULE_AREA_OUTSIDE_NODE"]);
    const bowtie = { type: "Polygon", coordinates: [[[80.25, 16.15], [80.35, 16.25], [80.35, 16.15], [80.25, 16.25], [80.25, 16.15]]] };
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ areaGeom: bowtie }));
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ crimeHeads: ["ZZZ"] }));
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ windowMinutes: 10 }));
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ threshold: 0 }));
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ unknown: 1 }));
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    // a polygon on a node whose boundary is not loaded cannot be proven inside → refused (fail closed)
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ areaPath: PS1, areaGeom: box([80.25, 16.15, 80.35, 16.25]) }));
    expect([r.statusCode, r.json().error]).toEqual([422, "ALERT_RULE_AREA_OUTSIDE_NODE"]);
    // inside: an area path below the node; a polygon inside the GNT1 boundary
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ areaPath: PS1 }));
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ areaPath: PS1 });
    expect(BOX.GNT1[0]).toBeLessThan(80.25);
    r = await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ areaGeom: box([80.25, 16.15, 80.35, 16.25]) }));
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().areaGeom.type).toBe("MultiPolygon");
  });
});

describe("list, get, editable flag and patch (TC-050, TC-051, TC-052 rule rows)", () => {
  it("SDPO sees the GNT1 rule only, editable; the district rule is 404 for the SDPO", async () => {
    const d = (await as(app, sp, "POST", "/api/v1/alert-rules", rule({ nodePath: GNT, name: "District rule" }))).json();
    const g = (await as(app, sp, "POST", "/api/v1/alert-rules", rule({ nodePath: GNT1, name: "GNT1 rule" }))).json();
    const list = (await as(app, sdpo, "GET", "/api/v1/alert-rules")).json();
    expect(list.items.map((x: { ruleId: string }) => x.ruleId)).toEqual([g.ruleId]);
    expect(list.items[0].editable).toBe(true);
    expect((await as(app, sdpo, "GET", `/api/v1/alert-rules/${d.ruleId}`)).statusCode).toBe(404);
    const p = await as(app, sdpo, "PATCH", `/api/v1/alert-rules/${d.ruleId}`, { threshold: 9 });
    expect([p.statusCode, p.json().error]).toEqual([404, "NOT_FOUND"]);
    expect((await as(app, sp, "GET", "/api/v1/alert-rules")).json().items).toHaveLength(2);
    expect((await as(app, sdpo, "GET", `/api/v1/alert-rules?nodePath=${KRS}`)).json().error).toBe("OUT_OF_SCOPE");
    expect((await as(app, sdpo, "GET", "/api/v1/alert-rules/not-a-uuid")).statusCode).toBe(404);
  });

  it("owner patches the threshold (audited {changed:['threshold']}); a configurer below the owner patches a GNT1 rule", async () => {
    const g = (await as(app, sp, "POST", "/api/v1/alert-rules", rule({ nodePath: GNT1 }))).json();
    let r = await as(app, sp, "PATCH", `/api/v1/alert-rules/${g.ruleId}`, { threshold: 7 });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().threshold).toBe(7);
    const a = await auditRow(db, "SELECT actor_user_id, outcome, detail FROM kavach.audit_event WHERE action = 'alert_rule.update' AND detail->>'ruleId' = $1", [g.ruleId]);
    expect(a).toMatchObject({ actor_user_id: "sp_gnt", outcome: "ALLOWED", detail: { changed: ["threshold"] } });
    r = await as(app, sdpo, "PATCH", `/api/v1/alert-rules/${g.ruleId}`, { enabled: false, crimeHeads: ["PRP"] });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ enabled: false, crimeHeads: ["PRP"], ownerUserId: "sp_gnt" });
    r = await as(app, sdpo, "PATCH", `/api/v1/alert-rules/${g.ruleId}`, { areaPath: PS9 });
    expect([r.statusCode, r.json().error]).toEqual([422, "ALERT_RULE_AREA_OUTSIDE_NODE"]);
    // security review S4: narrowing the area re-checks the existing polygon against the new area
    const withGeom = (await as(app, sdpo, "POST", "/api/v1/alert-rules", rule({ areaGeom: box([80.25, 16.15, 80.35, 16.25]) }))).json();
    r = await as(app, sdpo, "PATCH", `/api/v1/alert-rules/${withGeom.ruleId}`, { areaPath: PS1 });
    expect([r.statusCode, r.json().error]).toEqual([422, "ALERT_RULE_AREA_OUTSIDE_NODE"]);
    r = await as(app, sdpo, "PATCH", `/api/v1/alert-rules/${g.ruleId}`, {});
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    const c = await auditRow(db, "SELECT actor_user_id, outcome FROM kavach.audit_event WHERE action = 'alert_rule.create' AND actor_user_id = 'sp_gnt' AND detail->>'ruleId' = $1", [g.ruleId]);
    expect(c).toMatchObject({ outcome: "ALLOWED" });
    const other = await officer(app, "sdpo", GNT2);
    const denied = await as(app, other, "POST", "/api/v1/alert-rules", rule({ nodePath: GNT1 }));
    expect(denied.statusCode).toBe(403);
    const d = await auditRow(db, "SELECT outcome FROM kavach.audit_event WHERE action = 'alert_rule.create' AND actor_user_id = $1", [other.username]);
    expect(d?.outcome).toBe("DENIED");
  });

  it("keyset pages without overlap", async () => {
    for (let i = 0; i < 5; i++) await as(app, sp, "POST", "/api/v1/alert-rules", rule({ nodePath: GNT, name: `Rule ${i}` }));
    const p1 = (await as(app, sp, "GET", "/api/v1/alert-rules?limit=3")).json();
    const p2 = (await as(app, sp, "GET", `/api/v1/alert-rules?limit=3&cursor=${p1.nextCursor}`)).json();
    expect(p1.items).toHaveLength(3);
    expect(p2.items).toHaveLength(2);
    expect(p2.nextCursor).toBeNull();
    expect(new Set([...p1.items, ...p2.items].map((x: { ruleId: string }) => x.ruleId)).size).toBe(5);
    expect((await as(app, sp, "GET", "/api/v1/alert-rules?cursor=bad!")).statusCode).toBe(400);
    // security review S3: a loose time value in an otherwise well-formed cursor is a 400, never a 500
    const loose = Buffer.from(JSON.stringify({ t: "1", i: "00000000-0000-4000-8000-000000000000" })).toString("base64url");
    expect((await as(app, sp, "GET", `/api/v1/alert-rules?cursor=${loose}`)).statusCode).toBe(400);
  });
});
