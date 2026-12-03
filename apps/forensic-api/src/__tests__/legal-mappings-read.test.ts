/**
 * TS-FR012-INT-04 (forensic, `npm run test:forensic -- legal-mappings-read`): API-LEG-018
 * GET /api/v1/legal/mappings/{entityType}/{entityId} returns status, mappingSource, aiOutputId (null when unlinked)
 * and aiOutputStatus — what SCR-015 needs to choose between the subject route and the output route.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GOOD_BASIS, inject } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { DB_READY } from "../test-db-ready";
import { json, newCase, newMapping, setupFr012, type Fr012Ctx } from "./fr012-helpers";

let ctx: Fr012Ctx;

beforeAll(async () => {
  if (!DB_READY) return;
  ctx = await setupFr012();
}, 60_000);

afterAll(async () => {
  await ctx?.app.close();
  vi.unstubAllEnvs();
});

describe("API-LEG-018 legal mappings read (forensic)", () => {
  it.skipIf(!DB_READY)("unlinked AI row → aiOutputId null; after a sign-off → linked id, SIGNED_CONCUR, status CONFIRMED", async () => {
    const caseId = await newCase(ctx.gntUnit.unitId);
    const auto = await newMapping(caseId, "AUTO", 0);
    const manual = await newMapping(caseId, "MANUAL", 1);
    const url = `/api/v1/legal/mappings/forensic_case/${caseId}`;

    const before = await inject(ctx.app, ctx.supA.token, "GET", url);
    expect(before.statusCode, before.body).toBe(200);
    const byId = (body: any) => Object.fromEntries(body.mappings.map((m: any) => [m.mappingId, m]));
    const b = byId(json(before));
    expect(b[auto]).toMatchObject({ mappingId: auto, mappingSource: "AUTO", status: "SUGGESTED", confirmed: false, aiOutputId: null, aiOutputStatus: null });
    expect(b[manual]).toMatchObject({ mappingSource: "MANUAL", aiOutputId: null });
    expect(typeof b[auto].statuteId).toBe("string");
    expect(b[auto]).toHaveProperty("section");

    const signed = await inject(ctx.app, ctx.supA.token, "PATCH", `/api/v1/legal/mappings/${auto}/confirm`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(signed.statusCode, signed.body).toBe(200);
    const a = byId(json(await inject(ctx.app, ctx.supA.token, "GET", url)));
    expect(a[auto]).toMatchObject({ status: "CONFIRMED", confirmed: true, aiOutputId: json(signed).outputId, aiOutputStatus: "SIGNED_CONCUR" });
  });

  it.skipIf(!DB_READY)("entityId must be a uuid → 400 VALIDATION_ERROR", async () => {
    const res = await inject(ctx.app, ctx.supA.token, "GET", "/api/v1/legal/mappings/forensic_case/not-a-uuid");
    expect(res.statusCode).toBe(400);
    expect(json(res).error).toBe("VALIDATION_ERROR");
  });
});
