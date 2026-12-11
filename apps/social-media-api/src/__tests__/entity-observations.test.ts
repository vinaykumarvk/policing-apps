// ADR-006 D-P5-2 (social-media producer): POST /api/v1/actors upserts an actor by (platform, handle) through
// upsertActor — 201 {actor_id} when created, 200 {actor_id} when it existed — and every actor_account identity write
// (create, first display name, cross-platform link incl. the absorbed actor's deactivation) enqueues entity.observed.v1
// in its transaction: source_ref {social-media, actor:<id>}, handle + name fingerprints from the api-core chassis,
// status withdrawn when is_active is false, scope ["ap"], never a raw handle or name. The backfill is idempotent.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createFingerprinter, validatePlatformEvent, type Fingerprinter } from "@puda/api-core";
import { authInject, buildTestApp, getAuthToken } from "../test-helpers";
import { DB_READY } from "../test-db-ready";
import { pool, query } from "../db";
import { resetEntityObservationsForTest } from "../events/entity-observations";
import { emitActorObservations } from "../../scripts/emit-entity-observations";

const TOPIC = "entity.observed.v1";
const KEY = randomBytes(32).toString("hex");
const KEY_ID = "sm-test-k1";
let app: FastifyInstance;
let token: string;
let fp: Fingerprinter;
const saved = { key: process.env.ENTITY_FINGERPRINT_KEY, id: process.env.ENTITY_FINGERPRINT_KEY_ID };
const sfx = () => randomBytes(3).toString("hex");

async function observations(actorId: string) {
  return (await query("SELECT event_key, envelope FROM public.event_outbox WHERE topic = $1 AND ordering_key = $2 ORDER BY id", [TOPIC, `social-media:actor:${actorId}`]))
    .rows as Array<{ event_key: string; envelope: Record<string, any> }>;
}

function check(env: Record<string, any>, actorId: string, status: "active" | "withdrawn") {
  const v = validatePlatformEvent(TOPIC, env);
  const d = v.data as Record<string, any>;
  expect(v.producer).toBe("social-media");
  expect(v.scope).toEqual({ tenant: "ap-police", nodes: ["ap"] });
  expect(d).toMatchObject({ source_key: `social-media:actor:${actorId}`, source_ref: { service: "social-media", record_id: `actor:${actorId}` }, entity_type: "person", status, fingerprint_key_id: KEY_ID });
  expect(env.event_key).toBe(`social-media:actor:${actorId}:${d.record_version}`);
  return d;
}

const post = (payload: Record<string, unknown>) => authInject(app, token, { method: "POST", url: "/api/v1/actors", payload });

beforeAll(async () => {
  process.env.ENTITY_FINGERPRINT_KEY = KEY;
  process.env.ENTITY_FINGERPRINT_KEY_ID = KEY_ID;
  resetEntityObservationsForTest();
  fp = createFingerprinter({ key: KEY, keyId: KEY_ID });
  app = await buildTestApp();
  if (DB_READY) token = await getAuthToken(app);
});

