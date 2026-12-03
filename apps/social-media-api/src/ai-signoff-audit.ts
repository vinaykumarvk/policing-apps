/**
 * Social Media wiring of the universal AI sign-off gate (LLD FR-012 §4.10, §8.2; FR-012-legacy §4–§6).
 *
 *  - auditSignoff: the domain-app audit adapter (LLD FR-012 §8.2) — one audit_log row per sign-off attempt
 *    (SIGNOFF_SUBMIT / SIGNOFF_DENIED), type change (AI_OUTPUT_TYPE_UPDATE), expiry sweep (AI_OUTPUT_EXPIRE) and raise
 *    (AI_OUTPUT_RAISE); detail never carries payloads, SQL rows or tokens.
 *  - registerSmAiSignoff: createDelegationAuth on /api/v1/ai-outputs* (before the session middleware) and the
 *    package routes API-SIGN-001..006 with the Social Media legacyStateRegistry.
 *  - legacyDeps: what every §5 legacy wrapper passes to runLegacySignoff (one code path with the generic routes).
 *  - startupRegistryCheck: FR-012-legacy §4.2 "startup check" — index.ts exits 1 when a trg_gate table has no handler.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { createDelegationAuth, createJwksResolver } from "@policing-platform/authz";
import {
  assertRegistryComplete,
  logAuditFailure,
  registerAiSignoffRoutes,
  resolveSignoffPrincipal,
  toSignoffError,
  type LegacySignoffDeps,
  type LegacyStateRegistry,
  type SignoffAuditEntry,
} from "@puda/ai-signoff";
import { pool } from "./db";
import { SM_LEGACY_REGISTRY } from "./ai-signoff-registry";

const APP = "social-media" as const;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function eventTypeOf(e: SignoffAuditEntry): string {
  if (e.action === "ai_output_type.update") return "AI_OUTPUT_TYPE_UPDATE";
  return e.outcome === "ALLOWED" ? "SIGNOFF_SUBMIT" : "SIGNOFF_DENIED";
}

/** LLD FR-012 §8.2 adapter: audit_log (entity ai_output, actor = the local account of the platform username). */
async function writeSignoffAudit(e: SignoffAuditEntry, db: Pick<Pool, "query"> = pool): Promise<void> {
  const resourceId = e.resource.split(":").slice(1).join(":");
  const entityId = UUID_RE.test(resourceId) ? resourceId : ZERO_UUID;
  const status = e.outcome === "ALLOWED" ? 200 : e.outcome === "ERROR" ? 500 : 403;
  await db.query(
    `INSERT INTO audit_log (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, ip_address, request_id, actor_role, response_status, created_at)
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
  await writeSignoffAudit(e, db).catch((err: unknown) => logAuditFailure("social-media", e.action, err));
}

/** ai_output.raise (api.openapi x-audit-action of the raise paths): ids and types only. */
type RaiseAudit = { outputId: string; outputType: string; subjectRef: string; requestedBy: string; requestId: string; actorUserId?: string | null };

async function writeRaiseAudit(r: RaiseAudit, db: Pick<Pool, "query">): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, request_id, response_status, created_at)
     VALUES ('ai_output', $1::uuid, 'AI_OUTPUT_RAISE', 'OFFICER', COALESCE($2::uuid, $3::uuid), $4::jsonb, $5, 200, NOW())`,
    [
      r.outputId,
      r.actorUserId && UUID_RE.test(r.actorUserId) ? r.actorUserId : null,
      ZERO_UUID,
      JSON.stringify({ action: "ai_output.raise", outputType: r.outputType, subjectRef: r.subjectRef, requestedBy: r.requestedBy }),
      r.requestId,
    ],
  );
}

/** ai_output.raise after the raise COMMITTED (own connection); failures logged (security review S-08). */
export async function auditRaise(r: RaiseAudit, db: Pick<Pool, "query"> = pool): Promise<void> {
  await writeRaiseAudit(r, db).catch((err: unknown) => logAuditFailure("social-media", "ai_output.raise", err));
}

/**
 * ai_output.raise INSIDE the caller's open transaction (security repair P12-R3): the audit row commits or rolls back
 * with the raise, so a rolled-back raise leaves no AI_OUTPUT_RAISE row. A SAVEPOINT keeps an audit write failure from
 * aborting the caller's transaction (it is logged with audit_write_failed_total instead).
 */
export async function auditRaiseInTx(r: RaiseAudit, client: Pick<PoolClient, "query">): Promise<void> {
  await client.query("SAVEPOINT ai_output_raise_audit");
  try {
    await writeRaiseAudit(r, client);
    await client.query("RELEASE SAVEPOINT ai_output_raise_audit");
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT ai_output_raise_audit");
    logAuditFailure("social-media", "ai_output.raise", err);
  }
}

/** Expiry sweep audit (ai_output.expire, count only). */
export async function auditExpired(n: number): Promise<void> {
  await pool
    .query(
      `INSERT INTO audit_log (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, response_status, created_at)
       VALUES ('ai_output', $1::uuid, 'AI_OUTPUT_EXPIRE', 'SYSTEM', $1::uuid, $2::jsonb, 200, NOW())`,
      [ZERO_UUID, JSON.stringify({ action: "ai_output.expire", expired: n })],
    )
    .catch((err: unknown) => {
      // security review S-08: an audit write failure is never silent (structured error log + metric name)
      console.error(JSON.stringify({ level: "error", app: "social-media", action: "ai_output.expire", metric: "audit_write_failed_total", error: (err as Error)?.message ?? String(err) }));
    });
}

export function legacyDeps(registry: LegacyStateRegistry = SM_LEGACY_REGISTRY): LegacySignoffDeps {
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
export function registerSmDelegationAuth(app: FastifyInstance): void {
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
export async function registerSmAiSignoff(app: FastifyInstance, registry: LegacyStateRegistry = SM_LEGACY_REGISTRY): Promise<void> {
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
  registry: LegacyStateRegistry = SM_LEGACY_REGISTRY,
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

/**
 * Error reply for the legacy routes' own (non-sign-off) statements: gate trigger codes (e.g. AI_GATE_ORIGIN_ONE_WAY on
 * an escalation_source relabel) and taxonomy SignoffErrors keep their contract status; anything else is a 500 without
 * developer text.
 */
export function sendGateError(reply: FastifyReply, err: unknown, log?: { error(o: unknown, m?: string): void }): FastifyReply {
  const e = toSignoffError(err);
  if (e.statusCode >= 500) log?.error(err, "legacy gate route failed");
  const message = e.statusCode >= 500 ? "An unexpected error occurred" : e.message;
  return reply.code(e.statusCode).send({ error: e.code, message, statusCode: e.statusCode });
}
