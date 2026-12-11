// ADR-006 Phase 1, P1-02 (D-P1-4): platform-held domain roles. Real Postgres (TH-DB-READY): migration 007 applied by
// the template build, the store's listRolesFor / grant / revoke / listGrants, the table's constraints, the admin
// app-role routes, and the aud=kavach delegation roles read from platform_app_role(audience='kavach').
import { decodeJwt } from "jose";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCESS_TOKEN_AUDIENCES } from "../../../../packages/authz/src";
import { AppRoleInputError, createPgAppRoleStore, PLATFORM_AUDIENCE_ROLES, type AppRoleStore } from "../auth/app-role-store";
import { ADMIN_ENTITY_ROLES_GRANTED_BY, ensureAdminEntityRoles } from "../seed/admin-bootstrap";
import { cloneDb, createUser, fakeClock, harness, insertPosting, NODES, type Harness, type Persona } from "./fr008-helpers";

const clock = fakeClock();
let db: Awaited<ReturnType<typeof cloneDb>>;
let pool: Pool;
let store: AppRoleStore;
let admin: Persona;
let officer: Persona;
let other: Persona;
let h: Harness;

beforeAll(async () => {
  db = await cloneDb("app_role");
  pool = db.pool;
  store = createPgAppRoleStore(pool);
  admin = await createUser(pool, "ar-admin", "platform_administrator");
  officer = await createUser(pool, "ar-officer", "ap_officer");
  other = await createUser(pool, "ar-other", "ap_officer");
  h = await harness(pool, clock, { kavach: "https://k.test" }, { appRoleStore: store });
});

afterAll(async () => {
  await db?.drop();
});

const rows = async (userId: string) =>
  (
    await pool.query<{ audience: string; role_key: string; granted_by: string | null }>(
      "SELECT audience, role_key, granted_by FROM platform.platform_app_role WHERE user_id = $1 ORDER BY audience, role_key",
      [userId],
    )
  ).rows;

