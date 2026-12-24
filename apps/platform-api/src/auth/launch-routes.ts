// App-launch handoff: /domains/<app> validates the platform session, evaluates
// the tenant-aware entitlement (recording decision evidence), and redirects the
// browser to the destination application. This is the cloud equivalent of the
// local stack's nginx /domains/* routes.
//
// ADR-006 P1-07: the redirect carries no token. Before navigating here, the platform shell requests the destination's
// access token (POST /api/v1/platform/auth/token {audience} sets cookie pp_at_<audience>, D-P1-2); a destination
// reached without one sends the browser to platform-web /login?return_to=<url>.
// ADR-006 P2-03 (D-P2-4): dopams, forensic, social-media and kavach redirect to their same-origin mount (/dopams/,
// /forensic/, /social/, /kavach/); only the external apps (iqw, knowledge) have configurable absolute targets.
// ADR-006 P6-02 (D-P6-2): iqw and knowledge launch to /iqw/ and /knowledge/ when PLATFORM_EDGE_MOUNTS lists them.
import { randomUUID } from "node:crypto";
import {
  createAuthorizationDecisionEvidence,
  type AuthorizationDecisionEvidence,
} from "../../../../packages/audit-ledger/src";
import { evaluateEntitlement, type PlatformClaims } from "../../../../packages/authz/src";
import {
  createPlatformAppRegistry,
  entitlementRequestForTenant,
  type PlatformAppDefinition,
} from "../app-registry";
import type { AdminEvidenceSink } from "./admin-routes";

const LAUNCH_PREFIX = "/domains/";

/**
 * FR-015 WP-5 (D-9): the only step-up launch is app `forensic`, action `report_publish`. Any other `stepup` value or
 * app is a normal launch. The step-up itself is the access token's stepup_at claim (D-P1-5).
 */
const STEPUP_APP = "forensic";
const STEPUP_ACTION = "report_publish";
/** A step-up launch needs a TOTP verified at most this long ago (else the user re-verifies first). */
export const STEPUP_MAX_MFA_AGE_MS = 240_000;

/** Whether this launch URL requests the (only) supported step-up: `/domains/forensic?stepup=report_publish`. */
export function isStepUpLaunch(url: URL): boolean {
  return url.pathname === `${LAUNCH_PREFIX}${STEPUP_APP}` && url.searchParams.get("stepup") === STEPUP_ACTION;
}

/**
 * ADR-006 D-P2-4: the mounted domains launch to their same-origin mount behind the platform-web edge (D-P2-1 mount
 * table). Fixed in code: no environment variable can point a mounted domain at another host.
 */
export const MOUNTED_LAUNCH_TARGETS: Readonly<Record<string, string>> = {
  dopams: "/dopams/",
  forensic: "/forensic/",
  "social-media": "/social/",
  kavach: "/kavach/",
  raise112: "/raise112/",
};

/** External apps keep their own hosts until ADR phase 6 (D-P2-8); PLATFORM_LAUNCH_TARGETS may override only these. */
export const DEFAULT_LAUNCH_TARGETS: Readonly<Record<string, string>> = {
  iqw: "https://police-complaints.adssoftek.com",
  knowledge: "https://puda-kbase.adssoftek.com",
};

/**
 * ADR-006 D-P6-2 (closes D-P2-8): the external apps' same-origin mounts behind the platform-web edge. A mount is used
 * only when the deployment says the edge serves it (PLATFORM_EDGE_MOUNTS, gateway-env.ts); otherwise the app keeps its
 * external target above.
 */
export const EXTERNAL_MOUNT_TARGETS: Readonly<Record<string, string>> = {
  iqw: "/iqw/",
  knowledge: "/knowledge/",
};

/** Whether `slug` is one of the mounted domains whose launch target is fixed in code (D-P2-4). */
export function isMountedLaunchSlug(slug: string): boolean {
  return Object.prototype.hasOwnProperty.call(MOUNTED_LAUNCH_TARGETS, slug);
}

