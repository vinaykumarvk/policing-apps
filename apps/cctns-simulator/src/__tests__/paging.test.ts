/** LLD FR-003 D-4 keyset page tokens (unit; the HTTP behaviour is TC-013/TC-015 in firs.test.ts). */
import { describe, expect, it } from "vitest";
import { PageTokenError, decodeToken, encodeToken, filterHash } from "../paging";

const isNum = (k: unknown): k is number => typeof k === "number";

describe("paging tokens", () => {
  it("round-trips the last key under the same filters; base64url, <= 200 chars", () => {
    const f = { dist_cd: "2814", crime_head_cd: "PRP" };
    const t = encodeToken(123456789, f);
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(t.length).toBeLessThanOrEqual(200);
    expect(decodeToken(t, { ...f, page_size: 7 }, isNum)).toBe(123456789);
  });
  it("filter hash ignores paging params, undefined values and key order", () => {
    expect(filterHash({ a: "1", b: undefined, page_size: 5, page_token: "x" })).toBe(filterHash({ a: "1" }));
    expect(filterHash({ b: "2", a: "1" })).toBe(filterHash({ a: "1", b: "2" }));
    expect(filterHash({ a: "1" })).toMatch(/^[0-9a-f]{16}$/);
  });
  it("rejects a token used with other filters, and malformed tokens", () => {
    const t = encodeToken(5, { dist_cd: "2814" });
    expect(() => decodeToken(t, { dist_cd: "2801" }, isNum)).toThrow(PageTokenError);
    expect(() => decodeToken(t, { dist_cd: "2801" }, isNum)).toThrow("page_token does not match filters");
    expect(() => decodeToken("!!!", {}, isNum)).toThrow(PageTokenError);
    expect(() => decodeToken(Buffer.from('{"k":"x","f":"0"}').toString("base64url"), {}, isNum)).toThrow(PageTokenError);
  });
});
