/**
 * Domain-app sign-off client (ADR-006 P3 D-P3-6; LLD FR-012 §4.10, §8.2; FR-012-legacy §4–§6).
 *
 * The plumbing every domain API (dopams, forensic, social-media) shares around its legacyStateRegistry:
 *  - the signer's local account (localUserId / localActor) and the workflow transition on the sign-off client
 *    (transitionOrThrow, with the app's own failure → taxonomy policy);
 *  - refuseIfAlreadySigned (an approved row linked to a signed output has nothing pending);
 *  - createDomainSignoff: the §8.2 audit adapter (SIGNOFF_SUBMIT / SIGNOFF_DENIED / AI_OUTPUT_TYPE_UPDATE /
 *    AI_OUTPUT_RAISE / AI_OUTPUT_EXPIRE rows in the app's audit table), legacyDeps, the delegation hook, the package
 *    routes API-SIGN-001..006 and the FR-012-legacy §4.2 startup registry check;
 *  - sendGateError for the legacy routes' own statements.
 * Domain table SQL (handlers, payloads, transitions) stays in the apps; everything here is parameterised by app id,
 * audit table and transition names.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { SIGNOFF_HTTP, SignoffError, signoffError, toSignoffError } from "./errors";
import { resolveSignoffPrincipal, type LegacySignoffDeps } from "./legacy";
import type { AppId } from "./migrations";
import { assertRegistryComplete } from "./registry";
import { logAuditFailure, registerAiSignoffRoutes } from "./routes";
import type { LegacyStateRegistry, SignoffAuditEntry } from "./types";

export type DomainAppId = Exclude<AppId, "kavach">;
type Queryable = Pick<PoolClient, "query">;

export const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── signer's local account ───────────────────────────────────────────────────────────────────────────────────────

/** Local account id of the signer's platform username (approved_by / confirmed_by are uuid FKs); null when none. */
export async function localUserId(client: Queryable, username: string): Promise<string | null> {
  const r = await client.query(`SELECT user_id FROM user_account WHERE username = $1 LIMIT 1`, [username]);
  return (r.rows[0]?.user_id as string | undefined) ?? null;
}

export interface LocalActor {
  userId: string;
  roles: string[];
}

/**
 * The signer's ACTIVE local account (by platform username, LLD FR-012 D-1) and its role keys (workflow guards).
 * `caseInsensitive`: match lower(username) (social-media). No account → 403 FORBIDDEN (rolls the sign-off back).
 */
export async function localActor(client: Queryable, username: string, opts: { caseInsensitive?: boolean } = {}): Promise<LocalActor> {
  const match = opts.caseInsensitive ? "lower(u.username) = lower($1)" : "u.username = $1";
  const r = await client.query(
    `SELECT u.user_id, COALESCE(array_agg(r.role_key) FILTER (WHERE r.role_key IS NOT NULL), '{}') AS roles
       FROM user_account u LEFT JOIN user_role ur ON ur.user_id = u.user_id LEFT JOIN role r ON r.role_id = ur.role_id
      WHERE ${match} AND u.is_active IS NOT FALSE GROUP BY u.user_id LIMIT 1`,
    [username],
  );
  if (!r.rows[0]) throw signoffError("FORBIDDEN", "No local account for the signer");
  return { userId: r.rows[0].user_id, roles: r.rows[0].roles as string[] };
}

// ── workflow transition on the sign-off client ───────────────────────────────────────────────────────────────────

export interface TransitionResult {
  success: boolean;
  newStateId?: string;
  error?: string;
}

/** The app's workflow-bridge executeTransition (positional, as every domain bridge exports it). */
export type ExecuteTransition = (
  entityId: string,
  entityType: string,
  transitionId: string,
  actorUserId: string,
  actorType: string,
  actorRoles: string[],
  remarks?: string,
  payload?: Record<string, unknown>,
  existingClient?: PoolClient,
) => Promise<TransitionResult>;

/** Engine failure (result.error) → the error thrown inside the sign-off transaction. */
export type TransitionFailurePolicy = (error: string | undefined) => Error;

const P0001_PREFIX = /^(AI_GATE_[A-Z_]+|AI_SIGNOFF_[A-Z_]+|AUDIT_APPEND_ONLY)\b/;

