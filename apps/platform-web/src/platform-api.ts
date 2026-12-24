import { RETURN_TO_FALLBACK, classifyReturnTo } from "./return-to";

export type PlatformAppState = "planned" | "pilot" | "available" | "blocked";

export interface PlatformClaimGate {
  domain: string;
  status: "passed" | "pending" | "failed";
  server_side_enforced: boolean;
  evidence_ref: string;
  checked_at: string;
  reason_code: string;
}

export interface PlatformEntitlementView {
  allowed: boolean;
  reason: string;
  policy_version: string;
}

export interface PlatformAppView {
  id: string;
  module: string;
  domain: string;
  label: string;
  state: PlatformAppState;
  description: string;
  status_reason_code: string;
  platform_claim_gate: PlatformClaimGate;
  entitlement: PlatformEntitlementView;
  launch_url?: string;
  /** ADR-006 D-P6-2: the same-origin edge mount (/iqw/, /knowledge/) an external app launches to when configured. */
  launch_mount?: string;
  launch_block_reason?: string;
}

export interface PlatformAppsResponse {
  registry_version: string;
  apps: PlatformAppView[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
    next_offset: number | null;
  };
}

export interface PlatformMeResponse {
  schema_version: string;
  claim_version: number;
  source_version: string;
  subject: {
    user_id: string;
    persona: string;
    display_name: string;
    tenant_id: string;
    org_id: string;
  };
  modules: string[];
  domain_permissions: Array<{
    domain: string;
    permissions: string[];
  }>;
  mfa_verified: boolean;
  expires_at: string;
}

export interface PlatformShellData {
  me: PlatformMeResponse;
  registry: PlatformAppsResponse;
}

export interface PlatformApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export async function fetchPlatformShellData(options: PlatformApiClientOptions = {}): Promise<PlatformShellData> {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? platformApiBaseUrl());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const headers = { accept: "application/json" };
  const [me, registry] = await Promise.all([
    getJson<PlatformMeResponse>(fetchImpl, `${baseUrl}/api/v1/platform/me`, headers),
    getJson<PlatformAppsResponse>(fetchImpl, `${baseUrl}/api/v1/platform/apps?limit=100`, headers),
  ]);

  return { me, registry };
}

export interface PlatformSessionUser {
  username: string;
  display_name: string;
  persona: string;
}

export interface PlatformSessionResponse {
  authenticated: boolean;
  user?: PlatformSessionUser;
}

export async function fetchPlatformSession(
  options: PlatformApiClientOptions = {},
): Promise<PlatformSessionResponse> {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? platformApiBaseUrl());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  return getJson<PlatformSessionResponse>(fetchImpl, `${baseUrl}/api/v1/platform/auth/session`, {
    accept: "application/json",
  });
}

export async function platformLogin(
  credentials: { username: string; password: string; totp: string },
  options: PlatformApiClientOptions = {},
): Promise<PlatformSessionUser> {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? platformApiBaseUrl());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const response = await fetchImpl(`${baseUrl}/api/v1/platform/auth/login`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(credentials),
  });
  const body = (await response.json()) as {
    user?: PlatformSessionUser;
    error?: { code?: string };
  };
  if (!response.ok || !body.user) {
    throw new Error(body.error?.code ?? `PLATFORM_LOGIN_${response.status}`);
  }
  return body.user;
}

/**
 * POST /api/v1/platform/auth/reverify (FR-015 WP-5, API-PLAT-017): fresh TOTP for a step-up action.
 * Throws Error(<platform error code>) on a refusal and Error("NETWORK_ERROR") when the platform is unreachable.
 */
