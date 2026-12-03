// TS-FR012-INT-04 (Social Media; API-LEG-018): GET /api/v1/legal/mappings/{entityType}/{entityId} returns status,
// mappingSource and aiOutputId (null when unlinked) per mapping.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DB_READY } from "../test-db-ready";
import { GOOD_BASIS, body, inject, newAlert, smEnv, statuteIds, unlinkedAutoMapping, type SmEnv } from "./helpers/sm-signoff";

let env: SmEnv;

beforeAll(async () => {
  env = await smEnv();
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

describe("GET /api/v1/legal/mappings/:entityType/:entityId (API-LEG-018)", () => {
  it.skipIf(!DB_READY)("unlinked → aiOutputId null; after a sign-off → APPROVED with the output id and status", async () => {
    const alertId = await newAlert();
    const [s1, s2] = await statuteIds(2);
    const a = await unlinkedAutoMapping(alertId, s1);
    const b = await unlinkedAutoMapping(alertId, s2);
    let res = await inject(env.app, env.analyst.session, "GET", `/api/v1/legal/mappings/sm_alert/${alertId}`);
    expect(res.statusCode, res.body).toBe(200);
    let maps = body(res).mappings as Array<Record<string, unknown>>;
    expect(maps).toHaveLength(2);
    for (const m of maps) {
      expect(m).toMatchObject({ mappingSource: "AUTO", status: "PENDING", confirmed: false, aiOutputId: null, aiOutputStatus: null });
      expect([a, b]).toContain(m.mappingId);
    }
    const signed = await inject(env.app, env.signer.session, "PATCH", `/api/v1/legal/mappings/${a}/confirm`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(signed.statusCode, signed.body).toBe(200);
    res = await inject(env.app, env.analyst.session, "GET", `/api/v1/legal/mappings/sm_alert/${alertId}`);
    maps = body(res).mappings;
    expect(maps.find((m) => m.mappingId === a)).toMatchObject({ status: "APPROVED", confirmed: true, aiOutputId: body(signed).outputId, aiOutputStatus: "SIGNED_CONCUR", statuteId: s1 });
    expect(maps.find((m) => m.mappingId === b)).toMatchObject({ aiOutputId: null });
  });

  it.skipIf(!DB_READY)("entityId must be a uuid → 400 VALIDATION_ERROR", async () => {
    const res = await inject(env.app, env.analyst.session, "GET", "/api/v1/legal/mappings/sm_alert/not-a-uuid");
    expect(res.statusCode).toBe(400);
    expect(body(res).error).toBe("VALIDATION_ERROR");
  });
});