/**
 * Failure policies of the three domain apps (kept distinct: same error codes and messages as before D-P3-6).
 *  - taxonomy: engine codes → taxonomy codes; a gate refusal message 'AI_GATE_*: …' → its own code; else INTERNAL_ERROR.
 *  - fixedMessages: engine codes → taxonomy codes with fixed messages; anything else → 409 CONFLICT.
 *  - gateAware: gate / sign-off trigger messages re-thrown as P0001 (SU-DB-ERROR-MAPPER maps them); else 409 CONFLICT.
 */
export const TRANSITION_FAILURE_POLICIES: Readonly<Record<"taxonomy" | "fixedMessages" | "gateAware", TransitionFailurePolicy>> = {
  taxonomy(error) {
    const err = error ?? "";
    if (err === "ENTITY_NOT_FOUND") return signoffError("NOT_FOUND");
    if (err === "TRANSITION_NOT_FOUND" || err === "INVALID_STATE") return signoffError(err);
    if (err === "UNAUTHORIZED_ROLE" || err === "UNAUTHORIZED_ACTOR_TYPE" || err === "INVALID_TRIGGER") return signoffError("FORBIDDEN");
    const code = err.split(":")[0].trim();
    if (/^[A-Z_]+$/.test(code) && SIGNOFF_HTTP[code] !== undefined) return signoffError(code);
    return signoffError("INTERNAL_ERROR");
  },
  fixedMessages(error) {
    switch (error) {
      case "TRANSITION_NOT_FOUND":
        return signoffError("TRANSITION_NOT_FOUND", "Transition not found");
      case "INVALID_STATE":
        return signoffError("INVALID_STATE", "Transition is not allowed from the current state");
      case "ENTITY_NOT_FOUND":
        return signoffError("NOT_FOUND", "Not found");
      case "GUARD_FAILED":
      case "UNAUTHORIZED_ROLE":
      case "UNAUTHORIZED_ACTOR_TYPE":
      case "FORBIDDEN":
        return signoffError("FORBIDDEN", "Your role may not perform this transition");
      default:
        return signoffError("CONFLICT", "Transition failed");
    }
  },
  gateAware(error) {
    const err = error ?? "TRANSITION_FAILED";
    if (P0001_PREFIX.test(err)) return Object.assign(new Error(err), { code: "P0001" });
    if (err === "ENTITY_NOT_FOUND") return signoffError("NOT_FOUND");
    if (err === "TRANSITION_NOT_FOUND" || err === "INVALID_STATE") return signoffError(err);
    if (/GUARD|ROLE|ACTOR/.test(err)) return signoffError("FORBIDDEN", "Your role may not perform this transition");
    return new SignoffError("CONFLICT", 409, "The transition could not be applied");
  },
};

export interface TransitionOnClient {
  entityId: string;
  entityType: string;
  transitionId: string;
  actor: LocalActor;
  remarks?: string;
}

/**
 * Workflow transition on the sign-off's PoolClient (commits or rolls back with the sign-off), actor type OFFICER.
 * The engine reports failures as results; `policy` turns them into the thrown error. Returns the new state id.
 */
export async function transitionOrThrow(
  execute: ExecuteTransition,
  client: PoolClient,
  t: TransitionOnClient,
  policy: TransitionFailurePolicy,
): Promise<string | undefined> {
  const res = await execute(t.entityId, t.entityType, t.transitionId, t.actor.userId, "OFFICER", t.actor.roles, t.remarks, undefined, client);
  if (!res.success) throw policy(res.error);
  return res.newStateId;
}

// ── legacy rows ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A row that is approved AND linked to an output that was already signed has had its gated approval: there is nothing
 * pending to sign (409 AI_SIGNOFF_NOT_PENDING instead of a second approval). Rows approved before migration 002 (link
 * NULL) may still be signed retroactively (lazy raise without linking).
 */
