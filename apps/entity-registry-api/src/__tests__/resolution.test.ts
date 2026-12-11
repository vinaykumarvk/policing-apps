// D-P5-3 resolution, end to end on the migrated entity_registry database: observations in through the real consumer,
// decisions through the HTTP API with platform test tokens, events and audit read back from the outbox.
// OD-1: nothing ever merges automatically — only an officer's accept does.
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { validatePlatformEvent } from "@puda/api-core";
import { DIST_A, PS_A, PS_B, fingerprinter, newPool, observation, outbox, resetRegistry, testApp, testConsumer, token, type Rec } from "./helpers";

let pool: pg.Pool;
let app: FastifyInstance;
let tc: ReturnType<typeof testConsumer>;
const T: Record<string, string> = {};

const P1 = "9876500001";
const P2 = "9876500002";
let R: Record<"r1" | "r2" | "r3" | "r4" | "r5" | "r6", Rec>;

beforeAll(async () => {
  pool = newPool();
  app = await testApp(pool);
  T.rev = await token(["reviewer", "viewer"]);
  T.view = await token(["viewer"], ["ap"], "officer.viewer");
  T.revA = await token(["reviewer", "viewer"], [DIST_A], "officer.district");
  T.other = await token(["viewer"], ["ap"], "officer.one", "dopams");
});
afterAll(async () => {
  await app?.close();
  await pool?.end();
});
beforeEach(async () => {
  await resetRegistry(pool);
  tc = testConsumer(pool);
  const sfx = randomBytes(3).toString("hex");
  const handle = { platform: "x", handle: `t_${sfx}` };
  R = {
    r1: { service: "case-fir", recordId: `person:9${sfx}1`, nodes: [`ps:${PS_A[0]}`], input: { phones: [P1], name: "Anil Kumar Test", age: 31 } },
    r2: { service: "dopams", recordId: `subject:t-${sfx}-2`, nodes: [PS_A[1]], input: { phones: [P1], handles: [handle], name: "Anil Kumar Test", age: 33 } },
    r3: { service: "social-media", recordId: `actor:t-${sfx}-3`, nodes: ["ap"], input: { handles: [handle], name: "anil_k" } },
    r4: { service: "dopams", recordId: `subject:t-${sfx}-4`, nodes: [PS_A[1]], input: { name: "Kumar  Anil  Test", age: 36 } },
    r5: { service: "case-fir", recordId: `person:9${sfx}5`, nodes: [`ps:${PS_B[0]}`], input: { phones: [P2], name: "Bhaskar Test", age: 50 } },
    r6: { service: "dopams", recordId: `subject:t-${sfx}-6`, nodes: [PS_B[1]], input: { phones: [P2], name: "Bhaskara Rao Test", age: 20 } },
  };
});

type J = Record<string, any>;
async function call(method: "GET" | "POST", url: string, tok?: string, body?: unknown): Promise<{ status: number; json: J; text: string }> {
  const res = await app.inject({ method, url, headers: tok ? { authorization: `Bearer ${tok}` } : {}, ...(body !== undefined ? { payload: body as object } : {}) });
  let json: J = {};
  try {
    json = res.json();
  } catch {
    json = {};
  }
  return { status: res.statusCode, json, text: res.body };
}
const bySource = (r: Rec, tok = T.rev) => call("GET", `/api/v1/entities/by-source/${r.service}/${encodeURIComponent(r.recordId)}`, tok);
const list = async (q = "", tok = T.rev) => (await call("GET", `/api/v1/candidates${q}`, tok)).json.candidates as J[];
const refKey = (r: Rec) => `${r.service}|${r.recordId}`;
const pairOf = (c: J) => new Set([...c.records_a, ...c.records_b].map((x: J) => `${x.service}|${x.record_id}`));
const findPair = (l: J[], a: Rec, b: Rec) => l.find((c) => pairOf(c).has(refKey(a)) && pairOf(c).has(refKey(b)));
async function observeAll() {
  for (const r of Object.values(R)) expect(await tc.observe(r)).toBe("processed");
}
async function ids() {
  const out: Record<string, string> = {};
  for (const [k, r] of Object.entries(R)) out[k] = (await bySource(r)).json.entity_id;
  return out;
}

