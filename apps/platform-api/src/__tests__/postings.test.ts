// TS-FR008-INT-01 (postings part) — docs/spec/ap-kavach/lld/FR-008-tests.md TC-025..TC-050, TC-055, TC-063 (platform
// side); acceptance AT-FR008-03, 04, 11, 12, 13, 14, 15, AT-FR008-E02 (server side). Real Postgres (TH-DB-READY),
// fake clock 2026-12-02T04:30:00Z (10:00 IST) shared by the gateway and the platform app (D-2).
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decodeJwt } from "jose";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgAppRoleStore } from "../auth/app-role-store";
import { cloneDb, createUser, fakeClock, harness, insertPosting, NODES, type Harness, type Persona } from "./fr008-helpers";

const REPO = resolve(__dirname, "../../../..");
const clock = fakeClock();
let db: Awaited<ReturnType<typeof cloneDb>>;
let pool: Pool;
let h: Harness;
let admin: Persona;
let dgp: Persona;

const postingsPath = (userId: string, postingId?: string) =>
  `/api/v1/platform/admin/users/${encodeURIComponent(userId)}/postings${postingId ? `/${encodeURIComponent(postingId)}` : ""}`;
const create = (userId: string, body: unknown, as: Persona = admin) => h.send("POST", postingsPath(userId), body, as.userId);
const patch = (userId: string, postingId: string, body: unknown, as: Persona = admin) =>
  h.send("PATCH", postingsPath(userId, postingId), body, as.userId);
