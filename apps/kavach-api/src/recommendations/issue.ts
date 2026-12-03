// Issue to stations (LLD FR-014 §5.7; T-RC-04; D-15 / CAV-B10; AT-FR012-22). Nothing from the client selects the
// output or the sign-off: the route reads no body; the output is the recommendation's own and the sign-off is that
// output's own row in ai_signoff. Refusals: not visible → 404; issued → 409 RECOMMENDATION_ALREADY_ISSUED; shift ended,
// unsigned or REJECT → 409 RECOMMENDATION_NOT_SIGNED. The DB guard (migration 014 recommendation_issue_guard_fn) and
// the composite FK fk_issue_signoff re-check all of it (usable output, same output, before expires_at).
import type { Pool } from "pg";
import { mapDbError } from "@puda/ai-signoff";
import { RecoHttpError } from "./payload";

export interface Issued {
  recommendationId: string;
  outputId: string;
  signoffId: string;
  stations: number;
  issuedAt: Date;
}

export async function issuePlan(pool: Pool, recommendationId: string, scope: string[], issuedBy: string, now: Date): Promise<Issued> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('reco-issue:' || $1))", [recommendationId]);
    const r = await client.query(
      `SELECT r.output_id, r.expires_at, o.status FROM kavach.recommendation r JOIN ai_output o ON o.output_id = r.output_id
        WHERE r.recommendation_id = $1::uuid AND r.district_path <@ ANY ($2::ltree[])`,
      [recommendationId, scope],
    );
    const rec = r.rows[0] as { output_id: string; expires_at: Date; status: string } | undefined;
    if (!rec) throw new RecoHttpError(404, "NOT_FOUND", "Recommendation not found");
    const done = await client.query("SELECT 1 FROM kavach.recommendation_issue WHERE recommendation_id = $1::uuid", [recommendationId]);
    if (done.rowCount) throw new RecoHttpError(409, "RECOMMENDATION_ALREADY_ISSUED", "The plan has already been issued");
    if (now.getTime() >= rec.expires_at.getTime()) throw new RecoHttpError(409, "RECOMMENDATION_NOT_SIGNED", "The shift has ended; the plan can no longer be issued");
    const s = await client.query("SELECT signoff_id, decision FROM ai_signoff WHERE output_id = $1::uuid", [rec.output_id]);
    const so = s.rows[0] as { signoff_id: string; decision: string } | undefined;
    if (!so || so.decision === "REJECT") throw new RecoHttpError(409, "RECOMMENDATION_NOT_SIGNED", "The plan has not been signed off");
    let issuedAt: Date;
    try {
      const ins = await client.query(
        `INSERT INTO kavach.recommendation_issue (recommendation_id, output_id, signoff_id, issued_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4) RETURNING issued_at`,
        [recommendationId, rec.output_id, so.signoff_id, issuedBy],
      );
      issuedAt = ins.rows[0].issued_at;
    } catch (e) {
      const m = mapDbError(e);
      if (m && m.code !== "INTERNAL_ERROR") throw new RecoHttpError(m.statusCode, m.code, "The plan cannot be issued");
      throw e;
    }
    const st = await client.query("SELECT count(DISTINCT ps_cd)::int AS n FROM kavach.recommendation_area WHERE recommendation_id = $1::uuid", [recommendationId]);
    await client.query("COMMIT");
    return { recommendationId, outputId: rec.output_id, signoffId: so.signoff_id, stations: st.rows[0].n, issuedAt };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
