import { createServer } from "node:http";
import { Pool } from "pg";
import { createPlatformApp } from "./app";
import { ConfigError } from "../../../packages/authz/src";
import { createAuthGateway, type AuthGateway } from "./auth/gateway";
import { edgeMountsFromEnv, gatewayOptionsFromEnv } from "./auth/gateway-env";
import { describeMfaPolicy } from "./auth/mfa-policy";
import { createPgEvidenceStore } from "./auth/pg-evidence-store";
import { createPgIdentityStore } from "./auth/pg-identity-store";
import { createPgPostingStore } from "./auth/pg-posting-store";
import { createPgAppRoleStore } from "./auth/app-role-store";
import { createPgSessionStore } from "./auth/session-store";
import { createEvidenceProjectionService } from "./services/evidence-projection";
import { disabledRelay, startOutboxRelay, type PlatformRelay } from "./events/event-relay";
import { handleOutboxSweep } from "./events/outbox-sweep";
import { createDelegationTokensCallerGuard } from "./auth/internal-caller";
import { correlateNodeRequest } from "@puda/api-core";

const port = Number(process.env.PORT ?? 8080);
const fixedNow = process.env.PLATFORM_FIXED_NOW
  ? { now: () => new Date(process.env.PLATFORM_FIXED_NOW as string) }
  : {};

// Claims-issuer mode: active when a user store and session secret are
// configured. Without them the server runs claims-passthrough only (every
// request is denied downstream unless a trusted proxy injected claims).
let gateway: AuthGateway | null = null;
let evidenceStore: ReturnType<typeof createPgEvidenceStore> | null = null;
let gatewayPool: Pool | null = null;
// ADR-006 D-P4-4: audit.event.v1 rows in platform.event_outbox are published by the in-process api-core relay
// (EVENT_TRANSPORT unset → disabled, logged once; the server still starts).
let relay: PlatformRelay = disabledRelay;
if (process.env.DATABASE_URL && process.env.PLATFORM_SESSION_SECRET) {
  gatewayPool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
  relay = startOutboxRelay({ pool: gatewayPool });
  evidenceStore = createPgEvidenceStore(gatewayPool, { afterCommit: () => relay.kick() });
} else {
  console.log("platform-api: outbox relay disabled (no database: DATABASE_URL / PLATFORM_SESSION_SECRET not set)");
}
const internalAudience = (process.env.INTERNAL_OIDC_AUDIENCE ?? "").trim() || null;
// ADR-006 D-P7-5: caller kavach-api on POST /api/v1/platform/delegation-tokens (exchange mode), audience
// INTERNAL_CALLER_AUDIENCE, enforced only when INTERNAL_CALLER_AUTH=required.
const delegationTokensCallerGuard = createDelegationTokensCallerGuard();

/**
 * Gateway mode (LLD FR-015 §2.2): the Ed25519 signing key is mandatory. A missing or invalid
 * PLATFORM_TOKEN_SIGNING_KEY (or PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS) stops the process before it listens.
 */
async function initGateway(): Promise<void> {
  if (!gatewayPool || !evidenceStore) {
    return;
  }
  try {
    const gatewayOptions = await gatewayOptionsFromEnv(process.env, {
        store: createPgIdentityStore(gatewayPool),
        evidenceSink: evidenceStore,
        evidenceReader: evidenceStore,
        postingStore: createPgPostingStore(gatewayPool),
        // ADR-006 D-P1-4: platform-held domain roles (aud=kavach delegation roles, admin app-role routes).
        appRoleStore: createPgAppRoleStore(gatewayPool),
        // ADR-006 D-P1-3: platform-api is the only session holder (platform.platform_session).
        sessionStore: createPgSessionStore(gatewayPool),
        // LLD FR-008 D-2: the gateway (posting status, claims) uses the same clock as the platform app.
        ...(fixedNow.now ? { now: fixedNow.now } : {}),
      });
    if (gatewayOptions.mfaPolicy) console.log(describeMfaPolicy(gatewayOptions.mfaPolicy));
    gateway = createAuthGateway(gatewayOptions);
  } catch (err) {
    const variable = err instanceof ConfigError ? err.variable : "PLATFORM_TOKEN_SIGNING_KEY";
    console.error(`FATAL: ${variable} missing or invalid`);
    process.exit(1);
  }
  console.log("platform-api: claims issuer enabled (decision-evidence ledger on; EdDSA access tokens, TOTP required)");
}