describe("observations (D-P5-3 rules)", () => {
  it("each new active source record becomes its own entity v1 with a deterministic resolved event — no automatic merge (OD-1)", async () => {
    await observeAll();
    const e = await ids();
    expect(new Set(Object.values(e)).size).toBe(6);
    for (const [k, r] of Object.entries(R)) {
      const v = (await bySource(r)).json;
      expect(v).toMatchObject({ entity_id: e[k], entity_type: "person", version: 1, merged_into: null, records: [{ service: r.service, record_id: r.recordId, status: "active" }] });
    }
    const resolved = await outbox(pool, "entity.resolved.v1");
    expect(resolved).toHaveLength(6);
    for (const env of resolved) {
      expect(() => validatePlatformEvent("entity.resolved.v1", env)).not.toThrow();
      expect(env.producer).toBe("entity-registry");
      expect(env.data).toMatchObject({ entity_version: 1, resolution_method: "deterministic", confidence: 1 });
      expect((env.data as J).source_refs).toHaveLength(1);
    }
    expect((await pool.query("SELECT count(*)::int n FROM entity_registry.merge_record")).rows[0].n).toBe(0);
  });

  it("an observation applies only with a higher record_version; a replay or an older version is acknowledged and ignored", async () => {
    expect(await tc.observe(R.r4, 3)).toBe("processed");
    const before = (await bySource(R.r4)).json;
    expect(await tc.observe(R.r4, 3)).toBe("duplicate");
    // an older version under another event key: consumed, but the stored version 3 wins
    const older = { ...observation(R.r4, 2), event_key: `${R.r4.service}:${R.r4.recordId}:2b` };
    expect(await tc.consumer.handleMessage(Buffer.from(JSON.stringify(older)))).toBe("processed");
    const row = (await pool.query("SELECT record_version FROM entity_registry.observation WHERE source_key = $1", [`${R.r4.service}:${R.r4.recordId}`])).rows[0];
    expect(Number(row.record_version)).toBe(3);
    expect((await bySource(R.r4)).json).toEqual(before);
    expect(await outbox(pool, "entity.resolved.v1")).toHaveLength(1);
  });

  it("a withdrawn observation leaves its entity: retired when empty, version + 1 and a resolved event when members remain; its candidates are superseded", async () => {
    await observeAll();
    const e = await ids();
    expect(await tc.observe(R.r4, 2, "withdrawn")).toBe("processed");
    expect((await bySource(R.r4)).status).toBe(404);
    expect((await call("GET", `/api/v1/entities/${e.r4}`, T.rev)).status).toBe(404);
    expect((await list("?basis=weak")).some((c) => pairOf(c).has(refKey(R.r4)))).toBe(false);

    // merge r1+r2, then withdraw r2: the survivor keeps r1 at the next version
    const c12 = findPair(await list(), R.r1, R.r2)!;
    const m = await call("POST", `/api/v1/candidates/${c12.candidate_id}/accept`, T.rev, { reason: "same phone" });
    expect(m.status).toBe(200);
    expect(await tc.observe(R.r2, 2, "withdrawn")).toBe("processed");
    const s = (await call("GET", `/api/v1/entities/${e.r1}`, T.rev)).json;
    expect(s.version).toBe(3);
    expect(s.records).toEqual([{ service: R.r1.service, record_id: R.r1.recordId, status: "active" }]);
    const last = (await outbox(pool, "entity.resolved.v1")).filter((x) => (x.data as J).entity_id === e.r1).at(-1)!;
    expect(last.data).toMatchObject({ entity_version: 3, source_refs: [{ service: R.r1.service, record_id: R.r1.recordId }] });
  });
});

