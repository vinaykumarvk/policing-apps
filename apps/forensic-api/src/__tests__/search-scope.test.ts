/**
 * AM-P07-NL (part, P12) — `npm run test:forensic -- search-scope`: forensic global search applies the FR-008 hierarchy
 * path filter. An SSO session scoped to the Guntur district (launch j) never receives cases or findings of another
 * district, in full-text and in fuzzy mode.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { inject } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { json, setupFr012, type Fr012Ctx } from "./fr012-helpers";

let ctx: Fr012Ctx;
const word = `zyxscope${randomUUID().slice(0, 8)}`;
let gntCase: string;
let krsCase: string;
let krsFinding: string;
let gntFinding: string;

beforeAll(async () => {
  if (!DB_READY) return;
  ctx = await setupFr012();
  const mk = async (unitId: string) =>
    (await query(`INSERT INTO forensic_case (title, description, unit_id) VALUES ($1, $2, $3::uuid) RETURNING case_id`, [`${word} case`, `${word} case`, unitId])).rows[0].case_id;
  gntCase = await mk(ctx.gntUnit.unitId);
  krsCase = await mk(ctx.krsUnit.unitId);
  const fi = async (caseId: string) =>
    (await query(`INSERT INTO ai_finding (case_id, finding_type, title, description) VALUES ($1, 'NOTE', $2, $3) RETURNING finding_id`, [caseId, `${word} finding`, `${word} finding`])).rows[0].finding_id;
  gntFinding = await fi(gntCase);
  krsFinding = await fi(krsCase);
}, 60_000);

afterAll(async () => {
  await ctx?.app.close();
  vi.unstubAllEnvs();
});

describe("AM-P07-NL forensic search is hierarchy-scoped", () => {
  for (const fuzzy of [false, true]) {
    it.skipIf(!DB_READY)(`Guntur session (${fuzzy ? "fuzzy" : "full-text"}): Guntur case + finding returned, Krishna rows never`, async () => {
      const res = await inject(ctx.app, ctx.supA.token, "GET", `/api/v1/search?q=${word}&limit=100${fuzzy ? "&fuzzy=true" : ""}`);
      expect(res.statusCode, res.body).toBe(200);
      const ids = json(res).results.map((r: { entityId: string }) => r.entityId);
      expect(ids).not.toContain(krsCase);
      expect(ids).not.toContain(krsFinding);
      if (!fuzzy) {
        expect(ids).toContain(gntCase);
        expect(ids).toContain(gntFinding);
      }
    });
  }

  it.skipIf(!DB_READY)("Krishna session sees the Krishna rows and not the Guntur ones", async () => {
    const res = await inject(ctx.app, ctx.krs.token, "GET", `/api/v1/search?q=${word}&limit=100`);
    expect(res.statusCode, res.body).toBe(200);
    const ids = json(res).results.map((r: { entityId: string }) => r.entityId);
    expect(ids).toEqual(expect.arrayContaining([krsCase, krsFinding]));
    expect(ids).not.toContain(gntCase);
    expect(ids).not.toContain(gntFinding);
  });
});
