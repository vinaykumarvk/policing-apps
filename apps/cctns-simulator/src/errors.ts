/**
 * Error bodies (LLD FR-003 §2 "Errors", §6): ENV-API-CORE `{error, message, statusCode, requestId, details?}` for every
 * /cctns/v1/* route except the token endpoint, which uses ENV-OAUTH2 `{error, error_description}` (RFC 6749 §5.2).
 * Same envelope as packages/api-core sendApiError; implemented locally because the simulator does not use createApp
 * (FR-003 D-1) and must not depend on the platform JWT stack.
 */
import type { FastifyReply } from "fastify";

export type CctnsCode =
  | "VALIDATION_ERROR"
  | "CCTNS_AUTH_REQUIRED"
  | "CCTNS_TOKEN_INVALID"
  | "CCTNS_SCOPE_INSUFFICIENT"
  | "CCTNS_NOT_FOUND"
  | "CCTNS_CURSOR_INVALID"
  | "CCTNS_UNAVAILABLE"
  | "RATE_LIMITED"
  | "INTERNAL_ERROR"
  | "NOT_FOUND";

export type OAuthCode = "invalid_request" | "invalid_client" | "unsupported_grant_type" | "invalid_scope";

export function cctnsError(
  reply: FastifyReply,
  status: number,
  code: CctnsCode,
  message: string,
  extra: { headers?: Record<string, string>; details?: Record<string, unknown> } = {},
): FastifyReply {
  for (const [k, v] of Object.entries(extra.headers ?? {})) reply.header(k, v);
  const body: Record<string, unknown> = { error: code, message, statusCode: status, requestId: String(reply.request.id) };
  if (extra.details) body.details = extra.details;
  return reply.code(status).type("application/json; charset=utf-8").send(body);
}

export function oauthError(reply: FastifyReply, status: 400 | 401, code: OAuthCode, description: string): FastifyReply {
  if (status === 401) reply.header("WWW-Authenticate", 'Basic realm="cctns"');
  reply.header("Pragma", "no-cache");
  return reply.code(status).type("application/json; charset=utf-8").send({ error: code, error_description: description });
}

/** Database unreachable (refused connection, pool/connect timeout, server shutting down) -> 503 (FR-003 §6). */
export function isDbDown(e: unknown): boolean {
  const err = e as { code?: string; message?: string } | null;
  if (!err) return false;
  const code = String(err.code ?? "");
  const msg = String(err.message ?? "");
  return (
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH", "57P01", "57P02", "57P03"].includes(code) ||
    code.startsWith("08") ||
    /timeout exceeded when trying to connect|Connection terminated|connect ECONNREFUSED/i.test(msg)
  );
}
