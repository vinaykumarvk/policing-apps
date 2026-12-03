// Role dashboards (LLD FR-011 §6; API-KAV-DASH-001; AUTH-KAV-DASH-001, SR-DASHBOARD-LEVEL; AC-011-3; CAV-002; NFR-3).
// GET /api/v1/dashboards/{level}?nodePath&from&to — roles dgp … sho. The node must be within the caller's scope (403
// OUT_OF_SCOPE) and its hierarchy level (COMMISSIONERATE shown as RANGE) must equal {level} (400 VALIDATION_ERROR): a role
// therefore opens its own level or below. Tiles in KPI_SETS order; a failed tile answers value null, the response stays 200.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { assertWithinScope, principalFromSession } from "../auth/principal";
import type { DelegationStore } from "../auth/delegation-store";
import { levelOf } from "../geo/area";
import { daysBetween, isIsoDate, istDate, periodToUtc, addDays } from "../geo/time";
import type { Federation } from "../signoff/federation";
import { DASHBOARD_LEVELS, KPI_SETS, labelKeyOf, type DashboardLevel } from "../dashboards/kpi-sets";
import { computeNodeTiles, createTileCache, type TileValue } from "../dashboards/kpis";
import { verifiedPrincipalOf } from "./signoff-queue.routes";
import { OFFICER_ROLES, S, badRequest, installErrorHandler, mvProvenance, roleGuard, scoped } from "./fr011-common";

export interface DashboardRouteDeps {
  pool: Pool;
  federation: Federation | null;
  delegationStore: DelegationStore;
  now: () => Date;
}

export async function registerDashboardRoutes(app: FastifyInstance, deps: DashboardRouteDeps): Promise<void> {
  const cache = createTileCache(() => deps.now().getTime());
  await app.register(async (scope) => {
    installErrorHandler(scope);
    scope.get(
      "/api/v1/dashboards/:level",
      {
        preValidation: roleGuard(OFFICER_ROLES),
        schema: {
          params: { type: "object", required: ["level"], properties: { level: { type: "string", enum: [...DASHBOARD_LEVELS] } } },
          querystring: { type: "object", additionalProperties: false, required: ["nodePath"], properties: { nodePath: S.nodePath, from: S.date, to: S.date } },
        },
      },
      async (req: FastifyRequest) => {
        const { scope: sc } = scoped(req);
        const level = (req.params as { level: DashboardLevel }).level;
        const q = req.query as { nodePath: string; from?: string; to?: string };
        assertWithinScope(q.nodePath, sc);
        const nodeLevel = await levelOf(deps.pool, q.nodePath);
        if (nodeLevel === "STATEWIDE_UNIT") throw badRequest("statewide units have no dashboard");
        if ((nodeLevel === "COMMISSIONERATE" ? "RANGE" : nodeLevel) !== level) throw badRequest("level does not match node");

        const now = deps.now();
        const to = q.to ?? istDate(now);
        const from = q.from ?? addDays(to, -29);
        if (!isIsoDate(from) || !isIsoDate(to)) throw badRequest("from and to must be calendar dates");
        if (daysBetween(from, to) < 0 || daysBetween(from, to) + 1 > 365) throw badRequest("from must not be after to and the period at most 365 days");
        const { F, T } = periodToUtc(from, to);
        const P = new Date(F.getTime() - (T.getTime() - F.getTime()));

        const kpis = KPI_SETS[level];
        const key = `${level}|${q.nodePath}|${from}|${to}`;
        let tiles = cache.get(key);
        const signoffsP = kpis.includes("PENDING_SIGNOFFS") ? pendingSignoffs(req, deps) : Promise.resolve(null);
        if (!tiles) {
          tiles = await computeNodeTiles(
            { pool: deps.pool, level, node: q.nodePath, F, T, P, now, scope: sc, warn: (m, f) => req.log.warn(f ?? {}, m) },
            kpis.filter((k) => k !== "PENDING_SIGNOFFS"),
          );
          cache.set(key, tiles);
        }
        const signoffs = await signoffsP;
        return {
          level,
          nodePath: q.nodePath,
          tiles: kpis.map((k) => {
            const t: TileValue = k === "PENDING_SIGNOFFS" ? { value: signoffs, baseline: null } : tiles!.get(k) ?? { value: null, baseline: null };
            return { kpi: k, value: t.value, baseline: t.baseline, labelKey: labelKeyOf(k) };
          }),
          provenance: await mvProvenance(deps.pool, now),
        };
      },
    );
  });
}

/** D-13: FR-012 countSignable (federated, 1.5 s budget, 60 s per-user cache); every source failed → null. */
async function pendingSignoffs(req: FastifyRequest, deps: DashboardRouteDeps): Promise<unknown> {
  try {
    const p = verifiedPrincipalOf(req);
    const principal = principalFromSession(req.authUser);
    if (!p || !principal || !deps.federation) return null;
    const jti = req.authUser?.jti;
    const r = await deps.federation.countSignable({
      principal: p,
      session: { username: p.username, kavachDelegationToken: jti ? deps.delegationStore.get(jti)?.token ?? null : null },
      requestId: String(req.id),
    });
    if (r.unavailableApps.length >= 4) return null;
    return r;
  } catch (e) {
    req.log.warn({ error: (e as Error).message }, "PENDING_SIGNOFFS tile failed");
    return null;
  }
}
