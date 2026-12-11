// ADR-006 D-P5-1: the keyed HMAC fingerprinter. The only place a fingerprint is computed (G-P5-008). The key stays in
// this closure; no error message, log line or return value carries the key or a raw input.
import { createHmac } from "node:crypto";
import { ageBand, normalizeHandle, normalizeName, normalizeNationalId, normalizePhone } from "./normalize";

export const FINGERPRINT_KINDS = ["phone", "national_id", "handle", "name"] as const;
export type FingerprintKind = (typeof FINGERPRINT_KINDS)[number];

export const FINGERPRINT_KEY_MIN_LENGTH = 32;
export const FINGERPRINT_KEY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const ENTITY_FINGERPRINT_KEY_ENV = "ENTITY_FINGERPRINT_KEY";
export const ENTITY_FINGERPRINT_KEY_ID_ENV = "ENTITY_FINGERPRINT_KEY_ID";

/** The fingerprints object of entity.observed.v1 (data.fingerprints). */
export interface EntityFingerprints {
  phone: string[];
  national_id: string[];
  handle: string[];
  name_key: string | null;
  age_band: number | null;
}

export interface FingerprintInput {
  phones?: readonly unknown[] | null;
  nationalIds?: readonly unknown[] | null;
  handles?: readonly ({ platform?: unknown; handle?: unknown } | null | undefined)[] | null;
  name?: unknown;
  age?: unknown;
  dob?: unknown;
}

export interface Fingerprinter {
  readonly keyId: string;
  /** Lowercase hex HMAC-SHA256 over "<kind>:<normalized>", keyed with the UTF-8 bytes of the key. */
  hmac(kind: FingerprintKind, normalized: string): string;
  /** Normalizes and fingerprints every input; values that do not normalize are dropped. */
  fingerprints(input?: FingerprintInput): EntityFingerprints;
}

export class FingerprintConfigError extends Error {
  readonly code = "ENTITY_FINGERPRINT_CONFIG_INVALID" as const;
  constructor(message: string) {
    super(message);
    this.name = "FingerprintConfigError";
  }
}

export function createFingerprinter(opts: { key: string; keyId: string }): Fingerprinter {
  const key = opts?.key;
  const keyId = opts?.keyId;
  if (typeof key !== "string" || key.length < FINGERPRINT_KEY_MIN_LENGTH) {
    throw new FingerprintConfigError(`fingerprint key must have at least ${FINGERPRINT_KEY_MIN_LENGTH} characters`);
  }
  if (typeof keyId !== "string" || !FINGERPRINT_KEY_ID_PATTERN.test(keyId)) {
    throw new FingerprintConfigError(`fingerprint key id must match ${FINGERPRINT_KEY_ID_PATTERN}`);
  }
  const keyBytes = Buffer.from(key, "utf8");

  const hmac = (kind: FingerprintKind, normalized: string): string => {
    if (!(FINGERPRINT_KINDS as readonly string[]).includes(kind)) throw new FingerprintConfigError("unknown fingerprint kind");
    if (typeof normalized !== "string" || normalized.length === 0) throw new FingerprintConfigError("fingerprint value must be a non-empty string");
    return createHmac("sha256", keyBytes).update(`${kind}:${normalized}`, "utf8").digest("hex");
  };

  const list = (kind: FingerprintKind, values: (string | null)[]): string[] =>
    [...new Set(values.filter((v): v is string => v !== null).map((v) => hmac(kind, v)))].sort();

  const fingerprints = (input: FingerprintInput = {}): EntityFingerprints => {
    const i = input ?? {};
    const name = normalizeName(i.name);
    return {
      phone: list("phone", (i.phones ?? []).map(normalizePhone)),
      national_id: list("national_id", (i.nationalIds ?? []).map(normalizeNationalId)),
      handle: list("handle", (i.handles ?? []).map((h) => (h ? normalizeHandle(h.platform, h.handle) : null))),
      name_key: name === null ? null : hmac("name", name),
      age_band: ageBand({ age: i.age, dob: i.dob }),
    };
  };

  return Object.freeze({ keyId, hmac, fingerprints });
}

const isSet = (v: string | undefined): v is string => typeof v === "string" && v.length > 0;

/**
 * ENTITY_FINGERPRINT_KEY + ENTITY_FINGERPRINT_KEY_ID. Both unset -> null (the producer logs one "entity observations
 * disabled" line and emits nothing). Only one set, or either invalid -> throws FingerprintConfigError.
 */
export function fingerprinterFromEnv(env: Record<string, string | undefined> = process.env): Fingerprinter | null {
  const key = env?.[ENTITY_FINGERPRINT_KEY_ENV];
  const keyId = env?.[ENTITY_FINGERPRINT_KEY_ID_ENV];
  if (!isSet(key) && !isSet(keyId)) return null;
  if (!isSet(key) || !isSet(keyId)) {
    throw new FingerprintConfigError(`${ENTITY_FINGERPRINT_KEY_ENV} and ${ENTITY_FINGERPRINT_KEY_ID_ENV} must be set together`);
  }
  return createFingerprinter({ key, keyId });
}
