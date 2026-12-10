// KAVACH registry entry and launch (LLD FR-008 §6, §16 step 6; AP KAVACH P09) — FR-008-tests TC-051, TC-052, TC-053,
// TC-054 (launch part rewritten by ADR-006 P1-07: no token in the launch URL); TC-018
// kavach row (registry mirrored in platform.app_registry). Real Postgres (TH-DB-READY), per-run Ed25519 key, fake clock.
import { decodeJwt, decodeProtectedHeader } from "jose";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJwksResolver, verifyDelegationToken } from "../../../../packages/authz/src";
import { publicKeysJson } from "../../../../packages/authz/src/__tests__/helpers";
import { createPlatformAppRegistry } from "../app-registry";
import { delegationRolesFor } from "../auth/gateway";
import { cloneDb, createUser, fakeClock, harness, insertPosting, NODES, type Harness, type Persona } from "./fr008-helpers";

/** ADR-006 D-P2-4: kavach launches to its same-origin mount; a configured PLATFORM_LAUNCH_TARGETS entry is ignored. */
const KAVACH_TARGET = "/kavach/";
const PLATFORM_ORIGIN = "https://platform.test";
let db: Awaited<ReturnType<typeof cloneDb>>;
let pool: Pool;
const clock = fakeClock();
let withTarget: Harness;
let withoutTarget: Harness;
let spGnt: Persona;
let noPost: Persona;
let pbOfficer: Persona;

beforeAll(async () => {
  db = await cloneDb("kavach_launch");
  pool = db.pool;
  withTarget = await harness(pool, clock, { kavach: "https://k.test" });
  withoutTarget = await harness(pool, clock, {});
  spGnt = await createUser(pool, "p-sp-gnt-kavach", "ap_officer");
  await insertPosting(pool, { userId: spGnt.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-30) });
  noPost = await createUser(pool, "p-nopost-kavach", "ap_officer");
  pbOfficer = await createUser(pool, "p-pb-io", "investigating_officer");
});
afterAll(async () => {
  await db?.drop();
});

interface AppView {
  id: string;
  launch_url?: string;
  launch_block_reason?: string;
}

async function appsFor(userId: string): Promise<AppView[]> {
  const r = await withTarget.get("/api/v1/platform/apps?limit=100", userId);
  expect(r.status).toBe(200);
  return ((await r.json()) as { apps: AppView[] }).apps;
}

describe("TC-051 kavach registry entry (AT-FR008-16)", () => {
  it("validated registry contains kavach (pilot, /domains/kavach, platform claim gate P15-)", () => {
    const kavach = createPlatformAppRegistry().find((a) => a.id === "kavach");
    expect(kavach).toMatchObject({
      module: "kavach",
      domain: "kavach",
      label: "AP KAVACH",
      state: "pilot",
      launch_url: "/domains/kavach",
      platform_claim_gate: { status: "passed", server_side_enforced: true, evidence_ref: "P15-kavach-platform-sso" },
    });
  });

  it("GET /api/v1/platform/apps as P-SP-GNT → kavach with launch_url /domains/kavach; a PB persona without the kavach entitlement gets no launch URL", async () => {
    const sp = (await appsFor(spGnt.userId)).find((a) => a.id === "kavach");
    expect(sp?.launch_url).toBe("/domains/kavach");
    const pb = (await appsFor(pbOfficer.userId)).find((a) => a.id === "kavach");
    expect(pb?.launch_url).toBeUndefined();
    expect(pb?.launch_block_reason).toBe("ENTITLEMENT_DENIED");
  });

  it("TC-018 (kavach row): platform.app_registry mirrors the entry and passes the live CHECKs", async () => {
    const row = await pool.query(
      "SELECT launch_url, state, platform_claim_gate_status, server_side_claims_enforced, gate_evidence_ref FROM platform.app_registry WHERE app_id = 'kavach'",
    );
    expect(row.rows).toEqual([
      { launch_url: "/domains/kavach", state: "pilot", platform_claim_gate_status: "passed", server_side_claims_enforced: true, gate_evidence_ref: "P15-kavach-platform-sso" },
    ]);
  });
});

// ADR-006 P1-07: the kavach launch carries no token (it used to put a launch token and a dlg+jwt in the fragment).
// The aud=kavach delegation token's content is still minted in session mode, asserted here with the same expectations.
async function sessionDelegation(userId: string): Promise<string> {
  const r = await withTarget.send("POST", "/api/v1/platform/delegation-tokens", { audience: "kavach" }, userId);
  expect(r.status).toBe(201);
  return ((await r.json()) as { token: string }).token;
}

