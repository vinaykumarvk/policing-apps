// CCTNS connector (LLD FR-009 §4.2; INT-CCTNS-CONNECTOR; api.openapi cctnsIssueToken, cctnsListChanges, cctnsGetFir).
// One HTTP client for both modes (AC-009-1, D-9.7): the mode only labels the events; base URL and credentials come from
// the same configuration. OAuth2 client credentials with a cached, single-flight token; one refresh on 401 (T-CC-10).
// Raw response bodies, tokens and the client secret are never logged or put into error messages (only status + code).
import type { ConnectorItem, ConnectorMode, ConnectorResult, ExternalConnector } from "./types";

export const CCTNS_SCOPES = "cctns.changes.read cctns.fir.read";
/** D-P5-2: unmasked person identifiers in GET /firs/:id (only clients registered with it may request it). */
export const CCTNS_PERSON_IDENTIFIERS_SCOPE = "cctns.person.identifiers.read";
export const CCTNS_PAGE_LIMIT = 500;
export const CCTNS_REQUEST_TIMEOUT_MS = 10_000;
/** Refresh the token this many seconds before it expires (INT-CCTNS-CONNECTOR auth). */
export const TOKEN_REFRESH_MARGIN_S = 30;

export interface CctnsChange {
  change_seq: number;
  fir_id: number;
  ps_cd: string;
  fir_reg_num: string | null;
  record_version: number;
  change_type: "INSERT" | "UPDATE";
  changed_at: string;
}

export interface CctnsChangesPage {
  items: CctnsChange[];
  next_after: number;
  has_more: boolean;
  watermark?: number;
}

export interface CctnsFirRecord {
  fir_id: number;
  fir_reg_num: string;
  ps_cd: string;
  fir_reg_dt: string;
  info_receipt_dt?: string | null;
  occ_from_dt: string | null;
  occ_to_dt?: string | null;
  occ_lat: number | null;
  occ_long: number | null;
  occ_geo_prec_cd: "O" | "S" | "N" | string | null;
  fir_status_cd?: string;
  record_version: number;
  updated_dt?: string;
  [k: string]: unknown;
}

export interface CctnsStation {
  ps_cd: string;
  dist_cd?: string;
  ps_lat: number | null;
  ps_long: number | null;
  [k: string]: unknown;
}

export interface CctnsPerson {
  person_id: number;
  gender_cd: string | null;
  age_yrs: number | null;
  role_cd: string;
  [k: string]: unknown;
}

export interface CctnsFirDetail {
  fir: CctnsFirRecord;
  station: CctnsStation;
  crime_details: { crime_head_cd: string; weapon_used?: string | null; [k: string]: unknown } | null;
  persons?: CctnsPerson[];
  [k: string]: unknown;
}

export interface CctnsConnectorConfig {
  /** CCTNS_SIM_BASE_URL, includes /cctns/v1, no trailing slash */
  baseUrl: string;
  /** CCTNS_SIM_CLIENT_ID */
  clientId: string;
  /** CCTNS_SIM_CLIENT_SECRET (>= 32 chars; startup check in the worker) */
  clientSecret: string;
  /** resolveConnectorMode("cctns") */
  mode: ConnectorMode;
  /** default 500 (INT-CCTNS-CONNECTOR paging) */
  pageLimit?: number;
  /** default 10000 */
  requestTimeoutMs?: number;
  /** OAuth scopes requested with the token (space separated). Default CCTNS_SCOPES. */
  scopes?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Codes the connector may surface (error-taxonomy); any other `body.error` maps to INTERNAL_ERROR. */
const KNOWN_CODES = new Set([
  "CCTNS_TOKEN_INVALID",
  "CCTNS_AUTH_REQUIRED",
  "CCTNS_SCOPE_INSUFFICIENT",
  "CCTNS_NOT_FOUND",
  "CCTNS_CURSOR_INVALID",
  "VALIDATION_ERROR",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
  "CCTNS_UNAVAILABLE",
]);
const OAUTH_CODES = new Set(["invalid_request", "invalid_client", "unsupported_grant_type", "invalid_scope"]);

export class CctnsHttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public retryAfterS?: number,
  ) {
    super(message);
    this.name = "CctnsHttpError";
  }
  /** Consumer view: 404 is permanent, everything else may succeed later. */
  get retryable(): boolean {
    return this.status !== 404;
  }
}

function retryAfterOf(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw || !/^\d{1,6}$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

async function errorCodeOf(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body?.error === "string" ? body.error : undefined;
  } catch {
    return undefined;
  }
}

export class CctnsConnector implements ExternalConnector {
  readonly name = "cctns";
  readonly mode: ConnectorMode;
  private readonly baseUrl: string;
  private readonly pageLimit: number;
  private readonly timeoutMs: number;
  private readonly scopes: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private token: { value: string; expiresAtMs: number } | null = null;
  private inflight: Promise<string> | null = null;

