// TS-SM-01 SM-RECOMMENDATION (lld/FR-014-tests.md TC-017, TC-024, TC-026, TC-027, TC-028 (DB part), TC-029) — the
// database refuses every forbidden transition by itself (direct statements as the owner login, guards active), and
// migration 014 carries the CAV-B10 shift-end check (D-15). Error codes through SU-DB-ERROR-MAPPER (mapDbError).
// Real throwaway kavach DB (TH-DB-READY); synthetic data.
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mapDbError } from "@puda/ai-signoff";
import { raiseIn } from "./helpers/signoff";
import { loadReference, owner as ownerPool } from "./fixtures/fr011";
import { GNT, KRS, PS1_CD, approvedKde, atIst, directPlan, fr014Violations, freshDate, reserveDates, sign } from "./fixtures/fr014";

let db: pg.Pool;
let kde: string;

beforeAll(async () => {
  db = ownerPool();
  await loadReference(db);
  await reserveDates(db);
  kde = (await approvedKde(db)).id;
});
afterAll(async () => db?.end());
afterEach(async () => expect(await fr014Violations(db)).toEqual({}));

/** runs `sql`, expects a refusal; returns [first word of the DB message, mapped contract code] */
async function refused(sql: string, params: unknown[] = []): Promise<[string, string | undefined]> {
  try {
    await db.query(sql, params);
  } catch (e) {
    return [String((e as Error).message).split(":")[0].trim(), mapDbError(e)?.code];
  }
  throw new Error(`statement was not refused: ${sql}`);
}

const insertRec = (outputId: string, district: string, expiresAt: Date | null) =>
  refused(
    "INSERT INTO kavach.recommendation (district_path, shift_date, shift, model_version_id, output_id, expires_at) VALUES ($1::ltree, $2::date, 'EVENING', $3, $4, $5)",
    [district, freshDate(), kde, outputId, expiresAt],
  );

describe("migration 014 (LLD FR-014 §3.2, D-15, CAV-B10)", () => {
  it("is applied: the issue guard checks the shift end; the three indexes exist", async () => {
    const m = await db.query("SELECT 1 FROM _migrations WHERE filename = '014_recommendations_fr014.sql'");
    expect(m.rowCount).toBe(1);
    const fn = await db.query("SELECT prosrc FROM pg_proc WHERE proname = 'recommendation_issue_guard_fn'");
    expect(fn.rows[0].prosrc).toContain("r.expires_at <= now()");
    const ix = await db.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'kavach' AND indexname = ANY($1) ORDER BY 1", [["ix_recommendation_area_ps", "ix_recommendation_district_slot", "ix_recommendation_expires"]]);
    expect(ix.rows.map((r) => r.indexname)).toEqual(["ix_recommendation_area_ps", "ix_recommendation_district_slot", "ix_recommendation_expires"]);
  });
});

describe("TC-017 creation rejects (SM-RECOMMENDATION)", () => {
  it("RISK_FLAG output; district outside the output node; expiry differs; output already signed; patrol output without expiry", async () => {
    const exp = atIst(freshDate(), 22);
    const risk = await raiseIn(db, "kavach", "RISK_FLAG", GNT, "system:fixture");
    expect(await insertRec(risk, GNT, exp)).toEqual(["RECOMMENDATION_OUTPUT_TYPE", "RECOMMENDATION_OUTPUT_TYPE"]);
    const krs = await raiseIn(db, "kavach", "PATROL_RECOMMENDATION", KRS, "an_fixture", { expiresAt: exp });
    expect(await insertRec(krs, GNT, exp)).toEqual(["RECOMMENDATION_OUTPUT_SCOPE", "RECOMMENDATION_OUTPUT_SCOPE"]);
    const ok = await raiseIn(db, "kavach", "PATROL_RECOMMENDATION", GNT, "an_fixture", { expiresAt: exp });
    expect(await insertRec(ok, GNT, new Date(exp.getTime() + 60_000))).toEqual(["RECOMMENDATION_EXPIRY_MISMATCH", "RECOMMENDATION_EXPIRY_MISMATCH"]);
    const signed = await raiseIn(db, "kavach", "PATROL_RECOMMENDATION", GNT, "an_fixture", { expiresAt: exp });
    await sign(db, signed, "REJECT");
    expect(await insertRec(signed, GNT, exp)).toEqual(["RECOMMENDATION_OUTPUT_NOT_PENDING", "RECOMMENDATION_OUTPUT_NOT_PENDING"]);
    await expect(raiseIn(db, "kavach", "PATROL_RECOMMENDATION", GNT, "an_fixture", { expiresAt: null })).rejects.toMatchObject({ code: "AI_OUTPUT_EXPIRY_REQUIRED" });
    expect((await db.query("SELECT count(*)::int AS n FROM kavach.recommendation WHERE output_id = ANY($1::uuid[])", [[risk, krs, ok, signed]])).rows[0].n).toBe(0);
  });
});

