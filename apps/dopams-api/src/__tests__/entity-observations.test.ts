// ADR-006 D-P5-2 (dopams producer): every subject_profile write path — create, update, merge, unmerge — enqueues
// entity.observed.v1 into public.event_outbox in its own transaction; fingerprints come from the api-core chassis over
// the plaintext identifiers (Aadhaar decrypted through pii-field); record_version from public.entity_observation_seq;
// status withdrawn when merged; scope = the unit's hierarchy_path or "ap"; never a raw value in the envelope. The
// operator backfill emits one observation per unobserved subject and is idempotent. Without a key nothing is emitted.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createFingerprinter, validatePlatformEvent, type Fingerprinter } from "@puda/api-core";
import { buildTestApp, getAuthToken, authInject } from "../test-helpers";
import { DB_READY } from "../test-db-ready";
import { pool, query } from "../db";
import { resetEntityObservationsForTest } from "../events/entity-observations";
import { resetPiiKeysForTest } from "../services/pii-field";
import { emitSubjectObservations } from "../../scripts/emit-entity-observations";

const TOPIC = "entity.observed.v1";
const KEY = randomBytes(32).toString("hex");
const KEY_ID = "dopams-test-k1";
let app: FastifyInstance;
let token: string;
let fp: Fingerprinter;
const saved = { key: process.env.ENTITY_FINGERPRINT_KEY, id: process.env.ENTITY_FINGERPRINT_KEY_ID, pii: process.env.PII_ENCRYPTION_KEY };

const sfx = () => randomBytes(3).toString("hex");
const phone = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const aadhaar = () => `2${String(Math.floor(Math.random() * 1e11)).padStart(11, "0")}`;

async function observations(subjectId: string) {
  return (await query(
    "SELECT event_key, envelope FROM public.event_outbox WHERE topic = $1 AND ordering_key = $2 ORDER BY id",
    [TOPIC, `dopams:subject:${subjectId}`],
  )).rows as Array<{ event_key: string; envelope: Record<string, any> }>;
}

async function expectedNodes(subjectId: string): Promise<string[]> {
  const r = await query(
    "SELECT ou.hierarchy_path::text AS p FROM subject_profile sp LEFT JOIN organization_unit ou ON ou.unit_id = sp.unit_id WHERE sp.subject_id = $1",
    [subjectId],
  );
  return [r.rows[0]?.p ?? "ap"];
}

function check(env: Record<string, any>, subjectId: string, status: "active" | "withdrawn") {
  const v = validatePlatformEvent(TOPIC, env);
  const d = v.data as Record<string, any>;
  expect(v.producer).toBe("dopams");
  expect(d).toMatchObject({ source_key: `dopams:subject:${subjectId}`, source_ref: { service: "dopams", record_id: `subject:${subjectId}` }, entity_type: "person", status, fingerprint_key_id: KEY_ID });
  expect(env.event_key).toBe(`dopams:subject:${subjectId}:${d.record_version}`);
  return d;
}

