// D-P5-4 Search: the search_document index (kinds fir, finding, entity) built from the same events, queried through
// GET /api/v1/search with platform test tokens. Scope-filtered in SQL (a hit outside the scope is never counted or
// returned), 400 for anything outside the query contract, and every search audited (producer search).
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { validatePlatformEvent } from "@puda/api-core";
import { DIST_A, DIST_B, PS_A, PS_B, firEvent, findingEvent, newPool, nextFirId, outbox, resetReadSide, resolvedEvent, testApp, testConsumers, token } from "./helpers";

let pool: pg.Pool;
let app: FastifyInstance;
let tc: ReturnType<typeof testConsumers>;
const T: Record<string, string> = {};

beforeAll(async () => {
  pool = newPool();
  app = await testApp(pool);
  T.all = await token(["ap"], "officer.state");
  T.dA = await token([DIST_A], "officer.da");
  T.dB = await token([DIST_B], "officer.db");
});
afterAll(async () => {
  await app?.close();
  await pool?.end();
});
beforeEach(async () => {
  await resetReadSide(pool);
  tc = testConsumers(pool);
});

type J = Record<string, any>;
async function search(qs: string, tok = T.all): Promise<{ status: number; json: J }> {
  const res = await app.inject({ method: "GET", url: `/api/v1/search${qs}`, headers: { authorization: `Bearer ${tok}` } });
  return { status: res.statusCode, json: res.json() };
}

