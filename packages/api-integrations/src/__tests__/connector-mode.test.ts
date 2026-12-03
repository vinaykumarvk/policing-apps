// LLD FR-009 tests TC-009-01..03 (SU-CONNECTOR-MODE; AC-009-1; AT-FR009-01 contract part, AT-FR009-02).
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveConnectorMode } from "../connectors/connector-mode";
import { CctnsConnector } from "../connectors/cctns-connector";

const base = { baseUrl: "http://sim.invalid/cctns/v1", clientId: "kavach-connector", clientSecret: "x".repeat(32) };

describe("resolveConnectorMode (SU-CONNECTOR-MODE)", () => {
  it("TC-009-01: default is simulator", () => {
    expect(resolveConnectorMode("cctns", {})).toBe("simulator");
    expect(resolveConnectorMode("cctns", { CONNECTOR_MODE_CCTNS: "" })).toBe("simulator");
  });

  it("TC-009-02: the switch is configuration only — same class and code path in both modes (FX-009-10)", () => {
    expect(resolveConnectorMode("cctns", { CONNECTOR_MODE_CCTNS: "real" })).toBe("real");
    const real = new CctnsConnector({ ...base, mode: resolveConnectorMode("cctns", { CONNECTOR_MODE_CCTNS: "real" }) });
    const sim = new CctnsConnector({ ...base, mode: resolveConnectorMode("cctns", {}) });
    expect(real.mode).toBe("real");
    expect(sim.mode).toBe("simulator");
    expect(Object.getPrototypeOf(real)).toBe(Object.getPrototypeOf(sim));
    expect(real.name).toBe("cctns");
  });

  it("TC-009-03: invalid value → FATAL naming the variable only", () => {
    const env = { CONNECTOR_MODE_CCTNS: "live", CCTNS_SIM_CLIENT_SECRET: "super-secret-value-0123456789abcdef" };
    expect(() => resolveConnectorMode("cctns", env)).toThrow("FATAL: CONNECTOR_MODE_CCTNS must be 'simulator' or 'real'");
    try {
      resolveConnectorMode("cctns", env);
    } catch (e) {
      expect((e as Error).message).not.toContain("live");
      expect((e as Error).message).not.toContain("super-secret");
    }
    expect(resolveConnectorMode("e-courts", { CONNECTOR_MODE_E_COURTS: "real" })).toBe("real");
  });

  it("AT-FR009-02: every connector module under connectors/ that implements ExternalConnector declares a mode", () => {
    const dir = path.resolve(__dirname, "../connectors");
    const implementers = readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => /implements\s+ExternalConnector/.test(readFileSync(path.join(dir, f), "utf8")));
    expect(implementers).toEqual(["cctns-connector.ts"]);
    for (const f of implementers) expect(readFileSync(path.join(dir, f), "utf8")).toMatch(/readonly mode: ConnectorMode/);
  });
});
