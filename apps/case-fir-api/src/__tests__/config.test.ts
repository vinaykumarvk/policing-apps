// D-P4-2 configuration: exactly the documented env; FATAL messages name the variable, never a value.
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config";

const base = {
  CCTNS_DATABASE_URL: "postgres://case_fir:x@db.internal:5432/case_fir",
  CONNECTOR_MODE_CCTNS: "simulator",
  CCTNS_SIM_BASE_URL: "http://cctns-simulator:8090/cctns/v1/",
  CCTNS_SIM_CLIENT_ID: "case-fir-connector",
  CCTNS_SIM_CLIENT_SECRET: "test-only-client-secret",
};

describe("loadConfig", () => {
  it("reads the D-P4-2 variables with defaults", () => {
    const c = loadConfig({ ...base, NODE_ENV: "production" });
    expect(c).toMatchObject({
      port: 8080,
      databaseUrl: base.CCTNS_DATABASE_URL,
      eventTransport: null,
      connector: { mode: "simulator", baseUrl: "http://cctns-simulator:8090/cctns/v1", clientId: "case-fir-connector" },
      pollIntervalMs: 5000,
      relayIntervalMs: 1000,
      internalAudience: null,
    });
    const k = loadConfig({ ...base, PORT: "9000", EVENT_TRANSPORT: "kafka", CASE_FIR_POLL_INTERVAL_MS: "2000", OUTBOX_RELAY_INTERVAL_MS: "0", INTERNAL_OIDC_AUDIENCE: "https://case-fir.example" });
    expect(k).toMatchObject({ port: 9000, eventTransport: "kafka", pollIntervalMs: 2000, relayIntervalMs: 0, internalAudience: "https://case-fir.example" });
  });

  it("refuses CONNECTOR_MODE_CCTNS=real (CONNECTOR_NOT_CONFIGURED) and missing / malformed variables, naming only the variable", () => {
    expect(() => loadConfig({ ...base, CONNECTOR_MODE_CCTNS: "real" })).toThrow(/CONNECTOR_NOT_CONFIGURED/);
    for (const v of ["CCTNS_DATABASE_URL", "CCTNS_SIM_BASE_URL", "CCTNS_SIM_CLIENT_ID", "CCTNS_SIM_CLIENT_SECRET"]) {
      const env: Record<string, string | undefined> = { ...base };
      delete env[v];
      expect(() => loadConfig(env)).toThrow(new RegExp(`FATAL: ${v}`));
    }
    expect(() => loadConfig({ ...base, CCTNS_SIM_BASE_URL: "ftp://x" })).toThrow(/CCTNS_SIM_BASE_URL must be an http/);
    expect(() => loadConfig({ ...base, EVENT_TRANSPORT: "rabbit" })).toThrow(/EVENT_TRANSPORT/);
    expect(() => loadConfig({ ...base, CASE_FIR_POLL_INTERVAL_MS: "10" })).toThrow(/CASE_FIR_POLL_INTERVAL_MS/);
    let msg = "";
    try {
      loadConfig({ ...base, CCTNS_SIM_CLIENT_ID: "" });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).not.toContain(base.CCTNS_SIM_CLIENT_SECRET);
    expect(msg).not.toContain("postgres://");
  });
});
