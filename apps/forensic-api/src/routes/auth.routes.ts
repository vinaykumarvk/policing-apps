import { createHmac, timingSafeEqual } from "node:crypto";
import { FastifyInstance } from "fastify";
import { createAuthRoutes, createAuthMiddleware } from "@puda/api-core";
import { query } from "../db";

const auth = createAuthMiddleware({
  cookieName: "forensic_auth",
  defaultDevSecret: "forensic-dev-secret-DO-NOT-USE-IN-PRODUCTION",
  queryFn: query,
});

const baseAuthRoutes = createAuthRoutes({ queryFn: query, auth });

interface PlatformSsoPayload {
  u: string;
  d: string;
  p: string;
  t: string;
  a: string;
  e: number;
  n: string;
}

/** Verifies a platform launch token (HMAC-SHA256, audience "forensic"). */
function verifyPlatformSsoToken(token: string, secret: string): PlatformSsoPayload | null {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const signature = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(createHmac("sha256", secret).update(payload).digest("base64url"));
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return null;
  let parsed: PlatformSsoPayload;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (parsed.a !== "forensic" || typeof parsed.e !== "number" || parsed.e <= Date.now()) return null;
  if (typeof parsed.u !== "string" || !parsed.u) return null;
  if (typeof parsed.n !== "string" || parsed.n.length < 16) return null;
  return parsed;
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  await baseAuthRoutes(app);

  // Platform SSO: exchange a launch token from the policing platform for a local
  // Forensic session (cookie-based). Maps the platform subject to a local
  // user_account by exact username; unknown subjects get 403 (no fallback).
  app.post("/api/v1/auth/platform-sso", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    schema: {
      tags: ["auth"],
      body: {
        type: "object",
        additionalProperties: false,
        required: ["token"],
        properties: { token: { type: "string", minLength: 16, maxLength: 4096 } },
      },
    },
  }, async (request, reply) => {
    const secret = process.env.PLATFORM_SSO_SECRET;
    if (!secret) {
      reply.code(503);
      return { error: "PLATFORM_SSO_NOT_CONFIGURED", message: "Platform SSO is not enabled" };
    }
    const { token } = request.body as { token: string };
    const payload = verifyPlatformSsoToken(token, secret);
    if (!payload) {
      reply.code(401);
      return { error: "PLATFORM_SSO_TOKEN_INVALID", message: "Launch token is invalid or expired" };
    }
    const consumed = await query(
      `INSERT INTO sso_launch_nonce (nonce, expires_at)
       VALUES ($1, to_timestamp($2 / 1000.0))
       ON CONFLICT (nonce) DO NOTHING
       RETURNING nonce`,
      [payload.n, payload.e],
    );
    if (!consumed.rowCount) {
      reply.code(401);
      return { error: "PLATFORM_SSO_TOKEN_REPLAYED", message: "Launch token has already been used" };
    }
    await query(`DELETE FROM sso_launch_nonce WHERE expires_at < now() - interval '1 hour'`);

    // No fallback account: a platform subject with no matching local user is
    // refused below, never mapped onto a privileged local account.
    const result = await query(
      `SELECT user_id, username, full_name, user_type, unit_id
         FROM user_account
        WHERE username = $1 AND is_active = true
        LIMIT 1`,
      [payload.u],
    );
    const dbUser = result.rows[0];
    if (!dbUser) {
      reply.code(403);
      return { error: "PLATFORM_SSO_NO_LOCAL_USER", message: "No local user is mapped for this platform subject" };
    }
    const rolesResult = await query(
      `SELECT r.role_key FROM user_role ur JOIN role r ON r.role_id = ur.role_id WHERE ur.user_id = $1`,
      [dbUser.user_id],
    );
    const roles = rolesResult.rows.map((row: { role_key: string }) => row.role_key);
    const localToken = auth.generateToken({
      user_id: dbUser.user_id,
      user_type: dbUser.user_type,
      roles,
      unit_id: dbUser.unit_id,
    });
    auth.setAuthCookie(reply, localToken);
    request.log.info(
      { platformSubject: payload.u, tenant: payload.t, mappedUser: dbUser.username },
      "platform SSO login",
    );
    return { user: { ...dbUser, roles }, token: localToken };
  });

  // FR-14 AC-01 — SAML metadata endpoint stub
  app.get("/.well-known/saml-metadata.xml", async (_request, reply) => {
    const entityId = process.env.SAML_ENTITY_ID || "urn:forensic-api:saml";
    const acsUrl = process.env.SAML_ACS_URL || "http://localhost:3002/api/v1/auth/saml/callback";
    const metadata = `<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${entityId}">
  <md:SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${acsUrl}" index="0"/>
  </md:SPSSODescriptor>
</md:EntityDescriptor>`;
    reply.header("Content-Type", "application/xml");
    return reply.send(metadata);
  });

  // SAML callback stub
  app.post("/api/v1/auth/saml/callback", async (_request, reply) => {
    return reply.code(501).send({ error: "NOT_IMPLEMENTED", message: "SAML SSO callback — configure SAML_IDP_METADATA_URL to enable" });
  });
}
