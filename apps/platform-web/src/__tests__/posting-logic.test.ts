// LLD FR-008 §11.2 client rules (UX VAL-019..021, D-2, AT-FR008-E02) — pure helpers behind PostingEditor.
import { describe, expect, it } from "vitest";
import type { Posting } from "../platform-api";
import {
  DEFAULT_POSTING_ROLES,
  addDays,
  defaultEndDate,
  findSubstantiveOverlap,
  isIsoDate,
  rolesForLevel,
  splitPostings,
  todayIst,
} from "../posting-logic";

function posting(over: Partial<Posting>): Posting {
  return {
    postingId: "p1",
    userId: "u",
    nodeId: "2814",
    nodePath: "ap.rng_guntur.dst_2814",
    roleTemplate: "sp",
    isAdditionalCharge: false,
    effectiveFrom: "2026-11-01",
    effectiveTo: null,
    status: "ACTIVE",
    createdBy: "admin",
    createdAt: "2026-11-01T00:00:00Z",
    ...over,
  };
}

describe("posting-logic", () => {
  it("offers only CI and Analyst at a CIRCLE node (AT-FR008-E02)", () => {
    expect(rolesForLevel(DEFAULT_POSTING_ROLES, "CIRCLE").map((r) => r.id)).toEqual(["ci", "analyst"]);
    expect(rolesForLevel(DEFAULT_POSTING_ROLES, "STATEWIDE_UNIT").map((r) => r.id)).toEqual(["addl_dgp", "sp", "analyst"]);
  });

  it("computes the IST calendar date (D-2)", () => {
    expect(todayIst(new Date("2026-12-02T19:00:00Z"))).toBe("2026-12-03");
    expect(todayIst(new Date("2026-12-02T04:30:00Z"))).toBe("2026-12-02");
  });

  it("validates real calendar dates", () => {
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("2026-12-02")).toBe(true);
    expect(addDays("2026-12-01", -1)).toBe("2026-11-30");
  });

  it("finds a substantive overlap but ignores additional charges and ended postings", () => {
    const list = [
      posting({}),
      posting({ postingId: "p2", isAdditionalCharge: true }),
      posting({ postingId: "p3", status: "ENDED", effectiveTo: "2026-10-31", effectiveFrom: "2026-01-01" }),
    ];
    expect(findSubstantiveOverlap(list, "2026-12-05", null)?.postingId).toBe("p1");
    expect(findSubstantiveOverlap([posting({ effectiveTo: "2026-12-01" })], "2026-12-02", null)).toBeNull();
  });

  it("defaults the end date to yesterday, or the start for a later posting", () => {
    expect(defaultEndDate({ effectiveFrom: "2026-11-01" }, "2026-12-02")).toBe("2026-12-01");
    expect(defaultEndDate({ effectiveFrom: "2026-12-05" }, "2026-12-02")).toBe("2026-12-05");
  });

  it("splits current and history newest first", () => {
    const { current, history } = splitPostings([
      posting({ postingId: "old", status: "ENDED", effectiveFrom: "2025-01-01" }),
      posting({ postingId: "new", status: "ENDED", effectiveFrom: "2026-01-01" }),
      posting({ postingId: "now" }),
    ]);
    expect(current.map((p) => p.postingId)).toEqual(["now"]);
    expect(history.map((p) => p.postingId)).toEqual(["new", "old"]);
  });
});