/** Whether `slug` is an external app that can be served at an edge mount (D-P6-2). */
export function isExternalMountSlug(slug: string): boolean {
  return Object.prototype.hasOwnProperty.call(EXTERNAL_MOUNT_TARGETS, slug);
}

/** The edge mount of an external app when that mount is configured, else null. */
export function externalMountFor(slug: string, edgeMounts?: readonly string[]): string | null {
  return isExternalMountSlug(slug) && (edgeMounts ?? []).includes(slug) ? EXTERNAL_MOUNT_TARGETS[slug] : null;
}

/**
 * The effective launch targets: the external defaults, then the configured overrides for external apps only, then the
 * edge mounts of the external apps the edge serves (D-P6-2), then the fixed mounts. Configured entries for a mounted
 * domain are dropped (gateway-env.ts warns about them at startup).
 */
export function resolveLaunchTargets(
  configured?: Readonly<Record<string, string>>,
  edgeMounts?: readonly string[],
): Readonly<Record<string, string>> {
  const external: Record<string, string> = { ...DEFAULT_LAUNCH_TARGETS };
  for (const [slug, target] of Object.entries(configured ?? {})) {
    if (!isMountedLaunchSlug(slug)) external[slug] = target;
  }
  for (const slug of edgeMounts ?? []) {
    const mount = externalMountFor(slug, edgeMounts);
    if (mount) external[slug] = mount;
  }
  return { ...external, ...MOUNTED_LAUNCH_TARGETS };
}

export interface LaunchRouterOptions {
  apps?: readonly PlatformAppDefinition[];
  targets?: Readonly<Record<string, string>>;
  /** External apps (iqw, knowledge) the edge serves at /<slug>/ (PLATFORM_EDGE_MOUNTS, D-P6-2). */
  edgeMounts?: readonly string[];
  evidenceSink?: AdminEvidenceSink;
  now?: () => Date;
  /**
   * DEMO MODE ONLY: allow any authenticated session to launch any launch-capable
   * app, bypassing the per-app entitlement decision (still recorded in evidence).
   * Never enable where real data is reachable.
   */
  demoAllowAllLaunches?: boolean;
}

export function isLaunchRoute(pathname: string): boolean {
  return pathname.startsWith(LAUNCH_PREFIX);
}

export interface LaunchRouter {
  /** `mfaAtMs`: the session's last TOTP verification (epoch ms; FR-015 WP-5), undefined when there is none. */
  handle: (request: Request, claims: PlatformClaims | null, mfaAtMs?: number) => Promise<Response | null>;
}

export function createLaunchRouter(options: LaunchRouterOptions = {}): LaunchRouter {
  const apps = options.apps ?? createPlatformAppRegistry();
  const targets = resolveLaunchTargets(options.targets, options.edgeMounts);
  const now = options.now ?? (() => new Date());

  const handle = async (request: Request, claims: PlatformClaims | null, mfaAtMs?: number): Promise<Response | null> => {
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
    // FR-015 WP-5 step-up launch: a TOTP older than 240 s (or none) goes to the platform's re-verify dialog first.
    if (isStepUpLaunch(url)) {
      const nowMs = now().getTime();
      if (typeof mfaAtMs !== "number" || nowMs - mfaAtMs > STEPUP_MAX_MFA_AGE_MS) {
        const next = `${LAUNCH_PREFIX}${STEPUP_APP}?stepup=${STEPUP_ACTION}`;
        return new Response(null, {
          status: 302,
          headers: { location: `/?reverify=1&next=${encodeURIComponent(next)}`, "cache-control": "no-store" },
        });
      }
    }
    console.log(JSON.stringify({ event: "platform_launch", app: slug }));
    return new Response(null, {
      status: 302,
      headers: { location: target, "cache-control": "no-store", "referrer-policy": "no-referrer" },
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
