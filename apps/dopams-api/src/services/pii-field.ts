/**
 * Field-level encryption for high-risk identifiers (Aadhaar, PAN, bank account numbers).
 *
 * - Values are stored as `enc:v1:<base64url(iv | tag | ciphertext)>` (AES-256-GCM).
 * - Exact-match lookups and de-duplication use a blind index: HMAC-SHA256 of the
 *   normalized value, so equal identifiers still collide in unique indexes without
 *   the plaintext ever being stored.
 * - Keys are derived (HKDF-SHA256) from PII_ENCRYPTION_KEY. Without the key the
 *   helpers pass values through unchanged, so existing data and local dev keep
 *   working; run scripts/encrypt-pii-backfill.ts after the key is first set.
 * - Decryption accepts plaintext as-is, so rows written before encryption was
 *   enabled remain readable during the backfill.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

export const ENC_PREFIX = "enc:v1:";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const HKDF_SALT = "dopams-pii-field-v1";

/** Identity-document types whose values are encrypted at rest. */
export const SENSITIVE_DOC_TYPES: ReadonlySet<string> = new Set(["AADHAAR", "PAN"]);

/** Keys inside subject_profile.identifiers that hold sensitive document numbers. */
const SENSITIVE_IDENTIFIER_KEYS: ReadonlySet<string> = new Set(["aadhaarHash", "aadhaar", "panNumber", "pan"]);

/** Keys inside subject_profile.bank_account_details entries that hold account numbers. */
const BANK_ACCOUNT_KEYS: ReadonlySet<string> = new Set(["account", "account_number", "accountNumber"]);

interface Keys {
  enc: Buffer;
  index: Buffer;
}

let cachedKeys: Keys | null | undefined;
let warnedMissingKey = false;

function keys(): Keys | null {
  if (cachedKeys !== undefined) return cachedKeys;
  const secret = process.env.PII_ENCRYPTION_KEY;
  if (!secret) {
    if (!warnedMissingKey) {
      warnedMissingKey = true;
      const level = process.env.NODE_ENV === "production" ? "error" : "warn";
      console[level]("[pii-field] PII_ENCRYPTION_KEY is not set: Aadhaar, PAN and bank account numbers are stored in plaintext.");
    }
    cachedKeys = null;
    return null;
  }
  if (secret.length < 32) {
    throw new Error("PII_ENCRYPTION_KEY must be at least 32 characters");
  }
  const derive = (info: string) => Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, info, 32));
  cachedKeys = { enc: derive("field-encryption"), index: derive("blind-index") };
  return cachedKeys;
}

/** For tests: forget derived keys so a changed PII_ENCRYPTION_KEY takes effect. */
export function resetPiiKeysForTest(): void {
  cachedKeys = undefined;
  warnedMissingKey = false;
}

export function isPiiEncryptionEnabled(): boolean {
  return keys() !== null;
}

export function isEncrypted(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(ENC_PREFIX);
}

