// Composite queue cursor (LLD FR-012 §5.3; Gate C F-016; API-KAV-SIGN-001 cursor ≤ 2000).
//   encode({ v: 1, s: { kavach?, dopams?, forensic?, social-media? } }) = base64url(JSON); per source the owning app's own
//   cursor string, or "!end" (source exhausted); an absent key = start of that source.
import { signoffError, type AiOutput } from "@puda/ai-signoff";

export type SourceApp = "kavach" | "dopams" | "forensic" | "social-media";
export const SOURCE_APPS: readonly SourceApp[] = ["kavach", "dopams", "forensic", "social-media"];
export const END = "!end";
export const MAX_CURSOR_LENGTH = 2000;

export interface QueueState {
  v: 1;
  s: Partial<Record<SourceApp, string>>;
}

export function encodeQueueCursor(state: QueueState): string {
  return Buffer.from(JSON.stringify({ v: 1, s: state.s }), "utf8").toString("base64url");
}

export function decodeQueueCursor(cursor: string | undefined): QueueState {
  if (cursor === undefined) return { v: 1, s: {} };
  const bad = () => signoffError("VALIDATION_ERROR", "cursor is invalid");
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw bad();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad();
  const o = v as Record<string, unknown>;
  if (o.v !== 1 || Object.keys(o).some((k) => k !== "v" && k !== "s")) throw bad();
  const s = o.s ?? {};
  if (!s || typeof s !== "object" || Array.isArray(s)) throw bad();
  const out: Partial<Record<SourceApp, string>> = {};
  for (const [k, val] of Object.entries(s as Record<string, unknown>)) {
    if (!SOURCE_APPS.includes(k as SourceApp) || typeof val !== "string" || val.length === 0 || val.length > 400) throw bad();
    out[k as SourceApp] = val;
  }
  return { v: 1, s: out };
}

/** D-9 per-source cursor positioned after `item` (the owning app's own cursor format). */
export function sourceCursorAfter(item: Pick<AiOutput, "createdAt" | "outputId">): string {
  return Buffer.from(JSON.stringify({ c: item.createdAt, i: item.outputId }), "utf8").toString("base64url");
}

/** D-10 merge order: createdAt ASC, app order kavach < dopams < forensic < social-media, outputId ASC. */
export function compareQueueItems(a: AiOutput, b: AiOutput): number {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (a.createdAt !== b.createdAt) {
    // ISO strings with µs of equal shape compare lexically; fall back to the parsed time for mixed precision
    if (a.createdAt.length === b.createdAt.length) return a.createdAt < b.createdAt ? -1 : 1;
    if (ta !== tb) return ta - tb;
  }
  const ai = SOURCE_APPS.indexOf(a.app as SourceApp);
  const bi = SOURCE_APPS.indexOf(b.app as SourceApp);
  if (ai !== bi) return ai - bi;
  return a.outputId < b.outputId ? -1 : a.outputId > b.outputId ? 1 : 0;
}