describe("Search", () => {
  it("finds a FIR by registration number, fir id and station code, with case_id fir:<fir_id>", async () => {
    const F = nextFirId();
    await tc.publish(firEvent(F, PS_A, 1));
    await tc.publish(firEvent(F, PS_A, 2));
    const reg = `${PS_A[0]}/2026/${F}`;
    const r = await search(`?q=${encodeURIComponent(reg)}`);
    expect(r.status).toBe(200);
    expect(r.json.results).toEqual([{ kind: "fir", id: `fir:${F}`, title: `FIR ${reg}`, case_id: `fir:${F}`, score: 1 }]);
    expect((await search(`?q=${F}&kind=fir`)).json.results.map((x: J) => x.case_id)).toEqual([`fir:${F}`]);
    expect((await search(`?q=${encodeURIComponent(PS_A[0])}&kind=fir`)).json.results.some((x: J) => x.case_id === `fir:${F}`)).toBe(true);
    // case-insensitive substring; prefix scores between exact and substring
    const part = await search(`?q=${encodeURIComponent(reg.slice(0, -1))}&kind=fir`);
    expect(part.json.results[0]).toMatchObject({ case_id: `fir:${F}`, score: 0.8 });
  });

  it("finds a finding by case number and finding type, and an entity by its id; kind filters", async () => {
    const F = nextFirId();
    const fid = randomUUID();
    const E = randomUUID();
    await tc.publish(findingEvent({ findingId: fid, firId: F, caseNumber: `CN-${F}`, type: "drug_trace", nodes: [`ps:${PS_A[0]}`] }));
    await tc.publish(resolvedEvent(E, 1, [{ service: "dopams", record_id: `subject:s-${F}` }]));
    const byCn = await search(`?q=cn-${F}&kind=finding`);
    expect(byCn.json.results).toEqual([{ kind: "finding", id: fid, title: `drug_trace · CN-${F}`, case_id: `fir:${F}`, score: 1 }]);
    expect((await search(`?q=DRUG_TRACE&kind=finding`)).json.results.map((x: J) => x.id)).toContain(fid);
    const byEntity = await search(`?q=${E}&kind=entity`);
    expect(byEntity.json.results).toEqual([{ kind: "entity", id: E, title: `person entity ${E}`, entity_id: E, score: 1 }]);
    expect((await search(`?q=${E}&kind=fir`)).json.results).toEqual([]);
  });

  it("an entity merged into another leaves the index; the survivor stays", async () => {
    const E1 = randomUUID();
    const E2 = randomUUID();
    await tc.publish(resolvedEvent(E2, 1, [{ service: "dopams", record_id: "subject:m-2" }]));
    await tc.publish(resolvedEvent(E1, 2, [{ service: "dopams", record_id: "subject:m-2" }], { merged: [E2] }));
    expect((await search(`?q=${E2}&kind=entity`)).json.results).toEqual([]);
    expect((await search(`?q=${E1}&kind=entity`)).json.results).toHaveLength(1);
  });

  it("scope: hits outside the token's scope are never returned (district A vs district B)", async () => {
    const FA = nextFirId();
    const FB = nextFirId();
    await tc.publish(firEvent(FA, PS_A, 1));
    await tc.publish(firEvent(FB, PS_B, 1));
    await tc.publish(findingEvent({ firId: FA, caseNumber: `SC-${FA}`, nodes: [`ps:${PS_A[0]}`] }));
    const regA = encodeURIComponent(`${PS_A[0]}/2026/${FA}`);
    expect((await search(`?q=${regA}`, T.dA)).json.results.map((x: J) => x.case_id)).toContain(`fir:${FA}`);
    const b = await search(`?q=${regA}`, T.dB);
    expect(b.status).toBe(200);
    expect(b.json.results).toEqual([]);
    expect((await search(`?q=SC-${FA}`, T.dB)).json.results).toEqual([]);
    // "/2026/" matches both FIRs: each district sees only its own
    const yearA = (await search(`?q=%2F2026%2F&kind=fir&limit=50`, T.dA)).json.results.map((x: J) => x.case_id);
    const yearB = (await search(`?q=%2F2026%2F&kind=fir&limit=50`, T.dB)).json.results.map((x: J) => x.case_id);
    expect(yearA).toEqual([`fir:${FA}`]);
    expect(yearB).toEqual([`fir:${FB}`]);
  });

  it("limit bounds the results (default 20)", async () => {
    for (let i = 0; i < 22; i++) await tc.publish(firEvent(nextFirId(), PS_A, 1));
    expect((await search(`?q=%2F2026%2F`)).json.results).toHaveLength(20);
    expect((await search(`?q=%2F2026%2F&limit=3`)).json.results).toHaveLength(3);
    expect((await search(`?q=%2F2026%2F&limit=50`)).json.results).toHaveLength(22);
  });

  it("400 for a missing, empty or over-long q, a bad limit or an unknown kind", async () => {
    for (const bad of ["", "?q=", "?q=%20%20", `?q=${"a".repeat(101)}`, "?q=x&limit=51", "?q=x&limit=0", "?q=x&limit=abc", "?q=x&kind=person", "?q=a&q=b"]) {
      const r = await search(bad);
      expect(r.status, bad).toBe(400);
      expect(r.json.error.code, bad).toBe("VALIDATION_ERROR");
    }
    expect((await search(`?q=${"a".repeat(100)}&limit=50&kind=entity`)).status).toBe(200);
  });

  it("every search emits a catalogue-valid audit.event.v1 (producer search, actor = the officer, no query text)", async () => {
    await search(`?q=secret-term-${randomUUID()}&kind=fir`, T.dA);
    await search(`?q=`, T.dA);
    const audits = (await outbox(pool, "audit.event.v1")).filter((e) => e.producer === "search");
    expect(audits).toHaveLength(2);
    for (const a of audits) {
      expect(validatePlatformEvent("audit.event.v1", a)).toBeTruthy();
      expect(a.actor).toEqual({ sub: "user-officer.da", kind: "user" });
      expect(JSON.stringify(a)).not.toContain("secret-term");
    }
    expect(audits.map((a) => [(a.data as J).action, (a.data as J).outcome, (a.data as J).resource.id])).toEqual([
      ["search.query", "success", "fir"],
      ["search.query", "error", "invalid"],
    ]);
  });
});