describe("candidates (strong, weak, rejected, reopened)", () => {
  it("strong candidates share a phone / handle fingerprint (score 0.9, basis = shared kinds); weak = same name key + age bands ≤ 5 apart (0.5, [name_age])", async () => {
    await observeAll();
    const strong = await list();
    const c12 = findPair(strong, R.r1, R.r2)!;
    const c23 = findPair(strong, R.r2, R.r3)!;
    const c56 = findPair(strong, R.r5, R.r6)!;
    expect(c12).toMatchObject({ status: "open", score: 0.9, basis: ["phone"] });
    expect(c23).toMatchObject({ status: "open", score: 0.9, basis: ["handle"] });
    expect(c56).toMatchObject({ status: "open", score: 0.9, basis: ["phone"] });
    expect(findPair(strong, R.r1, R.r4)).toBeUndefined();
    const weak = await list("?basis=weak");
    expect(findPair(weak, R.r1, R.r4)).toMatchObject({ score: 0.5, basis: ["name_age"] });
    expect(findPair(weak, R.r2, R.r4)).toMatchObject({ score: 0.5, basis: ["name_age"] });
    expect(findPair(weak, R.r1, R.r2)).toBeUndefined();
    expect(findPair(await list("?basis=all"), R.r1, R.r3)).toBeUndefined();
    expect(weak.every((c) => c.records_a.length > 0 && c.records_b.length > 0)).toBe(true);

    const linked = await outbox(pool, "entity.linked.v1");
    for (const c of [c12, c23, c56]) {
      const env = linked.find((x) => (x.data as J).link_id === c.candidate_id)!;
      expect(() => validatePlatformEvent("entity.linked.v1", env)).not.toThrow();
      expect(env.data).toMatchObject({ link_version: 1, link_type: "same_as_candidate", status: "active", confidence: 0.9 });
      expect((env.data as J).basis_refs).toHaveLength(2);
    }
  });

  it("validates status, basis and limit (1..200, default 50)", async () => {
    expect((await call("GET", "/api/v1/candidates?limit=500", T.rev)).status).toBe(400);
    expect((await call("GET", "/api/v1/candidates?limit=0", T.rev)).status).toBe(400);
    expect((await call("GET", "/api/v1/candidates?status=superseded", T.rev)).json.error.code).toBe("VALIDATION_ERROR");
    expect((await call("GET", "/api/v1/candidates?basis=name", T.rev)).status).toBe(400);
    await observeAll();
    expect(await list("?basis=all&limit=1")).toHaveLength(1);
  });

  it("a rejected pair is not reopened by the same fingerprints, only by a fingerprint the two did not share before", async () => {
    await observeAll();
    const c56 = findPair(await list(), R.r5, R.r6)!;
    const r = await call("POST", `/api/v1/candidates/${c56.candidate_id}/reject`, T.rev, { reason: "different people" });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ candidate_id: c56.candidate_id, status: "rejected" });
    expect((await call("POST", `/api/v1/candidates/${c56.candidate_id}/reject`, T.rev, { reason: "again" })).json.error.code).toBe("CANDIDATE_NOT_OPEN");
    expect(findPair(await list("?status=rejected"), R.r5, R.r6)?.status).toBe("rejected");
    const linked = (await outbox(pool, "entity.linked.v1")).filter((x) => (x.data as J).link_id === c56.candidate_id);
    expect(linked.map((x) => [(x.data as J).link_version, (x.data as J).status])).toEqual([[1, "active"], [2, "retracted"]]);

    await tc.observe(R.r6, 2);
    expect(findPair(await list("?basis=all"), R.r5, R.r6)).toBeUndefined();
    await tc.observe(R.r6, 3, "active", { nationalIds: ["234567890123"] });
    expect(findPair(await list("?basis=all"), R.r5, R.r6)).toBeUndefined();
    await tc.observe(R.r5, 2, "active", { nationalIds: ["234567890123"] });
    const reopened = findPair(await list("?basis=all"), R.r5, R.r6)!;
    expect(reopened).toMatchObject({ status: "open", basis: ["phone", "national_id"] });
    expect(reopened.candidate_id).not.toBe(c56.candidate_id);
  });
});

