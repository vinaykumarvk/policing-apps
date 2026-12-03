// Alert-rule routes (LLD FR-011 §9.3; API-KAV-ALERT-001..004; AUTH-KAV-ALERT-001..004; SR-RULE-CONFIG, SR-NODE-DESC;
// AT-FR011-03/04). Roles dgp, addl_dgp, range_ig, range_dig, cp, sp, sdpo, acp (CI, SHO, analyst, admin → 403 FORBIDDEN).
// A rule is visible when its node is within the caller's scope; it is editable by any configurer: a posting with
// rank_level ≥ 3 whose path covers the rule node (the owner included). The rule area (path and/or polygon) must lie inside
// the rule node (422 ALERT_RULE_AREA_OUTSIDE_NODE); the polygon must lie inside the loaded boundary of the area node
// (no boundary loaded → refused: the containment cannot be proven, fail closed).
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { Pool } from "pg";
import { isWithinScope } from "@policing-platform/authz";
import { assertWithinScope, KavachHttpError, type KavachPrincipal } from "../auth/principal";
import { boundarySql, levelOf } from "../geo/area";
import { HEAD_FORMAT, type CrimeHeadService } from "../geo/crime-heads";
import { decodeCursor, encodeCursor, isIsoInstant, isUuid } from "../geo/cursor";
import { S, SUBDIV_UP_ROLES, badRequest, installErrorHandler, intParam, isoOrNull, roleGuard, scoped } from "./fr011-common";

export interface AlertRuleRouteDeps {
  pool: Pool;
  crimeHeads: CrimeHeadService;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_VERTICES = 2000;

/** SR-RULE-CONFIG: a posting with rank_level ≥ 3 whose path covers the node. */
export function canConfigure(p: KavachPrincipal, node: string): boolean {
  return p.postings.some((x) => typeof x.rank_level === "number" && x.rank_level >= 3 && isWithinScope(node, [x.path]));
}

interface RuleRow {
  rule_id: string;
  name: string;
  owner_user_id: string;
  node_path: string;
  area_path: string | null;
  area_geom: unknown;
  crime_heads: string[];
  window_minutes: number;
  threshold: number;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

const RULE_COLS = `rule_id, name, owner_user_id, node_path::text AS node_path, area_path::text AS area_path,
                   ST_AsGeoJSON(area_geom, 6)::json AS area_geom, crime_heads, window_minutes, threshold, enabled, created_at, updated_at`;

function toRule(r: RuleRow, p: KavachPrincipal) {
  return {
    ruleId: r.rule_id,
    name: r.name,
    ownerUserId: r.owner_user_id,
    nodePath: r.node_path,
    ...(r.area_path ? { areaPath: r.area_path } : {}),
    ...(r.area_geom ? { areaGeom: r.area_geom } : {}),
    crimeHeads: r.crime_heads,
    windowMinutes: r.window_minutes,
    threshold: r.threshold,
    enabled: r.enabled,
    createdAt: isoOrNull(r.created_at),
    updatedAt: isoOrNull(r.updated_at),
    editable: canConfigure(p, r.node_path),
  };
}

const ruleProps = {
  name: { type: "string", minLength: 3, maxLength: 200 },
  areaPath: S.nodePath,
  crimeHeads: { type: "array", minItems: 1, maxItems: 50, items: { type: "string", maxLength: 8 } },
  windowMinutes: { type: "integer", minimum: 15, maximum: 43200 },
  threshold: { type: "integer", minimum: 1, maximum: 1000000 },
  enabled: { type: "boolean" },
} as const;

const createSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "nodePath", "crimeHeads", "windowMinutes", "threshold"],
  properties: { ...ruleProps, nodePath: S.nodePath, areaGeom: { type: "object" } },
} as const;

const patchSchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: { ...ruleProps, areaGeom: { type: ["object", "null"] } },
} as const;

async function validateName(name: string): Promise<string> {
  const t = name.trim();
  if (t.length < 3 || t.length > 200) throw badRequest("name must be 3..200 characters");
  return t;
}

async function validateHeads(svc: CrimeHeadService, heads: string[]): Promise<string[]> {
  if (new Set(heads).size !== heads.length) throw badRequest("crimeHeads must be unique");
  for (const h of heads) {
    if (!HEAD_FORMAT.test(h)) throw badRequest(`crimeHeads: ${h} is not a crime-head code`);
    if ((await svc.isKnown(h)) === false) throw badRequest(`crimeHeads: ${h} is not a known crime head`);
  }
  return heads;
}

function countVertices(geom: unknown): number {
  let n = 0;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      if (v.length >= 2 && typeof v[0] === "number" && typeof v[1] === "number") n++;
      else v.forEach(walk);
    }
  };
  walk((geom as { coordinates?: unknown })?.coordinates);
  return n;
}

