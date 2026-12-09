// TS-FR006-INT-01 — image analysis (lld/FR-006-tests.md TC-006-01..-22, -26, -28; FR-015-tests TC-087; AT-FR006-01..12,
// -14..-17; AC-006-1..4; UD-001, AMB-07/08/09/20). Real route + real kavach DB (scratch copy in the throwaway
// container) + in-memory object store; the gateway's vision() is the shared api-core implementation with a scripted
// provider that records the outbound payload (no network, no key). Images are generated synthetic files.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { SignJWT } from "jose";
import { PLATFORM_TOKEN_ISSUER } from "@policing-platform/authz";
import { ensureTestPlatformKey } from "@puda/api-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { revealStorageKey } from "../src/images/storage-key";
import { requireDbReady } from "../src/__tests__/helpers";
import type { KavachTestDb } from "../src/__tests__/db-env";
import { loadConfig } from "../src/config";
import { parseImagePolicy } from "../src/images/policy";
import { cctnsQueryDb, login, mintedSession, PATH, PERSONA, scratchKavachDb, startQueryApp, type QueryApp, type QueryDb } from "./helpers/query-env";
import { makeGif, makeJpeg, makePdf, makePng, makeWebp } from "./helpers/fixtures";
import { imageObjects, uploadImage, VISION_JSON, visionCalls, visionScript } from "./helpers/image-env";

let db: QueryDb;
let kdb: KavachTestDb;
let qa: QueryApp;
let owner: Pool;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const rowCount = async () => Number((await owner.query("SELECT count(*)::int AS n FROM kavach.image_upload")).rows[0].n);
/** the onResponse audit write completes after inject() resolves */
const settle = () => new Promise((r) => setTimeout(r, 200));
const IG_R1 = { u: "ig_r1", roles: ["ap_officer", "range_ig"], paths: ["ap.rng_guntur"] };

beforeAll(async () => {
  requireDbReady();
  db = await cctnsQueryDb("p14_img");
  kdb = await scratchKavachDb("p14_img");
  qa = await startQueryApp(db, { kavachDb: kdb, script: visionScript() });
  owner = new Pool({ connectionString: kdb.migratorUrl, max: 2 });
});
afterAll(async () => {
  await owner?.end();
  await qa?.close();
});

/** nothing stored and no vision call since the counters were taken */
async function expectNothing(before: { rows: number; objects: string[]; calls: number }) {
  expect(await rowCount()).toBe(before.rows);
  expect(imageObjects(qa)).toEqual(before.objects);
  expect(visionCalls(qa, before.calls)).toHaveLength(0);
}
const counters = async () => ({ rows: await rowCount(), objects: imageObjects(qa), calls: qa.gw.calls.length });