/** Encrypts a value; returns it unchanged when no key is configured or it is already encrypted. */
export function encryptValue(plaintext: string): string {
  const k = keys();
  if (!k || isEncrypted(plaintext)) return plaintext;
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", k.enc, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ENC_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

/** Decrypts an `enc:v1:` value; plaintext passes through. Throws if the value was tampered with. */
export function decryptValue(value: string): string {
  if (!isEncrypted(value)) return value;
  const k = keys();
  if (!k) throw new Error("Encrypted PII found but PII_ENCRYPTION_KEY is not set");
  const data = Buffer.from(value.slice(ENC_PREFIX.length), "base64url");
  if (data.length < IV_LENGTH + TAG_LENGTH + 1) throw new Error("Invalid encrypted PII value");
  const decipher = createDecipheriv("aes-256-gcm", k.enc, data.subarray(0, IV_LENGTH));
  decipher.setAuthTag(data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
  return Buffer.concat([decipher.update(data.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString("utf8");
}

/** Blind index for exact-match lookup; returns the normalized value unchanged when no key is configured. */
export function blindIndex(kind: string, normalized: string): string {
  const k = keys();
  if (!k) return normalized;
  return "bi:" + createHmac("sha256", k.index).update(`${kind}:${normalized}`).digest("hex");
}

/** Last four alphanumeric characters, kept in clear for labels ("HDFC *1234"). */
export function lastFour(value: string): string {
  return value.replace(/[^0-9A-Za-z]/g, "").slice(-4);
}

/** Values to store for an identity document of the given type. */
export function protectIdentityDoc(docType: string, raw: string, normalized: string): {
  documentValue: string;
  normalizedValue: string;
  valueLast4: string | null;
} {
  if (!SENSITIVE_DOC_TYPES.has(docType)) {
    return { documentValue: raw, normalizedValue: normalized, valueLast4: null };
  }
  return {
    documentValue: encryptValue(raw),
    normalizedValue: blindIndex(docType, normalized),
    valueLast4: lastFour(raw),
  };
}

/** Lookup key for identity_document.normalized_value (matches what protectIdentityDoc stores). */
export function identityLookupKey(docType: string, normalized: string): string {
  return SENSITIVE_DOC_TYPES.has(docType) ? blindIndex(docType, normalized) : normalized;
}

/** Values to store for a bank account. `normalizedKey` is the plaintext dedup key (account[@IFSC]). */
export function protectBankAccount(accountNumber: string, normalizedKey: string): {
  accountNumber: string;
  normalizedKey: string;
  accountLast4: string;
} {
  return {
    accountNumber: encryptValue(accountNumber),
    normalizedKey: blindIndex("BANK_ACCOUNT", normalizedKey),
    accountLast4: lastFour(accountNumber),
  };
}

/**
 * Values to store for an entity extracted from free text. Sensitive types keep only a
 * masked display value in clear, link through the blind index, and carry the full value
 * encrypted in metadata.value_enc. Without a key the values are stored as before.
 */
export function protectExtractedEntity(entityType: string, raw: string, normalized: string): {
  entityValue: string;
  normalizedValue: string;
  metadata: Record<string, unknown>;
} {
  if (!SENSITIVE_DOC_TYPES.has(entityType) || !isPiiEncryptionEnabled()) {
    return { entityValue: raw, normalizedValue: normalized, metadata: {} };
  }
  return {
    entityValue: `XXXX${lastFour(raw)}`,
    normalizedValue: blindIndex(entityType, normalized),
    metadata: { value_enc: encryptValue(raw) },
  };
}

/** Encrypts the sensitive keys of a subject_profile.identifiers object (returns a copy). */
export function encryptIdentifiers<T>(identifiers: T): T {
  if (!identifiers || typeof identifiers !== "object" || Array.isArray(identifiers)) return identifiers;
  const out: Record<string, unknown> = { ...(identifiers as Record<string, unknown>) };
  for (const key of SENSITIVE_IDENTIFIER_KEYS) {
    const v = out[key];
    if (typeof v === "string" && v.trim() && v !== "—" && v !== "-") out[key] = encryptValue(v);
  }
  return out as T;
}

/** Encrypts account numbers inside subject_profile.bank_account_details (returns a copy). */
export function encryptBankDetails<T>(details: T): T {
  if (!Array.isArray(details)) return details;
  return details.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const out: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
    for (const key of BANK_ACCOUNT_KEYS) {
      const v = out[key];
      if (typeof v === "string" && v.trim()) out[key] = encryptValue(v);
    }
    return out;
  }) as T;
}

/** Recursively decrypts every `enc:v1:` string inside a value (objects, arrays, strings). */
export function decryptDeep<T>(value: T): T {
  if (isEncrypted(value)) return decryptValue(value) as T;
  if (Array.isArray(value)) return value.map((v) => decryptDeep(v)) as T;
  if (value && typeof value === "object" && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = decryptDeep(v);
    return out as T;
  }
  return value;
}

/** subject_profile columns that may hold encrypted identifiers. */
const SUBJECT_ENCRYPTED_COLUMNS = ["identifiers", "bank_account_details", "aadhaar_hash", "pan_number"] as const;

/** Decrypts the encrypted columns of a subject_profile row in place and returns it. */
export function decryptSubjectRow<T extends Record<string, unknown>>(row: T): T {
  for (const col of SUBJECT_ENCRYPTED_COLUMNS) {
    if (row[col] !== undefined && row[col] !== null) (row as Record<string, unknown>)[col] = decryptDeep(row[col]);
  }
  return row;
}
