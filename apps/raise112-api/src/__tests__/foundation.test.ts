// RAISE-112 P02: the role-by-field table, area and assignment limits, sign-in, versions and the audit chain. Real Postgres.
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { FIELD_ROLES, RAISE_ROLES, viewFor, type IncidentData, type RaiseRole } from "../access";
import { buildRaiseApp } from "../app";
import { canRewriteAudit } from "../audit";
import { saveIncident } from "../incidents";

const N = "ts.com_demo.zon_1";
const STATION = `${N}.sdv_11.ps_01`;
// The approved requirements, section 1, written out by hand: full | masked | purpose | - (not shown).
const COLS = ["category", "callerPhone", "transcript", "callTakerNotes", "place", "description", "vehicle", "weapon", "safetyWarning", "suspectLeads", "classification", "facts", "timeline", "risk", "score"] as const;
const TABLE: Record<RaiseRole, string> = {
  call_taker: "full full full full full full full full full - full full full full full",
  dispatcher: "full full full full full full full full full - full full full full full",
  first_responder: "full - - - full full full full full - - - - full -",
  investigating_officer: "full full full full full full full full full purpose full full full full full",
  supervisor: "full masked full full full full full full full purpose full full full full full",
  command_centre: "full masked full full full full full full full - full full full full full",
  administrator: "",
};
const DATA: Required<IncidentData> = {
  category: "chain_snatching", callerPhone: "+91 90000 12345", transcript: "made-up call text", callTakerNotes: "note", place: { text: "Demo Market" },
  description: "two people on a motorcycle", vehicle: "black motorcycle", weapon: "knife", safetyWarning: ["weapon_seen"], suspectLeads: [{ name: "Demo Person" }],
  classification: { category: "chain_snatching", origin: "RULES", confidence: 80, second: null, suggested: null }, facts: [], timeline: [],
  risk: { band: "ORANGE", calculated: null, safetyRule: null, confidenceBand: "LOW" }, score: { score: 60 } as IncidentData["score"] & object,
};

let pool: pg.Pool;
let app: FastifyInstance;
let incidentId: string;
const user = (role: string) => `user-${role}`;
const token = (roles: string[], nodes = [N], u = user(roles[0]), audience = "raise112", tenant = "telangana-police") =>
  mintTestAccessToken({ audience, sub: u, username: u, roles, tenant, nodes });
const call = async (method: "GET" | "POST", url: string, bearer?: string, payload?: object) =>
  app.inject({ method, url, headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, ...(payload ? { payload } : {}) });
const view = async (bearer: string, body: object = {}, id = incidentId) => call("POST", `/api/v1/incidents/${id}/view`, bearer, body);
const lastAudit = async () => (await pool.query("SELECT * FROM raise112.audit_event ORDER BY position DESC LIMIT 1")).rows[0];
const input = (v: number, ref = "D-1", areaPath = STATION) => ({ source: "demo-112", sourceRef: ref, sourceVersion: v, areaPath, receivedAt: "2026-12-24T10:00:00Z", data: DATA });
const assign = (id: string, role: RaiseRole) =>
  pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, $2, $3, 'test')", [id, user(role), role]);

beforeAll(async () => {
  expect(process.env.RAISE112_DATABASE_URL, "run npm run test:db").toBeTruthy();
  pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL, max: 6 });
  await ensureTestPlatformKey();
  app = await buildRaiseApp({ pool, logger: false });
});
afterAll(async () => {
  await app?.close();
  await pool?.end();
});
beforeEach(async () => {
  await pool.query("DELETE FROM raise112.incident");
  incidentId = (await saveIncident(pool, input(1))).incidentId;
  await assign(incidentId, "first_responder");
  await assign(incidentId, "investigating_officer");
});