describe("accept, reject and revert", () => {
  it("accept: survivor = the earlier-created entity, members move, manual resolved event, audit entity.merge by the officer; the merged entity's candidates are recomputed", async () => {
    await observeAll();
    const e = await ids();
    const c12 = findPair(await list(), R.r1, R.r2)!;
    const r = await call("POST", `/api/v1/candidates/${c12.candidate_id}/accept`, T.rev, { reason: "same phone, same person" });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ merge_id: expect.any(String), survivor_entity_id: e.r1, merged_entity_id: e.r2, entity_version: 2 });
    expect((await call("POST", `/api/v1/candidates/${c12.candidate_id}/accept`, T.rev, { reason: "again" })).status).toBe(409);
    expect((await bySource(R.r2)).json).toMatchObject({ entity_id: e.r1, version: 2 });
    expect((await bySource(R.r2)).json.records).toHaveLength(2);
    expect((await call("GET", `/api/v1/entities/${e.r2}`, T.rev)).json).toMatchObject({ entity_id: e.r2, merged_into: e.r1, records: [] });

    const v2 = (await outbox(pool, "entity.resolved.v1")).find((x) => (x.data as J).entity_id === e.r1 && (x.data as J).entity_version === 2)!;
    expect(v2.data).toMatchObject({ resolution_method: "manual", confidence: 0.9, merged_entity_ids: [e.r2] });
    expect((v2.data as J).source_refs).toHaveLength(2);
    expect(v2.actor).toEqual({ sub: "user-officer.one", kind: "user" });

    const audit = (await outbox(pool, "audit.event.v1")).find((x) => (x.data as J).action === "entity.merge")!;
    expect(() => validatePlatformEvent("audit.event.v1", audit)).not.toThrow();
    expect(audit.actor).toEqual({ sub: "user-officer.one", kind: "user" });
    expect(audit.data).toMatchObject({ outcome: "success", resource: { type: "merge", id: r.json.merge_id } });

    // r2~r3 was superseded; a new candidate joins r3 to the survivor
    const c12link = (await outbox(pool, "entity.linked.v1")).filter((x) => (x.data as J).link_id === c12.candidate_id);
    expect(c12link.at(-1)!.data).toMatchObject({ status: "retracted", link_version: 2 });
    const open = await list();
    const c3 = open.find((c) => pairOf(c).has(refKey(R.r3)))!;
    expect(c3.entity_a === e.r1 || c3.entity_b === e.r1).toBe(true);
    expect(findPair(await list("?status=accepted"), R.r1, R.r2)?.status).toBe("accepted");
  });

  it("revert restores the merged entity with its original members; both versions + 1 with a resolved event each; audited; a second revert is 409", async () => {
    await observeAll();
    const e = await ids();
    const m1 = (await call("POST", `/api/v1/candidates/${findPair(await list(), R.r1, R.r2)!.candidate_id}/accept`, T.rev, { reason: "same phone" })).json;
    const c3 = (await list()).find((c) => pairOf(c).has(refKey(R.r3)))!;
    const m2 = await call("POST", `/api/v1/candidates/${c3.candidate_id}/accept`, T.rev, { reason: "same handle" });
    expect(m2.json.survivor_entity_id).toBe(e.r1);
    const three = (await bySource(R.r3)).json;
    expect(new Set(three.records.map((x: J) => x.service))).toEqual(new Set(["case-fir", "dopams", "social-media"]));

    expect((await call("POST", `/api/v1/merges/${m1.merge_id}/revert`, T.view, { reason: "viewer" })).status).toBe(403);
    const r = await call("POST", `/api/v1/merges/${m1.merge_id}/revert`, T.rev, { reason: "wrong merge" });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ merge_id: m1.merge_id, entity_ids: [e.r1, e.r2] });
    const again = await call("POST", `/api/v1/merges/${m1.merge_id}/revert`, T.rev, { reason: "again" });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("MERGE_ALREADY_REVERTED");
    expect((await bySource(R.r2)).json).toMatchObject({ entity_id: e.r2, merged_into: null, version: 2, records: [{ record_id: R.r2.recordId }] });
    expect((await bySource(R.r1)).json).toMatchObject({ entity_id: e.r1, version: 4 });
    expect((await bySource(R.r3)).json.entity_id).toBe(e.r1);
    const resolved = await outbox(pool, "entity.resolved.v1");
    expect(resolved.some((x) => (x.data as J).entity_id === e.r1 && (x.data as J).entity_version === 4 && (x.data as J).resolution_method === "manual")).toBe(true);
    expect(resolved.some((x) => (x.data as J).entity_id === e.r2 && (x.data as J).entity_version === 2)).toBe(true);
    const audit = (await outbox(pool, "audit.event.v1")).find((x) => (x.data as J).action === "entity.merge.revert")!;
    expect(audit.actor.kind).toBe("user");
    // the reverted pair is not proposed again on what it shared when the officer split it
    expect((await list("?basis=all")).some((c) => pairOf(c).has(refKey(R.r2)) && (pairOf(c).has(refKey(R.r1)) || pairOf(c).has(refKey(R.r3))))).toBe(false);
    // history kept
    const hist = (await call("GET", `/api/v1/entities/${e.r2}`, T.rev)).json.merges;
    expect(hist).toEqual([expect.objectContaining({ merge_id: m1.merge_id, reverted_at: expect.any(String) })]);
  });

  it("reject is audited (entity.candidate.reject) with the officer as actor", async () => {
    await observeAll();
    const c56 = findPair(await list(), R.r5, R.r6)!;
    await call("POST", `/api/v1/candidates/${c56.candidate_id}/reject`, T.rev, { reason: "different" });
    const a = (await outbox(pool, "audit.event.v1")).find((x) => (x.data as J).action === "entity.candidate.reject")!;
    expect(a.actor).toEqual({ sub: "user-officer.one", kind: "user" });
    expect(a.data).toMatchObject({ resource: { type: "candidate", id: c56.candidate_id } });
  });
});