describe("migration 007 platform.platform_app_role", () => {
  it("primary key is (user_id, audience, role_key)", async () => {
    const r = await pool.query<{ cols: string }>(
      `SELECT string_agg(a.attname, ',' ORDER BY array_position(i.indkey::int2[], a.attnum)) AS cols
         FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
        WHERE i.indrelid = 'platform.platform_app_role'::regclass AND i.indisprimary`,
    );
    expect(r.rows[0].cols).toBe("user_id,audience,role_key");
  });

  it("audience CHECK accepts exactly the access-token audiences (six domains + entity-registry, read-models)", async () => {
    for (const audience of ACCESS_TOKEN_AUDIENCES) {
      await pool.query(
        "INSERT INTO platform.platform_app_role (user_id, audience, role_key) VALUES ($1, $2, $3)",
        [other.userId, audience, PLATFORM_AUDIENCE_ROLES[audience]?.[0] ?? "CHECK_PROBE"],
      );
    }
    await expect(
      pool.query("INSERT INTO platform.platform_app_role (user_id, audience, role_key) VALUES ($1, 'read-side', 'viewer')", [
        other.userId,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query("INSERT INTO platform.platform_app_role (user_id, audience, role_key) VALUES ($1, 'social_media', 'X')", [
        other.userId,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query("INSERT INTO platform.platform_app_role (user_id, audience, role_key) VALUES ($1, 'platform', 'X')", [
        other.userId,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    await pool.query("DELETE FROM platform.platform_app_role WHERE user_id = $1", [other.userId]);
  });

  it("user_id references platform.platform_user (FK) and rows cascade when the user is deleted", async () => {
    await expect(
      pool.query("INSERT INTO platform.platform_app_role (user_id, audience, role_key) VALUES ('user-nope', 'dopams', 'X')"),
    ).rejects.toMatchObject({ code: "23503" });
    const temp = await createUser(pool, "ar-temp", "ap_officer");
    await store.grant(temp.userId, "dopams", "INVESTIGATOR", null);
    await pool.query("DELETE FROM platform.platform_user_entitlement WHERE user_id = $1", [temp.userId]);
    await pool.query("DELETE FROM platform.platform_user WHERE user_id = $1", [temp.userId]);
    expect(await rows(temp.userId)).toEqual([]);
  });
});

describe("migration 010 (ADR-006 D-P5-1): entity-registry / read-models role keys", () => {
  it("entity-registry takes viewer | reviewer, read-models takes viewer only; anything else is refused by the table", async () => {
    for (const [audience, role] of [["entity-registry", "viewer"], ["entity-registry", "reviewer"], ["read-models", "viewer"]]) {
      await pool.query("INSERT INTO platform.platform_app_role (user_id, audience, role_key) VALUES ($1, $2, $3)", [
        other.userId,
        audience,
        role,
      ]);
    }
    for (const [audience, role] of [["entity-registry", "admin"], ["entity-registry", "VIEWER"], ["read-models", "reviewer"]]) {
      await expect(
        pool.query("INSERT INTO platform.platform_app_role (user_id, audience, role_key) VALUES ($1, $2, $3)", [
          other.userId,
          audience,
          role,
        ]),
      ).rejects.toMatchObject({ code: "23514" });
    }
    await pool.query("DELETE FROM platform.platform_app_role WHERE user_id = $1", [other.userId]);
  });

  it("the store refuses other role keys for the platform audiences (ROLE_KEY_INVALID) and grants the listed ones", async () => {
    await expect(store.grant(other.userId, "entity-registry", "SUPERVISOR", null)).rejects.toMatchObject({ code: "ROLE_KEY_INVALID" });
    await expect(store.grant(other.userId, "read-models", "reviewer", null)).rejects.toMatchObject({ code: "ROLE_KEY_INVALID" });
    expect(await store.grant(other.userId, "entity-registry", "reviewer", null)).toBe("GRANTED");
    expect(await store.grant(other.userId, "read-models", "viewer", null)).toBe("GRANTED");
    expect(await store.listRolesFor(other.userId, "entity-registry")).toEqual(["reviewer"]);
    expect(await store.listRolesFor(other.userId, "read-models")).toEqual(["viewer"]);
    await pool.query("DELETE FROM platform.platform_app_role WHERE user_id = $1", [other.userId]);
  });

  it("ensureAdminEntityRoles grants the bootstrap admin reviewer + viewer (entity-registry) and viewer (read-models), idempotently", async () => {
    const saved = process.env.PLATFORM_ADMIN_USERNAME;
    process.env.PLATFORM_ADMIN_USERNAME = "ar-bootstrap-admin";
    try {
      // No such user yet: a no-op.
      expect(await ensureAdminEntityRoles(pool)).toBe(0);
      // A non-admin persona with the bootstrap username gets nothing.
      const impostor = await createUser(pool, "ar-bootstrap-admin", "ap_officer");
      expect(await ensureAdminEntityRoles(pool)).toBe(0);
      expect(await rows(impostor.userId)).toEqual([]);
      await pool.query("DELETE FROM platform.platform_user_entitlement WHERE user_id = $1", [impostor.userId]);
      await pool.query("DELETE FROM platform.platform_user WHERE user_id = $1", [impostor.userId]);

      const bootstrap = await createUser(pool, "ar-bootstrap-admin", "platform_administrator");
      expect(await ensureAdminEntityRoles(pool)).toBe(3);
      const first = await rows(bootstrap.userId);
      expect(first.map((r) => [r.audience, r.role_key, r.granted_by])).toEqual([
        ["entity-registry", "reviewer", ADMIN_ENTITY_ROLES_GRANTED_BY],
        ["entity-registry", "viewer", ADMIN_ENTITY_ROLES_GRANTED_BY],
        ["read-models", "viewer", ADMIN_ENTITY_ROLES_GRANTED_BY],
      ]);
      expect(await ensureAdminEntityRoles(pool)).toBe(0);
      expect(await rows(bootstrap.userId)).toEqual(first);
      expect(await store.listRolesFor(bootstrap.userId, "entity-registry")).toEqual(["reviewer", "viewer"]);
      expect(await store.listRolesFor(bootstrap.userId, "read-models")).toEqual(["viewer"]);
      // Domain audiences untouched.
      for (const aud of ["dopams", "forensic", "social-media", "kavach", "iqw", "knowledge"]) {
        expect(await store.listRolesFor(bootstrap.userId, aud)).toEqual([]);
      }
    } finally {
      if (saved === undefined) delete process.env.PLATFORM_ADMIN_USERNAME;
      else process.env.PLATFORM_ADMIN_USERNAME = saved;
    }
  });
});

describe("AppRoleStore", () => {
  it("grant is idempotent and keeps the first granted_by; listRolesFor is per audience, sorted", async () => {
    expect(await store.grant(officer.userId, "dopams", "SUPERVISOR", "admin-1")).toBe("GRANTED");
    expect(await store.grant(officer.userId, "dopams", "INVESTIGATOR", "admin-1")).toBe("GRANTED");
    expect(await store.grant(officer.userId, "dopams", "SUPERVISOR", "admin-2")).toBe("ALREADY_GRANTED");
    expect(await store.grant(officer.userId, "social-media", "ANALYST", null)).toBe("GRANTED");
    expect(await store.listRolesFor(officer.userId, "dopams")).toEqual(["INVESTIGATOR", "SUPERVISOR"]);
    expect(await store.listRolesFor(officer.userId, "social-media")).toEqual(["ANALYST"]);
    expect(await store.listRolesFor(officer.userId, "forensic")).toEqual([]);
    expect(await store.listRolesFor(other.userId, "dopams")).toEqual([]);
    expect((await rows(officer.userId)).find((r) => r.role_key === "SUPERVISOR")?.granted_by).toBe("admin-1");
  });

  it("listRolesFor an unknown audience is [] (never throws)", async () => {
    expect(await store.listRolesFor(officer.userId, "platform")).toEqual([]);
    expect(await store.listRolesFor(officer.userId, "social_media")).toEqual([]);
  });

  it("listGrants returns every audience with ISO granted_at", async () => {
    const grants = await store.listGrants(officer.userId);
    expect(grants.map((g) => `${g.audience}/${g.roleKey}`)).toEqual([
      "dopams/INVESTIGATOR",
      "dopams/SUPERVISOR",
      "social-media/ANALYST",
    ]);
    expect(grants[0].grantedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("grant to an unknown user → USER_NOT_FOUND and no row", async () => {
    expect(await store.grant("user-missing", "dopams", "INVESTIGATOR", null)).toBe("USER_NOT_FOUND");
  });

  it("grant / revoke reject an unknown audience or malformed role key", async () => {
    await expect(store.grant(officer.userId, "platform", "X", null)).rejects.toBeInstanceOf(AppRoleInputError);
    await expect(store.grant(officer.userId, "dopams", "", null)).rejects.toMatchObject({ code: "ROLE_KEY_INVALID" });
    await expect(store.grant(officer.userId, "dopams", "bad key; drop", null)).rejects.toMatchObject({
      code: "ROLE_KEY_INVALID",
    });
    await expect(store.revoke(officer.userId, "nope", "X")).rejects.toMatchObject({ code: "AUDIENCE_UNKNOWN" });
  });

  it("revoke removes exactly one row and reports whether it existed", async () => {
    expect(await store.revoke(officer.userId, "dopams", "SUPERVISOR")).toBe(true);
    expect(await store.revoke(officer.userId, "dopams", "SUPERVISOR")).toBe(false);
    expect(await store.listRolesFor(officer.userId, "dopams")).toEqual(["INVESTIGATOR"]);
    expect(await store.listRolesFor(officer.userId, "social-media")).toEqual(["ANALYST"]);
  });
});

describe("admin app-role routes (user:manage)", () => {
  const path = (userId: string, rest = "") => `/api/v1/platform/admin/users/${encodeURIComponent(userId)}/app-roles${rest}`;

  it("POST grants (201, then 200 on repeat) with granted_by = the admin; GET lists; DELETE revokes", async () => {
    const first = await h.send("POST", path(other.userId), { audience: "forensic", role_key: "ANALYST" }, admin.userId);
    expect(first.status).toBe(201);
    const again = await h.send("POST", path(other.userId), { audience: "forensic", role_key: "ANALYST" }, admin.userId);
    expect(again.status).toBe(200);
    expect((await rows(other.userId)).map((r) => [r.audience, r.role_key, r.granted_by])).toEqual([
      ["forensic", "ANALYST", admin.userId],
    ]);
    const list = await h.get(path(other.userId), admin.userId);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { grants: Array<{ audience: string; roleKey: string }> };
    expect(body.grants.map((g) => [g.audience, g.roleKey])).toEqual([["forensic", "ANALYST"]]);
    const evidence = await pool.query(
      "SELECT 1 FROM platform.authorization_decision_evidence WHERE action = 'platform.admin.app-role:grant'",
    );
    expect(evidence.rowCount).toBeGreaterThanOrEqual(1);

    const del = await h.send("DELETE", path(other.userId, "/forensic/ANALYST"), undefined, admin.userId);
    expect(del.status).toBe(200);
    const delAgain = await h.send("DELETE", path(other.userId, "/forensic/ANALYST"), undefined, admin.userId);
    expect(delAgain.status).toBe(404);
    expect(await rows(other.userId)).toEqual([]);
  });

  it("400 for an unknown audience or bad role key, 404 for an unknown user", async () => {
    const badAud = await h.send("POST", path(other.userId), { audience: "platform", role_key: "X" }, admin.userId);
    expect(badAud.status).toBe(400);
    expect(((await badAud.json()) as { error: { code: string } }).error.code).toBe("AUDIENCE_UNKNOWN");
    const badKey = await h.send("POST", path(other.userId), { audience: "dopams", role_key: "" }, admin.userId);
    expect(((await badKey.json()) as { error: { code: string } }).error.code).toBe("ROLE_KEY_INVALID");
    const noUser = await h.send("POST", path("user-missing"), { audience: "dopams", role_key: "X" }, admin.userId);
    expect(noUser.status).toBe(404);
  });

  it("a caller without user:manage is refused (403) and nothing is written", async () => {
    const r = await h.send("POST", path(other.userId), { audience: "dopams", role_key: "X" }, officer.userId);
    expect(r.status).toBe(403);
    expect(await rows(other.userId)).toEqual([]);
  });
});

describe("aud=kavach delegation roles read platform_app_role(audience='kavach')", () => {
  // session-mode aud=kavach delegation token (the kavach launch no longer carries one, ADR-006 P1-07)
  const dlgRoles = async (userId: string) => {
    const r = await h.send("POST", "/api/v1/platform/delegation-tokens", { audience: "kavach" }, userId);
    expect(r.status).toBe(201);
    return (decodeJwt(((await r.json()) as { token: string }).token) as { roles: string[] }).roles;
  };

  it("roles are exactly the kavach rows — not the persona template or posting roles, not other audiences", async () => {
    const sp = await createUser(pool, "ar-sp-kavach", "ap_officer");
    await insertPosting(pool, { userId: sp.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-30) });
    expect(await dlgRoles(sp.userId)).toEqual([]);
    await store.grant(sp.userId, "kavach", "sp", null);
    await store.grant(sp.userId, "kavach", "analyst", null);
    await store.grant(sp.userId, "dopams", "SUPERVISOR", null);
    expect(await dlgRoles(sp.userId)).toEqual(["analyst", "sp"]);
    await store.revoke(sp.userId, "kavach", "analyst");
    expect(await dlgRoles(sp.userId)).toEqual(["sp"]);
  });
});