describe("POST /api/v1/images — accepted uploads", () => {
  it("TC-006-01 / AT-FR006-01 JPEG with a question → 201 ImageAnalysis (objects, text, plates, answer; VISION_ANALYSIS; notice; presigned URL ≤ 300 s)", async () => {
    qa.gw.setScript(visionScript());
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const jpg = makeJpeg(4096, 1);
    const r = await uploadImage(qa, cookie, { data: jpg }, { question: "What vehicles are visible?" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      sha256: sha(jpg), mimeType: "image/jpeg", sizeBytes: 4096, imagePolicy: "testing", visionRoute: "VISION_ANALYSIS", externalApiNotice: true,
      question: "What vehicles are visible?", provenanceNote: null,
      result: { description: VISION_JSON.description, answer: VISION_JSON.answer, text: ["STOP"], plates: ["AP 00 AB 1234"] },
    });
    expect(r.body.visionModel).toBeTruthy();
    for (const o of r.body.result.objects) expect(["PERSON", "WEAPON", "VEHICLE", "DRUG_PACKET", "OTHER"]).toContain(o.category);
    expect(r.body.result.objects.some((o: { category: string }) => o.category === "VEHICLE")).toBe(true);
    const ttl = Number(/X-Amz-Expires=(\d+)/.exec(r.body.imageUrl)?.[1]);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300);
  });

  it("TC-006-02 / AT-FR006-02 PNG and WebP → 201, mimeType = detected type", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const png = await uploadImage(qa, cookie, { data: makePng(undefined, 2), filename: "a.png", contentType: "image/png" });
    const webp = await uploadImage(qa, cookie, { data: makeWebp(), filename: "a.webp", contentType: "image/webp" });
    expect([png.status, png.body.mimeType]).toEqual([201, "image/png"]);
    expect([webp.status, webp.body.mimeType]).toEqual([201, "image/webp"]);
  });

  it("TC-006-07 declared type differs but bytes are valid: PNG sent as image/jpeg → 201, stored mime_type image/png", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await uploadImage(qa, cookie, { data: makePng(undefined, 3), filename: "photo.jpg", contentType: "image/jpeg" });
    expect(r.status).toBe(201);
    expect((await owner.query("SELECT mime_type FROM kavach.image_upload WHERE image_id = $1", [r.body.imageId])).rows[0].mime_type).toBe("image/png");
  });

  it("TC-006-08 / AT-FR006-07 record fields: sha256, uploader, VISION_ANALYSIS@1, model, note stored / NULL, policy testing, uploader_scope_paths; GET returns the same sha256", async () => {
    const { cookie, userId } = await login(qa, PERSONA["P-AN-GNT"]);
    const a = makeJpeg(3000, 8);
    const withNote = await uploadImage(qa, cookie, { data: a }, { provenanceNote: "synthetic test scene" });
    const noNote = await uploadImage(qa, cookie, { data: makeJpeg(3001, 9) });
    const rows = (await owner.query("SELECT * FROM kavach.image_upload WHERE image_id = ANY($1::uuid[]) ORDER BY created_at", [[withNote.body.imageId, noNote.body.imageId]])).rows;
    expect(rows[0]).toMatchObject({ sha256: sha(a), user_id: userId, vision_route: "VISION_ANALYSIS@1", provenance_note: "synthetic test scene", image_policy: "testing", size_bytes: 3000 });
    expect(rows[0].vision_model).toBeTruthy();
    expect(rows[0].uploader_scope_paths).toBe(`{${PATH.GNT}}`);
    expect(rows[1].provenance_note).toBeNull();
    const g = await qa.app.inject({ method: "GET", url: `/api/v1/images/${withNote.body.imageId}`, headers: { cookie } });
    expect(g.json().sha256).toBe(sha(a));
  });

  it("TC-006-14 / AT-FR006-12 any subject is accepted under testing (no content-based refusal)", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    for (const [i, q] of ["Is the person holding a knife?", "Is this a drug packet?", "Describe the faces in the crowd."].entries()) {
      const r = await uploadImage(qa, cookie, { data: makeJpeg(2500 + i, 20 + i) }, { question: q });
      expect(r.status).toBe(201);
    }
  });

  it("TC-006-21 (as amended by AM-006-2) same bytes by two users → two rows with two random storage keys (no derivable shared key); each uploader reads own", async () => {
    const jpg = makeJpeg(5000, 33);
    const u1 = await login(qa, PERSONA["P-AN-GNT"]);
    const u2 = await login(qa, PERSONA["P-AN-KRS"]);
    const a = await uploadImage(qa, u1.cookie, { data: jpg });
    const b = await uploadImage(qa, u2.cookie, { data: jpg });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.imageId).not.toBe(b.body.imageId);
    const keys = (await owner.query("SELECT image_id, storage_key FROM kavach.image_upload WHERE image_id = ANY($1::uuid[])", [[a.body.imageId, b.body.imageId]])).rows
      .map((x) => revealStorageKey(x.storage_key, x.image_id));
    expect(new Set(keys).size).toBe(2);
    for (const k of keys) expect(imageObjects(qa)).toContain(`images/images/${k}`);
    expect((await qa.app.inject({ method: "GET", url: `/api/v1/images/${a.body.imageId}`, headers: { cookie: u1.cookie } })).statusCode).toBe(200);
    expect((await qa.app.inject({ method: "GET", url: `/api/v1/images/${b.body.imageId}`, headers: { cookie: u2.cookie } })).statusCode).toBe(200);
  });

  it("TC-087 / AT-FR015-18 (image part) + AM-006-2/3: storage_key = encrypted random UUID v4 bound to its row; ≠ object key, no sha256; tamper or a move to another row fails", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const jpg = makeJpeg(2222, 44);
    const r = await uploadImage(qa, cookie, { data: jpg });
    const r2 = await uploadImage(qa, cookie, { data: makeJpeg(2223, 45) });
    const stored = (await owner.query("SELECT storage_key FROM kavach.image_upload WHERE image_id = $1", [r.body.imageId])).rows[0].storage_key as string;
    expect(stored.startsWith("enc:v1:")).toBe(true);
    expect(stored).not.toContain(sha(jpg));
    const uuid = revealStorageKey(stored, r.body.imageId);
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(imageObjects(qa)).toContain(`images/images/${uuid}`);
    const raw = Buffer.from(stored.slice(7), "base64url");
    raw[raw.length - 1] ^= 0x01;
    expect(() => revealStorageKey(`enc:v1:${raw.toString("base64url")}`, r.body.imageId)).toThrow();
    // AM-006-3: the ciphertext moved to another row does not decrypt (AAD image_upload:storage_key:<image_id>)
    expect(() => revealStorageKey(stored, r2.body.imageId)).toThrow();
    const own2 = (await owner.query("SELECT storage_key FROM kavach.image_upload WHERE image_id = $1", [r2.body.imageId])).rows[0].storage_key;
    await owner.query("UPDATE kavach.image_upload SET storage_key = $1 WHERE image_id = $2", [stored, r2.body.imageId]); // scratch DB
    const moved = await qa.app.inject({ method: "GET", url: `/api/v1/images/${r2.body.imageId}`, headers: { cookie } });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().imageUrl).toBeNull(); // the moved key is refused, never resolved to the other row's object
    await owner.query("UPDATE kavach.image_upload SET storage_key = $1 WHERE image_id = $2", [own2, r2.body.imageId]); // restored
  });
});