describe("role by field", () => {
  it("the test table names every role and field", () => {
    expect(Object.keys(TABLE).sort()).toEqual([...RAISE_ROLES].sort());
    expect([...COLS].sort()).toEqual(Object.keys(FIELD_ROLES).sort());
  });

  it.each(RAISE_ROLES)("%s sees exactly the approved fields", async (role) => {
    const t = await token([role]);
    const expected = TABLE[role].split(" ").filter(Boolean);
    for (const purpose of [undefined, "Checking leads for case D-1"]) {
      const r = await view(t, purpose ? { purpose } : {});
      if (expected.length === 0) {
        expect(r.statusCode).toBe(404);
        continue;
      }
      expect(r.statusCode).toBe(200);
      const body = r.json();
      COLS.forEach((f, i) => {
        const shown = expected[i] === "full" || expected[i] === "masked" || (expected[i] === "purpose" && purpose);
        if (!shown) {
          expect(body.data, `${role}.${f}`).not.toHaveProperty(f);
          expect(body.withheld).toContain(f);
        } else expect(body.data[f], `${role}.${f}`).toEqual(expected[i] === "masked" ? "******45" : DATA[f]);
      });
      expect(body.purposeNeededFor).toEqual(expected[9] === "purpose" && !purpose ? ["suspectLeads"] : []);
    }
  });

  it("a field nobody listed is left out", () => {
    expect(viewFor([...RAISE_ROLES], { religion: "x" } as unknown as IncidentData, "purpose").data).toEqual({});
  });

  it("the answer does not tell whether hidden fields exist", () => {
    expect(viewFor(["first_responder"], {}, null).withheld).toEqual(viewFor(["first_responder"], DATA, null).withheld);
  });

  it("a padded, short or unprintable reason, and an odd id, are refused with 400", async () => {
    const t = await token(["supervisor"]);
    for (const purpose of ["a    ", "    ", "", "reason\u0000x"]) expect((await view(t, { purpose })).statusCode, JSON.stringify(purpose)).toBe(400);
    expect((await view(t, {}, `urn:uuid:${incidentId}`)).statusCode).toBe(400);
  });

  it("the list carries only short fields", async () => {
    const r = await call("GET", "/api/v1/incidents", await token(["investigating_officer"]));
    expect(Object.keys(r.json().incidents[0].data).sort()).toEqual(["category", "place", "risk", "safetyWarning", "score", "weapon"]);
  });
});

describe("area and assignment", () => {
  it("another zone, a look-alike path and no scope see nothing; the answer matches a missing incident", async () => {
    const missing = await view(await token(["dispatcher"]), {}, "00000000-0000-4000-8000-000000000000");
    for (const nodes of [["ts.com_demo.zon_2"], ["ts.com_demo.zon"], ["ap"], []]) {
      const t = await token(["dispatcher"], nodes);
      expect((await call("GET", "/api/v1/incidents", t)).json().incidents).toEqual([]);
      const r = await view(t);
      expect([r.statusCode, r.json().error.code]).toEqual([404, missing.json().error.code]);
    }
  });

  it.each(["first_responder", "investigating_officer"] as const)("%s opens only assigned incidents, and only inside the posting", async (role) => {
    const other = (await saveIncident(pool, input(1, "D-2"))).incidentId;
    const t = await token([role]);
    expect((await call("GET", "/api/v1/incidents", t)).json().incidents.map((i: { incidentId: string }) => i.incidentId)).toEqual([incidentId]);
    expect((await view(t, {}, other)).statusCode).toBe(404);
    expect((await view(await token([role], ["ts.com_demo.zon_2"]))).statusCode).toBe(404);
  });

  it("a second role does not widen an incident it was not assigned for", async () => {
    const other = (await saveIncident(pool, input(1, "D-2"))).incidentId;
    const t = await token(["command_centre", "investigating_officer"], [N], user("investigating_officer"));
    const r = (await view(t, { purpose: "Checking leads" }, other)).json();
    expect(r.data).not.toHaveProperty("suspectLeads");
    expect(r.data.callerPhone).toBe("******45");
  });
});

describe("sign-in", () => {
  it("refuses no token and another app's token", async () => {
    expect((await call("GET", "/api/v1/incidents")).statusCode).toBe(401);
    const r = await call("GET", "/api/v1/incidents", await token(["dispatcher"], [N], "u", "kavach"));
    expect([r.statusCode, r.json().error.code]).toEqual([401, "TOKEN_AUDIENCE"]);
  });

  it("another police force is refused everywhere, on the record, even with a role and a posting", async () => {
    for (const [role, method, url] of [["dispatcher", "GET", "/api/v1/incidents"], ["dispatcher", "POST", `/api/v1/incidents/${incidentId}/view`], ["administrator", "GET", "/api/v1/audit/check"], ["dispatcher", "GET", "/api/v1/auth/me"]] as const) {
      const r = await call(method, url, await token([role], ["ts"], "ap-user", "raise112", "andhra-police"), method === "POST" ? {} : undefined);
      expect(r.statusCode, url).toBe(403);
      expect(await lastAudit()).toMatchObject({ actor_id: "ap-user", action: "TENANT_CHECK", outcome: "DENIED" });
    }
  });

  it("answers are never kept by the browser", async () => {
    expect((await call("GET", "/api/v1/incidents", await token(["dispatcher"]))).headers["cache-control"]).toBe("no-store");
  });

  it("health is public", async () => {
    expect((await call("GET", "/health")).statusCode).toBe(200);
    expect((await call("GET", "/ready")).statusCode).toBe(200);
  });
});

