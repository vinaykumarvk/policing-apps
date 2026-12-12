// Builds the claims-issuer gateway options from the process environment (LLD FR-015 §2.2, WP-3, D-10).
// Read here: PLATFORM_SESSION_SECRET, PLATFORM_TOKEN_SIGNING_KEY, PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS,
// PLATFORM_LAUNCH_TARGETS, PLATFORM_EDGE_MOUNTS (D-P6-2), PLATFORM_DEMO_ALLOW_ALL_LAUNCHES, KAVACH_SERVICE_CLIENT_ID and
// KAVACH_SERVICE_CLIENT_SECRET_HASH (API-PLAT-009 token exchange; argon2id hash, never the plain secret),
// PLATFORM_APP_ORIGINS (ADR-006 P1-03 token endpoint; parsed in token-routes.ts). PLATFORM_COOKIE_DOMAIN is ignored
// (D-P2-3; one startup warning when set). There is deliberately no password-only switch and no
// shared TOTP code: the removed demo variables are not read anywhere (TS-FR015-INT-02), and no shared SSO secret
// exists (CAV-C02).
import { ConfigError, buildJwks, loadSigningKey } from "../../../../packages/authz/src";
import type { AdminEvidenceReader, AdminEvidenceSink } from "./admin-routes";
import type { AuthGatewayOptions } from "./gateway";
import { kavachServiceClientFromEnv } from "./delegation-routes";
import type { IdentityAdminStore } from "./identity";
import type { PostingStore } from "./posting-store";
import { mfaPolicyFromEnv } from "./mfa-policy";
import type { AppRoleStore } from "./app-role-store";
import type { SessionStore } from "./session-store";
import { isExternalMountSlug, isMountedLaunchSlug } from "./launch-routes";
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
  /** Startup warnings (ignored PLATFORM_COOKIE_DOMAIN / mounted PLATFORM_LAUNCH_TARGETS entries). Default console.warn. */
  warn?: (message: string) => void;
}

/**
 * PLATFORM_LAUNCH_TARGETS: JSON object {slug: absolute URL}. D-P2-4: entries for the four mounted domains (dopams,
 * forensic, social-media, kavach) are ignored with one startup warning, since their targets are the same-origin mounts
 * fixed in launch-routes.ts; only the external apps (iqw, knowledge) can be set. Invalid JSON -> warning, defaults.
 */
export function launchTargetsFromEnv(
  raw: string | undefined,
  warn: (message: string) => void = console.warn,
): Record<string, string> | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warn("platform-api: PLATFORM_LAUNCH_TARGETS is not valid JSON — using defaults");
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    warn("platform-api: PLATFORM_LAUNCH_TARGETS is not a JSON object — using defaults");
    return undefined;
  }
  const targets: Record<string, string> = {};
  const ignored: string[] = [];
  for (const [slug, target] of Object.entries(parsed as Record<string, unknown>)) {
    if (isMountedLaunchSlug(slug)) ignored.push(slug);
    else if (typeof target === "string") targets[slug] = target;
  }
  if (ignored.length > 0) {
    warn(
      `platform-api: PLATFORM_LAUNCH_TARGETS entries ignored for ${ignored.join(", ")} ` +
        "(ADR-006 D-P2-4: mounted domains launch to their same-origin mount)",
    );
  }
  return targets;
}

/**
 * PLATFORM_EDGE_MOUNTS (ADR-006 D-P6-2): comma-separated external apps the platform-web edge serves at their mount
 * (iqw -> /iqw/, knowledge -> /knowledge/; set it where the edge has IQW_* / KNOWLEDGE_* hosts). Unset or empty -> none:
 * the apps keep their external targets. Unknown entries are ignored with one warning.
 */
export function edgeMountsFromEnv(raw: string | undefined, warn: (message: string) => void = console.warn): string[] {
  const entries = (raw ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  const mounts = [...new Set(entries.filter(isExternalMountSlug))];
  const ignored = entries.filter((entry) => !isExternalMountSlug(entry));
  if (ignored.length > 0) {
    warn(`platform-api: PLATFORM_EDGE_MOUNTS entries ignored for ${ignored.join(", ")} (only iqw and knowledge have edge mounts)`);
  }
  return mounts;
}

/** Throws ConfigError (variable name only) when the signing key or the previous-key list is missing/invalid. */
export async function gatewayOptionsFromEnv(
  env: NodeJS.ProcessEnv,
  deps: GatewayEnvDeps,
): Promise<AuthGatewayOptions> {
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  if (!env.PLATFORM_SESSION_SECRET) throw new ConfigError("PLATFORM_SESSION_SECRET");
  const signingKey = await loadSigningKey(env.PLATFORM_TOKEN_SIGNING_KEY);
  const jwks = buildJwks(signingKey.publicJwk, env.PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS);
  const issuer = tokenIssuerEnv(env, warn);
  const launchTargets = launchTargetsFromEnv(env.PLATFORM_LAUNCH_TARGETS, warn);
  return {
    store: deps.store,
    sessionSecret: env.PLATFORM_SESSION_SECRET,
    evidenceSink: deps.evidenceSink,
    evidenceReader: deps.evidenceReader,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.secureCookies !== undefined ? { secureCookies: deps.secureCookies } : {}),
    launchTargets,
    edgeMounts: edgeMountsFromEnv(env.PLATFORM_EDGE_MOUNTS, warn),
    signingKey,
    jwks,
    demoAllowAllLaunches: env.PLATFORM_DEMO_ALLOW_ALL_LAUNCHES === "true",
    ...(deps.postingStore ? { postingStore: deps.postingStore } : {}),
    ...(deps.appRoleStore ? { appRoleStore: deps.appRoleStore } : {}),
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
    appOrigins: issuer.appOrigins,
    kavachServiceClient: kavachServiceClientFromEnv(env),
    // AM-MFA-SWITCH: PLATFORM_MFA_MODE / PLATFORM_OTP_CODE / PLATFORM_OTP_USERS
    mfaPolicy: mfaPolicyFromEnv(env),
  };
}
