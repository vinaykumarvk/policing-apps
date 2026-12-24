// TS-FR008-UNIT-01 — LLD FR-008 §8 (docs/spec/ap-kavach/lld/FR-008-tests.md TC-001..TC-009).
import { describe, expect, it } from "vitest";
import fixtures from "../../../../docs/spec/auth-claim-fixtures.json";
import { AP_POSTING_ROLES, POSTING_ROLE_IDS, roleAllowedAtLevel, type PostingRole } from "../ap-roles";
import { JURISDICTION_SCOPES, type PlatformClaims, validatePlatformClaims } from "../claims";
import { evaluateEntitlement, type EntitlementRequest } from "../entitlements";
import {
  ScopeError,
  assertWithinScope,
  isWithinScope,
  postingClaim,
  requireScope,
  resolveScopePaths,
  scopeForLevel,
} from "../scope";

const NOW = "2026-07-01T18:45:00Z";
const GNT = "ap.rng_guntur.dst_2814";
const KRS = "ap.rng_eluru.dst_2812";

function baseClaim(): PlatformClaims {
  const persona = (fixtures as { personas: Array<{ id: string; claim: PlatformClaims }> }).personas.find((p) => p.id === "io");
  if (!persona) throw new Error("fixture io missing");
  return JSON.parse(JSON.stringify(persona.claim)) as PlatformClaims;
}

function apClaim(scope: PlatformClaims["jurisdiction"]["scope"], paths?: string[]): PlatformClaims {
  const c = baseClaim();
  c.jurisdiction = { country: "IN", state: "AP", districts: [], police_stations: [], scope, ...(paths ? { paths } : {}) };
  return c;
}

describe("TC-001 jurisdiction scope enum widened additively", () => {
  it("accepts the seven scope values and rejects others with the exact issue text", () => {
    expect([...JURISDICTION_SCOPES]).toEqual(["station", "circle", "subdivision", "district", "range", "state", "national"]);
    for (const scope of ["station", "district", "state", "national", "circle", "subdivision", "range"] as const) {
      const result = validatePlatformClaims(apClaim(scope), { now: NOW });
      expect(result.valid, scope).toBe(true);
    }
    const bad = apClaim("state");
    (bad.jurisdiction as { scope: string }).scope = "county";
    const result = validatePlatformClaims(bad, { now: NOW });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.issues).toContain(
        "jurisdiction.scope must be station, circle, subdivision, district, range, state, or national",
      );
    }
  });
});

describe("TC-002 jurisdiction.paths validation", () => {
  it("valid paths, invalid labels, too many entries, and absent (legacy) paths", () => {
    expect(validatePlatformClaims(apClaim("range", ["ap.rng_guntur"]), { now: NOW }).valid).toBe(true);

    const upper = validatePlatformClaims(apClaim("range", ["AP.X"]), { now: NOW });
    expect(upper.valid).toBe(false);
    if (!upper.valid) expect(upper.issues).toContain("jurisdiction.paths must be ltree paths");

    const many = Array.from({ length: 65 }, (_, i) => `ap.n${i}`);
    const tooMany = validatePlatformClaims(apClaim("range", many), { now: NOW });
    expect(tooMany.valid).toBe(false);
    if (!tooMany.valid) expect(tooMany.issues).toContain("jurisdiction.paths must be ltree paths");

    const legacy = validatePlatformClaims(baseClaim(), { now: NOW });
    expect(legacy.valid).toBe(true);
    if (legacy.valid) expect(legacy.claims.jurisdiction.paths).toBeUndefined();
  });
});

describe("TC-003 isWithinScope = ltree <@", () => {
  it("descendant-or-self with label boundaries", () => {
    expect(isWithinScope("ap.rng_guntur.dst_2814", ["ap.rng_guntur"])).toBe(true);
    expect(isWithinScope("ap.rng_gunturx", ["ap.rng_guntur"])).toBe(false);
    expect(isWithinScope("ap", ["ap.rng_guntur"])).toBe(false);
    expect(isWithinScope("ap.rng_guntur", [])).toBe(false);
    expect(isWithinScope("ap.rng_guntur", ["ap.rng_guntur"])).toBe(true);
  });

  it("assertWithinScope / requireScope throw ScopeError codes", () => {
    expect(() => assertWithinScope(KRS, [GNT])).toThrowError(ScopeError);
    try {
      assertWithinScope(KRS, [GNT]);
    } catch (e) {
      expect((e as ScopeError).code).toBe("OUT_OF_SCOPE");
    }
    expect(() => assertWithinScope(`${GNT}.sdv_281401`, [GNT])).not.toThrow();
    for (const empty of [undefined, []]) {
      try {
        requireScope(empty);
        expect.unreachable();
      } catch (e) {
        expect((e as ScopeError).code).toBe("SCOPE_NOT_RESOLVED");
      }
    }
    expect(requireScope([GNT])).toEqual([GNT]);
  });
});

describe("TC-004 resolveScopePaths union + reduction (D-5, AMB-13)", () => {
  it("absorbs covered paths and orders by nlevel then lexical", () => {
    expect(
      resolveScopePaths([{ path: "ap.rng_guntur.dst_2814" }, { path: "ap.rng_guntur" }, { path: "ap.rng_eluru.dst_2812" }]),
    ).toEqual(["ap.rng_guntur", "ap.rng_eluru.dst_2812"]);
    expect(resolveScopePaths([])).toEqual([]);
    expect(resolveScopePaths([{ path: KRS }, { path: GNT }, { path: GNT }])).toEqual([KRS, GNT]);
  });
});