const count = async (userId: string) =>
  (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM platform.user_posting WHERE user_id = $1", [userId])).rows[0].n;
const errorCode = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;

let seq = 0;
const officer = (label: string) => createUser(pool, `${label}-${++seq}`, "ap_officer");

beforeAll(async () => {
  db = await cloneDb("postings");
  pool = db.pool;
  h = await harness(pool, clock, { dopams: "https://d.test" });
  admin = await createUser(pool, "p-admin", "platform_administrator");
  dgp = await createUser(pool, "p-dgp", "ap_officer");
  await insertPosting(pool, { userId: dgp.userId, nodeId: NODES.AP, role: "dgp", from: "2026-01-01" });
});

afterAll(async () => {
  await db?.drop();
});

describe("POST postings (API-PLAT-004, T-UP-01)", () => {
  it("TC-025 happy path → 201 ACTIVE and an audit entry with who/what/when (AT-FR008-15)", async () => {
    const sp = await officer("p-sp-gnt");
    const r = await create(sp.userId, { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.today() });
    expect(r.status).toBe(201);
    const { posting } = (await r.json()) as { posting: Record<string, unknown> };
    expect(posting).toMatchObject({
      userId: sp.userId,
      nodeId: NODES.GUNTUR,
      nodePath: "ap.rng_guntur.dst_2814",
      nodeNameEn: "Guntur",
      nodeNameTe: "గుంటూరు",
      roleTemplate: "sp",
      isAdditionalCharge: false,
      effectiveFrom: clock.today(),
      effectiveTo: null,
      status: "ACTIVE",
      createdBy: admin.userId,
    });
    expect(String(posting.postingId)).toMatch(/^pst-[0-9a-f-]{36}$/);
    const evidence = await pool.query<{ action: string; outcome: string; occurred_at: Date; claims_snapshot: { subject: { user_id: string } }; resource: { detail: Record<string, unknown> } }>(
      "SELECT action, outcome, occurred_at, claims_snapshot, resource FROM platform.authorization_decision_evidence WHERE action = 'platform.admin.posting:create' AND resource->'detail'->>'posting_id' = $1",
      [posting.postingId],
    );
    expect(evidence.rowCount).toBe(1);
    const row = evidence.rows[0];
    expect(row.outcome).toBe("allow");
    expect(row.claims_snapshot.subject.user_id).toBe(admin.userId);
    expect(new Date(row.occurred_at).toISOString()).toBe(clock.now().toISOString());
    expect(row.resource.detail).toEqual({
      user_id: sp.userId,
      posting_id: posting.postingId,
      node_id: NODES.GUNTUR,
      node_path: "ap.rng_guntur.dst_2814",
      role_template: "sp",
      is_additional_charge: false,
      effective_from: clock.today(),
      effective_to: null,
    });
  });

  it("TC-026 future start → SCHEDULED", async () => {
    const u = await officer("t26");
    const r = await create(u.userId, { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.day(3) });
    expect(r.status).toBe(201);
    expect(((await r.json()) as { posting: { status: string } }).posting.status).toBe("SCHEDULED");
  });

  it("TC-027 non-admin refused (AT-FR008-15) → 403, no row, denial recorded", async () => {
    const u = await officer("t27");
    const r = await create(u.userId, { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.today() }, dgp);
    expect(r.status).toBe(403);
    expect(await errorCode(r)).toBe("USER_MANAGE_PERMISSION_REQUIRED");
    expect(await count(u.userId)).toBe(0);
    const denial = await pool.query(
      "SELECT 1 FROM platform.authorization_decision_evidence WHERE outcome = 'deny' AND reason = 'USER_MANAGE_PERMISSION_REQUIRED' AND path = $1",
      [postingsPath(u.userId)],
    );
    expect(denial.rowCount).toBe(1);
    const anon = await h.send("POST", postingsPath(u.userId), { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.today() });
    expect(anon.status).toBe(401);
    expect(await errorCode(anon)).toBe("AUTH_REQUIRED");
  });

  it("TC-028 unknown property / impossible date → 400 ADMIN_BODY_INVALID", async () => {
    const u = await officer("t28");
    const base = { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.today() };
    for (const body of [{ ...base, foo: 1 }, { ...base, effectiveFrom: "2026-02-30" }, "not json", [], { ...base, isAdditionalCharge: "yes" }]) {
      const r = await create(u.userId, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(await errorCode(r)).toBe("ADMIN_BODY_INVALID");
    }
    expect(await count(u.userId)).toBe(0);
  });

  it("TC-029 unknown role → 400 ROLE_TEMPLATE_UNKNOWN", async () => {
    const u = await officer("t29");
    const r = await create(u.userId, { nodeId: NODES.GUNTUR, roleTemplate: "constable", effectiveFrom: clock.today() });
    expect(r.status).toBe(400);
    expect(await errorCode(r)).toBe("ROLE_TEMPLATE_UNKNOWN");
  });

  it("TC-030 back-dated start (D-4) and TC-031 to < from → 400 POSTING_DATES_INVALID", async () => {
    const u = await officer("t30");
    const back = await create(u.userId, { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.day(-1) });
    expect(back.status).toBe(400);
    expect(await errorCode(back)).toBe("POSTING_DATES_INVALID");
    const inverted = await create(u.userId, { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.day(5), effectiveTo: clock.day(2) });
    expect(inverted.status).toBe(400);
    expect(await errorCode(inverted)).toBe("POSTING_DATES_INVALID");
    expect(await count(u.userId)).toBe(0);
  });

  it("TC-032 unknown user / unknown node / inactive node → 404", async () => {
    const body = { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.today() };
    const noUser = await create("nope", body);
    expect(noUser.status).toBe(404);
    expect(await errorCode(noUser)).toBe("USER_NOT_FOUND");
    const u = await officer("t32");
    const noNode = await create(u.userId, { ...body, nodeId: "NOPE" });
    expect(noNode.status).toBe(404);
    expect(await errorCode(noNode)).toBe("HIERARCHY_NODE_NOT_FOUND");
    await pool.query("UPDATE platform.hierarchy_node SET active = false WHERE node_id = '2818'");
    try {
      const inactive = await create(u.userId, { ...body, nodeId: "2818" });
      expect(inactive.status).toBe(404);
      expect(await errorCode(inactive)).toBe("HIERARCHY_NODE_NOT_FOUND");
    } finally {
      await pool.query("UPDATE platform.hierarchy_node SET active = true WHERE node_id = '2818'");
    }
    expect(await count(u.userId)).toBe(0);
  });

  it("TC-033 role/level mismatch (AT-FR008-E02 server side) → 400 POSTING_ROLE_LEVEL_MISMATCH", async () => {
    const u = await officer("t33");
    const r = await create(u.userId, { nodeId: NODES.GUNTUR, roleTemplate: "sho", effectiveFrom: clock.today() });
    expect(r.status).toBe(400);
    expect(await errorCode(r)).toBe("POSTING_ROLE_LEVEL_MISMATCH");
  });

  it("TC-034 overlapping substantive → 409 with the conflicting posting (AT-FR008-14); TC-035 additional charge may overlap (AT-FR008-13)", async () => {
    const u = await officer("t34");
    const first = await create(u.userId, { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.today() });
    const active = ((await first.json()) as { posting: { postingId: string } }).posting.postingId;
    const second = await create(u.userId, { nodeId: NODES.KRISHNA, roleTemplate: "sp", effectiveFrom: clock.day(2) });
    expect(second.status).toBe(409);
    const body = (await second.json()) as { error: { code: string; conflict: Record<string, unknown> } };
    expect(body.error.code).toBe("POSTING_OVERLAP");
    expect(body.error.conflict).toEqual({
      postingId: active,
      nodeId: NODES.GUNTUR,
      nodeNameEn: "Guntur",
      nodeNameTe: "గుంటూరు",
      effectiveFrom: clock.today(),
      effectiveTo: null,
    });
    expect(await count(u.userId)).toBe(1);
    const additional = await create(u.userId, {
      nodeId: NODES.PALNADU,
      roleTemplate: "sp",
      effectiveFrom: clock.today(),
      isAdditionalCharge: true,
    });
    expect(additional.status).toBe(201);
    expect(await count(u.userId)).toBe(2);
  });

  it("TC-036 concurrent substantive creates → exactly one 201 and one 409", async () => {
    const u = await officer("t36");
    const results = await Promise.all([
      create(u.userId, { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: clock.day(1) }),
      create(u.userId, { nodeId: NODES.KRISHNA, roleTemplate: "sp", effectiveFrom: clock.day(1) }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(await errorCode(loser)).toBe("POSTING_OVERLAP");
    expect(await count(u.userId)).toBe(1);
  });
});

describe("PATCH postings (API-PLAT-005, T-UP-03/04/05)", () => {
  it("TC-037 end an ACTIVE posting immediately (to = yesterday) → ENDED, audited", async () => {
    const u = await officer("t37");
    const id = await insertPosting(pool, { userId: u.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-10) });
    const r = await patch(u.userId, id, { effectiveTo: clock.day(-1), reason: "transfer" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { posting: { status: string; effectiveTo: string } }).posting).toMatchObject({
      status: "ENDED",
      effectiveTo: clock.day(-1),
    });
    const ev = await pool.query<{ resource: { detail: Record<string, unknown> } }>(
      "SELECT resource FROM platform.authorization_decision_evidence WHERE action = 'platform.admin.posting:end' AND resource->'detail'->>'posting_id' = $1",
      [id],
    );
    expect(ev.rowCount).toBe(1);
    expect(ev.rows[0].resource.detail).toMatchObject({ old_effective_to: null, new_effective_to: clock.day(-1), reason: "transfer", status: "ENDED" });
  });

  it("TC-038 shorten an ACTIVE posting, still active (T-UP-05); TC-039 extending it is refused", async () => {
    const u = await officer("t38");
    const id = await insertPosting(pool, { userId: u.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-3), to: clock.day(30) });
    const shorten = await patch(u.userId, id, { effectiveTo: clock.day(10) });
    expect(shorten.status).toBe(200);
    expect(((await shorten.json()) as { posting: { status: string } }).posting.status).toBe("ACTIVE");
    const extend = await patch(u.userId, id, { effectiveTo: clock.day(20) });
    expect(extend.status).toBe(409);
    expect(await errorCode(extend)).toBe("POSTING_HISTORY_IMMUTABLE");
    const row = await pool.query("SELECT to_char(effective_to, 'YYYY-MM-DD') AS t FROM platform.user_posting WHERE posting_id = $1", [id]);
    expect(row.rows[0].t).toBe(clock.day(10));
  });

  it("TC-040 an ENDED posting is immutable", async () => {
    const u = await officer("t40");
    const id = await insertPosting(pool, { userId: u.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-30), to: clock.day(-5) });
    const r = await patch(u.userId, id, { effectiveTo: clock.day(-6) });
    expect(r.status).toBe(409);
    expect(await errorCode(r)).toBe("POSTING_HISTORY_IMMUTABLE");
  });

  it("TC-041 correct a SCHEDULED posting (T-UP-04); TC-042 to < from refused", async () => {
    const u = await officer("t41");
    const id = await insertPosting(pool, { userId: u.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(5), to: clock.day(10) });
    const r = await patch(u.userId, id, { effectiveTo: clock.day(40) });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { posting: { status: string } }).posting.status).toBe("SCHEDULED");
    const bad = await patch(u.userId, id, { effectiveTo: clock.day(4) });
    expect(bad.status).toBe(400);
    expect(await errorCode(bad)).toBe("POSTING_DATES_INVALID");
  });

  it("TC-043 another user's posting through a different user's path → 404 POSTING_NOT_FOUND", async () => {
    const a = await officer("t43a");
    const b = await officer("t43b");
    const id = await insertPosting(pool, { userId: a.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-2) });
    const r = await patch(b.userId, id, { effectiveTo: clock.day(-1) });
    expect(r.status).toBe(404);
    expect(await errorCode(r)).toBe("POSTING_NOT_FOUND");
  });

  it("TC-044 PATCH body with an extra field → 400, row unchanged", async () => {
    const u = await officer("t44");
    const id = await insertPosting(pool, { userId: u.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-2) });
    const r = await patch(u.userId, id, { effectiveTo: clock.day(-1), nodeId: NODES.KRISHNA });
    expect(r.status).toBe(400);
    expect(await errorCode(r)).toBe("ADMIN_BODY_INVALID");
    const row = await pool.query("SELECT node_id, effective_to FROM platform.user_posting WHERE posting_id = $1", [id]);
    expect(row.rows[0]).toEqual({ node_id: NODES.GUNTUR, effective_to: null });
  });

  it("API-PLAT-011 DELETE cancels only SCHEDULED postings (T-UP-06), audited", async () => {
    const u = await officer("t-cancel");
    const scheduled = await insertPosting(pool, { userId: u.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(5), to: clock.day(6) });
    const active = await insertPosting(pool, { userId: u.userId, nodeId: NODES.KRISHNA, role: "sp", from: clock.day(-1), to: clock.day(1) });
    const refused = await h.send("DELETE", postingsPath(u.userId, active), "", admin.userId);
    expect(refused.status).toBe(409);
    expect(await errorCode(refused)).toBe("POSTING_HISTORY_IMMUTABLE");
    const ok = await h.send("DELETE", postingsPath(u.userId, scheduled), "", admin.userId);
    expect(ok.status).toBe(204);
    expect(await count(u.userId)).toBe(1);
    const ev = await pool.query(
      "SELECT 1 FROM platform.authorization_decision_evidence WHERE action = 'platform.admin.posting:cancel' AND resource->'detail'->>'posting_id' = $1",
      [scheduled],
    );
    expect(ev.rowCount).toBe(1);
    const asDgp = await h.send("DELETE", postingsPath(u.userId, active), "", dgp.userId);
    expect(asDgp.status).toBe(403);
  });
});

