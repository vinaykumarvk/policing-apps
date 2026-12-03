/**
 * Legacy approval wrappers (LLD FR-012-legacy §4–§5; SU-AI-SIGNOFF v6; contracts api.openapi API-LEG-001..017).
 *
 * Every legacy approve / confirm / escalate / transition endpoint of dopams-api, forensic-api and social-media-api is a
 * THIN wrapper: it keeps its existing role guard and row lookup, maps its params to `'<table>:<pk>'` and calls
 * runLegacySignoff → runSignoff → signOffAndApply() (the only writer of ai_signoff). The wrapper never writes the
 * legacy row or ai_signoff itself: the registered LegacyStateHandler.apply does the legacy UPDATE inside the sign-off
 * transaction, where trg_gate checks the freshly signed output.
 *
 * Raise-time helpers (pattern A, §4.1): raiseAndLink() raises an output for a legacy row inside the CALLER's open
 * transaction and links it while the row is not approved (re-approval raises without linking — `link: false`).
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import type { AppId } from "./migrations";
import { raiseOutput } from "./raise";
import { runSignoff, type SignoffBody, type SignoffOutcome, auditRequestId } from "./routes";
import type { LegacyStateRegistry, PostingClaim, SignOffOptions, SignoffAuditEntry, VerifiedPrincipal } from "./types";

declare module "fastify" {
  interface FastifyRequest {
    /** Principal verified by createDelegationAuth (delegation token on /api/v1/ai-outputs*) or resolved for a session. */
    signoffPrincipal?: VerifiedPrincipal;
  }
}

export interface LegacySignoffDeps {
  app: Exclude<AppId, "kavach">;
  pool: Pool;
  legacyStateRegistry: LegacyStateRegistry;
  audit: (e: SignoffAuditEntry) => Promise<void>;
  options?: SignOffOptions;
}

/** LegacySignoffFields (api.openapi): decision + basis (VAL-013 20..4000) + modifiedPayload; never rank, node or time. */
export const LEGACY_SIGNOFF_PROPERTIES = {
  decision: { type: "string", enum: ["CONCUR", "MODIFY", "REJECT"] },
  basis: { type: "string", minLength: 20, maxLength: 4000 },
  modifiedPayload: { type: "object" },
} as const;

/**
 * Request body schema of a legacy sign-off endpoint. A missing decision/basis (the old one-click call), a basis < 20 or
 * > 4000 characters, an unknown decision or any extra field → 400 VALIDATION_ERROR before anything reaches the DB.
 * `rejectOnly`: the reject endpoints (decision const REJECT).
 */
export function legacySignoffBodySchema(opts: { rejectOnly?: boolean; extraProperties?: Record<string, unknown> } = {}) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["decision", "basis"],
    properties: {
      ...LEGACY_SIGNOFF_PROPERTIES,
      ...(opts.rejectOnly ? { decision: { type: "string", enum: ["REJECT"] } } : {}),
      ...(opts.extraProperties ?? {}),
    },
  } as const;
}

interface SessionAuthUser {
  userId: string;
  roles?: string[];
  scopePaths?: string[];
  postings?: Array<{ path: string; rank: string | null; rank_level: number | null; designation: string | null; additionalCharge?: boolean }>;
}

/**
 * The signer principal of a request (LLD FR-012 D-1: the PLATFORM USERNAME, never the local uuid): the delegation
 * principal set by createDelegationAuth, else the app session (launch-token j + postings) with the local user's
 * username. Null when unauthenticated.
 */
export async function resolveSignoffPrincipal(pool: Pick<Pool, "query">, req: FastifyRequest): Promise<VerifiedPrincipal | null> {
  if (req.signoffPrincipal) return req.signoffPrincipal;
  const u = (req as unknown as { authUser?: SessionAuthUser }).authUser;
  if (!u || typeof u.userId !== "string") return null;
  const r = await pool.query(`SELECT username FROM user_account WHERE user_id::text = $1 AND is_active IS NOT FALSE`, [u.userId]);
  const username = r.rows[0]?.username;
  if (typeof username !== "string" || username.trim() === "") return null;
  const principal: VerifiedPrincipal = {
    username,
    source: "session",
    scopePaths: [...(u.scopePaths ?? [])],
    postings: (u.postings ?? []) as PostingClaim[],
    roles: [...(u.roles ?? [])],
  };
  req.signoffPrincipal = principal;
  return principal;
}

/**
 * One legacy sign-off (§5): subjectRef '<table>:<pk>' → signOffAndApply (lazy raise when the row is unlinked) →
 * handler.apply(extra) in the same transaction. Audited (signoff.submit) by runSignoff.
 */
export async function runLegacySignoff(
  deps: LegacySignoffDeps,
  req: FastifyRequest,
  subjectRef: string,
  body: SignoffBody,
  extra?: Record<string, unknown>,
): Promise<SignoffOutcome> {
  const principal = await resolveSignoffPrincipal(deps.pool, req);
  if (!principal) return { statusCode: 401, body: { error: "AUTHENTICATION_REQUIRED", message: "Missing authentication", statusCode: 401 } };
  return runSignoff(
    deps,
    principal,
    { subjectRef },
    { decision: body.decision, basis: body.basis, ...(body.modifiedPayload !== undefined ? { modifiedPayload: body.modifiedPayload } : {}) },
    auditRequestId(req, principal),
    { log: req.log, legacy: true, ...(extra !== undefined ? { extra } : {}) },
  );
}

export function sendOutcome(reply: FastifyReply, o: SignoffOutcome): FastifyReply {
  if (o.headers) for (const [k, v] of Object.entries(o.headers)) reply.header(k, v);
  return reply.code(o.statusCode).send(o.body);
}

