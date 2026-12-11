// D-P5-4 Case360 v2, end to end on the migrated read_side database: events in through the real consumers (idempotent
// by event_key, version-gated), reads through the HTTP API with platform test tokens (audience read-models), audit
// read back from the outbox. Covers every consumer, stale / replayed versions, merges, open candidates and scope.
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { validatePlatformEvent } from "@puda/api-core";
import {
  DIST_A,
  DIST_B,
  PS_A,
  PS_B,
  firEvent,
  findingEvent,
  linkedEvent,
  newPool,
  nextFirId,
  observedEvent,
  outbox,
  resetReadSide,
  resolvedEvent,
  testApp,
  testConsumers,
  token,
} from "./helpers";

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
  T.noRole = await token(["ap"], "officer.none", []);
  T.other = await token(["ap"], "officer.state", ["viewer"], "entity-registry");
  T.empty = await token([], "officer.noscope");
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
async function get(url: string, tok?: string): Promise<{ status: number; json: J }> {
  const res = await app.inject({ method: "GET", url, headers: tok ? { authorization: `Bearer ${tok}` } : {} });
  let json: J = {};
  try {
    json = res.json();
  } catch {
    json = {};
  }
  return { status: res.statusCode, json };
}
const case360 = (fir: number, tok = T.all) => get(`/api/v1/case360/fir:${fir}`, tok);