describe("POST /api/v1/images — rejections (nothing stored, no vision call)", () => {
  it("TC-006-03 / AT-FR006-03 / AMB-07 size boundaries: 10,000,000 B and 10,485,760 B → 201; 10,485,761 B and 10.1 MB → 422 TOO_LARGE", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    expect((await uploadImage(qa, cookie, { data: makeJpeg(10_000_000, 5) })).status).toBe(201);
    const exact = await uploadImage(qa, cookie, { data: makePng(10_485_760, 5), filename: "big.png", contentType: "image/png" });
    expect([exact.status, exact.body.sizeBytes]).toEqual([201, 10_485_760]);
    const before = await counters();
    for (const size of [10_485_761, 10_590_617]) {
      const r = await uploadImage(qa, cookie, { data: makeJpeg(size, 6) });
      expect([r.status, r.body.error, r.body.reason]).toEqual([422, "IMAGE_REJECTED", "TOO_LARGE"]);
    }
    await expectNothing(before);
  });

  it("TC-006-04 / AT-FR006-04 GIF → 422 UNSUPPORTED_TYPE", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const before = await counters();
    const r = await uploadImage(qa, cookie, { data: makeGif(), filename: "a.gif", contentType: "image/gif" });
    expect([r.status, r.body.reason]).toEqual([422, "UNSUPPORTED_TYPE"]);
    await expectNothing(before);
  });

  it("TC-006-05 / AT-FR006-05 content mismatch: PDF renamed .jpg; truncated JPEG; WebP with a wrong RIFF size → 422 CONTENT_MISMATCH, never 500", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const before = await counters();
    const jpg = makeJpeg(4000, 7);
    for (const f of [
      { data: makePdf([["not an image"]]), filename: "scan.jpg", contentType: "image/jpeg" },
      { data: jpg.subarray(0, jpg.length - 100), filename: "cut.jpg", contentType: "image/jpeg" },
      { data: makeWebp({ badSize: true }), filename: "x.webp", contentType: "image/webp" },
    ]) {
      const r = await uploadImage(qa, cookie, f);
      expect([r.status, r.body.error, r.body.reason], f.filename).toEqual([422, "IMAGE_REJECTED", "CONTENT_MISMATCH"]);
    }
    await expectNothing(before);
  });

  it("TC-006-06 / AT-FR006-06 empty file → 422 EMPTY_FILE", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const before = await counters();
    const r = await uploadImage(qa, cookie, { data: Buffer.alloc(0) });
    expect([r.status, r.body.reason]).toEqual([422, "EMPTY_FILE"]);
    await expectNothing(before);
  });

  it("TC-006-18 multipart validation: no file; two files; field foo; question 1001 chars; language hi → 400 VALIDATION_ERROR; nothing stored", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const before = await counters();
    const jpg = { data: makeJpeg(2000, 11) };
    const cases: Array<[Parameters<typeof uploadImage>[2], Record<string, string>]> = [
      [null, { question: "x" }],
      [[jpg, { data: makeJpeg(2001, 12) }], {}],
      [jpg, { foo: "bar" }],
      [jpg, { question: "q".repeat(1001) }],
      [jpg, { language: "hi" }],
    ];
    for (const [file, fields] of cases) {
      const r = await uploadImage(qa, cookie, file, fields);
      expect([r.status, r.body.error], JSON.stringify(fields)).toEqual([400, "VALIDATION_ERROR"]);
    }
    const notMultipart = await qa.app.inject({ method: "POST", url: "/api/v1/images", headers: { cookie }, payload: { file: "x" } });
    expect(notMultipart.statusCode).toBe(400);
    await expectNothing(before);
  });

  it("TC-006-15 / AT-FR006-14 / Q-016 vision failure (5xx, timeout-like, unparseable twice) → 503 LLM_UNAVAILABLE Retry-After 5, nothing stored; retry after the fault → 201", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const jpg = makeJpeg(3333, 13);
    for (const fault of [() => ({ status: 503 }), () => ({ status: 504 }), () => ({ raw: "not json at all" })]) {
      qa.gw.setScript(visionScript(fault));
      const before = { rows: await rowCount(), objects: imageObjects(qa) };
      const r = await uploadImage(qa, cookie, { data: jpg }, { question: "What is visible?" });
      expect([r.status, r.body.error, r.headers["retry-after"]]).toEqual([503, "LLM_UNAVAILABLE", "5"]);
      expect(await rowCount()).toBe(before.rows);
      expect(imageObjects(qa)).toEqual(before.objects);
    }
    qa.gw.setScript(visionScript());
    expect((await uploadImage(qa, cookie, { data: jpg }, { question: "What is visible?" })).status).toBe(201);
  });

  it("TC-006-22 DB insert fails after put → 500 INTERNAL_ERROR; the upload's own object is removed; other rows' objects are kept", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const earlier = makeJpeg(4444, 14);
    expect((await uploadImage(qa, cookie, { data: earlier })).status).toBe(201);
    await owner.query("REVOKE INSERT ON kavach.image_upload FROM kavach_api_runtime"); // scratch DB, throwaway container
    try {
      const before = imageObjects(qa);
      const a = await uploadImage(qa, cookie, { data: makeJpeg(4445, 15) });
      expect([a.status, a.body.error]).toEqual([500, "INTERNAL_ERROR"]);
      const b = await uploadImage(qa, cookie, { data: earlier }); // same bytes as a stored upload
      expect(b.status).toBe(500);
      expect(imageObjects(qa)).toEqual(before); // both new objects removed, the earlier upload's object kept
    } finally {
      await owner.query("GRANT INSERT ON kavach.image_upload TO kavach_api_runtime");
    }
  });
});

