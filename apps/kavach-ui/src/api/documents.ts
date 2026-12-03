// SCR-003 data layer (LLD FR-005 §8; contract kavachGetDocumentExcerpt API-KAV-DOC-003). Only used for "Read full
// excerpt" when a citation's excerpt was cut; everything else in the trace drawer comes from the loaded QueryResponse.
// Excerpts are document text (possibly attacker-controlled): they are returned as plain strings for text rendering and
// are never cached or persisted (security rule: no excerpt in browser storage).
import { API_BASE } from "../auth/session";

/** Contract DocumentExcerpt. */
export interface DocumentExcerpt {
  documentId: string;
  chunkId: string;
  title: string;
  page?: number | null;
  content: string;
  sourceUrl?: string | null;
}

export type ExcerptResult =
  | { ok: true; excerpt: DocumentExcerpt }
  | { ok: false; kind: "not_found" | "error" | "network" | "session_ended"; status?: number };

/** GET /api/v1/documents/{documentId}/excerpts/{chunkId}. */
export async function fetchExcerpt(documentId: string, chunkId: string): Promise<ExcerptResult> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/v1/documents/${encodeURIComponent(documentId)}/excerpts/${encodeURIComponent(chunkId)}`, {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
  } catch {
    return { ok: false, kind: "network" };
  }
  if (res.status === 401) return { ok: false, kind: "session_ended", status: 401 };
  if (res.status === 404 || res.status === 403) return { ok: false, kind: "not_found", status: res.status };
  if (!res.ok) return { ok: false, kind: "error", status: res.status };
  try {
    const body = (await res.json()) as DocumentExcerpt;
    if (typeof body?.content !== "string") return { ok: false, kind: "error", status: res.status };
    return { ok: true, excerpt: body };
  } catch {
    return { ok: false, kind: "error", status: res.status };
  }
}
