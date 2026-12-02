/** FR-002-tests TC-004 (AC-002-5, THR-FR002-DETERMINISM verhoeff_valid_ids = 0; AT-FR002-09 at the 10 000 scale). */
import { describe, expect, it } from "vitest";
import { generate } from "../generator";
import { verhoeffCheckDigit, verhoeffValid } from "../generator/verhoeff";

describe("Verhoeff (D-11)", () => {
  it("TC-004 validator accepts known valid vectors and rejects altered ones", () => {
    expect(verhoeffValid("234123412346")).toBe(true); // Aadhaar-format test vector
    expect(verhoeffValid("2363")).toBe(true); // classic Verhoeff example (236 + check 3)
    expect(verhoeffCheckDigit("23412341234")).toBe(6);
    expect(verhoeffValid("234123412347")).toBe(false);
    expect(verhoeffValid("12a4")).toBe(false);
  });

  it("TC-004 0 generated uid_no out of >= 10 000 pass the Verhoeff check; all are 12 digits starting 2-9", () => {
    const res = generate({ seed: 42, firs: 6000, profile: "train" });
    const person = res.tables.find((t) => t.name === "t_person")!;
    const uids = person.rows.map((r) => r[9]).filter((u): u is string => u !== null);
    expect(uids.length).toBeGreaterThanOrEqual(10000);
    expect(uids.filter((u) => !/^[2-9][0-9]{11}$/.test(u))).toEqual([]);
    expect(uids.filter((u) => verhoeffValid(u))).toEqual([]);
  });
});
