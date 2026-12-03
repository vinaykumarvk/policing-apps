// App-launch handoff: /domains/<app> validates the platform session, evaluates
// the tenant-aware entitlement (recording decision evidence), and redirects the
// browser to the destination application. This is the cloud equivalent of the
// local stack's nginx /domains/* routes. Domain-local auth remains authoritative
// inside each destination app (transition contract, auth-entitlements v1.1).
//
// FR-015 WP-1 (D-2, D-3, D-5): the launch token is an EdDSA (Ed25519) JWS minted by mintLaunchToken with the
// platform signing key (PLATFORM_TOKEN_SIGNING_KEY); destination apps verify it against the platform JWKS. There is no
// shared secret and no HMAC token format. Tokens travel only in URL fragments.
import { randomUUID } from "node:crypto";
import {
  createAuthorizationDecisionEvidence,
  type AuthorizationDecisionEvidence,
} from "../../../../packages/audit-ledger/src";
import {
  DELEGATION_TOKEN_TTL_SECONDS,
  evaluateEntitlement,
  mintDelegationToken,
  mintLaunchToken,
  type PlatformClaims,
  type PlatformSigningKey,
  type PostingClaim,
} from "../../../../packages/authz/src";
import {
  createPlatformAppRegistry,
  entitlementRequestForTenant,
  type PlatformAppDefinition,
} from "../app-registry";
import type { AdminEvidenceSink } from "./admin-routes";

const LAUNCH_PREFIX = "/domains/";

/**
 * FR-015 WP-5 (D-9): the only step-up a launch can carry — app `forensic`, action `report_publish`. Any other
 * `stepup` value or app is ignored (normal launch).
 */
const STEPUP_APP = "forensic";
const STEPUP_ACTION = "report_publish";
/** A step-up launch needs a TOTP verified at most this long ago (else the user re-verifies first). */
// 240 s, not the LLD WP-5 300 s: the launch token lives 60 s (+5 s skew) and forensic accepts at <= 300 s, so a token
// minted at <= 240 s is always still inside the forensic window when exchanged (P06 security review F-4).
export const STEPUP_MAX_MFA_AGE_MS = 240_000;

/** Whether this launch URL requests the (only) supported step-up: `/domains/forensic?stepup=report_publish`. */
export function isStepUpLaunch(url: URL): boolean {
  return url.pathname === `${LAUNCH_PREFIX}${STEPUP_APP}` && url.searchParams.get("stepup") === STEPUP_ACTION;
}

export const DEFAULT_LAUNCH_TARGETS: Readonly<Record<string, string>> = {
  dopams: "https://police-dopams.adssoftek.com",
  iqw: "https://police-complaints.adssoftek.com",
  forensic: "https://police-forensic.adssoftek.com",
  "social-media": "https://police-smmt.adssoftek.com",
  knowledge: "https://puda-kbase.adssoftek.com",
};

/**
 * How each destination app receives its SSO launch token. The optional third argument is the aud=kavach delegation
 * token (FR-008 §6.2); builders of other apps ignore it.
 */
const SSO_REDIRECT_BUILDERS: Readonly<Record<string, (target: string, token: string, dlg?: string) => string>> = {
  // KAVACH (FR-008 §6.2, OI-01a): launch token + aud=kavach delegation token, both in the fragment. kavach-ui's inline
  // pre-bundle script removes them from the URL; kavach-api keeps the delegation token server-side.
  kavach: (target, token, dlg) =>
    `${target.replace(/\/+$/, "")}/#sso=${encodeURIComponent(token)}&dlg=${encodeURIComponent(dlg ?? "")}`,
  // SPA apps read #sso= and exchange it for a local session via their API
  // (/api/v1/auth/platform-sso). The URL fragment is never sent to a server, so
  // the token stays out of access logs, proxies and Referer headers.
  dopams: (target, token) => `${target}/#sso=${encodeURIComponent(token)}`,
  forensic: (target, token) => `${target}/#sso=${encodeURIComponent(token)}`,
  "social-media": (target, token) => `${target}/#sso=${encodeURIComponent(token)}`,
  // IQW (FR-015 D-11): GET /sso serves a static page whose inline script scrubs
  // the fragment and POSTs the token to /sso — the token never reaches a query
  // string, access log or Referer.
  iqw: (target, token) => `${target}/sso#token=${encodeURIComponent(token)}`,
};

/**
 * Mints the EdDSA launch token for one destination (LLD FR-015 D-2): u = username (the opaque platform user_id only
 * when no username is known — destination apps map by exact username and refuse unknown subjects), j/postings from the
 * claims (FR-008 fills them; empty until then).
 */
export async function createSsoLaunchToken(
  claims: PlatformClaims,
  audience: string,
  signingKey: PlatformSigningKey,
  now: Date,
  username?: string,
  stepUp?: { at: number; sa: "report_publish" },
): Promise<{ token: string; nonce: string; exp: number }> {
  const extended = claims as PlatformClaims & {
    postings?: PostingClaim[];
    jurisdiction: PlatformClaims["jurisdiction"] & { paths?: string[] };
  };
  return mintLaunchToken(
    {
      u: username ?? claims.subject.user_id,
      d: claims.subject.display_name,
      p: claims.subject.persona,
      t: claims.subject.tenant_id,
      a: audience,
      j: extended.jurisdiction.paths ?? [],
      postings: extended.postings ?? [],
      ...(stepUp ? { at: stepUp.at, sa: stepUp.sa } : {}),
    },
    signingKey,
    now,
  );
}