export async function refuseIfAlreadySigned(client: Queryable, approved: boolean, linkId: string | null | undefined): Promise<void> {
  if (!approved || !linkId) return;
  const r = await client.query(`SELECT status FROM ai_output WHERE output_id = $1::uuid`, [linkId]);
  const st = r.rows[0]?.status as string | undefined;
  if (st === "SIGNED_CONCUR" || st === "SIGNED_MODIFIED") throw signoffError("AI_SIGNOFF_NOT_PENDING");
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

// ── audit adapter + route wiring ─────────────────────────────────────────────────────────────────────────────────

/** The domain DB's audit table (dopams / forensic: audit_event; social-media: audit_log). */
export const DOMAIN_AUDIT_TABLES = ["audit_event", "audit_log"] as const;
export type DomainAuditTable = (typeof DOMAIN_AUDIT_TABLES)[number];

export interface RaiseAudit {
  outputId: string;
  outputType: string;
  subjectRef: string;
  requestedBy: string;
  requestId: string;
  actorUserId?: string | null;
}

/**
 * @policing-platform/authz delegation factories, injected by the app (this package does not depend on authz; the authz
 * functions are assignable — method syntax keeps the parameter check bivariant).
 */
export interface DelegationAuthFactories {
  createDelegationAuth(
    app: DomainAppId,
    opts: {
      jwks: never;
      routePrefix: "/api/v1/ai-outputs";
      findLocalUser: (username: string) => Promise<{ userId: string; userType: string; unitId: string | null } | null>;
      log: FastifyInstance["log"];
    },
  ): unknown;
  createJwksResolver(opts: { publicKeysJson?: string; jwksUrl?: string; cacheSeconds?: number }): unknown;
}

export interface DomainSignoffConfig {
  app: DomainAppId;
  pool: Pool;
  auditTable: DomainAuditTable;
  registry: LegacyStateRegistry;
  authz: DelegationAuthFactories;
  /** process env for the platform token keys (default process.env) */
  env?: NodeJS.ProcessEnv;
  /** ADR-006 D-P4-4: emit audit.event.v1 for every audit row this adapter writes, in the row's transaction */
  auditEvents?: DomainAuditEvents;
}

/** One audit row written by the sign-off adapter, as the app's audit.event.v1 enqueue needs it. */
export interface DomainAuditRow {
  auditId: string;
  /** SIGNOFF_SUBMIT | SIGNOFF_DENIED | AI_OUTPUT_TYPE_UPDATE | AI_OUTPUT_RAISE | AI_OUTPUT_EXPIRE */
  eventType: string;
  /** signoff.submit | ai_output_type.update | ai_output.raise | ai_output.expire */
  action: string;
  outcome: "ALLOWED" | "DENIED" | "ERROR";
  entityType: "ai_output";
  entityId: string;
  /** the principal's platform username / local user id; null → the service acted */
  actor: string | null;
  scopePaths: string[];
  requestId: string | null;
}

/**
 * The app's audit-event hook: `inTransaction` makes the audit row and the outbox row commit together (a pool → own
 * transaction; a client → savepoint in the caller's transaction); `enqueue` writes audit.event.v1 on that client.
 */
export interface DomainAuditEvents {
  /** primary key column of the audit table (dopams / social-media audit_id, forensic audit_event_id) */
  idColumn: string;
  inTransaction<T>(db: Queryable | Pick<Pool, "query">, fn: (client: Queryable) => Promise<T>): Promise<T>;
  enqueue(client: Queryable, row: DomainAuditRow): Promise<unknown>;
  afterCommit?(): void;
}

type ErrorLog = { error(obj: object, msg?: string): void };

export interface DomainSignoff {
  /** LLD FR-012 §8.2 adapter: one audit row per sign-off attempt / type change; a failed write is logged, never thrown. */
  auditSignoff(e: SignoffAuditEntry, db?: Pick<Pool, "query">): Promise<void>;
  /** ai_output.raise after the raise COMMITTED (own connection); failures logged (security review S-08). */
  auditRaise(r: RaiseAudit, db?: Pick<Pool, "query">): Promise<void>;
  /** ai_output.raise INSIDE the caller's open transaction, behind a SAVEPOINT (security repair P12-R3). */
  auditRaiseInTx(r: RaiseAudit, client: Queryable): Promise<void>;
  /** Expiry sweep audit (ai_output.expire, count only). */
  auditExpired(n: number): Promise<void>;
  /** What every §5 legacy wrapper passes to runLegacySignoff (one code path with the generic routes). */
  legacyDeps(registry?: LegacyStateRegistry): LegacySignoffDeps;
  /** SU-DELEGATION-TOKEN createDelegationAuth on /api/v1/ai-outputs* — register BEFORE the session middleware. */
  registerDelegationAuth(app: FastifyInstance): void;
  /** Package routes API-SIGN-001..006 (after the session middleware); the registry DB check runs at startup instead. */
  registerRoutes(app: FastifyInstance, registry?: LegacyStateRegistry): Promise<void>;
  /** FR-012-legacy §4.2: refuse to start (exit 1) when a trg_gate table has no LegacyStateHandler. */
  startupRegistryCheck(
    registry?: LegacyStateRegistry,
    db?: Pick<Pool, "query">,
    exit?: (code: number) => never | void,
    log?: ErrorLog,
  ): Promise<boolean>;
}

function eventTypeOf(e: SignoffAuditEntry): string {
  if (e.action === "ai_output_type.update") return "AI_OUTPUT_TYPE_UPDATE";
  return e.outcome === "ALLOWED" ? "SIGNOFF_SUBMIT" : "SIGNOFF_DENIED";
}

const isSignoffPath = (path: string) => path === "/api/v1/ai-outputs" || path.startsWith("/api/v1/ai-outputs/") || path.startsWith("/api/v1/ai-output-types");

export function createDomainSignoff(cfg: DomainSignoffConfig): DomainSignoff {
  const { app: APP, pool } = cfg;
  if (!DOMAIN_AUDIT_TABLES.includes(cfg.auditTable)) throw new Error("createDomainSignoff: unknown audit table");
  const T = cfg.auditTable;
  const ev = cfg.auditEvents;
  if (ev && !/^[a-z_][a-z0-9_]{0,62}$/.test(ev.idColumn)) throw new Error("createDomainSignoff: invalid auditEvents.idColumn");

  /**
   * One audit row. With cfg.auditEvents the row (RETURNING its id) and its audit.event.v1 commit together; the relay is
   * kicked after a transaction this adapter owns (inside the caller's transaction the caller's commit decides).
   */
  async function insertAudit(
    db: Queryable | Pick<Pool, "query">,
    sql: string,
    params: unknown[],
    row: Omit<DomainAuditRow, "auditId">,
    ownTx: boolean,
  ): Promise<void> {
    if (!ev) {
      await db.query(sql, params);
      return;
    }
    await ev.inTransaction(db, async (client) => {
      const r = await client.query(`${sql} RETURNING ${ev.idColumn} AS audit_id`, params);
      await ev.enqueue(client, { ...row, auditId: String(r.rows[0].audit_id) });
    });
    if (ownTx) ev.afterCommit?.();
  }

  async function writeSignoffAudit(e: SignoffAuditEntry, db: Pick<Pool, "query">): Promise<void> {
    const resourceId = e.resource.split(":").slice(1).join(":");
    const entityId = UUID_RE.test(resourceId) ? resourceId : ZERO_UUID;
    const status = e.outcome === "ALLOWED" ? 200 : e.outcome === "ERROR" ? 500 : 403;
    await insertAudit(
      db,
      `INSERT INTO ${T} (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, ip_address, request_id, actor_role, response_status, created_at)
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
      { eventType: eventTypeOf(e), action: e.action, outcome: e.outcome, entityType: "ai_output", entityId, actor: e.actorUserId || null, scopePaths: e.scopePaths ?? [], requestId: e.requestId ?? null },
      db === pool,
    );
  }

  async function writeRaiseAudit(r: RaiseAudit, db: Queryable, ownTx: boolean): Promise<void> {
    const actorUserId = r.actorUserId && UUID_RE.test(r.actorUserId) ? r.actorUserId : null;
    await insertAudit(
      db,
      `INSERT INTO ${T} (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, request_id, response_status, created_at)
       VALUES ('ai_output', $1::uuid, 'AI_OUTPUT_RAISE', 'OFFICER', COALESCE($2::uuid, $3::uuid), $4::jsonb, $5, 200, NOW())`,
      [
        r.outputId,
        actorUserId,
        ZERO_UUID,
        JSON.stringify({ action: "ai_output.raise", outputType: r.outputType, subjectRef: r.subjectRef, requestedBy: r.requestedBy }),
        r.requestId,
      ],
      { eventType: "AI_OUTPUT_RAISE", action: "ai_output.raise", outcome: "ALLOWED", entityType: "ai_output", entityId: r.outputId, actor: actorUserId ?? (r.requestedBy || null), scopePaths: [], requestId: r.requestId ?? null },
      ownTx,
    );
  }

  const auditSignoff: DomainSignoff["auditSignoff"] = async (e, db = pool) => {
    await writeSignoffAudit(e, db).catch((err: unknown) => logAuditFailure(APP, e.action, err));
  };

  async function findLocalUser(username: string) {
    const r = await pool.query(
      `SELECT user_id, user_type, unit_id FROM user_account WHERE username = $1 AND is_active IS NOT FALSE LIMIT 1`,
      [username],
    );
    const u = r.rows[0];
    return u ? { userId: u.user_id as string, userType: u.user_type as string, unitId: (u.unit_id as string | null) ?? null } : null;
  }

  return {
    auditSignoff,
    async auditRaise(r, db = pool) {
      await writeRaiseAudit(r, db, db === pool).catch((err: unknown) => logAuditFailure(APP, "ai_output.raise", err));
    },
    async auditRaiseInTx(r, client) {
      await client.query("SAVEPOINT ai_output_raise_audit");
      try {
        await writeRaiseAudit(r, client, false);
        await client.query("RELEASE SAVEPOINT ai_output_raise_audit");
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT ai_output_raise_audit");
        logAuditFailure(APP, "ai_output.raise", err);
      }
    },
    async auditExpired(n) {
      await insertAudit(
        pool,
        `INSERT INTO ${T} (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, response_status, created_at)
           VALUES ('ai_output', $1::uuid, 'AI_OUTPUT_EXPIRE', 'SYSTEM', $1::uuid, $2::jsonb, 200, NOW())`,
        [ZERO_UUID, JSON.stringify({ action: "ai_output.expire", expired: n })],
        { eventType: "AI_OUTPUT_EXPIRE", action: "ai_output.expire", outcome: "ALLOWED", entityType: "ai_output", entityId: ZERO_UUID, actor: null, scopePaths: [], requestId: null },
        true,
      ).catch((err: unknown) => logAuditFailure(APP, "ai_output.expire", err));
    },
    legacyDeps(registry = cfg.registry) {
      return { app: APP, pool, legacyStateRegistry: registry, audit: (e) => auditSignoff(e) };
    },
    registerDelegationAuth(app) {
      const env = cfg.env ?? process.env;
      const hook = cfg.authz.createDelegationAuth(APP, {
        jwks: cfg.authz.createJwksResolver({
          publicKeysJson: env.PLATFORM_TOKEN_PUBLIC_KEYS,
          jwksUrl: env.PLATFORM_TOKEN_JWKS_URL,
          cacheSeconds: Number(env.PLATFORM_TOKEN_JWKS_CACHE_SECONDS ?? 300),
        }) as never,
        routePrefix: "/api/v1/ai-outputs",
        findLocalUser,
        log: app.log,
      });
      app.addHook("onRequest", hook as (req: FastifyRequest, reply: FastifyReply) => Promise<void>);
    },
    async registerRoutes(app, registry = cfg.registry) {
      // principalOf is synchronous: resolve the session principal (platform username) before the handler runs.
      app.addHook("preHandler", async (req) => {
        if (isSignoffPath(req.url.split("?")[0])) await resolveSignoffPrincipal(pool, req);
      });
      await registerAiSignoffRoutes(app, {
        app: APP,
        pool,
        legacyStateRegistry: registry,
        audit: (e) => auditSignoff(e),
        principalOf: (req) => req.signoffPrincipal ?? null,
        checkRegistryAtStartup: false,
      });
    },
    async startupRegistryCheck(
      registry = cfg.registry,
      db = pool,
      exit = (c) => process.exit(c),
      log = console as unknown as ErrorLog,
    ) {
      try {
        await assertRegistryComplete(registry, APP, db);
        return true;
      } catch (err) {
        log.error({ app: APP, code: "INTERNAL_ERROR", error: (err as Error).message }, "sign-off registry incomplete — refusing to start");
        exit(1);
        return false;
      }
    },
  };
}
