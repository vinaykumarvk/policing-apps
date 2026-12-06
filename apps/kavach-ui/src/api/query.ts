// SCR-002 data layer (LLD FR-004 §12.2; contracts kavachAskQuestion / kavachQueryHistory / kavachGetQuery). Same-origin
// cookie session (credentials same-origin, never a token in JS). Non-2xx answers become a typed `error` on the result,
// a fetch rejection becomes { code: "NETWORK" } (worded differently from server errors, CLAUDE.md §15). History and
// answered queries are cached (readCached / writeCached) so they stay readable offline. Security review F4: the cache
// is sessionStorage (this tab only, gone when it closes), keyed by the signed-in user, entries expire after 12 h, and it
// is cleared on sign-out / session end — a shared field device never shows one officer's answers to the next.
import { API_BASE } from "../auth/session";

export type Route = "AUTO" | "SQL" | "DOCS" | "BOTH";

export interface TraceStep { step: string; startedAt: string; durationMs: number; detail?: Record<string, unknown> }

/** Contract Citation (FR-005): the answer's "[n]" marker resolves to this chunk of a public document. */
export interface Citation { n: number; documentId: string; chunkId: string; title: string; page?: number | null; excerpt: string; docType?: string }

export interface QueryResponse {
  queryId: string;
  route: "SQL" | "DOCS" | "BOTH";
  routeReason: string | null;
  /** EXPLAINING (AM-NFR1-ROWSFIRST, proposed): provisional — SQL + rows only, answer / rationale null; never the answer */
  outcome: "ANSWERED" | "EXPLAINING" | "QUERY_REJECTED" | "LLM_UNAVAILABLE" | "ERROR";
  answer: string | null;
  sql: string | null;
  rows: Array<Record<string, unknown>>;
  rowCount: number | null;
  truncated: boolean;
  rationale: string | null;
  citations: Citation[];
  trace: TraceStep[];
  promptVersion: string;
  model: string;
  latencyMs: number;
  language: "en" | "te";
  dataLabel?: "synthetic";
  notices?: string[];
  /** ms from the question to the rows (present when the rows were sent first) */
  rowsReadyMs?: number;
  /** provisional only: where the final outcome is collected */
  resultPath?: string;
}

/** A provisional rows-first body (HTTP 202): rows are pending an explanation and must not be presented as the answer. */
export const isProvisional = (b: QueryResponse): boolean => b.outcome === "EXPLAINING";

export interface QueryError { code: string; reason?: string; requestId?: string; retryAfterS?: number; status?: number; queryId?: string }

export type AskResult = { ok: true; body: QueryResponse } | { ok: false; error: QueryError };

export interface HistoryItem { queryId: string; question: string; route: string; outcome: string; latencyMs?: number; createdAt: string }

// ───────────── cache ─────────────
interface Cached<T> { savedAt: string; value: T }
const PREFIX = "kavach.query.";
const MAX_AGE_MS = 12 * 60 * 60 * 1000;
let owner = "";

/** The signed-in user whose cache entries are read and written (set by the console from the session). */
export function setCacheOwner(userId: string): void {
  owner = userId;
}

const keyOf = (key: string) => `${PREFIX}${encodeURIComponent(owner)}.${key}`;

export function readCached<T>(key: string): Cached<T> | null {
  if (!owner) return null;
  try {
    const raw = window.sessionStorage.getItem(keyOf(key));
    if (!raw) return null;
    const c = JSON.parse(raw) as Cached<T>;
    if (!(Date.now() - Date.parse(c.savedAt) < MAX_AGE_MS)) {
      window.sessionStorage.removeItem(keyOf(key));
      return null;
    }
    return c;
  } catch {
    return null;
  }
}

export function writeCached<T>(key: string, value: T): void {
  if (!owner) return;
  try {
    window.sessionStorage.setItem(keyOf(key), JSON.stringify({ savedAt: new Date().toISOString(), value }));
  } catch {
    // storage full or unavailable: the console still works online
  }
}

/** Removes every cached question / answer (sign-out, session end). */
export function clearQueryCache(): void {
  try {
    for (const store of [window.sessionStorage, window.localStorage]) {
      const keys: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && k.startsWith(PREFIX)) keys.push(k);
      }
      keys.forEach((k) => store.removeItem(k));
    }
  } catch {
    // storage unavailable: nothing cached
  }
}

