/**
 * Keyset paging (LLD FR-003 D-4): page_token = base64url of {"k":<last key>,"f":<first 16 hex of sha256 of the
 * normalised filters>}. A token whose f differs from the current filters is rejected (400 VALIDATION_ERROR).
 */
import { createHash } from "node:crypto";

export class PageTokenError extends Error {}

/** Normalised filters: defined values only, keys sorted, paging parameters excluded. */
export function filterHash(filters: Record<string, unknown>): string {
  const norm: Record<string, unknown> = {};
  for (const k of Object.keys(filters).sort()) {
    if (k === "page_token" || k === "page_size") continue;
    const v = filters[k];
    if (v !== undefined && v !== null && v !== "") norm[k] = v;
  }
  return createHash("sha256").update(JSON.stringify(norm)).digest("hex").slice(0, 16);
}

export function encodeToken(key: unknown, filters: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ k: key, f: filterHash(filters) }), "utf8").toString("base64url");
}

export function decodeToken<K>(token: string, filters: Record<string, unknown>, validKey: (k: unknown) => k is K): K {
  let obj: { k?: unknown; f?: unknown };
  try {
    obj = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw new PageTokenError("page_token is malformed");
  }
  if (!obj || typeof obj !== "object" || !validKey(obj.k)) throw new PageTokenError("page_token is malformed");
  if (obj.f !== filterHash(filters)) throw new PageTokenError("page_token does not match filters");
  return obj.k;
}