describe("tokens, roles and scope", () => {
  it("401 without a token or with another audience's token; any role reads; a decision without reviewer is 403 ENTITY_REVIEW_FORBIDDEN", async () => {
    expect((await call("GET", "/api/v1/candidates")).status).toBe(401);
    expect((await call("GET", "/api/v1/candidates", T.other)).status).toBe(401);
    await observeAll();
    expect((await call("GET", "/api/v1/candidates", T.view)).status).toBe(200);
    const c12 = findPair(await list(), R.r1, R.r2)!;
    for (const path of [`/api/v1/candidates/${c12.candidate_id}/accept`, `/api/v1/candidates/${c12.candidate_id}/reject`, `/api/v1/merges/${randomUUID()}/revert`]) {
      const r = await call("POST", path, T.view, { reason: "viewer tries" });
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe("ENTITY_REVIEW_FORBIDDEN");
    }
    expect((await call("POST", `/api/v1/candidates/${c12.candidate_id}/accept`, T.rev, { reason: "x" })).status).toBe(400);
    expect((await call("POST", `/api/v1/candidates/${c12.candidate_id}/accept`, T.rev, { reason: "y".repeat(501) })).status).toBe(400);
    expect((await call("POST", `/api/v1/candidates/${c12.candidate_id}/accept`, T.rev, {})).status).toBe(400);
    expect((await call("POST", `/api/v1/candidates/${randomUUID()}/accept`, T.rev, { reason: "unknown" })).status).toBe(404);
    expect((await call("POST", `/api/v1/merges/${randomUUID()}/revert`, T.rev, { reason: "unknown" })).json.error.code).toBe("MERGE_NOT_FOUND");
    expect((await call("GET", `/api/v1/entities/not-a-uuid`, T.rev)).status).toBe(404);
  });

  it("ps:<cd> is translated through the hierarchy file; a district reader sees only candidates whose both sides are inside; invisible ids are 404", async () => {
    await observeAll();
    const e = await ids();
    const row = (await pool.query("SELECT scope_paths FROM entity_registry.observation WHERE source_key = $1", [`${R.r1.service}:${R.r1.recordId}`])).rows[0];
    expect(row.scope_paths).toEqual([PS_A[1]]);
    const la = await list("?basis=all", T.revA);
    expect(findPair(la, R.r1, R.r2)).toBeDefined();
    expect(findPair(la, R.r5, R.r6)).toBeUndefined();
    expect(findPair(la, R.r2, R.r3)).toBeUndefined();
    expect((await bySource(R.r5, T.revA)).status).toBe(404);
    expect((await call("GET", `/api/v1/entities/${e.r6}`, T.revA)).status).toBe(404);
    const c56 = findPair(await list(), R.r5, R.r6)!;
    const hidden = await call("POST", `/api/v1/candidates/${c56.candidate_id}/accept`, T.revA, { reason: "out of scope" });
    expect(hidden.status).toBe(404);
    expect(hidden.json.error.code).toBe("CANDIDATE_NOT_FOUND");
    // an entity spanning scopes shows a district reader only its visible members
    const c12 = findPair(await list(), R.r1, R.r2)!;
    await call("POST", `/api/v1/candidates/${c12.candidate_id}/accept`, T.rev, { reason: "same phone" });
    const c3 = (await list()).find((c) => pairOf(c).has(refKey(R.r3)))!;
    await call("POST", `/api/v1/candidates/${c3.candidate_id}/accept`, T.rev, { reason: "same handle" });
    const eA = (await call("GET", `/api/v1/entities/${e.r1}`, T.revA)).json;
    expect(eA.records.map((x: J) => x.service).sort()).toEqual(["case-fir", "dopams"]);
    // an unknown node maps to "ap" (state level only)
    await tc.observe({ ...R.r4, recordId: `${R.r4.recordId}-x`, nodes: ["unit:somewhere"] });
    const u = (await pool.query("SELECT scope_paths FROM entity_registry.observation WHERE record_id = $1", [`${R.r4.recordId}-x`])).rows[0];
    expect(u.scope_paths).toEqual(["ap"]);
    // an empty token scope sees nothing
    expect(await list("?basis=all", await token(["viewer"], []))).toEqual([]);
  });
});

