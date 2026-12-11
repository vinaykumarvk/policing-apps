// Configuration and scope translation (no database).
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config";
import { recordVisible, STATE_PATH, tokenScope, translateNode, translateNodes } from "../scope";
import { PS_A, STATIONS } from "./helpers";

describe("config", () => {
  const base = { ENTITY_DATABASE_URL: "postgres://u@h/db" };
  it("requires ENTITY_DATABASE_URL and names the variable, never a value", () => {
    expect(() => loadConfig({})).toThrow("FATAL: ENTITY_DATABASE_URL is required");
  });
  it("defaults: port 8080, relay 1000 ms, no transport, no internal audience", () => {
    expect(loadConfig(base)).toMatchObject({ port: 8080, relayIntervalMs: 1000, eventTransport: null, internalAudience: null });
  });
  it("kafka requires KAFKA_BROKERS; pubsub requires INTERNAL_OIDC_AUDIENCE; unknown transports refused", () => {
    expect(() => loadConfig({ ...base, EVENT_TRANSPORT: "kafka" })).toThrow("KAFKA_BROKERS");
    expect(loadConfig({ ...base, EVENT_TRANSPORT: "kafka", KAFKA_BROKERS: "k:9092" }).eventTransport).toBe("kafka");
    expect(() => loadConfig({ ...base, EVENT_TRANSPORT: "pubsub" })).toThrow("INTERNAL_OIDC_AUDIENCE");
    expect(() => loadConfig({ ...base, EVENT_TRANSPORT: "rabbit" })).toThrow("EVENT_TRANSPORT");
    expect(() => loadConfig({ ...base, OUTBOX_RELAY_INTERVAL_MS: "5" })).toThrow("OUTBOX_RELAY_INTERVAL_MS");
  });
});

describe("scope translation (D-P5-3)", () => {
  it("keeps ltree paths, maps ps:<cd> to the station path and anything else to ap", () => {
    expect(STATIONS.size).toBeGreaterThan(100);
    expect(translateNode("ap.cpt_vjwd", STATIONS)).toBe("ap.cpt_vjwd");
    expect(translateNode(`ps:${PS_A[0]}`, STATIONS)).toBe(PS_A[1]);
    expect(translateNode("ps:00000000", STATIONS)).toBe(STATE_PATH);
    expect(translateNode("unit:7", STATIONS)).toBe(STATE_PATH);
    expect(translateNode("AP.Upper", STATIONS)).toBe(STATE_PATH);
    expect(translateNodes([], STATIONS)).toEqual(["ap"]);
    // "x" matches the ltree path pattern, so it is kept as a path; "unit:7" is not, so it becomes "ap"
    expect(translateNodes([`ps:${PS_A[0]}`, PS_A[1], "unit:7", "x"], STATIONS)).toEqual(["ap", PS_A[1], "x"].sort());
  });
  it("a record is visible when one of its paths is within the token scope (isWithinScope)", () => {
    expect(recordVisible([PS_A[1]], ["ap"])).toBe(true);
    expect(recordVisible([PS_A[1]], [PS_A[1].split(".").slice(0, 3).join(".")])).toBe(true);
    expect(recordVisible(["ap"], [PS_A[1].split(".").slice(0, 3).join(".")])).toBe(false);
    expect(recordVisible(["ap.cpt_vjwdx"], ["ap.cpt_vjwd"])).toBe(false);
    expect(recordVisible(["ap"], [])).toBe(false);
    expect(tokenScope(["ap", "ps:1", "", "AP"])).toEqual(["ap"]);
  });
});
