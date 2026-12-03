// TS-FR012-INT-04 (dopams part; `npm run test:dopams -- legal-mappings-read`): GET /api/v1/legal/mappings/{entityType}/{entityId}
// (API-LEG-018, SCR-015) returns status, mappingSource and aiOutputId (null when unlinked) for every mapping.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DB_READY } from "../test-db-ready";
import { DISTRICT, body, concur, inject, newAlert, newMapping, posting, setupFr012, type Fr012Env, type Officer } from "./fr012-fixtures";

let env: Fr012Env;
let officer: Officer;

beforeAll(async () => {
  if (!DB_READY) return;
  env = await setupFr012();
  officer = await env.officer("lmr-sig", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 4)]);
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

describe("API-LEG-018 dopams legal mappings read", () => {
  it.skipIf(!DB_READY)("unlinked AUTO → aiOutputId null; confirmed → APPROVED with its signed output; MANUAL → mappingSource MANUAL", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const unlinked = await newMapping(alertId, "AUTO", 0);
    const signed = await newMapping(alertId, "AUTO", 1);
    const manual = await newMapping(alertId, "MANUAL", 2);
    const conf = await inject(env.app, officer.token, "PATCH", `/api/v1/legal/mappings/${signed}/confirm`, concur());
    expect(conf.statusCode, conf.body).toBe(200);

    const res = await inject(env.app, officer.token, "GET", `/api/v1/legal/mappings/dopams_alert/${alertId}`);
    expect(res.statusCode, res.body).toBe(200);
    const byId = new Map((body(res).mappings as any[]).map((m) => [m.mappingId, m]));
    expect(byId.get(unlinked)).toMatchObject({ mappingSource: "AUTO", status: "PENDING", confirmed: false, aiOutputId: null, aiOutputStatus: null });
    expect(byId.get(signed)).toMatchObject({ mappingSource: "AUTO", status: "APPROVED", confirmed: true, aiOutputId: body(conf).outputId, aiOutputStatus: "SIGNED_CONCUR" });
    expect(byId.get(manual)).toMatchObject({ mappingSource: "MANUAL", aiOutputId: null });
    for (const m of byId.values()) expect(typeof m.statuteId).toBe("string");
  });

  it.skipIf(!DB_READY)("a non-uuid entityId → 400 VALIDATION_ERROR", async () => {
    const res = await inject(env.app, officer.token, "GET", "/api/v1/legal/mappings/dopams_alert/not-a-uuid");
    expect(res.statusCode).toBe(400);
    expect(body(res).error).toBe("VALIDATION_ERROR");
  });
});
