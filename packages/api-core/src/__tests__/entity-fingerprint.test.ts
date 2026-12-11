// ADR-006 D-P5-1: the entity fingerprint chassis. The HMAC key is generated per run (G-P5-005); expected fingerprints
// are recomputed here with node:crypto, independently of the module under test.
import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ageBand,
  buildObservationEnvelope,
  createFingerprinter,
  ENTITY_OBSERVED_TOPIC,
  EventContractError,
  fingerprinterFromEnv,
  normalizeHandle,
  normalizeName,
  normalizeNationalId,
  normalizePhone,
  validatePlatformEvent,
} from "../index";

const KEY = randomBytes(24).toString("hex"); // 48 chars, generated per run
const KEY_ID = "test-k1";
const ref = (key: string, kind: string, v: string) => createHmac("sha256", Buffer.from(key, "utf8")).update(`${kind}:${v}`).digest("hex");

describe("normalizers", () => {
  it("normalizePhone keeps 10-digit Indian mobiles, dropping +91 / 0", () => {
    const cases: [unknown, string | null][] = [
      ["+91 98765 43210", "9876543210"], ["919876543210", "9876543210"], ["09876543210", "9876543210"],
      ["98765-43210", "9876543210"], ["5876543210", null], ["12345", null], ["", null], ["+1 415 555 0100", null],
      ["98765432101", null], [null, null], [undefined, null], [9876543210, "9876543210"],
    ];
    for (const [i, o] of cases) expect(normalizePhone(i)).toBe(o);
  });

  it("normalizeNationalId: 12 digits, first not 0/1", () => {
    const cases: [unknown, string | null][] = [
      ["2345 6789 0123", "234567890123"], ["012345678901", null], ["123456789012", null], ["23456789012", null],
      ["2345678901234", null], [null, null],
    ];
    for (const [i, o] of cases) expect(normalizeNationalId(i)).toBe(o);
  });

  it("normalizeHandle: <platform>:<handle>, lower case, @ dropped", () => {
    expect(normalizeHandle("X", "@Ravi_K")).toBe("x:ravi_k");
    expect(normalizeHandle(" instagram ", " Ravi.K ")).toBe("instagram:ravi.k");
    expect(normalizeHandle("you tube", "a")).toBeNull();
    expect(normalizeHandle("x", "@")).toBeNull();
    expect(normalizeHandle("x", "")).toBeNull();
    expect(normalizeHandle(null, "a")).toBeNull();
  });

  it("normalizeName: NFKD, marks removed, letters only, tokens >= 2 sorted", () => {
    expect(normalizeName("Ravi  Kumar Reddy")).toBe("kumar ravi reddy");
    expect(normalizeName("Md. Abdul Rahim")).toBe("abdul md rahim");
    expect(normalizeName("José Ñúñez")).toBe("jose nunez");
    expect(normalizeName("A B")).toBeNull();
    expect(normalizeName("  ")).toBeNull();
    expect(normalizeName(null)).toBeNull();
  });

  it("ageBand: integer age 0..120, else from an ISO date of birth at now", () => {
    const now = new Date("2026-12-11T00:00:00Z");
    expect(ageBand({ age: 34 })).toBe(30);
    expect(ageBand({ age: 35 })).toBe(35);
    expect(ageBand({ age: 0 })).toBe(0);
    expect(ageBand({ age: 120 })).toBe(120);
    expect(ageBand({ age: 121 })).toBeNull();
    expect(ageBand({ age: 3.5 })).toBeNull();
    expect(ageBand({ age: -1 })).toBeNull();
    expect(ageBand({ dob: "1990-12-12", now })).toBe(35);
    expect(ageBand({ dob: "1990-12-11", now })).toBe(35);
    expect(ageBand({ dob: "1991-12-12", now })).toBe(30);
    expect(ageBand({ dob: "1990-02-31", now })).toBeNull();
    expect(ageBand({ dob: "not a date", now })).toBeNull();
    expect(ageBand({ age: 121, dob: "1991-12-12", now })).toBe(30);
    expect(ageBand({})).toBeNull();
  });
});