describe("Status, listing and claims", () => {
  it("TC-045 status follows the IST calendar date, not UTC (D-2)", async () => {
    const local = fakeClock("2026-12-02T19:00:00Z"); // = 2026-12-03 00:30 IST
    const lh = await harness(pool, local);
    const u = await officer("t45");
    const r = await lh.send("POST", postingsPath(u.userId), { nodeId: NODES.GUNTUR, roleTemplate: "sp", effectiveFrom: "2026-12-03" }, admin.userId);
    expect(r.status).toBe(201);
    expect(((await r.json()) as { posting: { status: string } }).posting.status).toBe("ACTIVE");
  });

  it("TC-046 list: newest effective_from first, statuses derived", async () => {
    const u = await officer("t46");
    await insertPosting(pool, { userId: u.userId, nodeId: NODES.KRISHNA, role: "sp", from: clock.day(-40), to: clock.day(-20) });
    await insertPosting(pool, { userId: u.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-19), to: clock.day(5) });
    await insertPosting(pool, { userId: u.userId, nodeId: NODES.PALNADU, role: "sp", from: clock.day(6) });
    const r = await h.get(postingsPath(u.userId), admin.userId);
    expect(r.status).toBe(200);
    const { postings } = (await r.json()) as { postings: Array<{ nodeId: string; status: string }> };
    expect(postings.map((p) => [p.nodeId, p.status])).toEqual([
      [NODES.PALNADU, "SCHEDULED"],
      [NODES.GUNTUR, "ACTIVE"],
      [NODES.KRISHNA, "ENDED"],
    ]);
    const missing = await h.get(postingsPath("nope"), admin.userId);
    expect(missing.status).toBe(404);
    expect(await errorCode(missing)).toBe("USER_NOT_FOUND");
    expect((await h.get(postingsPath(u.userId), dgp.userId)).status).toBe(403);
  });

  it("TC-047 claims carry paths + postings; TC-048 me/scope (AT-FR008-04, AT-FR008-13)", async () => {
    const sp = await officer("p-sp-gnt-claims");
    await insertPosting(pool, { userId: sp.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-30) });
    await insertPosting(pool, { userId: sp.userId, nodeId: NODES.PALNADU, role: "sp", from: clock.day(-2), additional: true });
    const me = await h.get("/api/v1/platform/me", sp.userId);
    expect(me.status).toBe(200);
    const claims = (await me.json()) as {
      jurisdiction: { scope: string; paths: string[] };
      postings: Array<{ path: string; rank: string; rank_level: number; designation: string; additionalCharge: boolean }>;
    };
    expect(claims.jurisdiction).toEqual({ scope: "district", paths: ["ap.rng_guntur.dst_2814", "ap.rng_guntur.dst_2815"] });
    expect(claims.postings).toEqual([
      { path: "ap.rng_guntur.dst_2814", rank: "SP", rank_level: 4, designation: "Superintendent of Police, Guntur", additionalCharge: false },
      { path: "ap.rng_guntur.dst_2815", rank: "SP", rank_level: 4, designation: "Superintendent of Police, Palnadu", additionalCharge: true },
    ]);

    const scope = await h.get("/api/v1/platform/me/scope", sp.userId);
    expect(scope.status).toBe(200);
    const body = (await scope.json()) as {
      userId: string;
      paths: string[];
      scope: string;
      rankLevel: number;
      primaryPosting: { nodeId: string; isAdditionalCharge: boolean };
      postings: unknown[];
      resolvedAt: string;
    };
    expect(body).toMatchObject({
      userId: sp.userId,
      paths: ["ap.rng_guntur.dst_2814", "ap.rng_guntur.dst_2815"],
      scope: "district",
      rankLevel: 4,
      resolvedAt: clock.now().toISOString(),
    });
    expect(body.primaryPosting).toMatchObject({ nodeId: NODES.GUNTUR, isAdditionalCharge: false });
    expect(body.postings).toHaveLength(2);
  });

  it("TC-049 a future posting grants nothing until its first day (AT-FR008-11)", async () => {
    const local = fakeClock();
    const lh = await harness(pool, local);
    const u = await officer("p-nopost");
    await insertPosting(pool, { userId: u.userId, nodeId: NODES.KRISHNA, role: "sp", from: local.day(1) });
    const before = (await (await lh.get("/api/v1/platform/me", u.userId)).json()) as { jurisdiction: { paths: string[]; scope: string } };
    expect(before.jurisdiction.paths).toEqual([]);
    expect(before.jurisdiction.scope).toBe("state"); // stored ap_officer scope (D-11); data APIs refuse without paths
    local.advanceMinutes(24 * 60);
    const after = (await (await lh.get("/api/v1/platform/me", u.userId)).json()) as { jurisdiction: { paths: string[] } };
    expect(after.jurisdiction.paths).toEqual(["ap.rng_eluru.dst_2812"]);
  });

  it("TC-050 role templates list the 11 posting roles = RLR-POSTING (AT-FR008-03)", async () => {
    const r = await h.get("/api/v1/platform/admin/users/role-templates", admin.userId);
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      templates: Array<{ id: string }>;
      posting_roles: Array<{ id: string; node_levels: string[]; rank_level: number | null }>;
    };
    const contract = rlrPosting();
    expect(body.posting_roles.map((p) => p.id).sort()).toEqual(Object.keys(contract).sort());
    expect(body.posting_roles).toHaveLength(11);
    for (const role of body.posting_roles) {
      expect([role.node_levels, role.rank_level], role.id).toEqual([contract[role.id].nodeLevels, contract[role.id].rankLevel]);
    }
    const ids = body.templates.map((t) => t.id);
    expect(ids).toContain("platform_administrator");
    expect(ids).toEqual(expect.arrayContaining(["ap_officer", "ap_analyst"]));
    expect(body.posting_roles.map((p) => p.id)).not.toContain("platform_administrator");
  });
});

