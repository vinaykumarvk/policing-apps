// ADR-006 D-P4-1 / R-P4-5: Pub/Sub push endpoint. Authenticated only by the Google OIDC token Pub/Sub attaches for the
// configured audience, never by a platform user token: the caller must list `path` in registerPlatformAuth's
// publicRoutes so the user-token hook does not intercept it.
import type { FastifyInstance } from "fastify";
import { OAuth2Client } from "google-auth-library";
import { isEventContractError } from "./envelope";
import type { EventConsumer } from "./consumer";
import { defaultEventLogger, type EventLogger } from "./outbox";

/** Resolves with the token claims, rejects when the token is not a valid Google OIDC token for `audience`. */
export type PushTokenVerifier = (token: string, audience: string) => Promise<Record<string, unknown>>;

export interface PubSubPushOptions {
  path: string;
  /** Expected `aud` of the push subscription's OIDC token. */
  audience: string;
  verifyToken?: PushTokenVerifier;
  logger?: EventLogger;
}

let googleClient: OAuth2Client | undefined;

/** Default verifier: google-auth-library verifyIdToken (Google-signed, unexpired, aud = audience). */
export const googleOidcVerifier: PushTokenVerifier = async (token, audience) => {
  googleClient ??= new OAuth2Client();
  const ticket = await googleClient.verifyIdToken({ idToken: token, audience });
  const claims = ticket.getPayload();
  if (!claims) throw new Error("OIDC token has no payload");
  return claims as unknown as Record<string, unknown>;
};

interface PushBody {
  message: { data: string; attributes?: Record<string, string>; messageId?: string };
  subscription?: string;
}

const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/;

function isPushBody(b: unknown): b is PushBody {
  const m = (b as { message?: unknown } | null)?.message as PushBody["message"] | undefined;
  if (!m || typeof m !== "object" || typeof m.data !== "string" || !BASE64.test(m.data)) return false;
  if (m.attributes !== undefined && (typeof m.attributes !== "object" || m.attributes === null)) return false;
  return true;
}

/**
 * Mounts POST <path>: 401 without a valid OIDC bearer for `audience`; 400 for a body that is not a Pub/Sub push
 * envelope; 204 for processed / duplicate / dead-lettered; 500 when the message could not be settled (DLQ publish
 * failure or database unavailable), so Pub/Sub redelivers.
 */
export function registerPubSubPush(app: FastifyInstance, consumer: EventConsumer, opts: PubSubPushOptions): { path: string } {
  const verify = opts.verifyToken ?? googleOidcVerifier;
  const log = opts.logger ?? defaultEventLogger;
  app.post(opts.path, async (request, reply) => {
    const auth = request.headers.authorization;
    const m = typeof auth === "string" ? /^Bearer\s+(\S+)\s*$/i.exec(auth) : null;
    if (!m) return reply.code(401).header("WWW-Authenticate", "Bearer").send({ error: { code: "PUSH_TOKEN_MISSING", message: "OIDC bearer token required" } });
    try {
      await verify(m[1], opts.audience);
    } catch {
      return reply.code(401).header("WWW-Authenticate", 'Bearer error="invalid_token"').send({ error: { code: "PUSH_TOKEN_INVALID", message: "OIDC token rejected" } });
    }
    const body = request.body;
    if (!isPushBody(body)) return reply.code(400).send({ error: { code: "PUSH_BODY_INVALID", message: "Body is not a Pub/Sub push envelope" } });
    const data = Buffer.from(body.message.data, "base64");
    const topic = body.message.attributes?.schema;
    try {
      await consumer.handleMessage(data, topic ? { topic } : {});
      return reply.code(204).send();
    } catch (e) {
      if (isEventContractError(e)) return reply.code(400).send({ error: { code: "PUSH_BODY_INVALID", message: "Push message carries no platform event topic" } });
      log.error("event.push.unsettled", { consumer: consumer.name, path: opts.path, message_id: body.message.messageId, error: String((e as Error)?.message ?? e) });
      return reply.code(500).send({ error: { code: "EVENT_NOT_SETTLED", message: "Event could not be processed or dead-lettered" } });
    }
  });
  return { path: opts.path };
}
