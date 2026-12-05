// Plan creation (LLD FR-014 §5.1 steps 2–7, §5.1a; D-7..D-10, D-16, D-17; SM-RECOMMENDATION creation → PENDING_SIGNOFF).
// Shared by the analyst route (POST /api/v1/recommendations) and the worker scheduler (patrol-plan-schedule). The
// analytics answer comes from the SERVING hotspot_kde version only (checked here again: name + APPROVED); the output is
// raised through @puda/ai-signoff raiseOutput (the FR-012 gate) with expires_at = shift end, and the recommendation +
// its areas are inserted in the SAME transaction under the slot's advisory lock (D-9 one live plan per slot).
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { raiseOutput } from "@puda/ai-signoff";
import { AnalyticsError, type AnalyticsCaller, type AnalyticsClient } from "../analytics/client";
import { levelOf } from "../geo/area";
import { ANALYTICS_TIMEOUT_MS, DEFAULT_BANDWIDTH_M, DEFAULT_TOP_N, KDE_MODEL, OUTPUT_TYPE, RETRY_AFTER_S } from "./constants";
import { checkAnswer, outputExplanation, outputPayload, outputSources, RecoHttpError } from "./payload";
import { livePlan } from "./read";
import { plannable, shiftWindow, type Shift } from "./shift";

export interface CreateInput {
  districtPath: string;
  shiftDate: string;
  shift: Shift;
  topN?: number;
}

export interface CreateContext {
  pool: Pool;
  analytics: AnalyticsClient | null;
  now: Date;
  /** ai_output.requested_by: the analyst's username, or the scheduler id */
  requestedBy: string;
  caller: AnalyticsCaller;
  log?: { warn: (o: object, m?: string) => void; error: (o: object, m?: string) => void };
}

export interface Created {
  recommendationId: string;
  outputId: string;
  areas: number;
}

const unavailable = (reason: string) =>
  new RecoHttpError(503, "ANALYTICS_UNAVAILABLE", "Analytics is unavailable", { reason, retryAfterS: RETRY_AFTER_S });

const conflict = (recommendationId: string) =>
  new RecoHttpError(409, "CONFLICT", "A plan for this district and shift already exists", { details: { recommendationId } });

/** §5.1 steps 2 (level), 3 (D-8). Scope / role checks are the caller's (route: step 0 + 2; scheduler: state level). */
export async function checkSlot(pool: Pool, input: CreateInput, now: Date): Promise<void> {
  if ((await levelOf(pool, input.districtPath)) !== "DISTRICT") {
    throw new RecoHttpError(400, "VALIDATION_ERROR", "districtPath must be a district");
  }
  const p = plannable(input.shiftDate, input.shift, now);
  if (!p.ok) {
    throw new RecoHttpError(400, "VALIDATION_ERROR", p.reason === "SHIFT_PAST" ? "This shift has already ended" : "Plans can be made only for shifts starting within the next 24 hours", {
      details: { reason: p.reason, messageKey: p.reason === "SHIFT_PAST" ? "reco.validation_shift_past" : "reco.validation_shift_future" },
    });
  }
}