describe("versions (AC-01-2)", () => {
  it("the same or an older version is ignored, a newer one updates, and history is kept", async () => {
    expect((await saveIncident(pool, input(1))).outcome).toBe("IGNORED");
    expect(await saveIncident(pool, { ...input(3), data: { ...DATA, weapon: "none" } })).toEqual({ incidentId, outcome: "UPDATED" });
    expect((await saveIncident(pool, input(2))).outcome).toBe("IGNORED");
    const r = await pool.query("SELECT source_version::int AS v, data->>'weapon' AS w FROM raise112.incident_version WHERE incident_id = $1 ORDER BY 1", [incidentId]);
    expect(r.rows).toEqual([{ v: 1, w: "knife" }, { v: 3, w: "none" }]);
  });

  it("ten copies sent at once make one incident", async () => {
    const out = await Promise.all(Array.from({ length: 10 }, () => saveIncident(pool, input(1, "D-9"))));
    expect(new Set(out.map((o) => o.incidentId)).size).toBe(1);
    expect(out.filter((o) => o.outcome === "CREATED")).toHaveLength(1);
  });
});

describe("audit", () => {
  it("records who, what and why for allowed and refused views, without call content", async () => {
    await view(await token(["supervisor"]), { purpose: "Weekly review of D-1" });
    const ok = await lastAudit();
    expect(ok).toMatchObject({ actor_id: user("supervisor"), action: "INCIDENT_VIEW", entity_id: incidentId, outcome: "ALLOWED", purpose: "Weekly review of D-1" });
    expect(JSON.stringify(ok)).not.toMatch(/12345|made-up call|Demo Person|Demo Market/);
    await view(await token(["supervisor"], ["ts.com_demo.zon_2"]));
    expect(await lastAudit()).toMatchObject({ outcome: "DENIED", entity_id: incidentId });
  });

  it("shows nothing when the view cannot be recorded", async () => {
    await pool.query("ALTER TABLE raise112.audit_event ADD CONSTRAINT tmp_block CHECK (action <> 'INCIDENT_VIEW') NOT VALID");
    try {
      const r = await view(await token(["dispatcher"]));
      expect(r.statusCode).toBe(500);
      expect(r.body).not.toContain("Demo Market");
    } finally {
      await pool.query("ALTER TABLE raise112.audit_event DROP CONSTRAINT tmp_block");
    }
  });

  it("the serving login is told apart from one that could rewrite the trail", async () => {
    expect(await canRewriteAudit(pool)).toBe(true); // the test login owns the tables
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("CREATE ROLE r112_plain NOLOGIN");
      await c.query("GRANT USAGE ON SCHEMA raise112 TO r112_plain; GRANT SELECT, INSERT ON raise112.audit_event TO r112_plain; SET LOCAL ROLE r112_plain");
      expect(await canRewriteAudit(c as unknown as pg.Pool)).toBe(false);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("only an administrator checks the chain; parallel writes keep it whole", async () => {
    const t = await token(["dispatcher"]);
    await Promise.all(Array.from({ length: 12 }, () => view(t)));
    expect((await call("GET", "/api/v1/audit/check", t)).statusCode).toBe(403);
    const r = (await call("GET", "/api/v1/audit/check", await token(["administrator"]))).json();
    expect(r).toMatchObject({ intact: true, firstBad: null });
    expect(r.events).toBeGreaterThanOrEqual(13);
  });

  it("refuses change, delete and truncate, and finds each kind of tampering by someone with full database rights", async () => {
    for (let i = 0; i < 4; i++) await view(await token(["dispatcher"]));
    for (const sql of ["UPDATE raise112.audit_event SET actor_id = 'x'", "DELETE FROM raise112.audit_event", "TRUNCATE raise112.audit_event"])
      await expect(pool.query(sql)).rejects.toThrow(/AUDIT_APPEND_ONLY/);
    const c = await pool.connect();
    const top = Number((await lastAudit()).position);
    const tamper = async (sql: string) => {
      await c.query("BEGIN");
      await c.query("ALTER TABLE raise112.audit_event DISABLE TRIGGER USER");
      await c.query(sql);
      const bad = (await c.query("SELECT first_bad::int AS b FROM raise112.audit_verify()")).rows[0].b;
      await c.query("ROLLBACK");
      return bad;
    };
    try {
      for (const set of ["actor_id = 'x'", "purpose = 'y'", "outcome = 'DENIED'", "at = at + interval '1 second'", `detail = '{"a":1}'`, "actor_roles = '{supervisor}'"])
        expect(await tamper(`UPDATE raise112.audit_event SET ${set} WHERE position = ${top - 2}`), set).toBe(top - 2);
      expect(await tamper(`DELETE FROM raise112.audit_event WHERE position = ${top - 2}`)).toBe(top - 1);
      expect(await tamper("SELECT 1")).toBeNull();
    } finally {
      c.release();
    }
  });
});
