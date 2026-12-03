// KAVACH registry entry and launch (LLD FR-008 §6, §16 step 6; AP KAVACH P09) — FR-008-tests TC-051, TC-052, TC-053,
// TC-054; TS-FR012-INT-02 "launch for kavach delivers launch token + aud=kavach token (900 s) in the fragment"; TC-018
// kavach row (registry mirrored in platform.app_registry). Real Postgres (TH-DB-READY), per-run Ed25519 key, fake clock.
import { decodeJwt, decodeProtectedHeader } from "jose";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJwksResolver, verifyDelegationToken, verifyPlatformToken } from "../../../../packages/authz/src";
import { publicKeysJson } from "../../../../packages/authz/src/__tests__/helpers";
import { createPlatformAppRegistry } from "../app-registry";
import { delegationRolesFor } from "../auth/gateway";
import { delegationLaunchTtl } from "../auth/launch-routes";
import { cloneDb, createUser, fakeClock, harness, insertPosting, NODES, type Harness, type Persona } from "./fr008-helpers";

const KAVACH_TARGET = "https://k.test";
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
  withTarget = await harness(pool, clock, { kavach: KAVACH_TARGET });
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

function fragmentOf(location: string): URLSearchParams {
  return new URLSearchParams(new URL(location).hash.slice(1));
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

describe("TC-052 kavach launch fragment (TS-FR012-INT-02 launch part)", () => {
  it("302 to https://k.test/#sso=<launch>&dlg=<delegation>; no query; launch a=kavach, j, postings; dlg aud=kavach, exp−iat = 900, sub = u", async () => {
    const r = await withTarget.get("/domains/kavach", spGnt.userId);
    expect(r.status).toBe(302);
    const location = r.headers.get("location")!;
    expect(location.startsWith(`${KAVACH_TARGET}/#sso=`)).toBe(true);
    expect(new URL(location).search).toBe("");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    const frag = fragmentOf(location);
    const launch = frag.get("sso")!;
    const dlg = frag.get("dlg")!;
    expect(decodeProtectedHeader(launch)).toMatchObject({ alg: "EdDSA", kid: withTarget.pair.kid, typ: "launch+jwt" });
    expect(decodeProtectedHeader(dlg)).toMatchObject({ alg: "EdDSA", kid: withTarget.pair.kid, typ: "dlg+jwt" });

    const jwks = createJwksResolver({ publicKeysJson: publicKeysJson(withTarget.pair) })!;
    const claims = await verifyPlatformToken(launch, { kind: "launch", expectedAud: "kavach", jwks, now: clock.now() });
    expect(claims.a).toBe("kavach");
    expect(claims.u).toBe("p-sp-gnt-kavach");
    expect(claims.j).toEqual(["ap.rng_guntur.dst_2814"]);
    expect(claims.postings).toEqual([
      { path: "ap.rng_guntur.dst_2814", rank: "SP", rank_level: 4, designation: "Superintendent of Police, Guntur", additionalCharge: false },
    ]);

    const p = decodeJwt(dlg) as { iat: number; exp: number; aud: string; sub: string; roles: string[]; jurisdiction: string[] };
    expect(p.aud).toBe("kavach");
    expect(p.exp - p.iat).toBe(900);
    expect(p.sub).toBe(claims.u);
    expect(p.jurisdiction).toEqual(claims.j);
    const principal = await verifyDelegationToken(dlg, "kavach", jwks, clock.now());
    expect(principal.username).toBe(claims.u);
    expect(principal.postings).toEqual(claims.postings);
    // the user's role-template id plus each active posting's role_template (FR-008 §6.2)
    expect(principal.roles).toEqual(["ap_officer", "sp"]);
  });

  it("other apps keep their single-token fragment (no dlg)", async () => {
    const dopams = await createUser(pool, "p-sp-gnt-dopams", "ap_officer", [
      { module: "dopams", domain: "dopams", permissions: ["case:read", "evidence:metadata-read"] },
    ]);
    await insertPosting(pool, { userId: dopams.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-30) });
    const r = await (await harness(pool, clock, { dopams: "https://d.test" })).get("/domains/dopams", dopams.userId);
    expect(r.status).toBe(302);
    const frag = fragmentOf(r.headers.get("location")!);
    expect(frag.get("sso")).toBeTruthy();
    expect(frag.has("dlg")).toBe(false);
  });
});

describe("TC-053 kavach launch without a configured target", () => {
  it("503 HTML page, no token minted (no Location, no fragment); launch evidence recorded", async () => {
    const before = await pool.query("SELECT count(*)::int AS n FROM platform.authorization_decision_evidence");
    const r = await withoutTarget.get("/domains/kavach", spGnt.userId);
    expect(r.status).toBe(503);
    expect(r.headers.get("location")).toBeNull();
    const html = await r.text();
    expect(html).not.toMatch(/#sso=|dlg=|eyJ/);
    const after = await pool.query("SELECT count(*)::int AS n FROM platform.authorization_decision_evidence");
    expect(after.rows[0].n).toBe(before.rows[0].n + 1);
  });
});

describe("TC-054 kavach launch, AP user without postings", () => {
  it("launch allowed (state-level module launch, D-11) → 302 with j = [] and a delegation token without jurisdiction", async () => {
    const r = await withTarget.get("/domains/kavach", noPost.userId);
    expect(r.status).toBe(302);
    const frag = fragmentOf(r.headers.get("location")!);
    const launch = decodeJwt(frag.get("sso")!) as { j: string[]; postings: unknown[] };
    expect(launch.j).toEqual([]);
    expect(launch.postings).toEqual([]);
    const dlg = decodeJwt(frag.get("dlg")!) as { jurisdiction: string[]; roles: string[] };
    expect(dlg.jurisdiction).toEqual([]);
    expect(dlg.roles).toEqual(["ap_officer"]);
    // the kavach-api exchange then answers 403 SCOPE_NOT_RESOLVED (apps/kavach-api platform-sso.test.ts TC-030a/TC-060)
  });
});

describe("delegation launch helpers", () => {
  it("roles: template id from the persona plus posting role templates, de-duplicated", () => {
    expect(delegationRolesFor("platform_admin", [])).toEqual(["platform_administrator"]);
    expect(delegationRolesFor("ap_officer", ["sp", "sp", "sdpo"])).toEqual(["ap_officer", "sp", "sdpo"]);
    expect(delegationRolesFor("not_a_template_persona", ["sho"])).toEqual(["sho"]); // unknown persona signs no role
  });

  it("DELEGATION_LAUNCH_TTL_SECONDS: 1..900, default and anything else 900", () => {
    expect(delegationLaunchTtl(undefined)).toBe(900);
    expect(delegationLaunchTtl("300")).toBe(300);
    expect(delegationLaunchTtl("901")).toBe(900);
    expect(delegationLaunchTtl("0")).toBe(900);
    expect(delegationLaunchTtl("5m")).toBe(900);
  });
});