// Fixture-backed pilot projections carry a fixed projected_at; against the
// real clock they trip the STALE_PROJECTION guard. For demo deployments an
// explicit TTL override keeps the synthetic projections readable.
const projectionTtlSeconds = Number(process.env.PLATFORM_PROJECTION_TTL_SECONDS ?? "");
const projectionOverrides =
  Number.isFinite(projectionTtlSeconds) && projectionTtlSeconds > 0
    ? {
        evidenceProjectionService: createEvidenceProjectionService({ projectionTtlSeconds }),
      }
    : {};

const app = createPlatformApp({
  ...fixedNow,
  // G-SEC-002: persist every platform allow/deny decision to the ledger.
  ...(evidenceStore ? { evidenceSink: evidenceStore } : {}),
  ...projectionOverrides,
  demoAllowAllLaunches: process.env.PLATFORM_DEMO_ALLOW_ALL_LAUNCHES === "true",
  // ADR-006 D-P6-2: /apps marks iqw / knowledge as edge-mounted (launch_mount) when PLATFORM_EDGE_MOUNTS lists them.
  edgeMounts: edgeMountsFromEnv(process.env.PLATFORM_EDGE_MOUNTS, () => undefined),
});

const server = createServer(async (req, res) => {
  // ADR-006 D-P7-1: request.id from a valid X-Request-Id or X-Correlation-Id (else generated), echoed on every reply as
  // both headers and set as correlation_id on this request's SERVER span. The W3C traceparent is continued by the
  // api-core telemetry preload (CMD --import dist/packages/api-core/src/telemetry/register.js).
  correlateNodeRequest(req, res);
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const method = req.method ?? "GET";
    const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks);
    const protocol = req.headers["x-forwarded-proto"] ?? "http";
    const host = req.headers.host ?? `platform-api:${port}`;
    const headers = new Headers(req.headers as HeadersInit);

    // Never trust caller-supplied claim headers on this ingress: claims enter
    // only via the session gateway below.
    headers.delete("x-platform-claims");
    headers.delete("x-platform-claims-verified");

    const url = `${String(protocol)}://${host}${req.url ?? "/"}`;

    // POST /internal/outbox/sweep: Cloud Scheduler OIDC only — never the claims gateway or the app routes.
    const sweepResponse = await handleOutboxSweep(new Request(url, { method, headers }), { audience: internalAudience, sweep: () => relay.sweep() });
    if (sweepResponse) {
      await writeResponse(res, sweepResponse);
      return;
    }

    // ADR-006 D-P7-5: the delegation-token exchange admits only kavach-api's ID token when INTERNAL_CALLER_AUTH=required.
    const callerRefusal = await delegationTokensCallerGuard(new Request(url, { method, headers }));
    if (callerRefusal) {
      await writeResponse(res, callerRefusal);
      return;
    }

    if (gateway) {
      const authResponse = await gateway.handleAuthRoute(
        new Request(url, { method, headers, body }),
      );
      if (authResponse) {
        await writeResponse(res, authResponse);
        return;
      }
      const launchResponse = await gateway.handleLaunchRoute(
        new Request(url, { method, headers }),
      );
      if (launchResponse) {
        await writeResponse(res, launchResponse);
        return;
      }
      const claimHeaders = await gateway.claimsHeadersFor(new Request(url, { method, headers }));
      if (claimHeaders) {
        for (const [key, value] of Object.entries(claimHeaders)) {
          headers.set(key, value);
        }
      }
    }

    const response = await app.fetch(new Request(url, { method, headers, body }));
    await writeResponse(res, response);
  } catch {
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: { code: "PLATFORM_API_REQUEST_FAILED" } }));
  }
});

void initGateway().then(() => server.listen(port, "0.0.0.0"));

async function writeResponse(
  res: import("node:http").ServerResponse,
  response: Response,
): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key !== "set-cookie") res.setHeader(key, value);
  });
  // P1-03 logout clears several cookies: every Set-Cookie must reach the client as its own header line.
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  res.end(Buffer.from(await response.arrayBuffer()));
}
