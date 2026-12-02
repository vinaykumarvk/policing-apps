/** FR-003-tests TC-034 (fault/config validation: startup throws FATAL: <VAR NAME> without the value). */
import { describe, expect, it } from "vitest";
import { loadConfig, parseClients } from "../config";
import { parseFaultConfig } from "../faults";

const HASH = "scrypt$16384$8$1$c2FsdA==$aGFzaA==";
const base = {
  CCTNS_SIM_DATABASE_URL: "postgres://u:pw-not-logged@localhost:1/x",
  CCTNS_SIM_TOKEN_SECRET: "t".repeat(40),
  CCTNS_SIM_CLIENTS: JSON.stringify([{ client_id: "kavach-connector", client_secret_hash: HASH, scopes: ["cctns.fir.read"] }]),
};
function fatalOf(env: Record<string, string>): string {
  try {
    loadConfig({ ...base, ...env });
  } catch (e) {
    return (e as Error).message;
  }
  return "no error";
}

describe("config (LLD FR-003 §7)", () => {
  it("defaults", () => {
    const c = loadConfig(base);
    expect(c.tokenTtlSeconds).toBe(900);
    expect(c.port).toBe(8090);
    expect(c.faults).toEqual({ latencyFixedMs: 0, latencyJitterMs: 0, errorRate: 0, outages: [] });
    expect(parseFaultConfig({ CCTNS_SIM_LATENCY_MS: "150,50" })).toMatchObject({ latencyFixedMs: 150, latencyJitterMs: 50 });
  });

  it.each([
    ["CCTNS_SIM_LATENCY_MS", "abc"],
    ["CCTNS_SIM_ERROR_RATE", "2"],
    ["CCTNS_SIM_OUTAGE_WINDOWS", "2026-12-05T10:05:00Z/2026-12-05T10:00:00Z"],
    ["CCTNS_SIM_TOKEN_SECRET", "short-secret"],
    ["CCTNS_SIM_TOKEN_TTL_SECONDS", "5"],
    ["CCTNS_SIM_CLIENTS", '[{"client_id":"A","client_secret_hash":"x","scopes":[]}]'],
  ])("TC-034 %s=%s -> FATAL naming the variable, not the value", (name, value) => {
    const msg = fatalOf({ [name]: value });
    expect(msg.startsWith(`FATAL: ${name}`)).toBe(true);
    expect(msg).not.toContain(value);
    expect(msg).not.toContain("pw-not-logged");
  });

  it("TC-034 missing required variables", () => {
    expect(() => loadConfig({})).toThrow("FATAL: CCTNS_SIM_DATABASE_URL");
    expect(() => loadConfig({ CCTNS_SIM_DATABASE_URL: "x" })).toThrow("FATAL: CCTNS_SIM_TOKEN_SECRET");
    expect(() => parseClients(undefined)).toThrow("FATAL: CCTNS_SIM_CLIENTS");
    expect(() => parseClients(JSON.stringify([{ client_id: "abc", client_secret_hash: HASH, scopes: ["cctns.admin"] }]))).toThrow("FATAL: CCTNS_SIM_CLIENTS");
  });
});