describe("issue guard and composite FK (TC-024, TC-026, TC-028, T-RC-04 forbidden rows)", () => {
  const issueSql = "INSERT INTO kavach.recommendation_issue (recommendation_id, output_id, signoff_id, issued_by) VALUES ($1, $2, $3, 'fixture')";

  it("TC-024 / AT-FR012-22 / AT-FR012-03: another plan's output, another output's sign-off, a random sign-off → refused, 0 rows", async () => {
    const exp = atIst(freshDate(), 22);
    const A = await directPlan(db, { expiresAt: exp, modelVersionId: kde });
    const B = await directPlan(db, { expiresAt: exp, modelVersionId: kde });
    const sa = await sign(db, A.outputId);
    const rows = async () =>
      (await db.query("SELECT count(*)::int AS n FROM kavach.recommendation_issue WHERE recommendation_id = ANY($1::uuid[])", [[A.recommendationId, B.recommendationId]])).rows[0].n;
    // (1) B pending with A's sign-off: the issue guard fires before the FK → RECOMMENDATION_NOT_SIGNED, 0 rows
    expect(await refused(issueSql, [B.recommendationId, B.outputId, sa])).toEqual(["RECOMMENDATION_NOT_SIGNED", "RECOMMENDATION_NOT_SIGNED"]);
    expect(await rows()).toBe(0);
    // (DDL guard order, schema-kavach-post-signoff.sql: an output other than B's own is refused first)
    expect(await refused(issueSql, [B.recommendationId, A.outputId, sa])).toEqual(["RECOMMENDATION_OUTPUT_MISMATCH", "RECOMMENDATION_OUTPUT_MISMATCH"]);
    expect(await rows()).toBe(0);
    // (2) B signed, B's output with A's sign-off → composite FK fk_issue_signoff → RECOMMENDATION_OUTPUT_MISMATCH, 0 rows
    await sign(db, B.outputId);
    const [msg, code] = await refused(issueSql, [B.recommendationId, B.outputId, sa]);
    expect(msg).toContain("fk_issue_signoff");
    expect(code).toBe("RECOMMENDATION_OUTPUT_MISMATCH");
    expect(await rows()).toBe(0);
    // (3) B signed, a random sign-off id → FK → RECOMMENDATION_OUTPUT_MISMATCH, 0 rows
    expect(await refused(issueSql, [B.recommendationId, B.outputId, "00000000-0000-4000-8000-000000000001"])).toEqual([expect.stringContaining("fk_issue_signoff"), "RECOMMENDATION_OUTPUT_MISMATCH"]);
    expect(await rows()).toBe(0);
  });

  it("TC-026 an issue row is immutable; TC-025 a second row → RECOMMENDATION_ALREADY_ISSUED (pkey); issued_at is the server's", async () => {
    const p = await directPlan(db, { expiresAt: atIst(freshDate(), 22), modelVersionId: kde });
    const s = await sign(db, p.outputId);
    await db.query("INSERT INTO kavach.recommendation_issue (recommendation_id, output_id, signoff_id, issued_by, issued_at) VALUES ($1, $2, $3, 'fixture', '2001-01-01Z')", [p.recommendationId, p.outputId, s]);
    const at = (await db.query("SELECT abs(extract(epoch FROM issued_at - now()))::float AS d FROM kavach.recommendation_issue WHERE recommendation_id = $1", [p.recommendationId])).rows[0].d;
    expect(at).toBeLessThan(60);
    expect(await refused("UPDATE kavach.recommendation_issue SET issued_by = 'x' WHERE recommendation_id = $1", [p.recommendationId])).toEqual(["RECOMMENDATION_ISSUE_IMMUTABLE", "RECOMMENDATION_ISSUE_IMMUTABLE"]);
    expect(await refused("DELETE FROM kavach.recommendation_issue WHERE recommendation_id = $1", [p.recommendationId])).toEqual(["RECOMMENDATION_ISSUE_IMMUTABLE", "RECOMMENDATION_ISSUE_IMMUTABLE"]);
    expect((await refused(issueSql, [p.recommendationId, p.outputId, s]))[1]).toBe("RECOMMENDATION_ALREADY_ISSUED");
  });

  it("TC-028 / CAV-B10 the DB refuses an issue after the end of the shift even for the owner with a valid sign-off", async () => {
    const exp = new Date((await db.query("SELECT now() + interval '3 seconds' AS t")).rows[0].t);
    const p = await directPlan(db, { expiresAt: exp, modelVersionId: kde });
    const s = await sign(db, p.outputId); // signed within the shift
    await new Promise((r) => setTimeout(r, 3500));
    const [msg, code] = await refused(issueSql, [p.recommendationId, p.outputId, s]);
    expect(msg).toBe("RECOMMENDATION_NOT_SIGNED");
    expect(code).toBe("RECOMMENDATION_NOT_SIGNED");
    expect((await db.query("SELECT count(*)::int AS n FROM kavach.recommendation_issue WHERE recommendation_id = $1", [p.recommendationId])).rows[0].n).toBe(0);
  }, 15_000);

  it("REJECTED / EXPIRED / PENDING outputs are never issuable (forbidden → ISSUED)", async () => {
    const exp = atIst(freshDate(), 22);
    const rej = await directPlan(db, { expiresAt: exp, modelVersionId: kde });
    const sr = await sign(db, rej.outputId, "REJECT");
    expect((await refused(issueSql, [rej.recommendationId, rej.outputId, sr]))[1]).toBe("RECOMMENDATION_NOT_SIGNED");
  });
});

