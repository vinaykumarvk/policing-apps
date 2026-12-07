// TS-FR006-INT-01 (unit part) — upload safety units: content sniffing (lld/FR-006.md D-6.3; TC-006-27), IMAGE_POLICY
// parsing (D-6.2), the storage key and its field encryption (D-6.9, TC-087), and the S3 object-store adapter
// (FR-005 §4.6: SSE AES256 on put, presigned GET ≤ 300 s, key allow-list, no public-endpoint fallback). No network.
import { describe, expect, it, vi } from "vitest";
import { S3Client } from "@aws-sdk/client-s3";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { decryptField, encryptField, fieldAad, FIELD_HKDF_SALT } from "@puda/api-core";
import { checkImage, MAX_IMAGE_BYTES } from "../src/images/sniff";
import { parseImagePolicy } from "../src/images/policy";
import { imageObjectKey, newStorageKey, protectStorageKey, revealStorageKey } from "../src/images/storage-key";
import { assertObjectKey, createObjectStore, objectStoreSse } from "../src/storage/object-store";
import { makeGif, makeJpeg, makePdf, makePng, makeWebp } from "./helpers/fixtures";

const JPG = makeJpeg(1024, 1);
const PNG = makePng(undefined, 1);
const WEBP = makeWebp();

describe("TC-006-27 sniffer table (D-6.3)", () => {
  const cases: Array<[string, Buffer, { mimeType?: string; filename?: string }, boolean, ReturnType<typeof checkImage>]> = [
    ["JPEG", JPG, {}, false, { ok: true, mimeType: "image/jpeg", ext: "jpg" }],
    ["JPEG + trailing 00 padding after EOI", Buffer.concat([JPG, Buffer.alloc(16, 0)]), {}, false, { ok: true, mimeType: "image/jpeg", ext: "jpg" }],
    ["JPEG + other trailing bytes after EOI", Buffer.concat([JPG, Buffer.from("PK\x03\x04hidden zip")]), {}, false, { ok: false, reason: "CONTENT_MISMATCH" }],
    ["JPEG truncated", JPG.subarray(0, JPG.length - 100), {}, false, { ok: false, reason: "CONTENT_MISMATCH" }],
    ["PNG", PNG, {}, false, { ok: true, mimeType: "image/png", ext: "png" }],
    ["PNG without IEND", PNG.subarray(0, PNG.length - 12), {}, false, { ok: false, reason: "CONTENT_MISMATCH" }],
    ["PNG + appended data", Buffer.concat([PNG, Buffer.from("extra")]), {}, false, { ok: false, reason: "CONTENT_MISMATCH" }],
    ["WebP", WEBP, {}, false, { ok: true, mimeType: "image/webp", ext: "webp" }],
    ["WebP wrong RIFF size", makeWebp({ badSize: true }), {}, false, { ok: false, reason: "CONTENT_MISMATCH" }],
    ["GIF declared gif", makeGif(), { mimeType: "image/gif", filename: "a.gif" }, false, { ok: false, reason: "UNSUPPORTED_TYPE" }],
    ["PDF declared image/jpeg", makePdf([["x"]]), { mimeType: "image/jpeg", filename: "a.pdf" }, false, { ok: false, reason: "CONTENT_MISMATCH" }],
    ["PDF named .jpg (octet-stream)", makePdf([["x"]]), { mimeType: "application/octet-stream", filename: "a.JPG" }, false, { ok: false, reason: "CONTENT_MISMATCH" }],
    ["text file, no image claim", Buffer.from("hello"), { mimeType: "text/plain", filename: "a.txt" }, false, { ok: false, reason: "UNSUPPORTED_TYPE" }],
    ["SVG (script-capable) declared image/svg+xml", Buffer.from("<svg onload=alert(1)>"), { mimeType: "image/svg+xml", filename: "a.svg" }, false, { ok: false, reason: "UNSUPPORTED_TYPE" }],
    ["empty", Buffer.alloc(0), { mimeType: "image/jpeg" }, false, { ok: false, reason: "EMPTY_FILE" }],
    ["truncated by the multipart limit", JPG, {}, true, { ok: false, reason: "TOO_LARGE" }],
    ["exactly 10,485,760 bytes", makePng(MAX_IMAGE_BYTES), {}, false, { ok: true, mimeType: "image/png", ext: "png" }],
    ["10,485,761 bytes", makeJpeg(MAX_IMAGE_BYTES + 1), {}, false, { ok: false, reason: "TOO_LARGE" }],
  ];
  for (const [name, bytes, declared, truncated, want] of cases) {
    it(name, () => expect(checkImage(bytes, declared, truncated)).toEqual(want));
  }
  it("10 MB means 10,485,760 bytes (AMB-07)", () => expect(MAX_IMAGE_BYTES).toBe(10_485_760));
});

describe("D-6.2 IMAGE_POLICY", () => {
  it("unset → testing; testing / restricted kept; anything else (incl. empty, case variants) → FATAL", () => {
    expect(parseImagePolicy(undefined)).toBe("testing");
    expect(parseImagePolicy("testing")).toBe("testing");
    expect(parseImagePolicy("restricted")).toBe("restricted");
    for (const v of ["", "open", "Testing", "RESTRICTED", " testing"]) expect(() => parseImagePolicy(v)).toThrow("FATAL: IMAGE_POLICY must be testing or restricted");
  });
});

