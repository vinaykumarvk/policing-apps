/**
 * Forensic wiring of the universal AI sign-off gate (LLD FR-012 §4.10, §8.2; FR-012-legacy §4–§6).
 *
 *  - auditSignoff: the domain-app audit adapter (LLD FR-012 §8.2) — one audit_event row per sign-off attempt
 *    (SIGNOFF_SUBMIT / SIGNOFF_DENIED), type change (AI_OUTPUT_TYPE_UPDATE), expiry sweep (AI_OUTPUT_EXPIRE) and raise
 *    (AI_OUTPUT_RAISE); detail never carries payloads, SQL rows or tokens.
 *  - registerForensicAiSignoff: createDelegationAuth on /api/v1/ai-outputs* (before the session middleware) and the
 *    package routes API-SIGN-001..006 with the Forensic legacyStateRegistry.
 *  - legacyDeps: what every §5 legacy wrapper passes to runLegacySignoff (one code path with the generic routes).
 *  - startupRegistryCheck: FR-012-legacy §4.2 "startup check" — index.ts exits 1 when a trg_gate table has no handler.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { createDelegationAuth, createJwksResolver } from "@policing-platform/authz";
import {
  assertRegistryComplete,
  logAuditFailure,
  registerAiSignoffRoutes,
  resolveSignoffPrincipal,
  type LegacySignoffDeps,
  type LegacyStateRegistry,
  type SignoffAuditEntry,
} from "@puda/ai-signoff";
import { pool } from "./db";
import { FORENSIC_LEGACY_REGISTRY } from "./ai-signoff-registry";

const APP = "forensic" as const;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function eventTypeOf(e: SignoffAuditEntry): string {
  if (e.action === "ai_output_type.update") return "AI_OUTPUT_TYPE_UPDATE";
  return e.outcome === "ALLOWED" ? "SIGNOFF_SUBMIT" : "SIGNOFF_DENIED";
}

/** LLD FR-012 §8.2 adapter: audit_event (entity ai_output, actor = the local account of the platform username). */
async function writeSignoffAudit(e: SignoffAuditEntry, db: Pick<Pool, "query"> = pool): Promise<void> {
  const resourceId = e.resource.split(":").slice(1).join(":");
  const entityId = UUID_RE.test(resourceId) ? resourceId : ZERO_UUID;
  const status = e.outcome === "ALLOWED" ? 200 : e.outcome === "ERROR" ? 500 : 403;
  await db.query(
    `INSERT INTO audit_event (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, ip_address, request_id, actor_role, response_status, created_at)
     VALUES ('ai_output', $1::uuid, $2, 'OFFICER',
             COALESCE((SELECT user_id FROM user_account WHERE username = $3 LIMIT 1), $4::uuid),
             $5::jsonb, NULL, $6, NULL, $7, NOW())`,
    [
      entityId,
      eventTypeOf(e),
      e.actorUserId,
      ZERO_UUID,
      JSON.stringify({ ...e.detail, action: e.action, outcome: e.outcome, resource: e.resource, actor: e.actorUserId, scopePaths: e.scopePaths }),
      e.requestId,
      status,
    ],
  );
}

/**
 * LLD FR-012 §8.2 adapter, never silent (security repair P12-R3, extends S-08 to the sign-off path): a failed audit write
 * after a committed sign-off is logged as a structured error with the metric name `audit_write_failed_total`.
 */
export async function auditSignoff(e: SignoffAuditEntry, db: Pick<Pool, "query"> = pool): Promise<void> {
  await writeSignoffAudit(e, db).catch((err: unknown) => logAuditFailure("forensic", e.action, err));
}

/** ai_output.raise (api.openapi x-audit-action of the raise paths): ids and types only. */
export async function auditRaise(
  r: { outputId: string; outputType: string; subjectRef: string; requestedBy: string; requestId: string; actorUserId?: string | null },
  db: Pick<Pool, "query"> = pool,
): Promise<void> {
  await db
    .query(
      `INSERT INTO audit_event (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, request_id, response_status, created_at)
       VALUES ('ai_output', $1::uuid, 'AI_OUTPUT_RAISE', 'OFFICER', COALESCE($2::uuid, $3::uuid), $4::jsonb, $5, 200, NOW())`,
      [
        r.outputId,
        r.actorUserId && UUID_RE.test(r.actorUserId) ? r.actorUserId : null,
        ZERO_UUID,
        JSON.stringify({ action: "ai_output.raise", outputType: r.outputType, subjectRef: r.subjectRef, requestedBy: r.requestedBy }),
        r.requestId,
      ],
    )
    .catch((err: unknown) => {
      // security review S-08: an audit write failure is never silent (structured error log + metric name)
      console.error(JSON.stringify({ level: "error", app: "forensic", action: "ai_output.raise", metric: "audit_write_failed_total", error: (err as Error)?.message ?? String(err) }));
    });
}

