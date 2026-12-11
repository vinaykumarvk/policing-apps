// Pure units of the read side: scope translation and the SQL scope predicate's semantics (checked against the authz
// helper), event-key versions, case ids from context refs, the search query contract and configuration.
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config";
import { caseIdsOf, keyVersion } from "../projections";
import { parseSearchQuery } from "../routes";
import { recordVisible, scopePredicate, tokenScope, translateNodes } from "../scope";
import { DIST_A, PS_A, PS_B, STATIONS } from "./helpers";

describe("scope", () => {
  it("translates ps:<cd> to the station path, keeps ltree paths, maps anything else to ap", () => {
    expect(translateNodes([`ps:${PS_A[0]}`], STATIONS)).toEqual([PS_A[1]]);
    expect(translateNodes([PS_B[1], "dopams-unit-7", "ps:does-not-exist"], STATIONS)).toEqual(["ap", PS_B[1]].sort());
    expect(translateNodes([], STATIONS)).toEqual(["ap"]);
  });

  it("token scope keeps ltree paths only; visibility is ancestor-or-self", () => {
    expect(tokenScope(["ap", "ps:1", "", DIST_A])).toEqual(["ap", DIST_A]);
    expect(recordVisible([PS_A[1]], [DIST_A])).toBe(true);
    expect(recordVisible([PS_B[1]], [DIST_A])).toBe(false);
    expect(recordVisible(["ap"], [DIST_A])).toBe(false);
    expect(recordVisible([PS_A[1]], [])).toBe(false);
  });

  it("the SQL predicate binds the token scope as a text[] parameter (never interpolated)", () => {
    const sql = scopePredicate("scope_paths", 3);
    expect(sql).toContain("$3::text[]");
    expect(sql).toContain("unnest(scope_paths)");
  });
});

describe("projection helpers", () => {
  it("event-key versions and case ids from context refs", () => {
    expect(keyVersion("0b1c:7")).toBe(7);
    expect(keyVersion("no-version")).toBe(0);
    expect(caseIdsOf([{ service: "case-fir", record_id: "fir:12" }, { service: "dopams", record_id: "fir:13" }, { service: "case-fir", record_id: "person:1" }])).toEqual(["fir:12"]);
    expect(caseIdsOf(undefined)).toEqual([]);
  });
});

describe("search query contract", () => {
  it("accepts q 1..100, kind fir|finding|entity, limit 1..50 (default 20)", () => {
    expect(parseSearchQuery({ q: "abc" })).toEqual({ ok: true, text: "abc", kind: null, limit: 20 });
    expect(parseSearchQuery({ q: "x", kind: "entity", limit: "50" })).toEqual({ ok: true, text: "x", kind: "entity", limit: 50 });
    for (const bad of [{}, { q: "" }, { q: " " }, { q: "a".repeat(101) }, { q: "x", limit: "51" }, { q: "x", limit: "1.5" }, { q: "x", kind: "person" }, { q: ["a", "b"] }])
      expect(parseSearchQuery(bad as Record<string, unknown>).ok).toBe(false);
  });
});

describe("config", () => {
  it("requires READSIDE_DATABASE_URL and names variables, never values", () => {
    expect(() => loadConfig({})).toThrow("READSIDE_DATABASE_URL is required");
    expect(() => loadConfig({ READSIDE_DATABASE_URL: "postgres://u:secret@h/d", EVENT_TRANSPORT: "kafka" })).toThrow(/KAFKA_BROKERS/);
    try {
      loadConfig({ READSIDE_DATABASE_URL: "postgres://u:secret@h/d", EVENT_TRANSPORT: "kafka" });
    } catch (e) {
      expect((e as Error).message).not.toContain("secret");
    }
    const c = loadConfig({ READSIDE_DATABASE_URL: "postgres://h/d", EVENT_TRANSPORT: "kafka", KAFKA_BROKERS: "k:9092", OUTBOX_RELAY_INTERVAL_MS: "1000", INTERNAL_OIDC_AUDIENCE: "https://x" });
    expect(c).toMatchObject({ port: 8080, eventTransport: "kafka", relayIntervalMs: 1000, internalAudience: "https://x" });
  });
});
