/**
 * TS-GW-UNIT-01 — PII masker (LLD FR-004 §5.3; TC-004-02..TC-004-08). Synthetic values only.
 */
import { describe, it, expect } from "vitest";
import {
  createMaskContext, maskWithContext, maskRows, unmaskForCaller, maskText, addKnownValue, isWithinScope,
} from "../llm/pii-masker";

describe("TC-004-02 each regex kind masked (en + te)", () => {
  const cases: Array<[string, string, string]> = [
    ["AADHAAR", "Aadhaar 2345 6789 0123 on file", "2345 6789 0123"],
    ["PAN", "PAN ABCXE1234F seized", "ABCXE1234F"],
    ["PHONE", "call +91 90000 01234 now", "+91 90000 01234"],
    ["EMAIL", "mail suspect.one@example.test today", "suspect.one@example.test"],
    ["IFSC", "branch IFSC TESTB000123 used", "TESTB000123"],
    ["VEHICLE", "vehicle AP 00 AB 1234 seen", "AP 00 AB 1234"],
    ["ACCOUNT", "account 123456789012345 frozen", "123456789012345"],
    ["ADDRESS", "resides at H.No 4-12, Gandhi Nagar, Guntur", "H.No 4-12, Gandhi Nagar, Guntur"],
    ["ADDRESS", "చిరునామా ఇంటి నెం 5, గాంధీ నగర్, గుంటూరు", "ఇంటి నెం 5, గాంధీ నగర్, గుంటూరు"],
  ];
  for (const [tag, text, value] of cases) {
    it(`${tag}: "${value}"`, () => {
      const ctx = createMaskContext("t");
      const out = maskWithContext(text, ctx, { heuristics: false });
      expect(out).toContain(`[${tag}_1]`);
      expect(out).not.toContain(value);
      expect(ctx.map.get(`[${tag}_1]`)?.value).toBe(value);
    });
  }

  it("all kinds in one text: no input value remains", () => {
    const values = ["2345 6789 0123", "ABCXE1234F", "+91 90000 01234", "suspect.one@example.test", "TESTB000123", "AP 00 AB 1234", "123456789012345"];
    const text = `Aadhaar ${values[0]}; PAN ${values[1]}; phone ${values[2]}; mail ${values[3]}; IFSC ${values[4]}; vehicle ${values[5]}; acct ${values[6]}`;
    const out = maskWithContext(text, createMaskContext("t"));
    for (const v of values) expect(out).not.toContain(v);
    expect(out).toMatch(/\[AADHAAR_1\].*\[PAN_1\].*\[PHONE_1\].*\[EMAIL_1\].*\[IFSC_1\].*\[VEHICLE_1\].*\[ACCOUNT_1\]/);
  });

  it("a 12-digit Aadhaar-grouped number is AADHAAR, not ACCOUNT", () => {
    const out = maskWithContext("id 234567890123 ok", createMaskContext("t"));
    expect(out).toBe("id [AADHAAR_1] ok");
  });
});

describe("TC-004-03 name heuristics", () => {
  it("cue word (accused) + Latin name", () => {
    const ctx = createMaskContext("t");
    const out = maskWithContext("FIRs where accused Ravi Teja is named", ctx);
    expect(out).toBe("FIRs where accused [PERSON_1] is named");
    expect(ctx.map.get("[PERSON_1]")?.value).toBe("Ravi Teja");
  });

  it("capitalised n-gram without cue", () => {
    const ctx = createMaskContext("t");
    const out = maskWithContext("Show cases of Kondapalli Ravi Teja", ctx);
    expect(out).toBe("Show cases of [PERSON_1]");
    expect(ctx.map.get("[PERSON_1]")?.value).toBe("Kondapalli Ravi Teja");
  });

  it("Telugu cue + Telugu name", () => {
    const ctx = createMaskContext("t");
    const out = maskWithContext("నిందితుడు రమేష్ కేసులు", ctx);
    expect(out).toContain("[PERSON_1]");
    expect(out).not.toContain("రమేష్");
    expect(ctx.map.get("[PERSON_1]")?.value).toBe("రమేష్");
  });

  it("gazetteer + common words are not masked", () => {
    const ctx = createMaskContext("t", { allowTerms: new Set(["guntur"]) });
    expect(maskWithContext("FIRs in Guntur District last month", ctx)).toBe("FIRs in Guntur District last month");
    expect(ctx.map.size).toBe(0);
  });

  it("other English cues: Mr., s/o, complainant", () => {
    const ctx = createMaskContext("t");
    const out = maskWithContext("Mr. Suresh s/o Venkata complained; complainant Lakshmi", ctx);
    expect(out).toBe("Mr. [PERSON_1] s/o [PERSON_2] complained; complainant [PERSON_3]");
  });
});

describe("TC-004-04 template/catalog parts skip name heuristics", () => {
  it("catalog text unchanged; a phone inside it is still masked", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("First Information Report registration", ctx, { heuristics: false })).toBe("First Information Report registration");
    expect(maskWithContext("Table Ravi Kumar Records holds names", ctx, { heuristics: false })).toBe("Table Ravi Kumar Records holds names");
    expect(maskWithContext("helpline 9000001234 in catalog", ctx, { heuristics: false })).toBe("helpline [PHONE_1] in catalog");
  });
});

