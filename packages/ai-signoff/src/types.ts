/**
 * Types of @puda/ai-signoff (LLD FR-012 §4.1; SU-AI-SIGNOFF v6). VerifiedPrincipal / PostingClaim are structural copies of
 * the SU-DELEGATION-TOKEN types in @policing-platform/authz (kept local so this package builds without the authz dist;
 * the authz types are assignable to these).
 */
import type { PoolClient } from "pg";
import type { AppId } from "./migrations";

export type { AppId };
export type Decision = "CONCUR" | "MODIFY" | "REJECT";
export type OutputStatus = "PENDING_REVIEW" | "SIGNED_CONCUR" | "SIGNED_MODIFIED" | "REJECTED" | "EXPIRED" | "INFORMATIONAL";

export interface PostingClaim {
  path: string;
  rank: string | null;
  rank_level: 1 | 2 | 3 | 4 | 5 | 6 | 7 | null;
  designation: string | null;
  additionalCharge?: boolean;
}

export interface VerifiedPrincipal {
  username: string;
  source: "session" | "delegation";
  scopePaths: string[];
  postings: PostingClaim[];
  roles: string[];
  jti?: string;
}

export interface SignerPosting {
  rank: string;
  rankLevel: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  designation: string;
  nodePath: string;
}

export interface Signoff {
  signoffId: string;
  outputId: string;
  signerUserId: string;
  signerRank: string;
  signerRankLevel: number;
  signerDesignation: string;
  signerNodePath: string;
  decision: Decision;
  modifiedPayload: object | null;
  basis: string;
  signedAt: string;
}

export interface AiOutput {
  outputId: string;
  app: AppId;
  outputType: string;
  subjectRef: string | null;
  nodePath: string;
  payload: object;
  explanation: object;
  sources: unknown[];
  modelRef: string;
  requestedBy: string;
  status: OutputStatus;
  expiresAt: string | null;
  createdAt: string;
  minRankLevel: number;
  signoff: Signoff | null;
}

export interface AiOutputType {
  outputType: string;
  adverseCapable: boolean;
  informational: boolean;
  isProtected: boolean;
  requiresExpiry: boolean;
  minRankLevel: number;
}

/** Throws SignoffError (e.g. VALIDATION_ERROR / AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED) to refuse a MODIFY payload. */
export type ModifyValidator = (client: PoolClient, output: AiOutput, modifiedPayload: object) => Promise<void>;

export interface SignOffOptions {
  modifyValidators?: Record<string, ModifyValidator>;
}

export interface SignoffAuditEntry {
  actorUserId: string;
  action: "signoff.submit" | "ai_output_type.update";
  resource: string;
  scopePaths: string[];
  outcome: "ALLOWED" | "DENIED" | "ERROR";
  requestId: string;
  detail: Record<string, unknown>;
}

/** SU-AI-SIGNOFF LegacyStateHandler (companion LLD FR-012-legacy §4.2; registered by the domain apps in P12). */
export interface LegacyStateHandler {
  table: string;
  lazyRaise?(client: PoolClient, pk: string): Promise<string>;
  apply(
    client: PoolClient,
    pk: string,
    outcome: "SIGNED_CONCUR" | "SIGNED_MODIFIED" | "REJECTED",
    ctx: {
      outputId: string;
      decision: Decision;
      basis: string;
      modifiedPayload?: object;
      signer: SignerPosting & { userId: string };
      extra?: Record<string, unknown>;
    },
  ): Promise<object>;
  modifyAllowed: boolean;
  contentHashCheck?: (client: PoolClient, pk: string, payload: object) => Promise<boolean>;
}

export type LegacyStateRegistry = Record<string, LegacyStateHandler | "NO_LEGACY_STATE">;

export interface RaiseOutputInput {
  app: AppId;
  outputType: string;
  subjectRef?: string | null;
  nodePath: string;
  payload: object;
  explanation?: object;
  sources?: unknown[];
  modelRef: string;
  requestedBy: string;
  expiresAt?: Date | string | null;
}

export interface SignOffArgs {
  outputId?: string;
  subjectRef?: string;
  principal: VerifiedPrincipal;
  decision: Decision;
  basis: string;
  modifiedPayload?: object;
  extra?: Record<string, unknown>;
  requestId: string;
}

export interface SignOffResult {
  outputId: string;
  signoffId: string;
  outputType: string;
  outputStatus: OutputStatus;
  signedAt: string;
  legacyState: object | null;
  signoff: Signoff;
}