export async function createPlan(input: CreateInput, ctx: CreateContext): Promise<Created> {
  const { pool } = ctx;
  const topN = input.topN ?? DEFAULT_TOP_N;
  await checkSlot(pool, input, ctx.now);
  const { endUtc } = shiftWindow(input.shiftDate, input.shift);
  // step 4: conflict pre-check (repeated under the lock in step 6)
  const existing = await livePlan(pool, input.districtPath, input.shiftDate, input.shift);
  if (existing) throw conflict(existing);

  // step 5: AN-005 (connection error / timeout / 5xx / 503 → 503 ANALYTICS_UNAVAILABLE, nothing created)
  if (!ctx.analytics) throw unavailable("UPSTREAM_DOWN");
  let raw: unknown;
  try {
    raw = await ctx.analytics.computeRecommendations(
      ctx.caller,
      { districtPath: input.districtPath, shiftDate: input.shiftDate, shift: input.shift, topN },
      { timeoutMs: ANALYTICS_TIMEOUT_MS },
    );
  } catch (e) {
    if (e instanceof AnalyticsError && e.code === "ANALYTICS_UNAVAILABLE") throw unavailable(e.reason === "NO_APPROVED_MODEL" ? "NO_APPROVED_MODEL" : "UPSTREAM_DOWN");
    if (e instanceof AnalyticsError && e.code === "OUT_OF_SCOPE") throw new RecoHttpError(403, "OUT_OF_SCOPE", "Requested area is outside your jurisdiction");
    if (e instanceof AnalyticsError && e.code === "VALIDATION_ERROR") throw new RecoHttpError(400, "VALIDATION_ERROR", "districtPath is not a district with stations");
    if (e instanceof AnalyticsError) {
      ctx.log?.error({ code: e.code }, "AN-005 refused the request");
      throw new RecoHttpError(500, "INTERNAL_ERROR", "Unexpected analytics answer");
    }
    throw e;
  }
  const st = await pool.query("SELECT ps_cd FROM kavach.station_scope WHERE district_path = $1::ltree", [input.districtPath]);
  let res;
  try {
    res = checkAnswer(raw, topN, new Set(st.rows.map((x: { ps_cd: string }) => x.ps_cd)));
  } catch (e) {
    // the reason stays in the log; the client gets a generic 500 (no internal validation detail)
    ctx.log?.error({ event: "ANALYTICS_DEFECT", why: (e as Error).message }, "AN-005 answer rejected");
    throw new RecoHttpError(500, "INTERNAL_ERROR", "Unexpected analytics answer");
  }
  if (res.areas.length === 0) {
    throw new RecoHttpError(409, "CONFLICT", "No located FIRs for this shift in the lookback", { details: { noCandidateCells: true } });
  }
  // the version that produced the plan must be the serving (APPROVED) hotspot_kde — never DBSCAN / KMEANS
  const mv = await pool.query("SELECT model_name, status, version, params FROM kavach.model_version WHERE model_version_id = $1::uuid", [res.modelVersionId]);
  const m = mv.rows[0] as { model_name: string; status: string; version: string; params: { bandwidth_m?: unknown } | null } | undefined;
  if (!m || m.model_name !== KDE_MODEL) {
    ctx.log?.error({ event: "ANALYTICS_DEFECT", why: "model version is not hotspot_kde" }, "AN-005 answer rejected");
    throw new RecoHttpError(500, "INTERNAL_ERROR", "Unexpected analytics answer");
  }
  if (m.status !== "APPROVED") throw unavailable("NO_APPROVED_MODEL");

  // step 6: one transaction, slot lock, raise + insert
  const recommendationId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('reco:' || $1 || ':' || $2 || ':' || $3))", [input.districtPath, input.shiftDate, input.shift]);
    const again = await livePlan(client, input.districtPath, input.shiftDate, input.shift);
    if (again) throw conflict(again);
    const { outputId } = await raiseOutput(client, {
      app: "kavach",
      outputType: OUTPUT_TYPE,
      subjectRef: `recommendation:${recommendationId}`,
      nodePath: input.districtPath,
      payload: outputPayload({ recommendationId, ...input, modelVersionId: res.modelVersionId, areas: res.areas, stations: res.stations }),
      // same fallback as recommend.py run_compute (500 m when the version carries no bandwidth_m), so the explanation
      // the signer sees is the bandwidth that was used
      explanation: outputExplanation(typeof m.params?.bandwidth_m === "number" && m.params.bandwidth_m > 0 ? m.params.bandwidth_m : DEFAULT_BANDWIDTH_M, topN),
      sources: outputSources(res.modelVersionId, m.version),
      modelRef: `${KDE_MODEL}@${m.version}`,
      requestedBy: ctx.requestedBy,
      expiresAt: endUtc,
    });
    await client.query(
      `INSERT INTO kavach.recommendation (recommendation_id, district_path, shift_date, shift, model_version_id, output_id, expires_at)
       VALUES ($1, $2::ltree, $3::date, $4, $5, $6, $7)`,
      [recommendationId, input.districtPath, input.shiftDate, input.shift, res.modelVersionId, outputId, endUtc],
    );
    await client.query(
      `INSERT INTO kavach.recommendation_area (recommendation_id, rank_no, ps_cd, cell_geom, predicted_risk, beat_officers, vehicles, reasons)
       SELECT $1, x.rank_no, x.ps_cd, ST_SetSRID(ST_GeomFromGeoJSON(x.cell_geom::text), 4326), x.predicted_risk, x.beat_officers, x.vehicles, x.reasons
         FROM jsonb_to_recordset($2::jsonb) AS x(rank_no int, ps_cd varchar, cell_geom jsonb, predicted_risk numeric, beat_officers int, vehicles int, reasons jsonb)`,
      [
        recommendationId,
        JSON.stringify(res.areas.map((a) => ({ rank_no: a.rankNo, ps_cd: a.psCd, cell_geom: a.cellGeom, predicted_risk: a.predictedRisk, beat_officers: a.beatOfficers, vehicles: a.vehicles, reasons: a.reasons }))),
      ],
    );
    await client.query("COMMIT");
    return { recommendationId, outputId, areas: res.areas.length };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
