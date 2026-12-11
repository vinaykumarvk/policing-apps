// Connector health of the in-process poller — moved from apps/kavach-api/src/__tests__/events.enrich.test.ts with the
// poller (ADR-006 D-P4-2; LLD FR-009 §9 cctns_connector).
import { describe, expect, it } from "vitest";
import { checkConnectorInProcess } from "../health";

describe("cctns_connector readiness (§9)", () => {
  it("checkConnectorInProcess: mode STANDBY → down; lock STANDBY → skipped; DEGRADED / lag > 60 s / stale → degraded", () => {
    const now = new Date("2026-12-03T10:00:00Z");
    const base = { cursor: "1", lastErrorCode: null, mode: "simulator" as const };
    expect(checkConnectorInProcess({ ...base, state: "STANDBY", standbyReason: "mode", lastSuccessAt: null, lagSeconds: null }, now)).toBe("down");
    expect(checkConnectorInProcess({ ...base, state: "STANDBY", standbyReason: "lock", lastSuccessAt: null, lagSeconds: null }, now)).toBe("skipped");
    expect(checkConnectorInProcess({ ...base, state: "DEGRADED", lastSuccessAt: now.toISOString(), lagSeconds: 0 }, now)).toBe("degraded");
    expect(checkConnectorInProcess({ ...base, state: "IDLE", lastSuccessAt: now.toISOString(), lagSeconds: 61 }, now)).toBe("degraded");
    expect(checkConnectorInProcess({ ...base, state: "IDLE", lastSuccessAt: "2026-12-03T09:58:00Z", lagSeconds: 0 }, now)).toBe("degraded");
    expect(checkConnectorInProcess({ ...base, state: "IDLE", lastSuccessAt: now.toISOString(), lagSeconds: 3 }, now)).toBe("up");
  });
});