// ADR-006 P1-07: scope reaches a domain through the access token (the launch no longer carries one). Same TC-055 /
// TC-063 expectations, read from the pp_at_dopams token the platform token endpoint mints.
describe("Access-token scope (TC-055, TC-063 platform side)", () => {
  let th: Harness;
  beforeAll(async () => {
    th = await harness(pool, clock, { dopams: "https://d.test" }, { appRoleStore: createPgAppRoleStore(pool) });
  });
  const accessClaims = async (userId: string) => {
    const r = await th.send("POST", "/api/v1/platform/auth/token", { audience: "dopams" }, userId);
    expect(r.status).toBe(200);
    const line = (r.headers.getSetCookie?.() ?? [r.headers.get("set-cookie") ?? ""]).find((c) => c.startsWith("pp_at_dopams="))!;
    return decodeJwt(line.split(";")[0].slice("pp_at_dopams=".length)) as {
      scope: { tenant: string; nodes: string[] };
      postings: unknown[];
    };
  };
  const dopamsEntitlement = [{ module: "dopams", domain: "dopams", permissions: ["case:read", "evidence:metadata-read"] }];
  const grantDopams = (userId: string) => createPgAppRoleStore(pool).grant(userId, "dopams", "SUPERVISOR", null);

  it("TC-055 the dopams access token carries the tenant, scope nodes and postings", async () => {
    const sp = await createUser(pool, "p-sp-gnt-launch", "ap_officer", dopamsEntitlement);
    await grantDopams(sp.userId);
    await insertPosting(pool, { userId: sp.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-30) });
    const claims = await accessClaims(sp.userId);
    expect(claims.scope.tenant).toBe("ap-police");
    expect(claims.scope.nodes).toEqual(["ap.rng_guntur.dst_2814"]);
    expect(claims.postings).toEqual([
      { path: "ap.rng_guntur.dst_2814", rank: "SP", rank_level: 4, designation: "Superintendent of Police, Guntur", additionalCharge: false },
    ]);
  });

  it("TC-063 ending the only posting removes the scope from the next token (AT-FR008-12)", async () => {
    const u = await createUser(pool, "p-ended", "ap_officer", dopamsEntitlement);
    await grantDopams(u.userId);
    const id = await insertPosting(pool, { userId: u.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-30) });
    expect((await accessClaims(u.userId)).scope.nodes).toEqual(["ap.rng_guntur.dst_2814"]);
    const ended = await patch(u.userId, id, { effectiveTo: clock.day(-1) });
    expect(ended.status).toBe(200);
    const after = await accessClaims(u.userId);
    expect(after.scope.nodes).toEqual([]);
    expect(after.postings).toEqual([]);
  });
});