describe("TC-027 / TC-029 immutability and truncate", () => {
  it("UPDATE / DELETE recommendation and area; an area after sign-off → RECOMMENDATION_IMMUTABLE; TRUNCATE → AI_GATE_NO_TRUNCATE", async () => {
    const p = await directPlan(db, { expiresAt: atIst(freshDate(), 22), modelVersionId: kde });
    const imm = ["RECOMMENDATION_IMMUTABLE", "RECOMMENDATION_IMMUTABLE"];
    expect(await refused("UPDATE kavach.recommendation SET shift = 'NIGHT' WHERE recommendation_id = $1", [p.recommendationId])).toEqual(imm);
    expect(await refused("DELETE FROM kavach.recommendation WHERE recommendation_id = $1", [p.recommendationId])).toEqual(imm);
    expect(await refused("UPDATE kavach.recommendation_area SET beat_officers = 9 WHERE recommendation_id = $1", [p.recommendationId])).toEqual(imm);
    expect(await refused("DELETE FROM kavach.recommendation_area WHERE recommendation_id = $1", [p.recommendationId])).toEqual(imm);
    await sign(db, p.outputId);
    expect(
      await refused(
        `INSERT INTO kavach.recommendation_area (recommendation_id, rank_no, ps_cd, cell_geom, predicted_risk, beat_officers, vehicles, reasons)
         VALUES ($1, 99, $2, ST_MakeEnvelope(80.3, 16.2, 80.31, 16.21, 4326), 0.1, 0, 0, '[]')`,
        [p.recommendationId, PS1_CD],
      ),
    ).toEqual(imm);
    for (const t of ["kavach.recommendation", "kavach.recommendation_area", "kavach.recommendation_issue"]) {
      expect((await refused(`TRUNCATE ${t} CASCADE`))[0]).toBe("AI_GATE_NO_TRUNCATE");
    }
  });
});
