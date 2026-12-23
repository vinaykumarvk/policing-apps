// ADR-006 D-P2-7 correlation id adoption, extended by D-P7-1 (CF-TRACE). The platform-web edge sets X-Request-Id on
// every /api/ request (D-P2-2); the services take request.id from it when it matches ^[A-Za-z0-9-]{8,64}$, else from a
// valid X-Correlation-Id (same pattern), otherwise generate one. Every reply echoes X-Request-Id and X-Correlation-Id =
// request.id (404s and errors included). Request logs carry it as reqId (Fastify's label). W3C traceparent is continued
// by the telemetry preload (telemetry/register.ts); the request's SERVER span carries correlation_id = request.id.
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import type { IncomingMessage, ServerResponse } from "node:http";
import { annotateServerSpan } from "./telemetry/context";

export const REQUEST_ID_HEADER = "x-request-id";
export const CORRELATION_ID_REQUEST_HEADER = "x-correlation-id";
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

/** Whether `value` is an acceptable inbound request id (D-P2-7). */
export function isValidRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID_PATTERN.test(value);
}

const first = (h: string | string[] | undefined) => (Array.isArray(h) ? h[0] : h);

/**
 * Fastify genReqId: the inbound X-Request-Id when valid (first value if repeated), else a valid X-Correlation-Id
 * (D-P7-1), else a fresh UUID.
 */
export function genRequestId(request: Pick<IncomingMessage, "headers">): string {
  const inbound = first(request.headers[REQUEST_ID_HEADER]);
  if (isValidRequestId(inbound)) return inbound;
  const correlation = first(request.headers[CORRELATION_ID_REQUEST_HEADER]);
  return isValidRequestId(correlation) ? correlation : randomUUID();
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

/**
 * Every reply carries X-Request-Id and X-Correlation-Id = request.id, and the request's SERVER span carries
 * correlation_id = request.id (named after the route template). onRequest runs for every request, so 404s and errors
 * carry them too.
 */
export function registerRequestIdEcho(app: FastifyInstance): void {
  app.addHook("onRequest", (request, reply, done) => {
    reply.header("X-Request-Id", request.id);
    reply.header("X-Correlation-Id", request.id);
    annotateServerSpan(request.id, request.routeOptions?.url);
    done();
  });
}

/**
 * The same contract for a service on node:http without Fastify (platform-api): returns request.id and sets both reply
 * headers and the span attribute. Call it first in the request handler.
 */
export function correlateNodeRequest(req: Pick<IncomingMessage, "headers">, res: Pick<ServerResponse, "setHeader">): string {
  const id = genRequestId(req);
  res.setHeader("X-Request-Id", id);
  res.setHeader("X-Correlation-Id", id);
  annotateServerSpan(id);
  return id;
}