/** areaGeom: Polygon / MultiPolygon, ≤ 2000 vertices, valid, inside the boundary of `areaNode` (else 422). */
async function validateGeom(pool: Pool, geom: Record<string, unknown>, areaNode: string): Promise<string> {
  const type = geom.type;
  if (type !== "Polygon" && type !== "MultiPolygon") throw badRequest("areaGeom must be a GeoJSON Polygon or MultiPolygon");
  if (countVertices(geom) > MAX_VERTICES) throw badRequest(`areaGeom has more than ${MAX_VERTICES} vertices`);
  const text = JSON.stringify({ type, coordinates: geom.coordinates });
  let valid: boolean;
  try {
    const r = await pool.query("SELECT ST_IsValid(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326)) AS ok", [text]);
    valid = r.rows[0]?.ok === true;
  } catch {
    valid = false;
  }
  if (!valid) throw badRequest("areaGeom is not a valid polygon");
  const r = await pool.query(`SELECT coalesce(ST_CoveredBy(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326), ${boundarySql(2)}), false) AS inside`, [text, areaNode]);
  if (r.rows[0]?.inside !== true) throw new KavachHttpError(422, "ALERT_RULE_AREA_OUTSIDE_NODE", "The rule area must lie inside the rule's node");
  return text;
}

function areaWithinNode(areaPath: string, node: string): void {
  if (!isWithinScope(areaPath, [node])) throw new KavachHttpError(422, "ALERT_RULE_AREA_OUTSIDE_NODE", "The rule area must lie inside the rule's node");
}

async function visibleRule(pool: Pool, ruleId: string, scope: string[]): Promise<RuleRow | null> {
  if (!UUID_RE.test(ruleId)) return null;
  const r = await pool.query(`SELECT ${RULE_COLS} FROM kavach.alert_rule WHERE rule_id = $1 AND node_path <@ ANY ($2::ltree[])`, [ruleId.toLowerCase(), scope]);
  return r.rows[0] ?? null;
}