export async function platformReverify(
  body: { totp: string; action?: "report_publish" },
  options: PlatformApiClientOptions = {},
): Promise<{ mfaAt: string }> {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? platformApiBaseUrl());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/api/v1/platform/auth/reverify`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("NETWORK_ERROR");
  }
  const parsed = (await response.json().catch(() => ({}))) as { ok?: boolean; mfa_at?: string; error?: { code?: string } };
  if (!response.ok || parsed.ok !== true) {
    throw new Error(parsed.error?.code ?? `PLATFORM_REVERIFY_${response.status}`);
  }
  return { mfaAt: parsed.mfa_at ?? "" };
}

export async function platformLogout(options: PlatformApiClientOptions = {}): Promise<void> {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? platformApiBaseUrl());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  await fetchImpl(`${baseUrl}/api/v1/platform/auth/logout`, {
    method: "POST",
    credentials: "include",
  });
}

// ---------------------------------------------------------------- domain hand-off (ADR-006 Phase 1, D-P1-2 / D-P1-3)

/** Audiences whose apps accept only the platform access token (cookie pp_at_<audience>). */
export const DOMAIN_TOKEN_AUDIENCES = ["dopams", "forensic", "social-media", "kavach", "raise112"] as const;
export type DomainTokenAudience = (typeof DOMAIN_TOKEN_AUDIENCES)[number];

export function isDomainTokenAudience(value: unknown): value is DomainTokenAudience {
  return typeof value === "string" && (DOMAIN_TOKEN_AUDIENCES as readonly string[]).includes(value);
}

/**
 * ADR-006 D-P6-2 (closes D-P2-8): the external apps' same-origin mounts behind the platform-web edge. When platform-api
 * reports an app at its mount (launch_mount, set from PLATFORM_EDGE_MOUNTS), the launcher treats it like the mounted
 * domains: request the audience token, then open the app. Otherwise the app keeps its old external target.
 */
export const EXTERNAL_APP_MOUNTS = { iqw: "/iqw/", knowledge: "/knowledge/" } as const;
export type ExternalMountAudience = keyof typeof EXTERNAL_APP_MOUNTS;
/** Every audience whose app the launcher opens with a platform access token. */
export type LaunchTokenAudience = DomainTokenAudience | ExternalMountAudience;

/** The audience token the launcher requests before opening `app`, or null when the app is opened directly. */
export function launchTokenAudience(app: Pick<PlatformAppView, "id" | "launch_mount">): LaunchTokenAudience | null {
  if (isDomainTokenAudience(app.id)) return app.id;
  if (Object.prototype.hasOwnProperty.call(EXTERNAL_APP_MOUNTS, app.id)) {
    const id = app.id as ExternalMountAudience;
    return app.launch_mount === EXTERNAL_APP_MOUNTS[id] ? id : null;
  }
  return null;
}

/** `/domains/<slug>[?…]` → slug when it is a domain-token audience, else null. */
export function audienceOfLaunchPath(path: string | null | undefined): DomainTokenAudience | null {
  const match = typeof path === "string" ? /^\/domains\/([a-z0-9-]+)(?:[/?#]|$)/.exec(path) : null;
  return match && isDomainTokenAudience(match[1]) ? match[1] : null;
}

/**
 * POST /api/v1/platform/auth/token {audience}: platform-api sets the HttpOnly pp_at_<audience> cookie (the token is
 * never in the body). Throws Error(<platform error code>) on a refusal and Error("NETWORK_ERROR") when unreachable.
 */
export async function requestAudienceToken(
  audience: string,
  options: PlatformApiClientOptions = {},
): Promise<{ expiresAt: string }> {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? platformApiBaseUrl());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/api/v1/platform/auth/token`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ audience }),
    });
  } catch {
    throw new Error("NETWORK_ERROR");
  }
  const parsed = (await response.json().catch(() => ({}))) as { expires_at?: string; error?: { code?: string } };
  if (!response.ok) {
    throw new Error(parsed.error?.code ?? `PLATFORM_TOKEN_${response.status}`);
  }
  return { expiresAt: parsed.expires_at ?? "" };
}

/** A sign-in hand-off requested by a domain app: `/login?return_to=<url>&audience=<id>`. */
export interface ReturnToRequest {
  returnTo: string;
  audience: string | null;
}

/** Reads return_to (and audience) from a location search string; null when return_to is absent. */
export function readReturnToRequest(search: string): ReturnToRequest | null {
  const params = new URLSearchParams(search);
  const returnTo = params.get("return_to");
  if (!returnTo) return null;
  return { returnTo, audience: params.get("audience") };
}

/** An allow-listed hand-off: where to go back to and which audience token to request first. */
export interface ReturnToTarget {
  target: string;
  audience: DomainTokenAudience;
}

/**
 * return_to rule of ADR-006 D-P2-4 (return-to.ts): a same-origin path (e.g. /dopams/#/cases/42) is accepted here; an
 * absolute URL is honoured only when platform-api's allowlist (PLATFORM_APP_ORIGINS, kept for IQW and Knowledge)
 * accepts it: GET /api/v1/platform/auth/login-redirect?return_to=<url> → 200 {return_to} (refused → "/"). Anything
 * else (//evil, /\evil, javascript:, …) is refused without asking. A missing or unknown audience, a refusal, the "/"
 * fallback or an unreachable platform → null: the return_to is ignored and the shell ("/") shows.
 */
