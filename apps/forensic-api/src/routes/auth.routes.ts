import { FastifyInstance } from "fastify";
import { createJwksResolver, type LaunchClaims } from "@policing-platform/authz";
import { createAuthRoutes, createAuthMiddleware, registerAuthConfigRoute, registerPlatformSsoRoute } from "@puda/api-core";
import { query } from "../db";
import { createStepUpSession } from "../middleware/auth";
import { STEPUP_AUDIT_CREATE, writeStepUpAudit } from "../workflow-bridge/audit-writer";

const auth = createAuthMiddleware({
  cookieOnly: true, // PPB-003 (AM-PPB003): session JWT from the cookie only; Authorization: Bearer -> 401 SESSION_COOKIE_REQUIRED
  cookieName: "forensic_auth",
  cookieSameSite: "strict", // AM-P05-M2: same-origin UI behind a /api proxy; HttpOnly, Secure in production
  defaultDevSecret: "forensic-dev-secret-DO-NOT-USE-IN-PRODUCTION",
  queryFn: query,
  appId: "forensic",
});

const baseAuthRoutes = createAuthRoutes({ queryFn: query, auth });

/** FR-015 WP-5 (D-9): a launch token's `at` (last platform TOTP, epoch s) must be at most this old. */
const STEPUP_MAX_TOTP_AGE_SECONDS = 300;

/**
 * FR-015 WP-5 onSession hook: a launch token carrying `sa: 'report_publish'` and a TOTP time `at` no older than
 * 300 s creates the 15-minute `stepup_session` row (existing createStepUpSession) that one PUBLISH consumes.
 * Anything else creates nothing. Runs after the nonce was consumed and the local user was mapped.
 */
export async function createReportPublishStepUp(user: { user_id: string }, claims: LaunchClaims): Promise<void> {
  if (claims.sa !== "report_publish") return;
  const ageSeconds = typeof claims.at === "number" ? Date.now() / 1000 - claims.at : Number.NaN;
  // 5 s clock tolerance for a future `at`, as for launch tokens. Rejections are logged (jti only, never the token).
  if (!(ageSeconds >= -5 && ageSeconds <= STEPUP_MAX_TOTP_AGE_SECONDS)) {
    const reason = Number.isNaN(ageSeconds) ? "AT_MISSING" : ageSeconds < -5 ? "AT_IN_FUTURE" : "TOTP_TOO_OLD";
    console.warn(JSON.stringify({ event: "stepup_rejected", jti: claims.n, reason }));
    return;
  }
  const stepupSessionId = await createStepUpSession(user.user_id, "report_publish");
  await writeStepUpAudit({ query }, {
    action: STEPUP_AUDIT_CREATE,
    stepupSessionId,
    actorUserId: user.user_id,
    detail: { action: "report_publish", jti: claims.n, at: claims.at },
  });
  console.info(JSON.stringify({ event: "stepup_created", app: "forensic", jti: claims.n, action: "report_publish" }));
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  await baseAuthRoutes(app);

  // FR-015 API-DOM-AUTH-002: public auth configuration for the Login screen.
  registerAuthConfigRoute(app);

  // FR-015 WP-1 (D-1): the shared platform launch-token exchange — EdDSA launch token verified against the platform
  // JWKS (aud "forensic"), single-use nonce consumed before mapping, exact-username mapping, no fallback account.
  // The JWKS resolver is created once per app build.
  registerPlatformSsoRoute(app, {
    // AM-P05-M2: cookie-only session — the 200 body is { user } only; the session JWT never reaches browser JS.
    omitTokenInBody: true,
    appId: "forensic",
    auth,
    queryFn: query,
    jwks: createJwksResolver({
      publicKeysJson: process.env.PLATFORM_TOKEN_PUBLIC_KEYS,
      jwksUrl: process.env.PLATFORM_TOKEN_JWKS_URL,
      cacheSeconds: Number(process.env.PLATFORM_TOKEN_JWKS_CACHE_SECONDS ?? 300),
    }),
    onSession: createReportPublishStepUp,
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
