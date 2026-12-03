// Keyset cursors for FR-011 lists (LLD FR-011 §4 "cursor.ts"): base64url(JSON), at most 200 characters; anything that
// does not decode to the expected shape is a client error (400 VALIDATION_ERROR), never passed to SQL as-is.
import { KavachHttpError } from "../auth/principal";

export const CURSOR_MAX = 200;

export function encodeCursor(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** Decodes and checks every key with its validator; throws 400 VALIDATION_ERROR on any mismatch. */
export function decodeCursor<K extends string>(raw: string, shape: Record<K, (v: unknown) => boolean>): Record<K, string | number> {
  const bad = () => new KavachHttpError(400, "VALIDATION_ERROR", "cursor is not valid");
  if (typeof raw !== "string" || raw.length === 0 || raw.length > CURSOR_MAX || !/^[A-Za-z0-9_-]+$/.test(raw)) throw bad();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad();
  const o = v as Record<string, unknown>;
  const keys = Object.keys(shape) as K[];
  if (Object.keys(o).length !== keys.length) throw bad();
  for (const k of keys) if (!(k in o) || !shape[k](o[k])) throw bad();
  return o as Record<K, string | number>;
}

/** strict ISO 8601 instant with zone (security review S3: a loose Date.parse string would fail the ::timestamptz cast → 500) */
export const isIsoInstant = (v: unknown): boolean =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v));
export const isUuid = (v: unknown): boolean => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
export const isDateStr = (v: unknown): boolean => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
export const isFiniteNum = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
export const isCode = (v: unknown): boolean => typeof v === "string" && /^[A-Z0-9_]{1,12}$/.test(v);
