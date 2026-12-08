// Builds the claims-issuer gateway options from the process environment (LLD FR-015 §2.2, WP-3, D-10).
// Read here: PLATFORM_SESSION_SECRET, PLATFORM_TOKEN_SIGNING_KEY, PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS,
// PLATFORM_LAUNCH_TARGETS, PLATFORM_DEMO_ALLOW_ALL_LAUNCHES, DELEGATION_LAUNCH_TTL_SECONDS, KAVACH_SERVICE_CLIENT_ID and
// KAVACH_SERVICE_CLIENT_SECRET_HASH (API-PLAT-009 token exchange; argon2id hash, never the plain secret),
// PLATFORM_APP_ORIGINS and PLATFORM_COOKIE_DOMAIN (ADR-006 P1-03 token endpoint; parsed in token-routes.ts). There is deliberately no password-only switch and no
// shared TOTP code: the removed demo variables are not read anywhere (TS-FR015-INT-02), and no shared SSO secret
// exists (CAV-C02).
import { ConfigError, buildJwks, loadSigningKey } from "../../../../packages/authz/src";
import type { AdminEvidenceReader, AdminEvidenceSink } from "./admin-routes";
import type { AuthGatewayOptions } from "./gateway";
import { delegationLaunchTtl } from "./launch-routes";
import { kavachServiceClientFromEnv } from "./delegation-routes";
import type { IdentityAdminStore } from "./identity";
import type { PostingStore } from "./posting-store";
import type { AppRoleStore } from "./app-role-store";
import type { SessionStore } from "./session-store";
import { tokenIssuerEnv } from "./token-routes";

export interface GatewayEnvDeps {
  store: IdentityAdminStore;
  evidenceSink?: AdminEvidenceSink;
  evidenceReader?: AdminEvidenceReader;
  now?: () => Date;
  secureCookies?: boolean;
  /** LLD FR-008 §7: hierarchy + postings (Postgres store in server.ts). */
  postingStore?: PostingStore;
  /** ADR-006 D-P1-4: platform-held domain roles (Postgres store in server.ts). */
  appRoleStore?: AppRoleStore;
  /** ADR-006 D-P1-3: server-side platform session (Postgres store in server.ts). */
  sessionStore?: SessionStore;
}

/** Throws ConfigError (variable name only) when the signing key or the previous-key list is missing/invalid. */
export async function gatewayOptionsFromEnv(
  env: NodeJS.ProcessEnv,
  deps: GatewayEnvDeps,
): Promise<AuthGatewayOptions> {
  if (!env.PLATFORM_SESSION_SECRET) throw new ConfigError("PLATFORM_SESSION_SECRET");
  const signingKey = await loadSigningKey(env.PLATFORM_TOKEN_SIGNING_KEY);
  const jwks = buildJwks(signingKey.publicJwk, env.PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS);
  const issuer = tokenIssuerEnv(env);
  let launchTargets: Record<string, string> | undefined;
  if (env.PLATFORM_LAUNCH_TARGETS) {
    try {
      launchTargets = JSON.parse(env.PLATFORM_LAUNCH_TARGETS) as Record<string, string>;
    } catch {
      console.error("platform-api: PLATFORM_LAUNCH_TARGETS is not valid JSON — using defaults");
    }
  }
  return {
    store: deps.store,
    sessionSecret: env.PLATFORM_SESSION_SECRET,
    evidenceSink: deps.evidenceSink,
    evidenceReader: deps.evidenceReader,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.secureCookies !== undefined ? { secureCookies: deps.secureCookies } : {}),
    launchTargets,
    signingKey,
    jwks,
    demoAllowAllLaunches: env.PLATFORM_DEMO_ALLOW_ALL_LAUNCHES === "true",
    // FR-008 §6.2: aud=kavach delegation token minted at a kavach launch (1..900 s, default 900)
    delegationLaunchTtlSeconds: delegationLaunchTtl(env.DELEGATION_LAUNCH_TTL_SECONDS),
    ...(deps.postingStore ? { postingStore: deps.postingStore } : {}),
    ...(deps.appRoleStore ? { appRoleStore: deps.appRoleStore } : {}),
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
    appOrigins: issuer.appOrigins,
    ...(issuer.cookieDomain ? { cookieDomain: issuer.cookieDomain } : {}),
    kavachServiceClient: kavachServiceClientFromEnv(env),
  };
}
