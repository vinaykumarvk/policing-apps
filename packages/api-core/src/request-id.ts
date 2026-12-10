// ADR-006 D-P2-7 correlation id adoption. The platform-web edge sets X-Request-Id on every /api/ request (D-P2-2); the
// services take request.id from it when it matches ^[A-Za-z0-9-]{8,64}$, otherwise generate one, and echo
// X-Request-Id = request.id on every reply (404s and errors included). Request logs carry it as reqId (Fastify's label).
// Full W3C trace propagation stays in ADR phase 7 (CF-TRACE).
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import type { IncomingMessage } from "node:http";

export const REQUEST_ID_HEADER = "x-request-id";
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

/** Whether `value` is an acceptable inbound request id (D-P2-7). */
export function isValidRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID_PATTERN.test(value);
}

/** Fastify genReqId: the inbound X-Request-Id when valid (first value if repeated), else a fresh UUID. */
export function genRequestId(request: Pick<IncomingMessage, "headers">): string {
  const header = request.headers[REQUEST_ID_HEADER];
  const inbound = Array.isArray(header) ? header[0] : header;
  return isValidRequestId(inbound) ? inbound : randomUUID();
}

/**
 * Fastify server options for D-P2-7. requestIdHeader is false so Fastify never adopts a raw header value unchecked;
 * genReqId validates it instead. Spread into Fastify({...}) (the domain APIs) or applied by createApp (api-core).
 */
export const requestIdOptions = {
  requestIdHeader: false,
  requestIdLogLabel: "reqId",
  genReqId: genRequestId,
} satisfies Partial<FastifyServerOptions>;

/** Every reply carries X-Request-Id = request.id. onRequest runs for every request, so 404s and errors carry it too. */
export function registerRequestIdEcho(app: FastifyInstance): void {
  app.addHook("onRequest", (request, reply, done) => {
    reply.header("X-Request-Id", request.id);
    done();
  });
}