describe("TC-052 kavach launch (ADR-006 P1-07: no token in the URL)", () => {
  it("302 to the same-origin mount /kavach/ (configured https://k.test ignored), no fragment and no query", async () => {
    const r = await withTarget.get("/domains/kavach", spGnt.userId);
    expect(r.status).toBe(302);
    const location = r.headers.get("location")!;
    expect(location).toBe(KAVACH_TARGET);
    expect(new URL(location, PLATFORM_ORIGIN).origin).toBe(PLATFORM_ORIGIN);
    expect(new URL(location, PLATFORM_ORIGIN).hash).toBe("");
    expect(new URL(location, PLATFORM_ORIGIN).search).toBe("");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("session-mode aud=kavach delegation token: exp−iat = 900, sub = username, jurisdiction + postings + roles", async () => {
    const dlg = await sessionDelegation(spGnt.userId);
    expect(decodeProtectedHeader(dlg)).toMatchObject({ alg: "EdDSA", kid: withTarget.pair.kid, typ: "dlg+jwt" });
    const p = decodeJwt(dlg) as { iat: number; exp: number; aud: string; sub: string; roles: string[]; jurisdiction: string[] };
    expect(p.aud).toBe("kavach");
    expect(p.exp - p.iat).toBe(900);
    expect(p.sub).toBe("p-sp-gnt-kavach");
    expect(p.jurisdiction).toEqual(["ap.rng_guntur.dst_2814"]);
    const jwks = createJwksResolver({ publicKeysJson: publicKeysJson(withTarget.pair) })!;
    const principal = await verifyDelegationToken(dlg, "kavach", jwks, clock.now());
    expect(principal.username).toBe("p-sp-gnt-kavach");
    expect(principal.postings).toEqual([
      { path: "ap.rng_guntur.dst_2814", rank: "SP", rank_level: 4, designation: "Superintendent of Police, Guntur", additionalCharge: false },
    ]);
    // the user's role-template id plus each active posting's role_template (FR-008 §6.2)
    expect(principal.roles).toEqual(["ap_officer", "sp"]);
  });

  it("other apps are plain redirects too", async () => {
    const dopams = await createUser(pool, "p-sp-gnt-dopams", "ap_officer", [
      { module: "dopams", domain: "dopams", permissions: ["case:read", "evidence:metadata-read"] },
    ]);
    await insertPosting(pool, { userId: dopams.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-30) });
    const r = await (await harness(pool, clock, { dopams: "https://d.test" })).get("/domains/dopams", dopams.userId);
    expect(r.status).toBe(302);
    // ADR-006 D-P2-4: the configured https://d.test is ignored; dopams launches to its mount
    expect(r.headers.get("location")).toBe("/dopams/");
  });
});

// ADR-006 D-P2-4 removed the "kavach launch without a configured target → 503" behaviour: kavach's target is the
// same-origin mount, fixed in code, so it no longer depends on PLATFORM_LAUNCH_TARGETS.
describe("TC-053 kavach launch without a configured target", () => {
  it("302 to /kavach/ (fixed in code), no token in the URL; launch evidence recorded", async () => {
    const before = await pool.query("SELECT count(*)::int AS n FROM platform.authorization_decision_evidence");
    const r = await withoutTarget.get("/domains/kavach", spGnt.userId);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(KAVACH_TARGET);
    expect(r.headers.get("location")).not.toMatch(/#sso=|dlg=|eyJ/);
    const after = await pool.query("SELECT count(*)::int AS n FROM platform.authorization_decision_evidence");
    expect(after.rows[0].n).toBe(before.rows[0].n + 1);
  });
});

describe("TC-054 kavach launch, AP user without postings", () => {
  it("launch allowed (state-level module launch, D-11) → 302; its delegation token has no jurisdiction", async () => {
    const r = await withTarget.get("/domains/kavach", noPost.userId);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(KAVACH_TARGET);
    const dlg = decodeJwt(await sessionDelegation(noPost.userId)) as { jurisdiction: string[]; postings: unknown[]; roles: string[] };
    expect(dlg.jurisdiction).toEqual([]);
    expect(dlg.postings).toEqual([]);
    expect(dlg.roles).toEqual(["ap_officer"]);
  });
});

describe("delegation role helper", () => {
  it("roles: template id from the persona plus posting role templates, de-duplicated", () => {
    expect(delegationRolesFor("platform_admin", [])).toEqual(["platform_administrator"]);
    expect(delegationRolesFor("ap_officer", ["sp", "sp", "sdpo"])).toEqual(["ap_officer", "sp", "sdpo"]);
    expect(delegationRolesFor("not_a_template_persona", ["sho"])).toEqual(["sho"]); // unknown persona signs no role
  });
});