export interface LaunchRouterOptions {
  apps?: readonly PlatformAppDefinition[];
  targets?: Readonly<Record<string, string>>;
  evidenceSink?: AdminEvidenceSink;
  now?: () => Date;
  /**
   * Platform Ed25519 signing key (PLATFORM_TOKEN_SIGNING_KEY). Without it no launch token is minted and the browser
   * is redirected to the destination without one (the destination then sends the user back to platform sign-in).
   */
  signingKey?: PlatformSigningKey;
  /**
   * DEMO MODE ONLY: allow any authenticated session to launch any launch-capable
   * app, bypassing the per-app entitlement decision (still recorded in evidence).
   * Never enable where real data is reachable.
   */
  demoAllowAllLaunches?: boolean;
  /** TTL of the aud=kavach delegation token minted at a kavach launch (DELEGATION_LAUNCH_TTL_SECONDS, ≤ 900, default 900). */
  delegationLaunchTtlSeconds?: number;
}

/** The only app whose launch also carries a delegation token (FR-008 §6.2). */
export const DELEGATION_LAUNCH_APP = "kavach";

/** DELEGATION_LAUNCH_TTL_SECONDS → seconds in 1..900 (default 900); anything else falls back to 900. */
export function delegationLaunchTtl(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw.trim())) return DELEGATION_TOKEN_TTL_SECONDS;
  const n = Number(raw);
  return n >= 1 && n <= DELEGATION_TOKEN_TTL_SECONDS ? n : DELEGATION_TOKEN_TTL_SECONDS;
}

/** Context the gateway supplies for a launch (lazy: only a kavach launch needs the delegation roles). */
export interface LaunchContext {
  /** the user's role-template id plus each active posting's role_template (FR-008 §6.2) */
  delegationRoles?: () => Promise<string[]>;
}

export function isLaunchRoute(pathname: string): boolean {
  return pathname.startsWith(LAUNCH_PREFIX);
}

export interface LaunchRouter {
  /** `mfaAtMs`: the session's last TOTP verification (epoch ms; FR-015 WP-5), undefined for pre-release sessions. */
  handle: (
    request: Request,
    claims: PlatformClaims | null,
    username?: string,
    mfaAtMs?: number,
    context?: LaunchContext,
  ) => Promise<Response | null>;
}