async function json(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function errorOf(res: Response, body: Record<string, unknown>): QueryError {
  const retry = Number(res.headers.get("Retry-After"));
  return {
    code: typeof body.error === "string" ? body.error : "INTERNAL_ERROR",
    status: res.status,
    ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
    ...(typeof body.requestId === "string" ? { requestId: body.requestId } : {}),
    // QUERY_REJECTED / LLM_UNAVAILABLE carry the logged queryId (LLD FR-004 §10): the trace drawer reads its steps
    ...(body.details && typeof (body.details as Record<string, unknown>).queryId === "string" ? { queryId: (body.details as Record<string, string>).queryId } : {}),
    ...(Number.isFinite(retry) && retry > 0 ? { retryAfterS: retry } : {}),
  };
}

/** POST /api/v1/query. Answered responses are cached for offline reading. */
export async function askKavach(question: string, opts: { route: Route; language?: "en" | "te" }): Promise<AskResult> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/v1/query`, {
      method: "POST",
      credentials: "same-origin",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ question, route: opts.route, ...(opts.language ? { language: opts.language } : {}) }),
    });
  } catch {
    return { ok: false, error: { code: "NETWORK" } };
  }
  const body = await json(res);
  if (!res.ok) return { ok: false, error: errorOf(res, body) };
  const answer = body as unknown as QueryResponse;
  // a provisional body (202 EXPLAINING) is never cached: offline it would read as an answer
  if (!isProvisional(answer)) writeCached(`answer.${answer.queryId}`, answer);
  return { ok: true, body: answer };
}

const RESULT_ROUNDS = 8; // 8 × 20 s long-polls; the pipeline itself ends well inside that
const RESULT_NETWORK_RETRIES = 2;

/**
 * AM-NFR1-ROWSFIRST (proposed): the final outcome of a question answered rows-first — long-polls
 * GET /api/v1/query/{id}/result (202 = still explaining). 404 (another replica / restart / expired) falls back to
 * GET /api/v1/query/{id}: a logged ANSWERED record is shown; anything else becomes the matching error, so rows are never
 * left standing as an answer. A failed explanation (503 LLM_UNAVAILABLE) is returned as the error it is.
 */
export async function awaitQueryResult(queryId: string): Promise<AskResult> {
  let networkFailures = 0;
  for (let round = 0; round < RESULT_ROUNDS; round++) {
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/v1/query/${encodeURIComponent(queryId)}/result?waitMs=20000`, { credentials: "same-origin", headers: { accept: "application/json" } });
    } catch {
      if (++networkFailures > RESULT_NETWORK_RETRIES) return { ok: false, error: { code: "NETWORK", queryId } };
      continue;
    }
    const body = await json(res);
    if (res.status === 202) continue;
    if (res.status === 404) {
      const logged = await fetchQuery(queryId);
      if (logged.ok && logged.body.outcome === "ANSWERED") return logged;
      if (logged.ok) return { ok: false, error: { code: logged.body.outcome === "LLM_UNAVAILABLE" ? "LLM_UNAVAILABLE" : "INTERNAL_ERROR", queryId } };
      return logged;
    }
    if (!res.ok) return { ok: false, error: { ...errorOf(res, body), queryId } };
    const answer = body as unknown as QueryResponse;
    writeCached(`answer.${answer.queryId}`, answer);
    return { ok: true, body: answer };
  }
  return { ok: false, error: { code: "LLM_UNAVAILABLE", queryId } };
}

/** GET /api/v1/query/history (cached; offline → the cached copy with its timestamp). */
export async function fetchHistory(limit = 50): Promise<{ items: HistoryItem[]; savedAt: string | null; offline: boolean } | { error: QueryError }> {
  try {
    const res = await fetch(`${API_BASE}/v1/query/history?limit=${limit}`, { credentials: "same-origin", headers: { accept: "application/json" } });
    const body = await json(res);
    if (!res.ok) return { error: errorOf(res, body) };
    const items = (body.items as HistoryItem[]) ?? [];
    writeCached("history", items);
    return { items, savedAt: null, offline: false };
  } catch {
    const cached = readCached<HistoryItem[]>("history");
    if (cached) return { items: cached.value, savedAt: cached.savedAt, offline: true };
    return { error: { code: "NETWORK" } };
  }
}

/** GET /api/v1/query/{id}; offline → a previously cached answer. */
export async function fetchQuery(queryId: string): Promise<AskResult> {
  try {
    const res = await fetch(`${API_BASE}/v1/query/${encodeURIComponent(queryId)}`, { credentials: "same-origin", headers: { accept: "application/json" } });
    const body = await json(res);
    if (!res.ok) return { ok: false, error: errorOf(res, body) };
    const answer = body as unknown as QueryResponse;
    writeCached(`answer.${answer.queryId}`, answer);
    return { ok: true, body: answer };
  } catch {
    const cached = readCached<QueryResponse>(`answer.${queryId}`);
    return cached ? { ok: true, body: cached.value } : { ok: false, error: { code: "NETWORK" } };
  }
}
