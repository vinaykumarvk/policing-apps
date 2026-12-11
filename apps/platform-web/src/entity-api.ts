// Entity Registry and read-side clients for the platform-web shell (ADR-006 Phase 5, D-P5-5).
// Calls go to the edge prefixes /api/entity-registry/ and /api/read-models/ (rewritten to /api/ upstream). The access
// token is the HttpOnly cookie pp_at_<audience> the platform sets on the per-audience exchange
// (POST /api/v1/platform/auth/token {audience}); a 401 re-runs the exchange once and retries. Errors are thrown as
// EntityApiError(<API error code>, status); a network failure is NETWORK_ERROR with status 0.
import { requestAudienceToken, type PlatformApiClientOptions } from "./platform-api";

export const ENTITY_REGISTRY_AUDIENCE = "entity-registry";
export const READ_MODELS_AUDIENCE = "read-models";
export type WorkspaceAudience = typeof ENTITY_REGISTRY_AUDIENCE | typeof READ_MODELS_AUDIENCE;
export const WORKSPACE_AUDIENCES: readonly WorkspaceAudience[] = [ENTITY_REGISTRY_AUDIENCE, READ_MODELS_AUDIENCE];

/** Reason bounds of every review decision (D-P5-3: 3..500 characters after trimming). */
export const REASON_MIN = 3;
export const REASON_MAX = 500;

export function isValidReason(reason: string): boolean {
  const n = reason.trim().length;
  return n >= REASON_MIN && n <= REASON_MAX;
}

export class EntityApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.name = "EntityApiError";
    this.code = code;
    this.status = status;
  }
}

// ---------------------------------------------------------------- contract types (D-P5-3, D-P5-4)

export interface RecordRef {
  service: string;
  record_id: string;
}

export interface Candidate {
  candidate_id: string;
  status: string;
  score: number;
  basis: string[];
  entity_a: string;
  entity_b: string;
  records_a: RecordRef[];
  records_b: RecordRef[];
}

export type CandidateStatus = "open" | "accepted" | "rejected";
export type CandidateBasis = "strong" | "weak" | "all";

export interface EntityMerge {
  merge_id: string;
  survivor_entity_id: string;
  merged_entity_id: string;
  decided_at: string;
  reverted_at: string | null;
}

export interface EntityDetail {
  entity_id: string;
  entity_type: string;
  version: number;
  merged_into: string | null;
  records: Array<RecordRef & { status: string }>;
  merges?: EntityMerge[];
}

export interface AcceptResult {
  merge_id: string;
  survivor_entity_id: string;
  merged_entity_id: string;
  entity_version: number;
}

export interface Case360 {
  case360_version: string;
  case: {
    case_id: string;
    fir_id: number;
    fir_reg_num: string | null;
    ps_cd: string;
    last_change_type: string;
    record_version: number;
    updated_at: string;
  };
  findings: Array<{
    finding_id: string;
    finding_type: string;
    severity: string;
    state: string;
    case_number: string | null;
    dopams_case_ref: string | null;
  }>;
  persons: Array<{
    source_ref: RecordRef;
    status: string;
    entity_id: string | null;
    open_candidates: number;
    other_records: RecordRef[];
  }>;
  degraded: string[];
}

export type SearchKind = "fir" | "finding" | "entity";
export const SEARCH_KINDS: readonly SearchKind[] = ["fir", "finding", "entity"];
export const SEARCH_QUERY_MAX = 100;

export interface SearchResult {
  kind: SearchKind;
  id: string;
  title: string;
  case_id?: string;
  entity_id?: string;
  score: number;
}

// ---------------------------------------------------------------- transport

type TokenRequester = (audience: string, options?: PlatformApiClientOptions) => Promise<{ expiresAt: string }>;

export interface EntityClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** The per-audience exchange (default: platform-api requestAudienceToken). */
  requestToken?: TokenRequester;
}