describe("createFingerprinter / fingerprinterFromEnv", () => {
  it("refuses a short key and a bad key id, without echoing the key", () => {
    expect(() => createFingerprinter({ key: "short", keyId: KEY_ID })).toThrow();
    expect(() => createFingerprinter({ key: KEY, keyId: "Bad Id" })).toThrow();
    expect(() => createFingerprinter({ key: KEY, keyId: "" })).toThrow();
    try { createFingerprinter({ key: KEY, keyId: "Bad Id" }); } catch (e) { expect(String((e as Error).message)).not.toContain(KEY); }
  });

  it("hmac is lowercase hex HMAC-SHA256 over <kind>:<normalized>", () => {
    const f = createFingerprinter({ key: KEY, keyId: KEY_ID });
    expect(f.keyId).toBe(KEY_ID);
    expect(f.hmac("phone", "9876543210")).toBe(ref(KEY, "phone", "9876543210"));
    expect(f.hmac("name", "kumar ravi")).toBe(ref(KEY, "name", "kumar ravi"));
    expect(createFingerprinter({ key: `${KEY}x`, keyId: KEY_ID }).hmac("phone", "9876543210")).not.toBe(f.hmac("phone", "9876543210"));
    expect(Object.keys(f)).not.toContain("key");
    expect(JSON.stringify(f)).not.toContain(KEY);
  });

  it("fingerprints(): sorted unique hex arrays of normalizable inputs, name_key, age_band", () => {
    const f = createFingerprinter({ key: KEY, keyId: KEY_ID });
    const got = f.fingerprints({
      phones: ["+91 98765 43210", "9876543210", "12345", "09123456789"],
      nationalIds: ["2345 6789 0123", "0123"],
      handles: [{ platform: "X", handle: "@Ravi_K" }, { platform: "x", handle: "ravi_k" }, { platform: "bad platform", handle: "z" }],
      name: "Ravi  Kumar Reddy",
      age: 34,
    });
    expect(got).toEqual({
      phone: [ref(KEY, "phone", "9876543210"), ref(KEY, "phone", "9123456789")].sort(),
      national_id: [ref(KEY, "national_id", "234567890123")],
      handle: [ref(KEY, "handle", "x:ravi_k")],
      name_key: ref(KEY, "name", "kumar ravi reddy"),
      age_band: 30,
    });
    expect(Object.keys(got)).toEqual(["phone", "national_id", "handle", "name_key", "age_band"]);
    expect(f.fingerprints({})).toEqual({ phone: [], national_id: [], handle: [], name_key: null, age_band: null });
  });

  it("fingerprinterFromEnv: both unset -> null; one set or invalid -> throws", () => {
    expect(fingerprinterFromEnv({})).toBeNull();
    expect(fingerprinterFromEnv({ ENTITY_FINGERPRINT_KEY: "", ENTITY_FINGERPRINT_KEY_ID: "" })).toBeNull();
    expect(() => fingerprinterFromEnv({ ENTITY_FINGERPRINT_KEY: KEY })).toThrow();
    expect(() => fingerprinterFromEnv({ ENTITY_FINGERPRINT_KEY_ID: KEY_ID })).toThrow();
    expect(() => fingerprinterFromEnv({ ENTITY_FINGERPRINT_KEY: "short", ENTITY_FINGERPRINT_KEY_ID: KEY_ID })).toThrow();
    expect(() => fingerprinterFromEnv({ ENTITY_FINGERPRINT_KEY: KEY, ENTITY_FINGERPRINT_KEY_ID: "BAD" })).toThrow();
    const f = fingerprinterFromEnv({ ENTITY_FINGERPRINT_KEY: KEY, ENTITY_FINGERPRINT_KEY_ID: KEY_ID });
    expect(f?.hmac("phone", "9876543210")).toBe(ref(KEY, "phone", "9876543210"));
  });
});

describe("buildObservationEnvelope", () => {
  const f = createFingerprinter({ key: KEY, keyId: KEY_ID });
  const fp = f.fingerprints({ phones: ["9876543210"], nationalIds: ["234567890123"], handles: [{ platform: "x", handle: "ravi_k" }], name: "Ravi Kumar", age: 34 });
  const args = {
    producer: "dopams",
    sourceRef: { service: "dopams", record_id: "subject:test-1" },
    recordVersion: 7,
    status: "active" as const,
    fingerprints: fp,
    keyId: KEY_ID,
    contextRefs: [{ service: "case-fir", record_id: "fir:700001" }],
    scope: { tenant: "ap-police", nodes: ["ap"] },
    correlationId: randomBytes(16).toString("hex"),
    actor: { sub: "dopams", kind: "service" as const },
  };

  it("builds a catalogue-valid entity.observed.v1 envelope", () => {
    const env = buildObservationEnvelope(args);
    expect(ENTITY_OBSERVED_TOPIC).toBe("entity.observed.v1");
    expect(() => validatePlatformEvent(ENTITY_OBSERVED_TOPIC, env)).not.toThrow();
    expect(env).toMatchObject({ schema: "entity.observed.v1", producer: "dopams", event_key: "dopams:subject:test-1:7" });
    expect(env.data).toMatchObject({
      source_key: "dopams:subject:test-1", source_ref: { service: "dopams", record_id: "subject:test-1" }, record_version: 7,
      entity_type: "person", status: "active", fingerprint_key_id: KEY_ID, context_refs: [{ service: "case-fir", record_id: "fir:700001" }],
    });
    expect(env.data.fingerprints).toEqual(fp);
    expect(JSON.stringify(env)).not.toMatch(/9876543210|234567890123|ravi_k|ravi|kumar/i);
    expect(buildObservationEnvelope({ ...args, contextRefs: undefined }).data).not.toHaveProperty("context_refs");
    expect(buildObservationEnvelope({ ...args, status: "withdrawn" }).data.status).toBe("withdrawn");
  });

  it("a raw value in place of a fingerprint, a bad producer or a bad version -> EventContractError", () => {
    expect(() => buildObservationEnvelope({ ...args, fingerprints: { ...fp, phone: ["9876543210"] } })).toThrow(EventContractError);
    expect(() => buildObservationEnvelope({ ...args, producer: "forensic" })).toThrow(EventContractError);
    expect(() => buildObservationEnvelope({ ...args, recordVersion: 0 })).toThrow(EventContractError);
    expect(() => buildObservationEnvelope({ ...args, keyId: "Bad Id" })).toThrow(EventContractError);
  });
});