describe("TC-005 posting claim rank table (D-6 = RLR-POSTING)", () => {
  const expected: Record<PostingRole, [number | null, string | null]> = {
    dgp: [7, "DGP"],
    addl_dgp: [6, "ADDL_DGP"],
    range_ig: [5, "IGP"],
    range_dig: [5, "DIGP"],
    cp: [4, "CP"],
    dcp: [4, "DCP"],
    sp: [4, "SP"],
    sdpo: [3, "SDPO"],
    acp: [3, "ACP"],
    ci: [2, "CI"],
    sho: [1, "SHO"],
    analyst: [null, null],
  };
  it("covers 12 roles with the RLR-POSTING rank levels and codes", () => {
    expect([...POSTING_ROLE_IDS].sort()).toEqual(Object.keys(expected).sort());
    for (const role of POSTING_ROLE_IDS) {
      const claim = postingClaim({ path: GNT, role_template: role, is_additional_charge: false, name_en: "Guntur" });
      expect([claim.rank_level, claim.rank], role).toEqual(expected[role]);
      expect(AP_POSTING_ROLES[role].rankLevel).toBe(expected[role][0]);
    }
  });
  it("designation and additional charge", () => {
    expect(postingClaim({ path: GNT, role_template: "sp", is_additional_charge: false, name_en: "Guntur" })).toEqual({
      path: GNT,
      rank: "SP",
      rank_level: 4,
      designation: "Superintendent of Police, Guntur",
      additionalCharge: false,
    });
    const analyst = postingClaim({ path: GNT, role_template: "analyst", is_additional_charge: true, name_en: "Guntur" });
    expect(analyst.rank).toBeNull();
    expect(analyst.rank_level).toBeNull();
    expect(analyst.additionalCharge).toBe(true);
  });
  it("scopeForLevel maps node levels to claim scopes (§7.1)", () => {
    expect(scopeForLevel("STATE")).toBe("state");
    expect(scopeForLevel("STATEWIDE_UNIT")).toBe("state");
    expect(scopeForLevel("RANGE")).toBe("range");
    expect(scopeForLevel("COMMISSIONERATE")).toBe("range");
    expect(scopeForLevel("DISTRICT")).toBe("district");
    expect(scopeForLevel("SUB_DIVISION")).toBe("subdivision");
    expect(scopeForLevel("CIRCLE")).toBe("circle");
    expect(scopeForLevel("POLICE_STATION")).toBe("station");
  });
});

describe("TC-006 roleAllowedAtLevel", () => {
  it("matches RLR-POSTING", () => {
    expect(roleAllowedAtLevel("sho", "DISTRICT", "ap.x")).toBe(false);
    expect(roleAllowedAtLevel("ci", "CIRCLE", "ap.x")).toBe(true);
    expect(roleAllowedAtLevel("analyst", "POLICE_STATION", "ap.x")).toBe(true);
    expect(roleAllowedAtLevel("sp", "STATEWIDE_UNIT", "ap.x")).toBe(true);
    expect(roleAllowedAtLevel("cp", "STATEWIDE_UNIT", "ap.x")).toBe(false);
    expect(roleAllowedAtLevel("cp", "COMMISSIONERATE", "ap.cpt_vjwd")).toBe(false);
    expect(roleAllowedAtLevel("cp", "COMMISSIONERATE", "ts.com_demo")).toBe(true);
  });
});

function moduleRequest(jurisdiction: EntitlementRequest["jurisdiction"]): EntitlementRequest {
  return {
    module: "dopams",
    domain: "dopams",
    permission: "case:read",
    org_id: "mohali-district",
    unit_id: "narcotics-cell-mohali",
    jurisdiction,
    requiredClearance: "confidential",
    assignment: { case_id: "CASE-DOPAMS-001" },
    purpose: "investigation",
    requireMfa: true,
    serverVerified: true,
  };
}

describe("TC-008 state-level module request (D-11)", () => {
  it("allows an AP district-scope claim with paths; denies with paths []", () => {
    const allowed = evaluateEntitlement(apClaim("district", [GNT]), moduleRequest({ country: "IN", state: "AP" }), { now: NOW });
    expect(allowed.allowed).toBe(true);
    const denied = evaluateEntitlement(apClaim("district", []), moduleRequest({ country: "IN", state: "AP" }), { now: NOW });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) expect(denied.reason).toBe("JURISDICTION_DENIED");
  });
});

describe("TC-009 path request (D-11)", () => {
  it("denies a path outside the posting paths; allows a descendant", () => {
    const outside = evaluateEntitlement(apClaim("district", [GNT]), moduleRequest({ country: "IN", state: "AP", path: KRS }), {
      now: NOW,
    });
    expect(outside.allowed).toBe(false);
    const inside = evaluateEntitlement(
      apClaim("district", [GNT]),
      moduleRequest({ country: "IN", state: "AP", path: `${GNT}.sdv_281401` }),
      { now: NOW },
    );
    expect(inside.allowed).toBe(true);
  });
  it("circle/subdivision/range scopes never match a district request", () => {
    for (const scope of ["circle", "subdivision", "range"] as const) {
      const d = evaluateEntitlement(apClaim(scope, [GNT]), moduleRequest({ country: "IN", state: "AP", district: "Guntur" }), {
        now: NOW,
      });
      expect(d.allowed, scope).toBe(false);
    }
  });
});
