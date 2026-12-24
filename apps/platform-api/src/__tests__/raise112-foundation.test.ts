// RAISE-112 P02: audience raise112 with fixed roles, the ZONE level and the optional Telangana demo tree. Real Postgres.
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateEntitlement } from "../../../../packages/authz/src";
import { createPlatformAppRegistry, entitlementRequestForTenant } from "../app-registry";
import { PLATFORM_AUDIENCE_ROLES } from "../auth/app-role-store";
import { mintPlatformClaims } from "../auth/identity";
import { MOUNTED_LAUNCH_TARGETS } from "../auth/launch-routes";
import { findRoleTemplate, ROLE_TEMPLATES } from "../auth/role-templates";
import { seedHierarchy } from "../seed/hierarchy-seed";
import { cloneDb, createUser, type Persona } from "./fr008-helpers";

let db: Awaited<ReturnType<typeof cloneDb>>;
let pool: Pool;
let user: Persona;
const quiet = () => undefined;
const seed = (telanganaDemo: boolean) => seedHierarchy(pool, { telanganaDemo, log: quiet });
const activeTs = async () =>
  (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM platform.hierarchy_node WHERE path <@ 'ts' AND active")).rows[0].n;
const apPrint = async () =>
  (await pool.query("SELECT count(*)::int AS n, md5(string_agg(node_id || path::text || level || active::text, ',' ORDER BY node_id)) AS m FROM platform.hierarchy_node WHERE path <@ 'ap'")).rows[0];
const insertNode = (id: string, level: string, parent: string, path: string) =>
  pool.query("INSERT INTO platform.hierarchy_node (node_id, code, level, name_en, name_te, parent_id, path) VALUES ($1, $1, $2, $1, $1, $3, $4::ltree)", [id, level, parent, path]);

beforeAll(async () => {
  db = await cloneDb("raise112");
  pool = db.pool;
  user = await createUser(pool, "r112-user", "ap_officer");
});
afterAll(async () => {
  await db?.drop();
});

describe("audience raise112", () => {
  it("the table takes exactly the roles the code lists", async () => {
    const put = (role: string) => pool.query("INSERT INTO platform.platform_app_role (user_id, audience, role_key) VALUES ($1, 'raise112', $2)", [user.userId, role]);
    expect(PLATFORM_AUDIENCE_ROLES.raise112).toHaveLength(7);
    for (const role of PLATFORM_AUDIENCE_ROLES.raise112) await put(role);
    for (const role of ["admin", "DISPATCHER", "viewer"]) await expect(put(role)).rejects.toMatchObject({ code: "23514" });
  });
});

describe("Telangana demo tree", () => {
  it("is off by default, loads on request without touching Andhra Pradesh, and is deactivated when switched off", async () => {
    const before = await apPrint();
    expect(await activeTs()).toBe(0);
    await seed(true);
    expect(await activeTs()).toBe(16);
    expect(await apPrint()).toEqual(before);
    const levels = await pool.query<{ l: string }>("SELECT string_agg(a.level, '>' ORDER BY nlevel(a.path)) AS l FROM platform.hierarchy_node a WHERE a.path @> 'ts.com_demo.zon_2.sdv_22.ps_08'");
    expect(levels.rows[0].l).toBe("STATE>COMMISSIONERATE>ZONE>SUB_DIVISION>POLICE_STATION");
    await seed(false);
    expect(await activeTs()).toBe(0);
    expect(await apPrint()).toEqual(before);
    await seed(true);
  });

  it("a dcp can be posted to a zone", async () => {
    await pool.query("INSERT INTO platform.user_posting (posting_id, user_id, node_id, role_template, effective_from, created_by) VALUES ('r112-p', $1, 'TS_ZON_1', 'dcp', '2026-01-01', 'test')", [user.userId]);
    await expect(
      pool.query("INSERT INTO platform.user_posting (posting_id, user_id, node_id, role_template, is_additional_charge, effective_from, created_by) VALUES ('r112-q', $1, 'TS_ZON_1', 'zone_boss', true, '2026-01-01', 'test')", [user.userId]),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("level rules", () => {
  it("Andhra Pradesh keeps its structure: no zone, and no station directly under a sub-division", async () => {
    const one = async (level: string) =>
      (await pool.query<{ node_id: string; path: string }>("SELECT node_id, path::text AS path FROM platform.hierarchy_node WHERE level = $1 AND path <@ 'ap' ORDER BY node_id LIMIT 1", [level])).rows[0];
    const com = await one("COMMISSIONERATE");
    const sdv = await one("SUB_DIVISION");
    await expect(insertNode("BAD_Z", "ZONE", com.node_id, `${com.path}.bad_z`)).rejects.toThrow(/HIERARCHY_PATH_INVALID/);
    await expect(insertNode("BAD_S", "POLICE_STATION", sdv.node_id, `${sdv.path}.bad_s`)).rejects.toThrow(/HIERARCHY_PATH_INVALID/);
  });

  it("Telangana: a zone sits only under a commissionerate, and a station not directly under a zone", async () => {
    await expect(insertNode("BAD_Z2", "ZONE", "TS", "ts.bad_z2")).rejects.toThrow(/HIERARCHY_PATH_INVALID/);
    await expect(insertNode("BAD_S2", "POLICE_STATION", "TS_ZON_1", "ts.com_demo.zon_1.bad_s2")).rejects.toThrow(/HIERARCHY_PATH_INVALID/);
  });
});

describe("opening RAISE-112", () => {
  const app = createPlatformAppRegistry().find((a) => a.id === "raise112")!;
  const allowed = (templateId: string) => {
    const t = findRoleTemplate(templateId)!;
    const now = new Date();
    const claims = mintPlatformClaims({
      user: { ...t, userId: "u1", username: "u1", passwordHash: "", totpSecret: "", displayName: t.label, status: "active" },
      entitlements: t.entitlements, sessionId: "s1", mfaVerifiedAt: now.toISOString(), now,
    });
    return evaluateEntitlement(claims, { ...entitlementRequestForTenant(app, t.tenantId)!, serverVerified: true }, { now }).reason === "ALLOW";
  };
  it("only the Telangana RAISE-112 template may open it, at the fixed mount", () => {
    expect(MOUNTED_LAUNCH_TARGETS.raise112).toBe("/raise112/");
    expect(ROLE_TEMPLATES.filter((t) => allowed(t.id)).map((t) => t.id)).toEqual(["telangana_raise112_officer"]);
  });
});
