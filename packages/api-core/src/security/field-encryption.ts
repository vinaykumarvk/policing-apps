/**
 * Field-level encryption (LLD FR-015 WP-9, AC-015-4, AMB-20; LLD FR-006 AM-006-3). AES-256-GCM:
 *  - key material: PII_ENCRYPTION_KEY (≥ 32 characters); the AES key is derived with HKDF-SHA256 using KAVACH's own
 *    salt/info "kavach-field-v1" (AM-006-3) — a ciphertext of another service sharing the key never decrypts here;
 *  - every value is bound to its place with GCM additional authenticated data `<table>:<column>:<row id>`
 *    (fieldAad()): a ciphertext copied to another row / column / table fails authentication;
 *  - stored value as FR-015 WP-9: `enc:v1:<base64url(iv(12) | tag(16) | ciphertext)>`, a random 12-byte IV per value.
 * No plaintext pass-through: without a key encryptField throws (fail closed); decryptField refuses a value that is not
 * `enc:v1:`, whose tag does not verify, or whose AAD differs. Used by kavach-api for kavach.image_upload.storage_key.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export const FIELD_ENC_PREFIX = "enc:v1:";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
export const FIELD_HKDF_SALT = "kavach-field-v1";
const HKDF_INFO = "kavach-field-v1";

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
  const k = Buffer.from(hkdfSync("sha256", secret, FIELD_HKDF_SALT, HKDF_INFO, 32));
  cached = { secret, key: k };
  return k;
}

/** AAD of a field: `<table>:<column>:<row id>` (AM-006-3). */
export function fieldAad(table: string, column: string, rowId: string): string {
  if (!table || !column || !rowId || /:/.test(table + column)) throw new FieldEncryptionError("invalid field AAD");
  return `${table}:${column}:${rowId}`;
}

export function isEncryptedField(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(FIELD_ENC_PREFIX);
}

/** AES-256-GCM encryption of one value bound to `aad` (fieldAad), with a fresh random IV. */
export function encryptField(plain: string, aad: string): string {
  if (!aad) throw new FieldEncryptionError("AAD is required");
  const k = key();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", k, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return FIELD_ENC_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

/** Decrypts an `enc:v1:` value written with the same `aad`; throws on any other format, tampering or another AAD. */
export function decryptField(stored: string, aad: string): string {
  if (!aad) throw new FieldEncryptionError("AAD is required");
  if (!isEncryptedField(stored)) throw new FieldEncryptionError("value is not field-encrypted");
  const k = key();
  const data = Buffer.from(stored.slice(FIELD_ENC_PREFIX.length), "base64url");
  if (data.length < IV_LENGTH + TAG_LENGTH + 1) throw new FieldEncryptionError("invalid encrypted value");
  const decipher = createDecipheriv("aes-256-gcm", k, data.subarray(0, IV_LENGTH));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
  return Buffer.concat([decipher.update(data.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString("utf8");
}