export async function resolveReturnTo(
  request: ReturnToRequest | null,
  options: PlatformApiClientOptions = {},
): Promise<ReturnToTarget | null> {
  if (!request || !isDomainTokenAudience(request.audience)) return null;
  const kind = classifyReturnTo(request.returnTo);
  if (kind === null) return null;
  if (kind === "path") {
    return request.returnTo === RETURN_TO_FALLBACK ? null : { target: request.returnTo, audience: request.audience };
  }
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? platformApiBaseUrl());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  try {
    const response = await fetchImpl(
      `${baseUrl}/api/v1/platform/auth/login-redirect?return_to=${encodeURIComponent(request.returnTo)}`,
      { credentials: "include", headers: { accept: "application/json" } },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { return_to?: unknown };
    const target = body.return_to;
    if (typeof target !== "string" || target === RETURN_TO_FALLBACK || classifyReturnTo(target) === null) return null;
    return { target, audience: request.audience };
  } catch {
    return null;
  }
}

export interface NavigateOptions extends PlatformApiClientOptions {
  navigate?: (url: string) => void;
}

function navigateWith(options: NavigateOptions): (url: string) => void {
  return options.navigate ?? ((url) => window.location.assign(url));
}

/** Requests the audience token, then goes to the app. A refused token request throws and does not navigate. */
export async function continueToApp(
  target: string,
  audience: LaunchTokenAudience,
  options: NavigateOptions = {},
): Promise<void> {
  await requestAudienceToken(audience, options);
  navigateWith(options)(target);
}

/**
 * After a TOTP re-verification (D-P1-5): mint a fresh access token for the app in `next` (`/domains/<slug>?stepup=…`) so
 * it carries stepup_at, then continue to `next`. The token request failing does not block the navigation.
 */
export async function continueAfterReverify(next: string, options: NavigateOptions = {}): Promise<void> {
  const audience = audienceOfLaunchPath(next);
  if (audience) {
    try {
      await requestAudienceToken(audience, options);
    } catch {
      // the launch still runs; the app asks for step-up again if the token lacks stepup_at
    }
  }
  navigateWith(options)(next);
}

export interface PlatformUserSummary {
  userId: string;
  username: string;
  displayName: string;
  persona: string;
  orgId: string;
  status: "active" | "disabled";
}

export interface RoleTemplateSummary {
  id: string;
  label: string;
}

/** FR-008 RLR-POSTING entry as returned by GET /admin/users/role-templates (API-PLAT-012). */
export interface PostingRoleSummary {
  id: string;
  role?: string;
  node_levels: string[] | "any";
  rank_level: number | null;
}

export interface CreatedUserSecrets {
  user: PlatformUserSummary;
  totp_secret: string;
  otpauth_uri: string;
}

/**
 * Normalised platform error (MAP-PLATFORM-ENVELOPE): `message` is the error code (existing callers read it),
 * `status` the HTTP status (0 = network failure), `extra` the remaining envelope members (e.g. `conflict`).
 */
export class PlatformRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly extra: Record<string, unknown>;
  readonly network: boolean;
  constructor(code: string, status: number, extra: Record<string, unknown> = {}) {
    super(code);
    this.name = "PlatformRequestError";
    this.code = code;
    this.status = status;
    this.extra = extra;
    this.network = status === 0;
  }
}

export const NETWORK_ERROR_CODE = "NETWORK_ERROR";

async function adminJson<T>(path: string, init?: RequestInit): Promise<T> {
  const baseUrl = normalizeBaseUrl(platformApiBaseUrl());
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      credentials: "include",
      headers: { accept: "application/json", ...(init?.body ? { "content-type": "application/json" } : {}) },
      ...init,
    });
  } catch {
    throw new PlatformRequestError(NETWORK_ERROR_CODE, 0);
  }
  type Envelope = T & { error?: { code?: unknown } & Record<string, unknown> };
  let body: Envelope | null = null;
  try {
    body = (await response.json()) as Envelope;
  } catch {
    body = null;
  }
  if (!response.ok || !body) {
    const { code, ...extra } = body?.error ?? {};
    throw new PlatformRequestError(
      typeof code === "string" ? code : `PLATFORM_ADMIN_${response.status}`,
      response.status,
      extra,
    );
  }
  return body;
}

// ── FR-008 hierarchy and postings (API-PLAT-001..006) ──

export type HierarchyLevel =
  | "STATE"
  | "RANGE"
  | "COMMISSIONERATE"
  | "ZONE"
  | "DISTRICT"
  | "SUB_DIVISION"
  | "CIRCLE"
  | "POLICE_STATION"
  | "STATEWIDE_UNIT";

