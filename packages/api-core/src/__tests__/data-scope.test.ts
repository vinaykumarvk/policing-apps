// LLD FR-008 §9.2 (D-8, D-9) — resolveDataScope / scopeFilter unit cases (TC-058 predicate, TC-059/TC-061 modes).
import { describe, expect, it } from "vitest";
import { ScopeError } from "@policing-platform/authz";
import { legacyUnitEquals, pushScopeCondition, resolveDataScope, scopeFilter, unitPathPredicate } from "../auth/data-scope";

const base = { userId: "u", userType: "OFFICER", roles: [], jti: "j", unitId: "11111111-1111-1111-1111-111111111111" };

describe("resolveDataScope (D-8)", () => {
  it("direct-login session (no scopePaths) → legacy unit mode", () => {
    expect(resolveDataScope(base)).toEqual({ mode: "legacy", unitId: base.unitId });
  });
  it("SSO session with paths → path mode", () => {
    expect(resolveDataScope({ ...base, scopePaths: ["ap.rng_guntur"], tenant: "ap-police" })).toEqual({
      mode: "paths",
      paths: ["ap.rng_guntur"],
    });
  });
  it("AP SSO session without paths → SCOPE_NOT_RESOLVED (403)", () => {
    try {
      resolveDataScope({ ...base, scopePaths: [], tenant: "ap-police" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ScopeError);
      expect((e as ScopeError).code).toBe("SCOPE_NOT_RESOLVED");
      expect((e as ScopeError).statusCode).toBe(403);
    }
  });
  it("non-AP SSO session without paths → legacy unit mode (TC-061)", () => {
    expect(resolveDataScope({ ...base, scopePaths: [], tenant: "kerala-police" })).toEqual({ mode: "legacy", unitId: base.unitId });
  });
  it("malformed paths are dropped, never widened", () => {
    expect(() => resolveDataScope({ ...base, scopePaths: ["AP;DROP"], tenant: "ap-police" })).toThrowError(ScopeError);
  });
  it("no auth user → SCOPE_NOT_RESOLVED", () => {
    expect(() => resolveDataScope(undefined)).toThrowError(ScopeError);
  });
});

describe("scopeFilter / unitPathPredicate (D-9)", () => {
  it("path predicate treats unmapped units as ap", () => {
    const sql = unitPathPredicate("a.unit_id", 3);
    expect(sql).toContain("COALESCE((SELECT ou.hierarchy_path FROM organization_unit ou WHERE ou.unit_id = a.unit_id), 'ap'::ltree)");
    expect(sql).toContain("<@ ANY($3::ltree[])");
  });
  it("legacy mode returns the route's predicate unchanged", () => {
    const legacy = legacyUnitEquals("a.unit_id");
    expect(scopeFilter({ mode: "legacy", unitId: base.unitId }, "a.unit_id", 2, legacy)).toEqual({
      sql: "a.unit_id = $2::uuid",
      value: base.unitId,
    });
    expect(scopeFilter({ mode: "legacy", unitId: null }, "a.unit_id", 2, legacy)).toBeNull();
  });
  it("pushScopeCondition numbers the parameter after existing ones", () => {
    const conditions = ["x = $1"];
    const params: unknown[] = ["v"];
    expect(pushScopeCondition({ mode: "paths", paths: ["ap.rng_guntur"] }, "a.unit_id", conditions, params, legacyUnitEquals("a.unit_id"))).toBe(true);
    expect(conditions[1]).toContain("$2::ltree[]");
    expect(params).toEqual(["v", ["ap.rng_guntur"]]);
  });
});