describe("SQL invariants over the postings written by this suite", () => {
  it("role/level and no-overlap invariants hold", async () => {
    const roleLevel = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM platform.user_posting u JOIN platform.hierarchy_node n ON n.node_id = u.node_id
        WHERE u.role_template <> 'analyst' AND NOT (
          (u.role_template='dgp' AND n.level='STATE') OR (u.role_template='addl_dgp' AND n.level IN ('STATE','STATEWIDE_UNIT'))
          OR (u.role_template IN ('range_ig','range_dig') AND n.level IN ('RANGE','COMMISSIONERATE'))
          OR (u.role_template='cp' AND n.level='DISTRICT') OR (u.role_template='sp' AND n.level IN ('DISTRICT','STATEWIDE_UNIT'))
          OR (u.role_template IN ('sdpo','acp') AND n.level='SUB_DIVISION') OR (u.role_template='ci' AND n.level='CIRCLE')
          OR (u.role_template='sho' AND n.level='POLICE_STATION'))`,
    );
    expect(roleLevel.rows[0].n).toBe(0);
    const overlap = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM platform.user_posting a JOIN platform.user_posting b ON a.user_id=b.user_id AND a.posting_id<b.posting_id
        WHERE NOT a.is_additional_charge AND NOT b.is_additional_charge
          AND daterange(a.effective_from, COALESCE(a.effective_to,'infinity'),'[]') && daterange(b.effective_from, COALESCE(b.effective_to,'infinity'),'[]')`,
    );
    expect(overlap.rows[0].n).toBe(0);
  });
});

