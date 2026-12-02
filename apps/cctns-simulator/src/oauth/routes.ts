/**
 * POST /cctns/v1/oauth/token — cctnsIssueToken (LLD FR-003 §4.1, RFC 6749 §4.4 client credentials).
 * Registered in its own encapsulated plugin so that only application/x-www-form-urlencoded is parsed (URLSearchParams,
 * no new dependency) and every other content type reaches the handler and is answered 400 invalid_request.
 */
import type { FastifyInstance } from "fastify";
import { oauthError } from "../errors";
import { SCOPES, findActiveClient, getDummyHash, verifySecret } from "./client-store";
import { RateLimiter, rateLimited } from "./require-scope";
import { issueToken } from "./token";
import type pg from "pg";

export interface TokenRouteDeps {
  pool: pg.Pool;
  secret: string;
  ttlSeconds: number;
  limiter: RateLimiter;
}

function basicCreds(h: string | undefined): { id: string; secret: string } | "malformed" | null {
  if (!h) return null;
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(h);
  if (!m) return /^Basic\b/i.test(h) ? "malformed" : null;
  const s = Buffer.from(m[1], "base64").toString("utf8");
  const i = s.indexOf(":");
  if (i <= 0) return "malformed";
  try {
    return { id: decodeURIComponent(s.slice(0, i).replace(/\+/g, " ")), secret: decodeURIComponent(s.slice(i + 1).replace(/\+/g, " ")) };
  } catch {
    return "malformed";
  }
}

export async function tokenRoutes(app: FastifyInstance, deps: TokenRouteDeps): Promise<void> {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 4096 }, (_req, body, done) => done(null, body));
  app.addContentTypeParser("*", { parseAs: "string", bodyLimit: 4096 }, (_req, _body, done) => done(null, { __unsupported: true }));

  app.post("/cctns/v1/oauth/token", async (req, reply) => {
    reply.header("Pragma", "no-cache");
    const ct = String(req.headers["content-type"] ?? "").toLowerCase();
    if (!ct.startsWith("application/x-www-form-urlencoded") || typeof req.body !== "string") {
      return oauthError(reply, 400, "invalid_request", "content type must be application/x-www-form-urlencoded");
    }
    const form = new URLSearchParams(req.body);
    for (const k of new Set(form.keys())) {
      if (form.getAll(k).length > 1) return oauthError(reply, 400, "invalid_request", `duplicated parameter ${k}`);
    }
    const basic = basicCreds(req.headers.authorization);
    const bodyId = form.get("client_id");
    const bodySecret = form.get("client_secret");
    const hasBody = bodyId !== null || bodySecret !== null;
    // rate limit keyed by client id (Basic or body), else IP
    const keyId = basic && basic !== "malformed" ? basic.id : bodyId;
    const wait = deps.limiter.take(keyId ? `client:${keyId}` : `ip:${req.ip}`);
    if (wait) return rateLimited(reply, wait);
    if (basic === "malformed") return oauthError(reply, 400, "invalid_request", "malformed Basic credentials");
    if (basic && hasBody) return oauthError(reply, 400, "invalid_request", "use either HTTP Basic or body client credentials, not both");
    if (!basic && (bodyId === null || bodySecret === null)) return oauthError(reply, 400, "invalid_request", "client credentials required");
    const grant = form.get("grant_type");
    if (grant === null || grant === "") return oauthError(reply, 400, "invalid_request", "grant_type required");
    if (grant !== "client_credentials") return oauthError(reply, 400, "unsupported_grant_type", "only client_credentials is supported");
    const id = basic ? basic.id : (bodyId as string);
    const secret = basic ? basic.secret : (bodySecret as string);
    const client = await findActiveClient(deps.pool, id);
    // same latency path for unknown clients: always one scrypt verification
    const ok = await verifySecret(secret, client ? client.hash : await getDummyHash());
    if (!client || !ok) return oauthError(reply, 401, "invalid_client", "client authentication failed");
    const scopeParam = form.get("scope");
    let scopes: string[];
    if (scopeParam === null || scopeParam.trim() === "") scopes = [...client.scopes];
    else {
      scopes = [...new Set(scopeParam.trim().split(/\s+/))];
      if (!scopes.every((s) => client.scopes.includes(s) && (SCOPES as readonly string[]).includes(s))) {
        return oauthError(reply, 400, "invalid_scope", "requested scope is not granted to this client");
      }
    }
    req.clientId = id;
    return reply.code(200).send({ access_token: issueToken(deps.secret, id, scopes, deps.ttlSeconds), token_type: "Bearer", expires_in: deps.ttlSeconds, scope: scopes.join(" ") });
  });
}