describe("Case360 v2 from events", () => {
  it("builds case, finding, person, entity with other records and open candidates; stale replays never roll back", async () => {
    const F = nextFirId();
    const person = `person:${F}01`;
    const subj = `subject:t-${F}`;
    const actor = `actor:t-${F}`;
    const E1 = randomUUID();
    const E2 = randomUUID();
    const finding = randomUUID();
    const v1 = firEvent(F, PS_A, 1, 1);
    expect(await tc.publish(v1)).toBe("processed");
    expect(await tc.publish(firEvent(F, PS_A, 2, 5))).toBe("processed");
    expect(await tc.publish(v1)).toBe("duplicate"); // same event_key: idempotent
    expect(await tc.publish(firEvent(F, PS_A, 1, 1))).toBe("duplicate"); // a re-emitted v1 has the same key
    expect(await tc.publish(findingEvent({ findingId: finding, firId: F, caseNumber: `TST-${F}`, nodes: [`ps:${PS_A[0]}`] }))).toBe("processed");
    expect(await tc.publish(observedEvent({ service: "case-fir", recordId: person, version: 3, nodes: [`ps:${PS_A[0]}`], firId: F }))).toBe("processed");
    expect(await tc.publish(resolvedEvent(E2, 1, [{ service: "dopams", record_id: subj }]))).toBe("processed");
    expect(await tc.publish(resolvedEvent(E1, 1, [{ service: "case-fir", record_id: person }]))).toBe("processed");
    const merged = [
      { service: "case-fir", record_id: person },
      { service: "dopams", record_id: subj },
      { service: "social-media", record_id: actor },
    ];
    expect(await tc.publish(resolvedEvent(E1, 2, merged, { merged: [E2] }))).toBe("processed");
    // a stale v1 with a new event id but an older version (a re-emission with a different key is still version-gated)
    const staleE1 = resolvedEvent(E1, 1, [{ service: "case-fir", record_id: person }]);
    staleE1.event_key = `${E1}:1-replay`;
    expect(await tc.publish(staleE1)).toBe("processed");
    const L = randomUUID();
    expect(await tc.publish(linkedEvent(L, 1, E1, randomUUID(), "active"))).toBe("processed");

    const r = await case360(F);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      case360_version: "platform.case360.v2",
      case: {
        case_id: `fir:${F}`,
        fir_id: F,
        fir_reg_num: `${PS_A[0]}/2026/${F}`,
        ps_cd: PS_A[0],
        last_change_type: "UPDATE",
        record_version: 2,
        updated_at: expect.any(String),
      },
      findings: [{ finding_id: finding, finding_type: "test_finding", severity: "high", state: "CONFIRMED", case_number: `TST-${F}`, dopams_case_ref: null }],
      persons: [
        {
          source_ref: { service: "case-fir", record_id: person },
          status: "active",
          entity_id: E1,
          open_candidates: 1,
          other_records: [
            { service: "dopams", record_id: subj },
            { service: "social-media", record_id: actor },
          ],
        },
      ],
      degraded: [],
    });
    expect(JSON.stringify(r.json)).not.toMatch(/[0-9a-f]{64}/); // no fingerprint
    // the merged entity lost its members
    const m = await pool.query(`SELECT count(*)::int n FROM read_side.entity_member WHERE entity_id = $1`, [E2]);
    expect(m.rows[0].n).toBe(0);

    // retracting the link closes the candidate; a stale active link version is ignored
    expect(await tc.publish(linkedEvent(L, 2, E1, randomUUID(), "retracted"))).toBe("processed");
    const stale = linkedEvent(L, 1, E1, randomUUID(), "active");
    stale.event_key = `${L}:1-replay`;
    expect(await tc.publish(stale)).toBe("processed");
    expect((await case360(F)).json.persons[0].open_candidates).toBe(0);
  });

  it("a revert (a later version of the merged entity) brings its members back; the survivor's new version drops them", async () => {
    const F = nextFirId();
    const person = `person:${F}01`;
    const subj = `subject:r-${F}`;
    const E1 = randomUUID();
    const E2 = randomUUID();
    await tc.publish(firEvent(F, PS_A, 1));
    await tc.publish(observedEvent({ service: "case-fir", recordId: person, nodes: [`ps:${PS_A[0]}`], firId: F }));
    await tc.publish(resolvedEvent(E1, 1, [{ service: "case-fir", record_id: person }]));
    await tc.publish(resolvedEvent(E2, 1, [{ service: "dopams", record_id: subj }]));
    await tc.publish(resolvedEvent(E1, 2, [{ service: "case-fir", record_id: person }, { service: "dopams", record_id: subj }], { merged: [E2] }));
    expect((await case360(F)).json.persons[0].other_records).toEqual([{ service: "dopams", record_id: subj }]);
    // revert: the registry bumps both
    await tc.publish(resolvedEvent(E1, 3, [{ service: "case-fir", record_id: person }]));
    await tc.publish(resolvedEvent(E2, 2, [{ service: "dopams", record_id: subj }]));
    const p = (await case360(F)).json.persons[0];
    expect(p.entity_id).toBe(E1);
    expect(p.other_records).toEqual([]);
    const e2 = await pool.query(`SELECT merged_into FROM read_side.entity_view WHERE entity_id = $1`, [E2]);
    expect(e2.rows[0].merged_into).toBeNull();
  });

  it("an observation keeps only source_ref, status and context refs; a newer withdrawn version wins, an older one is ignored", async () => {
    const F = nextFirId();
    const person = `person:${F}02`;
    await tc.publish(firEvent(F, PS_A, 1));
    await tc.publish(observedEvent({ service: "case-fir", recordId: person, version: 4, nodes: [`ps:${PS_A[0]}`], firId: F, phone: "9876599999" }));
    await tc.publish(observedEvent({ service: "case-fir", recordId: person, version: 5, status: "withdrawn", nodes: [`ps:${PS_A[0]}`], firId: F }));
    await tc.publish(observedEvent({ service: "case-fir", recordId: person, version: 2, nodes: [`ps:${PS_A[0]}`], firId: F }));
    const r = await case360(F);
    expect(r.json.persons).toEqual([{ source_ref: { service: "case-fir", record_id: person }, status: "withdrawn", entity_id: null, open_candidates: 0, other_records: [] }]);
    const row = await pool.query(`SELECT to_jsonb(p)::text t FROM read_side.person_record p WHERE source_key = $1`, [`case-fir:${person}`]);
    expect(row.rows[0].t).not.toMatch(/[0-9a-f]{64}/);
    expect(row.rows[0].t).not.toContain("9876599999");
  });

  it("findings keep the highest event-key version; a finding without fir_id is not on any case", async () => {
    const F = nextFirId();
    const fid = randomUUID();
    await tc.publish(firEvent(F, PS_A, 1));
    await tc.publish(findingEvent({ findingId: fid, firId: F, caseNumber: `V-${F}`, state: "REVIEWED", version: 3, nodes: [`ps:${PS_A[0]}`] }));
    await tc.publish(findingEvent({ findingId: fid, firId: F, caseNumber: `V-${F}`, state: "CONFIRMED", version: 2, nodes: [`ps:${PS_A[0]}`] }));
    await tc.publish(findingEvent({ caseNumber: `NOFIR-${F}`, nodes: [`ps:${PS_A[0]}`] }));
    const r = await case360(F);
    expect(r.json.findings.map((f: J) => [f.finding_id, f.state])).toEqual([[fid, "REVIEWED"]]);
  });

  it("scope: a district-B reader gets 404 for a district-A case and reads its own; out-of-scope findings are hidden", async () => {
    const FA = nextFirId();
    const FB = nextFirId();
    await tc.publish(firEvent(FA, PS_A, 1));
    await tc.publish(firEvent(FB, PS_B, 1));
    // a finding on the district-A FIR filed by a district-B station is visible only to B-scope readers of that finding
    await tc.publish(findingEvent({ firId: FA, caseNumber: `X-${FA}`, nodes: [`ps:${PS_B[0]}`] }));
    expect((await case360(FA, T.dB)).status).toBe(404);
    expect((await case360(FA, T.dB)).json).toMatchObject({ error: { code: "CASE_NOT_FOUND" } });
    expect((await case360(FB, T.dB)).status).toBe(200);
    expect((await case360(FA, T.dA)).json.findings).toEqual([]);
    expect((await case360(FA, T.all)).json.findings).toHaveLength(1);
    expect((await case360(FA, T.empty)).status).toBe(404);
  });

  it("errors: unknown and malformed ids are 404 CASE_NOT_FOUND; no token / another audience 401; no role 403", async () => {
    expect((await get("/api/v1/case360/fir:999999999", T.all)).json).toEqual({ error: { code: "CASE_NOT_FOUND", message: "Case not found" } });
    expect((await get("/api/v1/case360/CASE-DOPAMS-001", T.all)).status).toBe(404);
    expect((await get("/api/v1/case360/fir:1")).status).toBe(401);
    expect((await get("/api/v1/case360/fir:1", T.other)).status).toBe(401);
    expect((await get("/api/v1/case360/fir:1", T.noRole)).status).toBe(403);
  });

  it("every Case360 read emits a catalogue-valid audit.event.v1 (producer read-models, actor = the reading officer)", async () => {
    const F = nextFirId();
    await tc.publish(firEvent(F, PS_A, 1));
    await case360(F, T.dA);
    await case360(F, T.dB);
    const audits = (await outbox(pool, "audit.event.v1")).filter((e) => e.producer === "read-models");
    expect(audits).toHaveLength(2);
    for (const a of audits) {
      expect(validatePlatformEvent("audit.event.v1", a)).toBeTruthy();
      expect(a.data).toMatchObject({ action: "case360.read", resource: { type: "case360", id: `fir:${F}` } });
    }
    expect(audits.map((a) => [a.actor, (a.data as J).outcome])).toEqual([
      [{ sub: "user-officer.da", kind: "user" }, "success"],
      [{ sub: "user-officer.db", kind: "user" }, "error"],
    ]);
    expect(audits[0].scope.nodes).toEqual([DIST_A]);
  });

  it("an envelope on the wrong topic is dead-lettered, never applied", async () => {
    const env = firEvent(nextFirId(), PS_A, 1);
    const outcome = await tc.consumers.get("forensic.finding.v1")!.handleMessage(Buffer.from(JSON.stringify(env)));
    expect(outcome).toBe("dead-lettered");
    expect((await pool.query(`SELECT count(*)::int n FROM read_side.case_view`)).rows[0].n).toBe(0);
  });
});