describe("TC-004-05 same value → same placeholder; numbering per tag", () => {
  it("phone twice, two names", () => {
    const ctx = createMaskContext("t");
    const out = maskWithContext("Call 9000001234 about accused Ravi; victim Sita also called 9000001234", ctx);
    expect(out).toBe("Call [PHONE_1] about accused [PERSON_1]; victim [PERSON_2] also called [PHONE_1]");
  });

  it("same value across calls in one context, Latin case-insensitive and whitespace-collapsed", () => {
    const ctx = createMaskContext("t");
    expect(maskWithContext("accused Ravi Teja", ctx)).toBe("accused [PERSON_1]");
    expect(maskWithContext("witness Ravi   Teja", ctx)).toBe("witness [PERSON_1]");
    expect(maskWithContext("existing [PHONE_7] placeholder untouched", ctx)).toBe("existing [PHONE_7] placeholder untouched");
  });
});

describe("TC-004-06 knownValues masked everywhere", () => {
  it("SQL literal", () => {
    const ctx = createMaskContext("t");
    addKnownValue(ctx, "Ravi Teja Kondapalli", { kind: "PERSON_NAME", origin: "row", sourceNodePath: "ap.r1.gnt" });
    const out = maskWithContext("SELECT * FROM cctns.t_person WHERE name_en = 'Ravi Teja Kondapalli'", ctx, { heuristics: false });
    expect(out).toBe("SELECT * FROM cctns.t_person WHERE name_en = '[PERSON_1]'");
    expect(ctx.map.get("[PERSON_1]")).toMatchObject({ value: "Ravi Teja Kondapalli", origin: "row", sourceNodePath: "ap.r1.gnt" });
  });

  it("case-insensitive for Latin, not inside longer words", () => {
    const ctx = createMaskContext("t");
    addKnownValue(ctx, "Ram", { kind: "PERSON_NAME", origin: "question" });
    expect(maskWithContext("RAM met Ramesh", ctx, { heuristics: false })).toBe("[PERSON_1] met Ramesh");
  });
});

describe("TC-004-07 unmaskForCaller respects node scope", () => {
  it("only the value from the caller's scope is restored", () => {
    const ctx = createMaskContext("t");
    ctx.map.set("[PERSON_1]", { value: "Ravi", kind: "PERSON_NAME", origin: "row", sourceNodePath: "ap.r1.gnt" });
    ctx.map.set("[PERSON_2]", { value: "Sita", kind: "PERSON_NAME", origin: "row", sourceNodePath: "ap.r2.krs" });
    ctx.map.set("[PERSON_3]", { value: "Gopal", kind: "PERSON_NAME", origin: "document" });
    const out = unmaskForCaller("[PERSON_1], [PERSON_2] and [PERSON_3]; [PHONE_9]", ctx, ["ap.r1.gnt"]);
    expect(out).toBe("Ravi, [PERSON_2] and [PERSON_3]; [PHONE_9]");
  });

  it("descendant-or-self, not prefix-of-label", () => {
    expect(isWithinScope("ap.r1.gnt.ps1", ["ap.r1.gnt"])).toBe(true);
    expect(isWithinScope("ap.r1.gnt", ["ap.r1.gnt"])).toBe(true);
    expect(isWithinScope("ap.r1.gntx", ["ap.r1.gnt"])).toBe(false);
    expect(isWithinScope("ap.r1", ["ap.r1.gnt"])).toBe(false);
  });
});

describe("TC-004-08 maskRows uses hints", () => {
  it("hinted columns → placeholders, others regex-only, values added to knownValues", () => {
    const ctx = createMaskContext("t");
    const rows = [
      { name_en: "Ravi Teja", mobile_no: "9000001234", dist_cd: "GNT", brief: "Ravi Teja called from 9000001234", n: 3 },
      { name_en: "Sita Devi", mobile_no: "9000005678", dist_cd: "GNT", brief: null, n: 4 },
    ];
    const out = maskRows(rows, { name_en: "PERSON_NAME", mobile_no: "PHONE" }, ctx, "ap.r1.gnt");
    expect(out[0]).toEqual({ name_en: "[PERSON_1]", mobile_no: "[PHONE_1]", dist_cd: "GNT", brief: "[PERSON_1] called from [PHONE_1]", n: 3 });
    expect(out[1]).toEqual({ name_en: "[PERSON_2]", mobile_no: "[PHONE_2]", dist_cd: "GNT", brief: null, n: 4 });
    expect(ctx.knownValues?.get("Ravi Teja")).toEqual({ kind: "PERSON_NAME", origin: "row", sourceNodePath: "ap.r1.gnt" });
    expect(ctx.map.get("[PERSON_2]")?.sourceNodePath).toBe("ap.r1.gnt");
    // the original rows are not mutated
    expect(rows[0].name_en).toBe("Ravi Teja");
  });
});

describe("maskText (contract form)", () => {
  it("fresh context, replacements listed, hash over masked text", () => {
    const r = maskText("accused Ravi Teja phone 9000001234");
    expect(r.text).toBe("accused [PERSON_1] phone [PHONE_1]");
    expect(r.replacements).toEqual([{ kind: "PHONE", placeholder: "[PHONE_1]" }, { kind: "PERSON_NAME", placeholder: "[PERSON_1]" }]);
    expect(r.inputSha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it("kinds filter", () => {
    expect(maskText("accused Ravi Teja phone 9000001234", { kinds: ["PHONE"] }).text).toBe("accused Ravi Teja phone [PHONE_1]");
  });
});