async function createSubject(input: { name: string; phones: string[]; aadhaar?: string; handles?: Array<{ platform: string; handle: string }>; age?: number }) {
  const res = await authInject(app, token, {
    method: "POST",
    url: "/api/v1/subjects",
    payload: {
      fullName: input.name,
      mobileNumbers: input.phones,
      ...(input.aadhaar ? { identifiers: { aadhaar: input.aadhaar } } : {}),
      ...(input.handles ? { socialHandles: input.handles } : {}),
      ...(input.age !== undefined ? { age: input.age } : {}),
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return JSON.parse(res.body).subject.subject_id as string;
}

beforeAll(async () => {
  process.env.ENTITY_FINGERPRINT_KEY = KEY;
  process.env.ENTITY_FINGERPRINT_KEY_ID = KEY_ID;
  process.env.PII_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  resetEntityObservationsForTest();
  resetPiiKeysForTest();
  fp = createFingerprinter({ key: KEY, keyId: KEY_ID });
  app = await buildTestApp();
  if (DB_READY) token = await getAuthToken(app, "admin", "password");
});

afterAll(async () => {
  for (const [k, v] of [["ENTITY_FINGERPRINT_KEY", saved.key], ["ENTITY_FINGERPRINT_KEY_ID", saved.id], ["PII_ENCRYPTION_KEY", saved.pii]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEntityObservationsForTest();
  resetPiiKeysForTest();
  await app.close();
});

describe("dopams entity.observed.v1 (D-P5-2)", () => {
  it.skipIf(!DB_READY)("create: one observation in the INSERT's transaction with chassis fingerprints of the plaintext identifiers", async () => {
    const name = `Zorvanth Kelqueet ${sfx()}`;
    const p = phone();
    const a = aadhaar();
    const handles = [{ platform: "Instagram", handle: `@obs_${sfx()}` }];
    const id = await createSubject({ name, phones: [p, `+91 ${p}`], aadhaar: a, handles, age: 33 });
    // Aadhaar is stored encrypted, the observation still fingerprints the plaintext
    const stored = (await query("SELECT identifiers->>'aadhaar' AS a FROM subject_profile WHERE subject_id = $1", [id])).rows[0].a as string;
    expect(stored.startsWith("enc:v1:")).toBe(true);
    const rows = await observations(id);
    expect(rows).toHaveLength(1);
    const d = check(rows[0].envelope, id, "active");
    expect(d.fingerprints).toEqual(fp.fingerprints({ phones: [p], nationalIds: [a], handles, name, age: 33 }));
    expect(d.fingerprints.phone).toHaveLength(1);
    expect(d.fingerprints.national_id).toHaveLength(1);
    expect(d.fingerprints.handle).toHaveLength(1);
    expect(d.fingerprints.age_band).toBe(30);
    expect(rows[0].envelope.scope.nodes).toEqual(await expectedNodes(id));
    expect(rows[0].envelope.actor.kind).toBe("user");
    const raw = JSON.stringify(rows[0].envelope).toLowerCase();
    for (const v of [p, a, handles[0].handle.slice(1), ...name.toLowerCase().split(" ")]) expect(raw).not.toContain(v.toLowerCase());
  });

  it.skipIf(!DB_READY)("update: a new, higher record_version with the full current identifiers (not only the changed field)", async () => {
    const name = `Updated Subject ${sfx()}`;
    const p1 = phone();
    const a = aadhaar();
    const id = await createSubject({ name, phones: [p1], aadhaar: a });
    const p2 = phone();
    const res = await authInject(app, token, { method: "PUT", url: `/api/v1/subjects/${id}`, payload: { mobileNumbers: [p2], dateOfBirth: "1980-01-15" } });
    expect(res.statusCode, res.body).toBe(200);
    const rows = await observations(id);
    expect(rows).toHaveLength(2);
    const [v1, v2] = rows.map((r) => check(r.envelope, id, "active"));
    expect(v2.record_version).toBeGreaterThan(v1.record_version);
    expect(v2.fingerprints).toEqual(fp.fingerprints({ phones: [p2], nationalIds: [a], name, dob: "1980-01-15" }));
    // an update that finds no subject writes nothing and emits nothing
    const missing = "00000000-0000-4000-8000-00000000abcd";
    expect((await authInject(app, token, { method: "PUT", url: `/api/v1/subjects/${missing}`, payload: { fullName: "Nobody Here" } })).statusCode).toBe(404);
    expect(await observations(missing)).toEqual([]);
  });

  it.skipIf(!DB_READY)("merge: survivor observed with its new identifiers, merged subject withdrawn; unmerge: restored subject active again", async () => {
    // Pre-existing defect (not P5-02): services/deduplication.ts mergeSubjects / unmergeSubjects use relations no
    // migration creates (extracted_entity.metadata_jsonb, geofence_hit, evidence_custody_event, content_item.subject_id,
    // merge_history.entity_type), so merge and unmerge on the migrated schema always fail and roll back. This throwaway
    // test database gets those relations so the real merge / unmerge transactions can commit and their observations be
    // asserted.
    await query("ALTER TABLE merge_history ADD COLUMN IF NOT EXISTS entity_type text");
    await query("ALTER TABLE extracted_entity ADD COLUMN IF NOT EXISTS metadata_jsonb jsonb");
    await query("CREATE TABLE IF NOT EXISTS geofence_hit (subject_id uuid)");
    await query("CREATE TABLE IF NOT EXISTS evidence_custody_event (subject_id uuid)");
    await query("ALTER TABLE content_item ADD COLUMN IF NOT EXISTS subject_id uuid");
    const sPhone = phone();
    const s = await createSubject({ name: `Survivor Person ${sfx()}`, phones: [sPhone] });
    const mName = `Merged Person ${sfx()}`;
    const m = await createSubject({ name: mName, phones: [phone()] });
    // a text field decision (merge passes jsonb columns as node-pg arrays — another pre-existing merge defect)
    const res = await authInject(app, token, { method: "POST", url: "/api/v1/dedup/merge", payload: { survivorId: s, mergedId: m, fieldDecisions: { full_name: "merged" } } });
    expect(res.statusCode, res.body).toBe(200);
    const mergeId = JSON.parse(res.body).merge.mergeHistoryId as string;
    const sRows = await observations(s);
    expect(sRows).toHaveLength(2);
    const sLast = check(sRows[1].envelope, s, "active");
    expect(sLast.fingerprints).toEqual(fp.fingerprints({ phones: [sPhone], name: mName }));
    const mRows = await observations(m);
    expect(mRows).toHaveLength(2);
    const withdrawn = check(mRows[1].envelope, m, "withdrawn");
    expect(withdrawn.record_version).toBeGreaterThan(check(mRows[0].envelope, m, "active").record_version);

    const un = await authInject(app, token, { method: "POST", url: `/api/v1/dedup/${mergeId}/unmerge`, payload: { reason: "observation test" } });
    expect(un.statusCode, un.body).toBe(200);
    const after = await observations(m);
    expect(after).toHaveLength(3);
    const restored = check(after[2].envelope, m, "active");
    expect(restored.record_version).toBeGreaterThan(withdrawn.record_version);
  });

  it.skipIf(!DB_READY)("backfill: one observation per subject without one; re-running emits nothing", async () => {
    const a = aadhaar();
    const name = `Backfill Person ${sfx()}`;
    const id = (await query(
      "INSERT INTO subject_profile (subject_ref, full_name, mobile_numbers, aadhaar_hash) VALUES ($1, $2, $3::jsonb, $4) RETURNING subject_id",
      [`BF-${sfx()}`, name, JSON.stringify([]), a],
    )).rows[0].subject_id as string;
    expect(await observations(id)).toEqual([]);
    const dry = await emitSubjectObservations(pool, { dryRun: true });
    expect(dry.emitted).toBeGreaterThanOrEqual(1);
    expect(await observations(id)).toEqual([]);
    const first = await emitSubjectObservations(pool);
    expect(first.emitted).toBeGreaterThanOrEqual(1);
    const rows = await observations(id);
    expect(rows).toHaveLength(1);
    expect(check(rows[0].envelope, id, "active").fingerprints).toEqual(fp.fingerprints({ nationalIds: [a], name }));
    const again = await emitSubjectObservations(pool);
    expect(again.emitted).toBe(0);
    expect(await observations(id)).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("without ENTITY_FINGERPRINT_KEY: the write behaves as before and nothing is emitted", async () => {
    delete process.env.ENTITY_FINGERPRINT_KEY;
    delete process.env.ENTITY_FINGERPRINT_KEY_ID;
    resetEntityObservationsForTest();
    try {
      const id = await createSubject({ name: `Unobserved Person ${sfx()}`, phones: [phone()] });
      expect(await observations(id)).toEqual([]);
      await expect(emitSubjectObservations(pool)).rejects.toThrow(/ENTITY_FINGERPRINT_KEY/);
    } finally {
      process.env.ENTITY_FINGERPRINT_KEY = KEY;
      process.env.ENTITY_FINGERPRINT_KEY_ID = KEY_ID;
      resetEntityObservationsForTest();
    }
  });
});