afterAll(async () => {
  for (const [k, v] of [["ENTITY_FINGERPRINT_KEY", saved.key], ["ENTITY_FINGERPRINT_KEY_ID", saved.id]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEntityObservationsForTest();
  await app.close();
});

describe("POST /api/v1/actors (D-P5-2)", () => {
  it("without auth → 401", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/actors", payload: { platform: "x", handle: "nobody" } });
    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("invalid bodies → 400", async () => {
    for (const payload of [{}, { platform: "x" }, { handle: "h" }, { platform: "", handle: "h" }, { platform: "x", handle: "   " }, { platform: "x", handle: "h", extra: 1 }]) {
      expect((await post(payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it.skipIf(!DB_READY)("201 {actor_id} when created, 200 with the same id when the handle exists; one observation per identity change", async () => {
    const handle = `qorvex_${sfx()}`;
    const first = await post({ platform: "x", handle });
    expect(first.statusCode, first.body).toBe(201);
    const id = JSON.parse(first.body).actor_id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Object.keys(JSON.parse(first.body))).toEqual(["actor_id"]);
    let rows = await observations(id);
    expect(rows).toHaveLength(1);
    expect(check(rows[0].envelope, id, "active").fingerprints).toEqual(fp.fingerprints({ handles: [{ platform: "x", handle }] }));

    // existing handle + a first display name: 200, same id, a new observation with the name
    const name = `Zandor Quillibet ${sfx()}`;
    const again = await post({ platform: "x", handle, display_name: name });
    expect(again.statusCode, again.body).toBe(200);
    expect(JSON.parse(again.body)).toEqual({ actor_id: id });
    rows = await observations(id);
    expect(rows).toHaveLength(2);
    const d2 = check(rows[1].envelope, id, "active");
    expect(d2.record_version).toBeGreaterThan(check(rows[0].envelope, id, "active").record_version);
    expect(d2.fingerprints).toEqual(fp.fingerprints({ handles: [{ platform: "x", handle }], name }));

    // nothing changed: 200, no further observation
    expect((await post({ platform: "x", handle, display_name: "Other Name" })).statusCode).toBe(200);
    expect(await observations(id)).toHaveLength(2);
    expect((await query("SELECT count(*)::int n FROM actor_account WHERE handles @> $1::jsonb", [JSON.stringify([{ platform: "x", handle }])])).rows[0].n).toBe(1);

    const raw = rows.map((r) => JSON.stringify(r.envelope).toLowerCase()).join("\n");
    for (const v of [handle, ...name.toLowerCase().split(" ")]) expect(raw).not.toContain(v.toLowerCase());
  });

  it.skipIf(!DB_READY)("concurrent upserts of one handle create exactly one actor", async () => {
    const handle = `conc_${sfx()}`;
    const res = await Promise.all(Array.from({ length: 5 }, () => post({ platform: "telegram", handle })));
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(res.map((r) => JSON.parse(r.body).actor_id)).size).toBe(1);
  });

  it.skipIf(!DB_READY)("link: survivor observed with both handles, absorbed actor withdrawn, in the link transaction", async () => {
    const h1 = `link_a_${sfx()}`, h2 = `link_b_${sfx()}`;
    const a = JSON.parse((await post({ platform: "x", handle: h1, display_name: "Linkfirst Person" })).body).actor_id as string;
    const b = JSON.parse((await post({ platform: "instagram", handle: h2 })).body).actor_id as string;
    const res = await authInject(app, token, { method: "POST", url: "/api/v1/actors/link", payload: { actorIdA: a, actorIdB: b } });
    expect(res.statusCode, res.body).toBe(200);
    const { survivorId, absorbedId } = JSON.parse(res.body).link as { survivorId: string; absorbedId: string };
    expect(survivorId).toBe(a);
    const s = await observations(survivorId);
    expect(check(s[s.length - 1].envelope, survivorId, "active").fingerprints).toEqual(
      fp.fingerprints({ handles: [{ platform: "x", handle: h1 }, { platform: "instagram", handle: h2 }], name: "Linkfirst Person" }),
    );
    const w = await observations(absorbedId);
    expect(check(w[w.length - 1].envelope, absorbedId, "withdrawn").record_version).toBeGreaterThan(check(w[0].envelope, absorbedId, "active").record_version);
  });

  it.skipIf(!DB_READY)("backfill: one observation per actor without one; re-running emits nothing", async () => {
    const handle = `bf_${sfx()}`;
    const id = (await query("INSERT INTO actor_account (handles, canonical_name) VALUES ($1::jsonb, $2) RETURNING actor_id", [JSON.stringify([{ platform: "x", handle }]), "Canon Backfill"]))
      .rows[0].actor_id as string;
    expect(await observations(id)).toEqual([]);
    expect((await emitActorObservations(pool, { dryRun: true })).emitted).toBeGreaterThanOrEqual(1);
    expect(await observations(id)).toEqual([]);
    expect((await emitActorObservations(pool)).emitted).toBeGreaterThanOrEqual(1);
    const rows = await observations(id);
    expect(rows).toHaveLength(1);
    expect(check(rows[0].envelope, id, "active").fingerprints).toEqual(fp.fingerprints({ handles: [{ platform: "x", handle }], name: "Canon Backfill" }));
    expect((await emitActorObservations(pool)).emitted).toBe(0);
  });

  it.skipIf(!DB_READY)("without ENTITY_FINGERPRINT_KEY: actors are upserted as before and nothing is emitted", async () => {
    delete process.env.ENTITY_FINGERPRINT_KEY;
    delete process.env.ENTITY_FINGERPRINT_KEY_ID;
    resetEntityObservationsForTest();
    try {
      const res = await post({ platform: "x", handle: `off_${sfx()}` });
      expect(res.statusCode).toBe(201);
      expect(await observations(JSON.parse(res.body).actor_id)).toEqual([]);
    } finally {
      process.env.ENTITY_FINGERPRINT_KEY = KEY;
      process.env.ENTITY_FINGERPRINT_KEY_ID = KEY_ID;
      resetEntityObservationsForTest();
    }
  });
});