/** Exchange timestamps per audience: a fresh exchange is skipped while the last one is younger than this. */
const TOKEN_REUSE_MS = 4 * 60 * 1000;
const lastExchange = new Map<string, number>();

/** Forget cached exchanges (sign-out, tests). */
export function resetAudienceTokens(): void {
  lastExchange.clear();
}

function baseUrlOf(options: EntityClientOptions): string {
  const raw = options.baseUrl ?? (import.meta.env?.VITE_PLATFORM_API_BASE_URL as string | undefined) ?? "";
  return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

async function exchange(audience: WorkspaceAudience, options: EntityClientOptions): Promise<void> {
  const request = options.requestToken ?? requestAudienceToken;
  try {
    await request(audience, { baseUrl: options.baseUrl, fetchImpl: options.fetchImpl });
  } catch (error) {
    const code = error instanceof Error ? error.message : "NETWORK_ERROR";
    throw new EntityApiError(code, code === "NETWORK_ERROR" ? 0 : 403);
  }
  lastExchange.set(audience, Date.now());
}

async function audienceJson<T>(
  audience: WorkspaceAudience,
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown },
  options: EntityClientOptions,
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const url = `${baseUrlOf(options)}${path}`;
  const last = lastExchange.get(audience);
  if (last === undefined || Date.now() - last > TOKEN_REUSE_MS) {
    await exchange(audience, options);
  }
  const send = async (): Promise<Response> => {
    try {
      return await fetchImpl(url, {
        method: init.method ?? "GET",
        credentials: "include",
        headers: {
          accept: "application/json",
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch {
      throw new EntityApiError("NETWORK_ERROR", 0);
    }
  };
  let response = await send();
  if (response.status === 401) {
    // The 5-minute cookie expired (or was never set): one fresh exchange, one retry.
    await exchange(audience, options);
    response = await send();
  }
  const body = (await response.json().catch(() => null)) as (T & { error?: { code?: unknown } }) | null;
  if (!response.ok || body === null) {
    const code = body?.error?.code;
    throw new EntityApiError(typeof code === "string" ? code : `HTTP_${response.status}`, response.status);
  }
  return body;
}

/**
 * Whether the signed-in user holds a role on the audience: the exchange answers 403 AUDIENCE_NOT_ENTITLED otherwise
 * (navigation hides the views). Any other refusal or a network failure also counts as no access.
 */
export async function hasAudienceAccess(audience: WorkspaceAudience, options: EntityClientOptions = {}): Promise<boolean> {
  try {
    await exchange(audience, options);
    return true;
  } catch {
    return false;
  }
}

export type WorkspaceAccess = Record<WorkspaceAudience, boolean>;

export async function resolveWorkspaceAccess(options: EntityClientOptions = {}): Promise<WorkspaceAccess> {
  const [registry, readModels] = await Promise.all(WORKSPACE_AUDIENCES.map((a) => hasAudienceAccess(a, options)));
  return { [ENTITY_REGISTRY_AUDIENCE]: registry, [READ_MODELS_AUDIENCE]: readModels } as WorkspaceAccess;
}

const seg = encodeURIComponent;

// ---------------------------------------------------------------- Entity Registry (D-P5-3)

export function listCandidates(
  params: { status?: CandidateStatus; basis?: CandidateBasis; limit?: number } = {},
  options: EntityClientOptions = {},
): Promise<{ candidates: Candidate[] }> {
  const q = new URLSearchParams();
  q.set("status", params.status ?? "open");
  q.set("basis", params.basis ?? "strong");
  if (params.limit !== undefined) q.set("limit", String(params.limit));
  return audienceJson(ENTITY_REGISTRY_AUDIENCE, `/api/entity-registry/v1/candidates?${q.toString()}`, {}, options);
}

export function acceptCandidate(candidateId: string, reason: string, options: EntityClientOptions = {}): Promise<AcceptResult> {
  return audienceJson(ENTITY_REGISTRY_AUDIENCE, `/api/entity-registry/v1/candidates/${seg(candidateId)}/accept`, { method: "POST", body: { reason: reason.trim() } }, options);
}

export function rejectCandidate(
  candidateId: string,
  reason: string,
  options: EntityClientOptions = {},
): Promise<{ candidate_id: string; status: "rejected" }> {
  return audienceJson(ENTITY_REGISTRY_AUDIENCE, `/api/entity-registry/v1/candidates/${seg(candidateId)}/reject`, { method: "POST", body: { reason: reason.trim() } }, options);
}

export function revertMerge(
  mergeId: string,
  reason: string,
  options: EntityClientOptions = {},
): Promise<{ merge_id: string; entity_ids: string[] }> {
  return audienceJson(ENTITY_REGISTRY_AUDIENCE, `/api/entity-registry/v1/merges/${seg(mergeId)}/revert`, { method: "POST", body: { reason: reason.trim() } }, options);
}

export function getEntity(entityId: string, options: EntityClientOptions = {}): Promise<EntityDetail> {
  return audienceJson(ENTITY_REGISTRY_AUDIENCE, `/api/entity-registry/v1/entities/${seg(entityId)}`, {}, options);
}

// ---------------------------------------------------------------- read side (D-P5-4)

export function getCase360(caseId: string, options: EntityClientOptions = {}): Promise<Case360> {
  return audienceJson(READ_MODELS_AUDIENCE, `/api/read-models/v1/case360/${seg(caseId)}`, {}, options);
}

export function searchRecords(
  params: { q: string; kind?: SearchKind; limit?: number },
  options: EntityClientOptions = {},
): Promise<{ results: SearchResult[] }> {
  const q = new URLSearchParams({ q: params.q.trim() });
  if (params.kind) q.set("kind", params.kind);
  if (params.limit !== undefined) q.set("limit", String(params.limit));
  return audienceJson(READ_MODELS_AUDIENCE, `/api/read-models/v1/search?${q.toString()}`, {}, options);
}

// ---------------------------------------------------------------- deep links into the owning domain apps

/** "subject:123" → ["subject", "123"]; a record id without a kind prefix → ["", id]. */
function splitRecordId(recordId: string): [string, string] {
  const i = recordId.indexOf(":");
  return i < 0 ? ["", recordId] : [recordId.slice(0, i), recordId.slice(i + 1)];
}

/**
 * The page that owns a source record, or null when its service has no UI on the platform (case-fir persons).
 * Domain mounts follow the edge table (D-P2-1): /dopams/, /forensic/, /social/; hash routes follow each app.
 */
export function recordDeepLink(ref: RecordRef): string | null {
  const [kind, id] = splitRecordId(ref.record_id);
  if (!id) return null;
  switch (ref.service) {
    case "dopams":
      if (kind === "subject") return `/dopams/#/subjects/${seg(id)}`;
      if (kind === "case") return `/dopams/#/cases/${seg(id)}`;
      return "/dopams/";
    case "forensic":
      if (kind === "finding") return `/forensic/#/findings/${seg(id)}`;
      return "/forensic/";
    case "social-media":
      return "/social/";
    case "case-fir":
      return kind === "fir" ? caseHash(`fir:${id}`) : null;
    default:
      return null;
  }
}

export function caseHash(caseId: string): string {
  return `#cases/${seg(caseId)}`;
}

export function entityHash(entityId: string): string {
  return `#entities/${seg(entityId)}`;
}

export function forensicFindingLink(findingId: string): string {
  return `/forensic/#/findings/${seg(findingId)}`;
}

export function dopamsCaseLink(caseRef: string): string {
  return `/dopams/#/cases/${seg(caseRef)}`;
}

/** Where a search hit opens: a case in Case360, an entity's detail, or the finding in forensic. */
export function searchResultLink(result: SearchResult): string {
  if (result.kind === "entity") return entityHash(result.entity_id ?? result.id);
  if (result.case_id) return caseHash(result.case_id);
  if (result.kind === "finding") return forensicFindingLink(result.id);
  return caseHash(result.id);
}
