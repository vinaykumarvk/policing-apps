import { FastifyReply } from "fastify";

/** Authenticated user payload attached to requests by auth middleware. */
export interface AuthPayload {
  userId: string;
  userType: string;
  roles: string[];
  jti: string;
  unitId: string | null;
  /** Launch-token `j` copied into the app session (FR-015 WP-1 step 7; FR-008 §9.1). Absent on direct-login sessions. */
  scopePaths?: string[];
  /** Launch-token `postings` (SU-DELEGATION-TOKEN PostingClaim shape). */
  postings?: Array<{ path: string; rank: string | null; rank_level: number | null; designation: string | null; additionalCharge?: boolean }>;
  /** Launch-token `t` (tenant). */
  tenant?: string;
  /** Platform access token (ADR-006 P1-04): preferred_username. */
  username?: string;
  /** Platform access token `scope` {tenant, nodes}. */
  platformScope?: { tenant: string; nodes: string[] };
  /** Platform session id (`sid`) the access token was minted from. */
  sid?: string;
  /** Platform access token `stepup_at` (epoch seconds of the last TOTP re-verification), when present. */
  stepupAt?: number;
}

/** User record returned from authentication/creation. */
export interface AuthUser {
  user_id: string;
  username: string;
  full_name: string;
  user_type: string;
  roles: string[];
  unit_id: string | null;
}

/** Authentication result from local auth. */
export interface AuthResult {
  user: AuthUser | null;
  mfaRequired?: boolean;
  mfaUserId?: string;
}

/** Standard API error shape. */
export interface ApiError {
  error: string;
  message: string;
  statusCode: number;
}

/** Minimal query function interface — apps inject their own. */
export type QueryFn = (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }>;

/** Minimal getClient function — apps inject their own. */
export type GetClientFn = () => Promise<PoolClientLike>;

export interface PoolClientLike {
  query(text: string, params?: any[]): Promise<{ rows: any[]; rowCount: number | null }>;
  release(): void;
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthPayload;
    authToken?: string;
    /** "delegation" when createDelegationAuth authenticated the request (session auth middleware then skips). */
    signoffPrincipalSource?: "delegation";
  }
}