export function createLaunchRouter(options: LaunchRouterOptions = {}): LaunchRouter {
  const apps = options.apps ?? createPlatformAppRegistry();
  const targets = options.targets ?? DEFAULT_LAUNCH_TARGETS;
  const now = options.now ?? (() => new Date());

  const handle = async (
    request: Request,
    claims: PlatformClaims | null,
    username?: string,
    mfaAtMs?: number,
    context?: LaunchContext,
  ): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!isLaunchRoute(url.pathname)) {
      return null;
    }
    const slug = url.pathname.slice(LAUNCH_PREFIX.length).split("/")[0];
    const app = apps.find((entry) => entry.launch_url === `${LAUNCH_PREFIX}${slug}`);
    if (!app) {
      return htmlResponse(404, "Unknown application", `No platform application is registered at /domains/${escapeHtml(slug)}.`);
    }

    if (!claims) {
      // Not signed in — back to the shell's login screen. Relative Location:
      // behind the web proxy this response is served from the shell's origin.
      return new Response(null, { status: 302, headers: { location: "/" } });
    }

    const launchRequest = entitlementRequestForTenant(app, claims.subject.tenant_id);
    const decision = launchRequest
      ? evaluateEntitlement(claims, { ...launchRequest, serverVerified: true }, { now: now() })
      : null;
    const launchCapable = app.state !== "planned" && app.state !== "blocked";
    const allowed = options.demoAllowAllLaunches
      ? launchCapable
      : decision?.allowed === true && launchCapable;
    const reason =
      decision?.allowed === true
        ? decision.reason
        : options.demoAllowAllLaunches && launchCapable
          ? "DEMO_LAUNCH_OVERRIDE"
          : decision
            ? decision.reason
            : "NO_ENTITLEMENT_REQUEST";

    await options.evidenceSink?.append(
      launchDecisionEvidence({
        app,
        outcome: allowed ? "allow" : "deny",
        reason,
        // A step-up launch is recorded as such (FR-015 WP-5 audit trail).
        path: isStepUpLaunch(url) ? `${url.pathname}?stepup=${STEPUP_ACTION}` : url.pathname,
        claims,
        now: now(),
      }),
    );

    if (!allowed) {
      return htmlResponse(
        403,
        `Launch denied — ${escapeHtml(app.label)}`,
        `Your platform entitlements do not permit launching this application (reason: ${escapeHtml(reason)}). The decision has been recorded in the authorization ledger.`,
      );
    }

    const target = targets[slug];
    if (!target) {
      return htmlResponse(
        503,
        `${escapeHtml(app.label)} is not reachable yet`,
        "This application passed its launch gate but has no destination configured in this environment.",
      );
    }
    const ssoBuilder = SSO_REDIRECT_BUILDERS[slug];
    if (!options.signingKey || !ssoBuilder) {
      return new Response(null, { status: 302, headers: { location: target } });
    }
    // FR-015 WP-5 step-up launch: only forensic + report_publish. A TOTP older than 240 s (or a session without `ma`)
    // goes to the platform's re-verify dialog first; nothing is minted on that path.
    let stepUp: { at: number; sa: "report_publish" } | undefined;
    if (isStepUpLaunch(url)) {
      const nowMs = now().getTime();
      if (typeof mfaAtMs !== "number" || nowMs - mfaAtMs > STEPUP_MAX_MFA_AGE_MS) {
        const next = `${LAUNCH_PREFIX}${STEPUP_APP}?stepup=${STEPUP_ACTION}`;
        return new Response(null, {
          status: 302,
          headers: { location: `/?reverify=1&next=${encodeURIComponent(next)}`, "cache-control": "no-store" },
        });
      }
      stepUp = { at: Math.floor(mfaAtMs / 1000), sa: STEPUP_ACTION };
    }

    const mintedAt = now();
    const { token, nonce } = await createSsoLaunchToken(claims, slug, options.signingKey, mintedAt, username, stepUp);
    // FR-008 §6.2: a kavach launch also mints the aud=kavach delegation token in the same request (SU-DELEGATION-TOKEN
    // session mode): sub = the launch `u`, jurisdiction/postings = the launch scope, roles from the gateway.
    let delegation: { token: string; jti: string } | undefined;
    if (slug === DELEGATION_LAUNCH_APP) {
      const extended = claims as PlatformClaims & { postings?: PostingClaim[] };
      const roles = context?.delegationRoles ? await context.delegationRoles() : [];
      delegation = await mintDelegationToken(
        { username: username ?? claims.subject.user_id, postings: extended.postings ?? [], roles },
        DELEGATION_LAUNCH_APP,
        options.signingKey.key,
        options.signingKey.kid,
        mintedAt,
        options.delegationLaunchTtlSeconds ?? DELEGATION_TOKEN_TTL_SECONDS,
      );
    }
    // Log the jti only — never the token (INT-PLATFORM-SSO fragment hygiene).
    console.log(
      JSON.stringify({
        event: "platform_launch",
        app: slug,
        jti: nonce,
        ...(stepUp ? { sa: stepUp.sa } : {}),
        ...(delegation ? { dlg_jti: delegation.jti } : {}),
      }),
    );
    return new Response(null, {
      status: 302,
      headers: {
        location: ssoBuilder(target, token, delegation?.token),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  };

  return { handle };
}

function launchDecisionEvidence(input: {
  app: PlatformAppDefinition;
  outcome: "allow" | "deny";
  reason: string;
  path: string;
  claims: PlatformClaims;
  now: Date;
}): Readonly<AuthorizationDecisionEvidence> {
  return createAuthorizationDecisionEvidence({
    occurred_at: input.now.toISOString(),
    correlation_id: `launch-${randomUUID()}`,
    outcome: input.outcome,
    reason: input.reason,
    policy_version: "platform.app_launch.v1",
    entitlement_policy_version: "platform.entitlements.v1",
    path: input.path,
    action: `platform.launch.${input.app.id}`,
    claims_snapshot: {
      subject: input.claims.subject,
      session_id: input.claims.session_id,
      source_version: input.claims.source_version,
    },
    resource: {
      kind: "app_route",
      resource_id: input.app.id,
      source_system: input.app.domain,
      source_record_id: input.app.module,
      source_version: "platform.app_registry.v1",
      projection_version: "platform.app_registry.v1",
      source_status: "active",
      classification: "restricted",
      legal_hold_status: "none",
    },
    redaction_decision: {
      profile: "app-launch-v1",
      fields_redacted: [],
      storage_uri_exposed: false,
      reason: "redirect_only_no_domain_payload",
    },
    decision_inputs: {
      server_verified: true,
      claim_valid: true,
      policy_present: true,
      resource_complete: true,
      projection_fresh: true,
      source_active: true,
      redaction_complete: true,
      storage_uri_exposed: false,
      legal_hold_checked: true,
      jurisdiction_checked: true,
      assignment_checked: true,
      clearance_checked: true,
      purpose_checked: true,
      mfa_checked: true,
    },
  });
}

function htmlResponse(status: number, heading: string, body: string): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><title>${heading}</title>
<style>body{font-family:Inter,system-ui,sans-serif;background:#f4f6f8;color:#17202a;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;border:1px solid #d7dee8;border-radius:8px;max-width:460px;padding:28px}
h1{font-size:19px;color:#0b2e59}a{color:#0b2e59}</style></head>
<body><main><h1>${heading}</h1><p>${body}</p><p><a href="/">Back to the platform</a></p></main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