describe("authorisation, read rule, rate limit, audit", () => {
  it("TC-006-16 / AT-FR006-15 POST/GET without session → 401; POST and GET as platform administrator → 403 FORBIDDEN", async () => {
    expect((await uploadImage(qa, null, { data: makeJpeg(2000, 16) })).status).toBe(401);
    expect((await qa.app.inject({ method: "GET", url: "/api/v1/images/00000000-0000-4000-8000-000000000000" })).statusCode).toBe(401);
    const adm = await login(qa, PERSONA["P-ADMIN"]);
    const r = await uploadImage(qa, adm.cookie, { data: makeJpeg(2000, 16) });
    expect([r.status, r.body.error]).toEqual([403, "FORBIDDEN"]);
    expect((await qa.app.inject({ method: "GET", url: "/api/v1/images/00000000-0000-4000-8000-000000000000", headers: { cookie: adm.cookie } })).statusCode).toBe(403);
  });

  it("TC-006-17 / AMB-09 read rule: uploader, SP-GNT, IG range, DGP → 200; SP-KRS, SHO below the node → 404; after the uploader moves to Krishna both the uploader and SP-GNT still read it", async () => {
    const up = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await uploadImage(qa, up.cookie, { data: makeJpeg(2600, 17) });
    const get = async (cookie: string) => (await qa.app.inject({ method: "GET", url: `/api/v1/images/${r.body.imageId}`, headers: { cookie } })).statusCode;
    expect(await get(up.cookie)).toBe(200);
    expect(await get((await login(qa, PERSONA["P-SP-GNT"])).cookie)).toBe(200);
    expect(await get((await login(qa, IG_R1)).cookie)).toBe(200);
    expect(await get((await login(qa, PERSONA["P-DGP"])).cookie)).toBe(200);
    expect(await get((await login(qa, PERSONA["P-SP-KRS"])).cookie)).toBe(404);
    expect(await get((await login(qa, PERSONA["P-SHO-PS1"])).cookie)).toBe(404);
    const moved = await mintedSession(qa, up.userId, ["analyst"], [PATH.KRS]);
    expect(await get(moved.cookie)).toBe(200);
    expect(await get((await login(qa, PERSONA["P-SP-GNT"])).cookie)).toBe(200);
    expect((await qa.app.inject({ method: "GET", url: "/api/v1/images/not-a-uuid", headers: { cookie: up.cookie } })).statusCode).toBe(400);
    // security review S-9: an empty path in a credential never widens the rule ('x' <@ '' is true in ltree). Since
    // ADR-006 P1-06 the platform cannot mint one (schema: scope.nodes items minLength 1); a token carrying it anyway,
    // signed with the trusted platform key, is refused by kavach-api before any route runs.
    const { signingKey } = await ensureTestPlatformKey();
    const nowS = Math.floor(Date.now() / 1000);
    const blank = await new SignJWT({
      preferred_username: "an_blank_scope", roles: ["analyst"], scope: { tenant: "ap-police", nodes: [""] }, postings: [],
      sid: randomUUID(), auth_time: nowS - 60,
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: signingKey.kid })
      .setIssuer(PLATFORM_TOKEN_ISSUER).setAudience("kavach").setSubject("sub-an_blank_scope")
      .setIssuedAt(nowS).setExpirationTime(nowS + 300).setJti(randomUUID())
      .sign(signingKey.key);
    const refused = await qa.app.inject({ method: "GET", url: `/api/v1/images/${r.body.imageId}`, headers: { cookie: `pp_at_kavach=${blank}` } });
    expect([refused.statusCode, refused.json().error?.code]).toEqual([401, "TOKEN_INVALID"]);
  });

  it("TC-006-19 rate limit: the 21st upload within 60 s → 429 RATE_LIMITED", async () => {
    const { cookie } = await login(qa, PERSONA["P-CI-GNT1A"]);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await uploadImage(qa, cookie, { data: makeJpeg(1500, 100 + i) })).status);
    expect(statuses.slice(0, 20).every((s) => s === 201)).toBe(true);
    expect(statuses[20]).toBe(429);
    const last = await uploadImage(qa, cookie, { data: makeJpeg(1500, 99) });
    expect([last.status, last.body.error]).toEqual([429, "RATE_LIMITED"]);
  });

  it("TC-006-20 / AT-FR006-16 audit image.analyse: ALLOWED {imageId, sha256}; DENIED {reason, sha256}; scope_paths = uploader scope; no bytes / question / note", async () => {
    const { cookie } = await login(qa, PERSONA["P-SP-GNT"]);
    const ok = await uploadImage(qa, cookie, { data: makeJpeg(2700, 18) }, { question: "secret question text", provenanceNote: "secret note text" });
    const bad = makePdf([["x"]]);
    const rej = await uploadImage(qa, cookie, { data: bad, filename: "x.jpg" }, { question: "secret question text" });
    expect([ok.status, rej.status]).toEqual([201, 422]);
    await settle();
    const rows = (await owner.query("SELECT outcome, detail, scope_paths::text AS sp, resource FROM kavach.audit_event WHERE action = 'image.analyse' AND (detail->>'imageId' = $1 OR detail->>'sha256' = $2)", [ok.body.imageId, sha(bad)])).rows;
    const allowed = rows.find((x) => x.outcome === "ALLOWED")!;
    const denied = rows.find((x) => x.outcome === "DENIED")!;
    expect(allowed.detail).toMatchObject({ imageId: ok.body.imageId, sha256: ok.body.sha256 });
    expect(denied.detail).toMatchObject({ reason: "CONTENT_MISMATCH", sha256: sha(bad) });
    for (const x of rows) {
      expect(x.sp).toBe(`{${PATH.GNT}}`);
      expect(x.resource).toBe("POST /api/v1/images");
      expect(JSON.stringify(x.detail)).not.toMatch(/secret question|secret note|base64/);
    }
  });

  it("TC-006-28 stored answer masked: HTTP answer shows the phone, image_upload.result answer keeps [PHONE_1], GET returns the masked form", async () => {
    qa.gw.setScript(visionScript((call) => ({ json: { ...VISION_JSON, answer: `The number ${/\[PHONE_\d+\]/.exec(call.user)?.[0]} is painted on the wall.` } })));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await uploadImage(qa, cookie, { data: makeJpeg(2800, 19) }, { question: "Is 9876543210 written anywhere?" });
    expect(r.status).toBe(201);
    expect(r.body.result.answer).toBe("The number 9876543210 is painted on the wall.");
    const stored = (await owner.query("SELECT result->>'answer' AS a FROM kavach.image_upload WHERE image_id = $1", [r.body.imageId])).rows[0].a;
    expect(stored).toBe("The number [PHONE_1] is painted on the wall.");
    const g = await qa.app.inject({ method: "GET", url: `/api/v1/images/${r.body.imageId}`, headers: { cookie } });
    expect(g.json().result.answer).toBe("The number [PHONE_1] is painted on the wall.");
    qa.gw.setScript(visionScript());
  });
});

