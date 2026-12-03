/**
 * SignoffError + the database error mapping used by the sign-off package (LLD FR-012 §4.1, D-8; SU-DB-ERROR-MAPPER /
 * MAP-DB-EXCEPTIONS). Status codes come from the generated taxonomy table (signoff-http.ts); raw database messages
 * never reach a client.
 */
import { CONSTRAINT_CODES, CONSTRAINT_PATTERNS, DB_TRIGGER_CODES, SIGNOFF_HTTP } from "./signoff-http";

export { SIGNOFF_HTTP, DB_TRIGGER_CODES, CONSTRAINT_CODES, CONSTRAINT_PATTERNS };

const DEFAULT_MESSAGES: Record<string, string> = {
  FORBIDDEN: "Only an authenticated officer can sign an AI output",
  NOT_FOUND: "AI output not found",
  VALIDATION_ERROR: "Request is invalid",
  INTERNAL_ERROR: "An unexpected error occurred",
  SIGNER_POSTING_REQUIRED: "A ranked posting is required to sign",
  AI_SIGNOFF_OUT_OF_SCOPE: "The output lies outside the jurisdiction of your postings",
  AI_SIGNOFF_SELF: "The requester of an output cannot sign it",
  AI_SIGNOFF_RANK: "Your rank is below the minimum for this output type",
  AI_SIGNOFF_NOT_PENDING: "The output is no longer pending review",
  AI_SIGNOFF_EXPIRED: "The output has expired",
  AI_SIGNOFF_BASIS_INVALID: "The basis must contain at least two words of three or more letters",
  AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED: "A modified payload is required for MODIFY",
  AI_SIGNOFF_MODIFY_NOT_ALLOWED: "MODIFY is not allowed for this output type",
  AI_SIGNOFF_WRITE_FAILED: "The sign-off could not be recorded; nothing was changed. Try again",
  AI_OUTPUT_TYPE_UNKNOWN: "Unknown AI output type",
  AI_OUTPUT_TYPE_PROTECTED: "Protected output types cannot be changed this way",
  AI_OUTPUT_TYPE_FLAGS_INVALID: "An adverse-action-capable type cannot be informational",
  AI_GATE_SIGNOFF_REQUIRED: "The AI output has not been signed",
  AI_GATE_TYPE_MISMATCH: "The AI output is not of the expected type",
  CONFLICT: "The content changed since the output was raised",
};

export class SignoffError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;
  constructor(code: string, statusCode?: number, message?: string, details?: Record<string, unknown>) {
    super(message ?? DEFAULT_MESSAGES[code] ?? code);
    this.name = "SignoffError";
    this.code = code;
    this.statusCode = statusCode ?? SIGNOFF_HTTP[code] ?? 500;
    if (details) this.details = details;
  }
}

/** SignoffError whose status is the taxonomy http_status of `code` (always use this for taxonomy codes). */
export function signoffError(code: string, message?: string, details?: Record<string, unknown>): SignoffError {
  return new SignoffError(code, SIGNOFF_HTTP[code] ?? 500, message, details);
}

interface PgLikeError {
  code?: unknown;
  message?: unknown;
  constraint?: unknown;
}

/** D-8: infrastructure failures (retryable) → 503 AI_SIGNOFF_WRITE_FAILED. */
const INFRA_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "57P01", "57P02", "57P03", "53300", "40001", "40P01"]);

export function isInfrastructureError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as PgLikeError;
  const code = typeof e.code === "string" ? e.code : "";
  if (INFRA_CODES.has(code)) return true;
  if (/^08[0-9A-Z]{3}$/.test(code)) return true; // SQLSTATE class 08 — connection exception
  const msg = typeof e.message === "string" ? e.message : "";
  // node-postgres pool acquire timeout / terminated connection
  return /timeout exceeded when trying to connect|Connection terminated|connection timeout/i.test(msg);
}

/**
 * MAP-DB-EXCEPTIONS: P0001 → code = message up to ':' when it is a taxonomy db-trigger code; constraint violations by
 * constraint name (constraint_map); anything else (incl. unmapped constraint names) → 500 INTERNAL_ERROR.
 * Returns null for non-database errors.
 */
export function mapDbError(err: unknown): { statusCode: number; code: string } | null {
  if (!err || typeof err !== "object") return null;
  const e = err as PgLikeError;
  const sqlstate = typeof e.code === "string" ? e.code : "";
  if (!/^[0-9A-Z]{5}$/.test(sqlstate)) return null;
  if (sqlstate === "P0001") {
    const msg = typeof e.message === "string" ? e.message : "";
    const code = msg.split(":")[0].trim();
    if (DB_TRIGGER_CODES.includes(code) && SIGNOFF_HTTP[code] !== undefined) return { statusCode: SIGNOFF_HTTP[code], code };
    return { statusCode: 500, code: "INTERNAL_ERROR" };
  }
  if (["23505", "23514", "23503", "23P01", "23502"].includes(sqlstate)) {
    const name = typeof e.constraint === "string" ? e.constraint : "";
    const direct = CONSTRAINT_CODES[name];
    if (direct && direct.sqlstates.includes(sqlstate)) return { statusCode: SIGNOFF_HTTP[direct.code] ?? 500, code: direct.code };
    for (const p of CONSTRAINT_PATTERNS) {
      if (new RegExp(p.source).test(name) && p.sqlstates.includes(sqlstate)) return { statusCode: SIGNOFF_HTTP[p.code] ?? 500, code: p.code };
    }
    return { statusCode: 500, code: "INTERNAL_ERROR" };
  }
  return { statusCode: 500, code: "INTERNAL_ERROR" };
}

/** D-8: SignoffError as is; infrastructure → 503 AI_SIGNOFF_WRITE_FAILED; pg error → mapDbError; else INTERNAL_ERROR. */
export function toSignoffError(err: unknown): SignoffError {
  if (err instanceof SignoffError) return err;
  if (isInfrastructureError(err)) return signoffError("AI_SIGNOFF_WRITE_FAILED");
  const mapped = mapDbError(err);
  if (mapped) return new SignoffError(mapped.code, mapped.statusCode);
  return signoffError("INTERNAL_ERROR");
}

/** Alias named in LLD FR-012 §2 (errors.ts: SignoffError, mapSignoffError). */
export const mapSignoffError = toSignoffError;