  constructor(private readonly cfg: CctnsConnectorConfig) {
    this.mode = cfg.mode;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.pageLimit = cfg.pageLimit ?? CCTNS_PAGE_LIMIT;
    this.timeoutMs = cfg.requestTimeoutMs ?? CCTNS_REQUEST_TIMEOUT_MS;
    this.scopes = cfg.scopes?.trim() ? cfg.scopes.trim() : CCTNS_SCOPES;
    this.fetchImpl = cfg.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    this.now = cfg.now ?? Date.now;
  }

  isEnabled(): boolean {
    return true;
  }

  invalidateToken(): void {
    this.token = null;
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      const name = (e as Error)?.name;
      const timeout = name === "TimeoutError" || name === "AbortError";
      throw new CctnsHttpError(0, "CCTNS_UNAVAILABLE", timeout ? "timeout" : "network");
    }
  }

  private async issueToken(): Promise<string> {
    const basic = Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString("base64");
    const res = await this.send(`${this.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${basic}`, Accept: "application/json" },
      body: `grant_type=client_credentials&scope=${encodeURIComponent(this.scopes)}`,
    });
    if (res.status === 200) {
      const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
      if (typeof body.access_token !== "string" || typeof body.expires_in !== "number") {
        throw new CctnsHttpError(500, "INTERNAL_ERROR", "token response malformed");
      }
      this.token = { value: body.access_token, expiresAtMs: this.now() + (body.expires_in - TOKEN_REFRESH_MARGIN_S) * 1000 };
      return body.access_token;
    }
    const code = await errorCodeOf(res);
    if ((res.status === 400 || res.status === 401) && code && OAUTH_CODES.has(code)) {
      throw new CctnsHttpError(res.status, code, `token request refused: ${code}`);
    }
    if (res.status === 429) throw new CctnsHttpError(429, "RATE_LIMITED", "token request rate limited", retryAfterOf(res));
    if (res.status === 503) throw new CctnsHttpError(503, "CCTNS_UNAVAILABLE", "token endpoint unavailable", retryAfterOf(res));
    throw new CctnsHttpError(res.status, code && KNOWN_CODES.has(code) ? code : "INTERNAL_ERROR", `token request failed: HTTP ${res.status}`);
  }

  /** Cached token; concurrent callers share one in-flight request (single-flight). */
  async getToken(): Promise<string> {
    if (this.token && this.now() < this.token.expiresAtMs) return this.token.value;
    if (!this.inflight) {
      this.inflight = this.issueToken().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async request<T>(pathAndQuery: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken();
      const res = await this.send(`${this.baseUrl}${pathAndQuery}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      if (res.status === 200) return (await res.json()) as T;
      const raw = await errorCodeOf(res);
      const code = raw && KNOWN_CODES.has(raw) ? raw : "INTERNAL_ERROR";
      if (res.status === 401 && attempt === 0) {
        // T-CC-10: the token was rejected (expired / key rotated) — drop it, re-issue once, repeat the request
        this.invalidateToken();
        continue;
      }
      throw new CctnsHttpError(res.status, code, `CCTNS ${pathAndQuery.split("?")[0].replace(/\/\d+$/, "/{id}")} failed: HTTP ${res.status} ${code}`, retryAfterOf(res));
    }
  }

  /** cctnsListChanges: one page of the changed-since feed after `after` (exclusive). */
  async listChanges(after: bigint, limit: number = this.pageLimit): Promise<CctnsChangesPage> {
    if (after < 0n) throw new CctnsHttpError(400, "CCTNS_CURSOR_INVALID", "after must be >= 0");
    return this.request<CctnsChangesPage>(`/changes?after=${after.toString()}&limit=${limit}`);
  }

  /** cctnsGetFir: the current version of one FIR with its station, crime details and persons. */
  async getFir(firId: number): Promise<CctnsFirDetail> {
    return this.request<CctnsFirDetail>(`/firs/${encodeURIComponent(String(firId))}`);
  }

  /** ExternalConnector.fetch: one page; items carry the change rows, nextCursor = next_after (decimal string). */
  async fetch(cursor?: string): Promise<ConnectorResult> {
    const after = cursor && /^\d+$/.test(cursor) ? BigInt(cursor) : 0n;
    const page = await this.listChanges(after);
    const fetchedAt = new Date(this.now());
    const items: ConnectorItem[] = page.items.map((c) => ({
      externalId: String(c.change_seq),
      source: "cctns-changes",
      contentType: "application/json",
      rawData: c as unknown as Record<string, unknown>,
      fetchedAt,
    }));
    return { items, nextCursor: String(page.next_after), hasMore: page.has_more };
  }

  /** Token obtainable within 5 s. */
  async healthCheck(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.getToken().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 5000);
        }),
      ]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