describe("AM-006-2 / AM-006-3 storage key + field encryption (TC-087, AMB-20)", () => {
  it("storage key = random UUID v4 (never derived from content or time); object key images/<uuid>", () => {
    const a = newStorageKey();
    const b = newStorageKey();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(imageObjectKey(a)).toBe(`images/${a}`);
    expect(() => imageObjectKey("../x")).toThrow("storage key invalid");
  });
  it("encrypted with a random IV, round-trips with the same row, tamper / another row / another column / another key derivation all throw", () => {
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const key = newStorageKey();
    const a = protectStorageKey(key, id1);
    expect(a).not.toBe(protectStorageKey(key, id1));
    expect(revealStorageKey(a, id1)).toBe(key);
    expect(() => revealStorageKey(a, id2)).toThrow(); // moved to another row
    expect(() => decryptField(a, fieldAad("image_upload", "question", id1))).toThrow(); // another column
    const raw = Buffer.from(a.slice("enc:v1:".length), "base64url");
    raw[14] ^= 0xff; // inside the GCM tag
    expect(() => revealStorageKey(`enc:v1:${raw.toString("base64url")}`, id1)).toThrow();
    expect(() => decryptField(key, fieldAad("image_upload", "storage_key", id1))).toThrow("value is not field-encrypted");
    expect(FIELD_HKDF_SALT).toBe("kavach-field-v1");
    // a dopams-style ciphertext (salt dopams-pii-field-v1, no AAD) under the same key never decrypts here
    const secret = process.env.PII_ENCRYPTION_KEY!;
    const dk = Buffer.from(hkdfSync("sha256", secret, "dopams-pii-field-v1", "field-encryption", 32));
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", dk, iv);
    const ct = Buffer.concat([c.update(key, "utf8"), c.final()]);
    const foreign = `enc:v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url")}`;
    expect(() => revealStorageKey(foreign, id1)).toThrow();
  });
  it("no key → encryptField refuses (fail closed); a short key is refused; AAD is mandatory", () => {
    expect(() => encryptField("x", "")).toThrow("AAD is required");
    vi.stubEnv("PII_ENCRYPTION_KEY", "");
    try {
      expect(() => encryptField("x", "t:c:1")).toThrow("PII_ENCRYPTION_KEY is required");
      vi.stubEnv("PII_ENCRYPTION_KEY", "short");
      expect(() => encryptField("x", "t:c:1")).toThrow("at least 32 characters");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("INT-MINIO object-store adapter (FR-005 §4.6)", () => {
  const ENV = { MINIO_ENDPOINT: "http://127.0.0.1:1", MINIO_ACCESS_KEY: "test-access", MINIO_SECRET_KEY: "test-secret-not-real", MINIO_REGION: "us-east-1" };
  const KEY = "images/3b0c9f5e-6a2d-4c1e-9f7a-2d4e6b8a0c1f";

  it("put sends ServerSideEncryption AES256 to the images bucket; HeadObject 404 → exists false", async () => {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    const client = { send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd.constructor.name === "HeadObjectCommand") throw Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
      return {};
    }) } as unknown as S3Client;
    const store = createObjectStore(ENV, client);
    await store.put("images", KEY, Buffer.from("x"), "image/png");
    expect(sent[0]).toMatchObject({ name: "PutObjectCommand", input: { Bucket: "kavach-images", Key: KEY, ContentType: "image/png", ServerSideEncryption: "AES256" } });
    expect(await store.exists("images", KEY)).toBe(false);
  });

  it("AM-CLOUDRUN-GCS: OBJECT_STORE_SSE=provider omits the SSE header (GCS encrypts at rest); unknown values fail closed", async () => {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    const client = { send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      return {};
    }) } as unknown as S3Client;
    await createObjectStore({ ...ENV, OBJECT_STORE_SSE: "provider" }, client).put("images", KEY, Buffer.from("x"), "image/png");
    expect(sent[0].name).toBe("PutObjectCommand");
    expect(sent[0].input).not.toHaveProperty("ServerSideEncryption");
    expect(objectStoreSse({})).toBe("AES256");
    expect(objectStoreSse({ OBJECT_STORE_SSE: "AES256" })).toBe("AES256");
    expect(() => objectStoreSse({ OBJECT_STORE_SSE: "none" })).toThrow(/OBJECT_STORE_SSE/);
    expect(() => createObjectStore({ ...ENV, OBJECT_STORE_SSE: "aws:kms" }, client)).toThrow(/OBJECT_STORE_SSE/);
  });

  it("presigned GET is capped at 300 s even when asked for longer; no credentials in the URL beyond the signature", async () => {
    const store = createObjectStore(ENV, new S3Client({ endpoint: ENV.MINIO_ENDPOINT, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: "test-access", secretAccessKey: "test-secret-not-real" } }));
    const url = await store.presignGet("images", KEY, 3600);
    expect(url).toContain("X-Amz-Expires=300");
    expect(url).not.toContain("test-secret-not-real");
  });

  it("only kavach-generated keys are accepted (no traversal / foreign prefixes)", () => {
    expect(() => assertObjectKey("images", KEY)).not.toThrow();
    for (const bad of ["images/../documents/x.pdf", `documents/${"d".repeat(64)}.pdf`, `images/2026/12/${"c".repeat(64)}.png`, "images/3b0c9f5e-6a2d-1c1e-9f7a-2d4e6b8a0c1f", `/${KEY}`]) {
      expect(() => assertObjectKey("images", bad)).toThrow("object key invalid");
    }
  });

  it("no MINIO_ENDPOINT → check() down and operations refuse, without any network call", async () => {
    const store = createObjectStore({});
    expect(await store.check()).toBe("down");
    await expect(store.exists("images", KEY)).rejects.toThrow("OBJECT_STORE_UNCONFIGURED");
  });
});
