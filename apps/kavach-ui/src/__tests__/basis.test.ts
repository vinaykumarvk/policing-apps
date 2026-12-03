// LLD FR-012 §9.2 basis rule (UX VAL-013, AMB-24) and the routes used by SCR-009/010 — acceptance AT-FR012-05/06
// client side (the server and the database stay authoritative).
import { describe, expect, it } from "vitest";
import { basisStats, isBasisValid } from "../components/signoff/basis";
import { parseSignoffHash } from "../views/SignOffQueue";
import { routeFromHash } from "../routes";

describe("basis rule (AMB-24)", () => {
  it("accepts exactly 20 characters with two letter-runs (AT-FR012-05 'Area GNT1 risk okay.')", () => {
    expect(isBasisValid("Area GNT1 risk okay.")).toBe(true);
  });
  it("refuses missing, blank, 19 characters, a single run, and no letter runs", () => {
    expect(isBasisValid("")).toBe(false);
    expect(isBasisValid("   ")).toBe(false);
    expect(isBasisValid("Area GNT1 risk okay")).toBe(false); // 19
    expect(isBasisValid("Approvedwithoutcomment12")).toBe(false);
    expect(isBasisValid("123 456 789 !!! ### $$$")).toBe(false);
    expect(isBasisValid("1234567890 !!!!! 12345678")).toBe(false);
  });
  it("refuses more than 4000 characters after trimming", () => {
    expect(isBasisValid(`word ${"a".repeat(3996)}`)).toBe(false);
    expect(isBasisValid(`word ${"a".repeat(3995)}`)).toBe(true);
  });
  it("accepts Telugu with combining vowel signs (AT-FR012-06, AT-FR012-E05)", () => {
    expect(isBasisValid("ఈ సమాచారం నిజమని నేను తనిఖీ చేశాను")).toBe(true);
    expect(isBasisValid("గత వారం దొంగతనం కేసులను పరిశీలించాను, కేటాయింపు సరైనదే.")).toBe(true);
    expect(basisStats("ఈ సమాచారం నిజమని").words).toBe(2);
  });
});

describe("sign-off routes", () => {
  it("#/signoff/<app>/<uuid> is the signoff route and parses to app + output id", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(routeFromHash(`#/signoff/dopams/${id}`)).toBe("signoff");
    expect(parseSignoffHash(`#/signoff/dopams/${id}`)).toEqual({ app: "dopams", outputId: id });
    expect(parseSignoffHash(`#/signoff/other/${id}`)).toBeNull();
    expect(parseSignoffHash("#/signoff")).toBeNull();
  });
});