/** organization_unit.hierarchy_path of a unit; 'ap' (the state node, R2) when the unit is unknown or unmapped. */
export async function nodePathForUnit(client: Pick<PoolClient, "query">, unitId: string | null | undefined): Promise<string> {
  if (!unitId) return "ap";
  const r = await client.query(`SELECT hierarchy_path::text AS p FROM organization_unit WHERE unit_id = $1::uuid`, [unitId]);
  return (r.rows[0]?.p as string | null | undefined) || "ap";
}

/** Node of the PARENT unit (escalation steps that move the unit up, §4.4); 'ap' when unknown. */
export async function parentNodePathForUnit(client: Pick<PoolClient, "query">, unitId: string | null | undefined): Promise<string> {
  if (!unitId) return "ap";
  const r = await client.query(
    `SELECT COALESCE(p.hierarchy_path, CASE WHEN nlevel(u.hierarchy_path) > 1 THEN subpath(u.hierarchy_path, 0, nlevel(u.hierarchy_path) - 1) END)::text AS p
       FROM organization_unit u LEFT JOIN organization_unit p ON p.unit_id = u.parent_unit_id
      WHERE u.unit_id = $1::uuid`,
    [unitId],
  );
  return (r.rows[0]?.p as string | null | undefined) || "ap";
}

const IDENT = /^[a-z_][a-z0-9_]*$/;

export interface RaiseAndLinkInput {
  app: Exclude<AppId, "kavach">;
  outputType: string;
  /** legacy table (code constant, never user input) and its primary-key column */
  table: string;
  pkColumn: string;
  pk: string;
  nodePath: string;
  payload: object;
  explanation?: object;
  sources?: unknown[];
  modelRef: string;
  /** system:<app>:<service> for system raises, the requesting officer's platform username otherwise (§4.4) */
  requestedBy: string;
  /** default true; false while the row is still approved by retained stamps (re-approval, §4.1) */
  link?: boolean;
}

/**
 * Pattern A (§4.1): raiseOutput(subjectRef '<table>:<pk>') + link ai_output_id — inside the caller's OPEN transaction
 * (the caller owns BEGIN/COMMIT). Returns the output id.
 */
export async function raiseAndLink(client: PoolClient, input: RaiseAndLinkInput): Promise<string> {
  if (!IDENT.test(input.table) || !IDENT.test(input.pkColumn)) throw new Error("raiseAndLink: invalid table / pk column");
  const { outputId } = await raiseOutput(client, {
    app: input.app,
    outputType: input.outputType,
    subjectRef: `${input.table}:${input.pk}`,
    nodePath: input.nodePath,
    payload: input.payload,
    ...(input.explanation !== undefined ? { explanation: input.explanation } : {}),
    ...(input.sources !== undefined ? { sources: input.sources } : {}),
    modelRef: input.modelRef,
    requestedBy: input.requestedBy,
  });
  if (input.link !== false) {
    await client.query(`UPDATE ${input.table} SET ai_output_id = $1::uuid WHERE ${input.pkColumn} = $2::uuid`, [outputId, input.pk]);
  }
  return outputId;
}

/** sha256 (hex) of a jsonb column as PostgreSQL renders it (DRAFTED_DOCUMENT contentHash, §5.1). */
export async function dbContentHash(client: Pick<PoolClient, "query">, table: string, column: string, pkColumn: string, pk: string): Promise<string | null> {
  if (!IDENT.test(table) || !IDENT.test(column) || !IDENT.test(pkColumn)) throw new Error("dbContentHash: invalid identifier");
  const r = await client.query(
    `SELECT encode(sha256(convert_to(COALESCE(${column}, '{}'::jsonb)::text, 'UTF8')), 'hex') AS h FROM ${table} WHERE ${pkColumn} = $1::uuid`,
    [pk],
  );
  return (r.rows[0]?.h as string | undefined) ?? null;
}

/** `system:<app>:legacy-backfill` — requested_by of lazily raised outputs (§4.4). */
export function legacyBackfillRequester(app: Exclude<AppId, "kavach">): string {
  return `system:${app}:legacy-backfill`;
}

/**
 * requested_by of a LAZILY re-raised output (§4.4) — security repair P12-R1 (self-approval after expiry).
 * A lazy raise must never launder a known human requester into `system:<app>:legacy-backfill`: otherwise the officer
 * who requested an approval waits for the output to expire and then signs the lazily raised replacement himself
 * (AI_SIGNOFF_SELF would compare against the system requester). Resolution order:
 *   1. the most recent HUMAN requester of any earlier output for the same subject (expired, rejected or pending);
 *   2. the legacy row's own requester / creator (`rowUserId`, a user_account id), when the table records one;
 *   3. only then `system:<app>:legacy-backfill` (a pre-002 row nobody requested through the gate).
 * Runs in the sign-off transaction; reads ai_output (runtime logins may read it) and user_account.
 */
export async function lazyRaiseRequester(
  client: Pick<PoolClient, "query">,
  app: Exclude<AppId, "kavach">,
  subjectRef: string,
  rowUserId?: string | null,
): Promise<string> {
  const prior = await client.query(
    `SELECT requested_by FROM ai_output
      WHERE app = $1 AND subject_ref = $2 AND requested_by NOT LIKE 'system:%'
      ORDER BY created_at DESC LIMIT 1`,
    [app, subjectRef],
  );
  const human = prior.rows[0]?.requested_by as string | undefined;
  if (human) return human;
  if (rowUserId) {
    const u = await client.query(`SELECT username FROM user_account WHERE user_id::text = $1 LIMIT 1`, [rowUserId]);
    const name = u.rows[0]?.username as string | undefined;
    if (name && name.trim() !== "") return name;
  }
  return legacyBackfillRequester(app);
}