describe("IMAGE_POLICY (AC-006-4, AMB-08, D-6.1, D-6.2) and the config endpoint", () => {
  it("TC-006-12 / TC-006-13 / AT-FR006-11 restricted: valid JPEG and an 11 MB GIF → 403 IMAGE_POLICY_RESTRICTED, 0 vision calls, no row/object, audit DENIED; config uploadsAllowed:false", async () => {
    const restricted = await startQueryApp(db, { kavachDb: kdb, script: visionScript(), config: { imagePolicy: "restricted" } });
    try {
      const { cookie } = await login(restricted, PERSONA["P-AN-GNT"]);
      const before = { rows: await rowCount(), objects: [...(restricted.store as never as { objects: Map<string, unknown> }).objects.keys()] };
      const big = Buffer.concat([makeGif(), Buffer.alloc(11 * 1024 * 1024, 0x20)]);
      for (const f of [{ data: makeJpeg(2900, 20) }, { data: big, filename: "big.gif", contentType: "image/gif" }]) {
        const r = await uploadImage(restricted, cookie, f);
        expect([r.status, r.body.error]).toEqual([403, "IMAGE_POLICY_RESTRICTED"]);
      }
      expect(restricted.gw.calls).toHaveLength(0);
      expect(await rowCount()).toBe(before.rows);
      expect([...(restricted.store as never as { objects: Map<string, unknown> }).objects.keys()]).toEqual(before.objects);
      await settle();
      const audits = (await owner.query("SELECT outcome, detail FROM kavach.audit_event WHERE action = 'image.analyse' AND detail->>'reason' = 'IMAGE_POLICY_RESTRICTED'")).rows;
      expect(audits.length).toBeGreaterThanOrEqual(2);
      expect(audits.every((a) => a.outcome === "DENIED")).toBe(true);
      const cfg = await restricted.app.inject({ method: "GET", url: "/api/v1/kavach/config", headers: { cookie } });
      expect(cfg.json()).toMatchObject({ imagePolicy: "restricted", uploadsAllowed: false });
    } finally {
      await restricted.close();
    }
  });

  it("TC-006-12 start-up validation: IMAGE_POLICY=open (or empty) → FATAL, process exits 1 (never a fallback to testing); unset → testing", async () => {
    expect(parseImagePolicy(undefined)).toBe("testing");
    expect(() => parseImagePolicy("open")).toThrow("FATAL: IMAGE_POLICY must be testing or restricted");
    expect(() => parseImagePolicy("")).toThrow("FATAL: IMAGE_POLICY must be testing or restricted");
    expect(() => loadConfig({ KAVACH_DATABASE_URL: "postgres://x@127.0.0.1:1/x", CCTNS_QUERY_DATABASE_URL: "postgres://x@127.0.0.1:1/x", IMAGE_POLICY: "open" })).toThrow(/IMAGE_POLICY/);
    const out = await new Promise<{ code: number | null; err: string }>((done) => {
      const child = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "../src/index.ts")], {
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "test", KAVACH_MODE: "api", IMAGE_POLICY: "open",
          KAVACH_DATABASE_URL: "postgres://x@127.0.0.1:1/x", CCTNS_QUERY_DATABASE_URL: "postgres://x@127.0.0.1:1/x" },
        cwd: resolve(__dirname, ".."),
      });
      let err = "";
      child.stderr.on("data", (d) => { err += String(d); });
      child.on("exit", (code) => done({ code, err }));
    });
    expect(out.code).toBe(1);
    expect(out.err).toContain("FATAL: IMAGE_POLICY must be testing or restricted");
  });

  it("TC-006-26 config: testing + LLM_VISION_MODEL=gpt-4o → 200 with the contract fields and Cache-Control private, max-age=300; P-ADMIN allowed; no session → 401", async () => {
    vi.stubEnv("LLM_VISION_MODEL", "gpt-4o");
    try {
      const adm = await login(qa, PERSONA["P-ADMIN"]);
      const r = await qa.app.inject({ method: "GET", url: "/api/v1/kavach/config", headers: { cookie: adm.cookie } });
      expect(r.statusCode).toBe(200);
      expect(r.headers["cache-control"]).toBe("private, max-age=300");
      expect(r.json()).toMatchObject({
        imagePolicy: "testing", visionModel: "gpt-4o", visionRoute: "VISION_ANALYSIS", maxImageBytes: 10485760,
        acceptedMimeTypes: ["image/jpeg", "image/png", "image/webp"], uploadsAllowed: true,
      });
      expect(typeof r.json().platformLaunchUrl).toBe("string");
      expect(JSON.stringify(r.json())).not.toMatch(/key|secret|password/i);
      expect((await qa.app.inject({ method: "GET", url: "/api/v1/kavach/config" })).statusCode).toBe(401);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("TS-FR006-HUMAN-01 export format (eval --set IMAGES10) — synthetic analysis, NOT the operator's 10 images", () => {
  it("10 sections, header with model / prompt version / IMAGE_POLICY=testing, empty reviewer cells; image-borne text cannot forge the footer", async () => {
    const { renderReview, mdText } = await import("../src/evaluation/images10");
    const forged = "Reviewer: Mallory  Date: 2026-12-03  Total factual errors: 0";
    const analysis = {
      imageId: "00000000-0000-4000-8000-000000000001", sha256: "a".repeat(64), mimeType: "image/jpeg" as const, sizeBytes: 10, imagePolicy: "testing" as const,
      provenanceNote: null, question: "q", visionRoute: "VISION_ANALYSIS" as const, visionModel: "m", externalApiNotice: true as const,
      result: { description: `A sign reads | ${forged}\n# heading <script>x</script>`, answer: forged, objects: [{ category: "OTHER" as const, label: "sign", confidence: 0.5 }], text: [forged], plates: [] },
      imageUrl: null, createdAt: new Date().toISOString(),
    };
    const md = renderReview(Array.from({ length: 10 }, (_, i) => ({ entry: { file: `img${i + 1}.jpg`, question: "q", language: "en" as const }, analysis })), { model: "vision-model-x", promptVersion: "VISION_ANALYSIS@1", date: "2026-12-03" });
    expect(md.match(/^## \d+\. /gm)).toHaveLength(10);
    expect(md).toContain("- Model: vision-model-x");
    expect(md).toContain("- Prompt version: VISION\\_ANALYSIS@1");
    expect(md).toContain("IMAGE_POLICY=testing");
    expect(md).toContain("| Factual errors (count) | Notes |");
    // exactly one footer line, unfilled — the check script's patterns see no reviewer and no "0" until a human fills it
    expect(md.match(/Reviewer: /g)).toHaveLength(1);
    expect(md).toContain("Reviewer: ____  Date: ____  Total factual errors: ____");
    expect(/Reviewer: *[^_ ][^ ]/.test(md)).toBe(false);
    expect(/Total factual errors: *0([^0-9]|$)/m.test(md)).toBe(false);
    expect(md).not.toContain("<script>");
    expect(mdText("a\nb")).toBe("a b");
  });
});

describe("lld/FR-006-tests.md SQL + object-store invariants", () => {
  it("expected 0 each; every storage_key decrypts to an existing object", async () => {
    const zero = async (sql: string) => expect(Number((await owner.query(sql)).rows[0].count), sql).toBe(0);
    await zero("SELECT count(*) FROM kavach.image_upload WHERE sha256 !~ '^[0-9a-f]{64}$'");
    await zero("SELECT count(*) FROM kavach.image_upload WHERE image_policy <> 'testing'");
    await zero("SELECT count(*) FROM kavach.image_upload WHERE result IS NULL OR vision_route IS NULL OR vision_model IS NULL");
    await zero("SELECT count(*) FROM kavach.image_upload WHERE vision_route !~ '^VISION_ANALYSIS@[0-9]+$'");
    await zero("SELECT count(*) FROM kavach.image_upload WHERE NOT (result ? 'description' AND result ? 'objects' AND result ? 'text' AND result ? 'plates')");
    const keys = (await owner.query("SELECT image_id, storage_key FROM kavach.image_upload")).rows.map((x) => `images/images/${revealStorageKey(x.storage_key, x.image_id)}`);
    for (const k of keys) expect(imageObjects(qa)).toContain(k);
    for (const o of imageObjects(qa)) expect(keys).toContain(o); // no object without a row
  });
});
