/**
 * Field-level encryption (LLD FR-015 WP-9, AC-015-4, AMB-20). AES-256-GCM with the same key decoding and stored format
 * as apps/dopams-api/src/services/pii-field.ts (algorithm copied; dopams keeps its own file unchanged):
 *  - key material: PII_ENCRYPTION_KEY (≥ 32 characters), AES key derived with HKDF-SHA256;
 *  - stored value: `enc:v1:<base64url(iv(12) | tag(16) | ciphertext)>`, a random 12-byte IV per value.
 * Unlike the dopams helper there is NO plaintext pass-through: without a key encryptField throws (fail closed), and
 * decryptField refuses a value that is not in the `enc:v1:` format or whose GCM tag does not verify.
 * Used by kavach-api for kavach.image_upload.storage_key (LLD FR-006 D-6.9).
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export const FIELD_ENC_PREFIX = "enc:v1:";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const HKDF_SALT = "dopams-pii-field-v1";
const HKDF_INFO = "field-encryption";

let cached: { secret: string; key: Buffer } | null = null;

export class FieldEncryptionError extends Error {
  constructor(message: string) { super(message); this.name = "FieldEncryptionError"; }
}

/** Problem with PII_ENCRYPTION_KEY, or null when usable (start-up check; names the variable only, never its value). */
export function fieldEncryptionKeyProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const s = env.PII_ENCRYPTION_KEY;
  if (!s) return "FATAL: PII_ENCRYPTION_KEY is required";
  if (s.length < 32) return "FATAL: PII_ENCRYPTION_KEY must be at least 32 characters";
  return null;
}

function key(): Buffer {
  const secret = process.env.PII_ENCRYPTION_KEY ?? "";
  if (cached && cached.secret === secret) return cached.key;
  const problem = fieldEncryptionKeyProblem(process.env);
  if (problem) throw new FieldEncryptionError(problem.replace(/^FATAL: /, ""));
  const k = Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, HKDF_INFO, 32));
  cached = { secret, key: k };
  return k;
}

export function isEncryptedField(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(FIELD_ENC_PREFIX);
}

/** AES-256-GCM encryption of one value with a fresh random IV. */
export function encryptField(plain: string): string {
  const k = key();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return FIELD_ENC_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

/** Decrypts an `enc:v1:` value; throws on any other format or a failed GCM authentication (tampering). */
export function decryptField(stored: string): string {
  if (!isEncryptedField(stored)) throw new FieldEncryptionError("value is not field-encrypted");
  const k = key();
  const data = Buffer.from(stored.slice(FIELD_ENC_PREFIX.length), "base64url");
  if (data.length < IV_LENGTH + TAG_LENGTH + 1) throw new FieldEncryptionError("invalid encrypted value");
  const decipher = createDecipheriv("aes-256-gcm", k, data.subarray(0, IV_LENGTH));
  decipher.setAuthTag(data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
  return Buffer.concat([decipher.update(data.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString("utf8");
}