export interface HierarchyNode {
  nodeId: string;
  code: string;
  level: HierarchyLevel;
  nameEn: string;
  nameTe: string;
  parentId?: string | null;
  path: string;
  cctnsPsCd?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  active: boolean;
}

export type PostingStatus = "SCHEDULED" | "ACTIVE" | "ENDED";

export interface Posting {
  postingId: string;
  userId: string;
  nodeId: string;
  nodePath: string;
  nodeNameEn?: string;
  nodeNameTe?: string;
  roleTemplate: string;
  isAdditionalCharge: boolean;
  effectiveFrom: string;
  effectiveTo?: string | null;
  status: PostingStatus;
  createdBy: string;
  createdAt: string;
}

export interface PostingCreateInput {
  nodeId: string;
  roleTemplate: string;
  isAdditionalCharge: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
}

/** The `conflict` extra of a POSTING_OVERLAP error (API A-6). */
export interface PostingConflict {
  postingId: string;
  nodeNameEn?: string;
  nodeNameTe?: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
}

export interface MyScope {
  userId: string;
  paths: string[];
  scope?: string;
  rankLevel?: number | null;
  primaryPosting?: Posting | null;
  postings: Posting[];
  resolvedAt?: string;
}

export function listHierarchyNodes(params: {
  q?: string;
  level?: HierarchyLevel;
  parentId?: string;
  under?: string;
  limit?: number;
}): Promise<{ nodes: HierarchyNode[] }> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  return adminJson(`/api/v1/platform/hierarchy/nodes?${query.toString()}`);
}

export function getHierarchyNode(nodeId: string): Promise<{ node: HierarchyNode; ancestors: HierarchyNode[] }> {
  return adminJson(`/api/v1/platform/hierarchy/nodes/${encodeURIComponent(nodeId)}`);
}

export function listPostings(userId: string): Promise<{ postings: Posting[] }> {
  return adminJson(`/api/v1/platform/admin/users/${encodeURIComponent(userId)}/postings`);
}

export function createPosting(userId: string, body: PostingCreateInput): Promise<{ posting: Posting }> {
  return adminJson(`/api/v1/platform/admin/users/${encodeURIComponent(userId)}/postings`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function endPosting(
  userId: string,
  postingId: string,
  body: { effectiveTo: string; reason?: string },
): Promise<{ posting: Posting }> {
  return adminJson(
    `/api/v1/platform/admin/users/${encodeURIComponent(userId)}/postings/${encodeURIComponent(postingId)}`,
    { method: "PATCH", body: JSON.stringify(body) },
  );
}

export function fetchMyScope(): Promise<MyScope> {
  return adminJson("/api/v1/platform/me/scope");
}

export function listPlatformUsers(): Promise<{ users: PlatformUserSummary[] }> {
  return adminJson("/api/v1/platform/admin/users");
}

export function listRoleTemplates(): Promise<{
  templates: RoleTemplateSummary[];
  posting_roles?: PostingRoleSummary[];
}> {
  return adminJson("/api/v1/platform/admin/users/role-templates");
}

export function createPlatformUser(input: {
  username: string;
  display_name: string;
  password: string;
  role_template: string;
}): Promise<CreatedUserSecrets> {
  return adminJson("/api/v1/platform/admin/users", { method: "POST", body: JSON.stringify(input) });
}

export function setPlatformUserStatus(userId: string, status: "active" | "disabled"): Promise<{ ok: boolean }> {
  return adminJson(`/api/v1/platform/admin/users/${userId}/status`, {
    method: "POST",
    body: JSON.stringify({ status }),
  });
}

export function resetPlatformUserTotp(
  userId: string,
): Promise<{ ok: boolean; totp_secret: string; otpauth_uri: string }> {
  return adminJson(`/api/v1/platform/admin/users/${userId}/reset-totp`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function resetPlatformUserPassword(userId: string, password: string): Promise<{ ok: boolean }> {
  return adminJson(`/api/v1/platform/admin/users/${userId}/reset-password`, {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

export function canManageUsers(me: PlatformMeResponse): boolean {
  return me.domain_permissions.some(
    (entry) => entry.domain === "platform" && entry.permissions.includes("user:manage"),
  );
}

function platformApiBaseUrl(): string {
  return import.meta.env.VITE_PLATFORM_API_BASE_URL ?? "";
}

function normalizeBaseUrl(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

async function getJson<T>(fetchImpl: typeof fetch, url: string, headers: HeadersInit): Promise<T> {
  const response = await fetchImpl(url, {
    credentials: "include",
    headers,
  });

  if (!response.ok) {
    throw new Error(`PLATFORM_API_${response.status}`);
  }

  return (await response.json()) as T;
}