describe("no raw identifier and no fingerprint leaves the registry (OD-2, G-P5-008)", () => {
  it("responses carry no fingerprint and no table holds a raw phone, national id, handle or name", async () => {
    await observeAll();
    const e = await ids();
    const bodies = [
      (await call("GET", "/api/v1/candidates?basis=all", T.rev)).text,
      (await call("GET", `/api/v1/entities/${e.r2}`, T.rev)).text,
      (await bySource(R.r3)).text,
    ];
    const fps = Object.values(R).flatMap((r) => {
      const f = fingerprinter.fingerprints(r.input);
      return [...f.phone, ...f.national_id, ...f.handle, ...(f.name_key ? [f.name_key] : [])];
    });
    expect(fps.length).toBeGreaterThan(5);
    for (const b of bodies) for (const f of fps) expect(b.includes(f)).toBe(false);
    const raws = [P1, P2, "Anil", "Kumar", "Bhaskar", R.r2.input.handles![0].handle];
    const tabs = (await pool.query(`SELECT table_name t FROM information_schema.tables WHERE table_schema = 'entity_registry' AND table_type = 'BASE TABLE'`)).rows;
    expect(tabs.length).toBeGreaterThanOrEqual(8);
    for (const { t } of tabs) {
      const r = await pool.query(`SELECT count(*)::int n FROM entity_registry."${t}" x WHERE x::text ~* $1`, [raws.join("|")]);
      expect(r.rows[0].n, `table ${t}`).toBe(0);
    }
  });
});