export async function registerAlertRuleRoutes(app: FastifyInstance, deps: AlertRuleRouteDeps): Promise<void> {
  await app.register(async (scope) => {
    installErrorHandler(scope);
    const guard = { preValidation: roleGuard(SUBDIV_UP_ROLES) };

    // API-KAV-ALERT-001
    scope.get(
      "/api/v1/alert-rules",
      { ...guard, schema: { querystring: { type: "object", additionalProperties: false, properties: { enabled: S.bool, nodePath: S.nodePath, limit: S.int, cursor: S.cursor } } } },
      async (req: FastifyRequest) => {
        const { principal, scope: sc } = scoped(req);
        const q = req.query as { enabled?: string; nodePath?: string; limit?: string; cursor?: string };
        if (q.nodePath !== undefined) assertWithinScope(q.nodePath, sc);
        const limit = intParam(q.limit, "limit", 50, 1, 200);
        const cur = q.cursor ? decodeCursor(q.cursor, { t: isIsoInstant, i: isUuid }) : null;
        const r = await deps.pool.query(
          `SELECT ${RULE_COLS} FROM kavach.alert_rule
            WHERE node_path <@ ANY ($1::ltree[]) AND ($2::boolean IS NULL OR enabled = $2) AND ($3::ltree IS NULL OR node_path <@ $3::ltree)
              AND ($4::timestamptz IS NULL OR (created_at, rule_id) < ($4, $5::uuid))
            ORDER BY created_at DESC, rule_id DESC LIMIT $6`,
          [sc, q.enabled === undefined ? null : q.enabled === "true", q.nodePath ?? null, cur?.t ?? null, cur?.i ?? null, limit + 1],
        );
        const rows = r.rows as RuleRow[];
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        return {
          items: page.map((x) => toRule(x, principal)),
          nextCursor: rows.length > limit && last ? encodeCursor({ t: last.created_at.toISOString(), i: last.rule_id }) : null,
        };
      },
    );

    // API-KAV-ALERT-003
    scope.get("/api/v1/alert-rules/:ruleId", { ...guard, schema: { params: { type: "object", required: ["ruleId"], properties: { ruleId: { type: "string", maxLength: 64 } } } } }, async (req: FastifyRequest) => {
      const { principal, scope: sc } = scoped(req);
      const rule = await visibleRule(deps.pool, (req.params as { ruleId: string }).ruleId, sc);
      if (!rule) throw new KavachHttpError(404, "NOT_FOUND", "Alert rule not found");
      return toRule(rule, principal);
    });

    // API-KAV-ALERT-002 (audited alert_rule.create)
    scope.post("/api/v1/alert-rules", { ...guard, config: { auditAction: "alert_rule.create" }, schema: { body: createSchema } }, async (req: FastifyRequest, reply: FastifyReply) => {
      const b = req.body as { name: string; nodePath: string; areaPath?: string; areaGeom?: Record<string, unknown>; crimeHeads: string[]; windowMinutes: number; threshold: number; enabled?: boolean };
      req.auditDetail = { nodePath: b.nodePath, areaPath: b.areaPath ?? null, enabled: b.enabled ?? true, crimeHeads: b.crimeHeads };
      const { principal, scope: sc } = scoped(req);
      const name = await validateName(b.name);
      const heads = await validateHeads(deps.crimeHeads, b.crimeHeads);
      assertWithinScope(b.nodePath, sc);
      if (!canConfigure(principal, b.nodePath)) throw new KavachHttpError(403, "FORBIDDEN", "Alert rules are set by sub-division officers and above for their own jurisdiction");
      await levelOf(deps.pool, b.nodePath);
      if (b.areaPath !== undefined) {
        areaWithinNode(b.areaPath, b.nodePath);
        await levelOf(deps.pool, b.areaPath);
      }
      const geomText = b.areaGeom !== undefined ? await validateGeom(deps.pool, b.areaGeom, b.areaPath ?? b.nodePath) : null;
      const r = await deps.pool.query(
        `INSERT INTO kavach.alert_rule (name, owner_user_id, node_path, area_path, area_geom, crime_heads, window_minutes, threshold, enabled)
         VALUES ($1, $2, $3::ltree, $4::ltree, CASE WHEN $5::text IS NULL THEN NULL ELSE ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($5), 4326)) END,
                 $6::varchar(8)[], $7, $8, $9)
         RETURNING rule_id`,
        [name, principal.username, b.nodePath, b.areaPath ?? null, geomText, heads, b.windowMinutes, b.threshold, b.enabled ?? true],
      );
      const created = (await deps.pool.query(`SELECT ${RULE_COLS} FROM kavach.alert_rule WHERE rule_id = $1`, [r.rows[0].rule_id])).rows[0] as RuleRow;
      req.auditDetail = { ...req.auditDetail, ruleId: created.rule_id };
      return reply.code(201).send(toRule(created, principal));
    });

    // API-KAV-ALERT-004 (audited alert_rule.update)
    scope.patch(
      "/api/v1/alert-rules/:ruleId",
      { ...guard, config: { auditAction: "alert_rule.update" }, schema: { params: { type: "object", required: ["ruleId"], properties: { ruleId: { type: "string", maxLength: 64 } } }, body: patchSchema } },
      async (req: FastifyRequest) => {
        const b = req.body as Partial<{ name: string; areaPath: string; areaGeom: Record<string, unknown> | null; crimeHeads: string[]; windowMinutes: number; threshold: number; enabled: boolean }>;
        const changed = Object.keys(b);
        req.auditDetail = { changed, ...(b.enabled !== undefined ? { enabled: b.enabled } : {}) };
        const { principal, scope: sc } = scoped(req);
        const rule = await visibleRule(deps.pool, (req.params as { ruleId: string }).ruleId, sc);
        if (!rule) throw new KavachHttpError(404, "NOT_FOUND", "Alert rule not found");
        req.auditDetail = { ...req.auditDetail, ruleId: rule.rule_id };
        if (!canConfigure(principal, rule.node_path)) throw new KavachHttpError(403, "FORBIDDEN", "You cannot edit this alert rule");
        const sets: string[] = [];
        const params: unknown[] = [rule.rule_id];
        const add = (sql: string, v: unknown) => {
          params.push(v);
          sets.push(sql.replace("$?", `$${params.length}`));
        };
        if (b.name !== undefined) add("name = $?", await validateName(b.name));
        if (b.crimeHeads !== undefined) add("crime_heads = $?::varchar(8)[]", await validateHeads(deps.crimeHeads, b.crimeHeads));
        if (b.areaPath !== undefined) {
          areaWithinNode(b.areaPath, rule.node_path);
          await levelOf(deps.pool, b.areaPath);
          add("area_path = $?::ltree", b.areaPath);
        }
        if (b.areaGeom !== undefined) {
          if (b.areaGeom === null) sets.push("area_geom = NULL");
          else add("area_geom = ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($?), 4326))", await validateGeom(deps.pool, b.areaGeom, b.areaPath ?? rule.area_path ?? rule.node_path));
        } else if (b.areaPath !== undefined && rule.area_geom) {
          // security review S4: a narrowed area must still contain the rule's existing polygon
          await validateGeom(deps.pool, rule.area_geom as Record<string, unknown>, b.areaPath);
        }
        if (b.windowMinutes !== undefined) add("window_minutes = $?", b.windowMinutes);
        if (b.threshold !== undefined) add("threshold = $?", b.threshold);
        if (b.enabled !== undefined) add("enabled = $?", b.enabled);
        await deps.pool.query(`UPDATE kavach.alert_rule SET ${sets.join(", ")}, updated_at = now() WHERE rule_id = $1`, params);
        const updated = (await deps.pool.query(`SELECT ${RULE_COLS} FROM kavach.alert_rule WHERE rule_id = $1`, [rule.rule_id])).rows[0] as RuleRow;
        return toRule(updated, principal);
      },
    );
  });
}