/** RLR-POSTING read from contracts/auth-matrix.yaml (the oracle), without a YAML dependency. */
function rlrPosting(): Record<string, { nodeLevels: string[]; rankLevel: number | null }> {
  const text = readFileSync(join(REPO, "docs/spec/ap-kavach/contracts/auth-matrix.yaml"), "utf8");
  const start = text.indexOf("id: RLR-POSTING");
  const block = text.slice(text.indexOf("  levels:\n", start) + "  levels:\n".length, text.indexOf("\nrank_ladder:", start));
  const out: Record<string, { nodeLevels: string[]; rankLevel: number | null }> = {};
  let role = "";
  let inLevels = false;
  for (const line of block.split("\n")) {
    const roleMatch = /^ {4}([a-z_]+):\s*$/.exec(line);
    if (roleMatch) {
      role = roleMatch[1];
      out[role] = { nodeLevels: [], rankLevel: null };
      inLevels = false;
      continue;
    }
    const levels = /^ {6}node_levels:\s*(\S*)\s*$/.exec(line);
    if (levels) {
      inLevels = levels[1] === "";
      if (levels[1] === "any") out[role].nodeLevels = ["any"];
      continue;
    }
    const item = /^ {6}- ([A-Z_]+)\s*$/.exec(line);
    if (item && inLevels) {
      out[role].nodeLevels.push(item[1]);
      continue;
    }
    const rank = /^ {6}rank_level:\s*(\S+)\s*$/.exec(line);
    if (rank) {
      out[role].rankLevel = rank[1] === "null" ? null : Number(rank[1]);
      inLevels = false;
    }
  }
  return out;
}