/** Expiry sweep audit (ai_output.expire, count only). */
export async function auditExpired(n: number): Promise<void> {
  await pool
    .query(
      `INSERT INTO audit_event (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, response_status, created_at)
       VALUES ('ai_output', $1::uuid, 'AI_OUTPUT_EXPIRE', 'SYSTEM', $1::uuid, $2::jsonb, 200, NOW())`,
      [ZERO_UUID, JSON.stringify({ action: "ai_output.expire", expired: n })],
    )
    .catch((err: unknown) => {
      // security review S-08: an audit write failure is never silent (structured error log + metric name)
      console.error(JSON.stringify({ level: "error", app: "forensic", action: "ai_output.expire", metric: "audit_write_failed_total", error: (err as Error)?.message ?? String(err) }));
    });
}

export function legacyDeps(registry: LegacyStateRegistry = FORENSIC_LEGACY_REGISTRY): LegacySignoffDeps {
  return { app: APP, pool, legacyStateRegistry: registry, audit: (e) => auditSignoff(e) };
}

async function findLocalUser(username: string) {
  const r = await pool.query(
    `SELECT user_id, user_type, unit_id FROM user_account WHERE username = $1 AND is_active IS NOT FALSE LIMIT 1`,
    [username],
  );
  const u = r.rows[0];
  return u ? { userId: u.user_id as string, userType: u.user_type as string, unitId: (u.unit_id as string | null) ?? null } : null;
}

/**
 * Delegation hook (must be registered BEFORE the session auth middleware) — SU-DELEGATION-TOKEN createDelegationAuth.
 */
export function registerForensicDelegationAuth(app: FastifyInstance): void {
  const hook = createDelegationAuth(APP, {
    jwks: createJwksResolver({
      publicKeysJson: process.env.PLATFORM_TOKEN_PUBLIC_KEYS,
      jwksUrl: process.env.PLATFORM_TOKEN_JWKS_URL,
      cacheSeconds: Number(process.env.PLATFORM_TOKEN_JWKS_CACHE_SECONDS ?? 300),
    }),
    routePrefix: "/api/v1/ai-outputs",
    findLocalUser,
    log: app.log,
  });
  app.addHook("onRequest", hook as unknown as (req: FastifyRequest, reply: import("fastify").FastifyReply) => Promise<void>);
}

/** Package routes API-SIGN-001..006 (after the session middleware). The registry DB check runs in index.ts. */
export async function registerForensicAiSignoff(app: FastifyInstance, registry: LegacyStateRegistry = FORENSIC_LEGACY_REGISTRY): Promise<void> {
  // principalOf is synchronous: resolve the session principal (platform username) before the handler runs.
  app.addHook("preHandler", async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/api/v1/ai-outputs" || path.startsWith("/api/v1/ai-outputs/") || path.startsWith("/api/v1/ai-output-types")) {
      await resolveSignoffPrincipal(pool, req);
    }
  });
  await registerAiSignoffRoutes(app, {
    app: APP,
    pool,
    legacyStateRegistry: registry,
    audit: (e) => auditSignoff(e),
    principalOf: (req) => req.signoffPrincipal ?? null,
    checkRegistryAtStartup: false,
  });
}

/** FR-012-legacy §4.2 startup check: refuse to start (exit 1) when a trg_gate table has no LegacyStateHandler. */
export async function startupRegistryCheck(
  registry: LegacyStateRegistry = FORENSIC_LEGACY_REGISTRY,
  db: Pick<Pool, "query"> = pool,
  exit: (code: number) => never | void = (c) => process.exit(c),
  log: { error(obj: object, msg?: string): void } = console as unknown as { error(obj: object, msg?: string): void },
): Promise<boolean> {
  try {
    await assertRegistryComplete(registry, APP, db);
    return true;
  } catch (err) {
    log.error({ app: APP, code: "INTERNAL_ERROR", error: (err as Error).message }, "sign-off registry incomplete — refusing to start");
    exit(1);
    return false;
  }
}
