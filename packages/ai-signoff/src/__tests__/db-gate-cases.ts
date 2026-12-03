/**
 * TS-FR012-DB-01 on a fresh kavach-shaped gate DB (001 + 003; LLD FR-012-tests "DB fixtures"). Registered from db.test.ts.
 * The client functions run as dopams_api (member of ai_signoff_runtime, NOT the owner); owner-only probes use the owner.
 * Cases: TC-001..TC-016, TC-019..TC-022, TC-024 (registry logic), TC-027, TC-031, TC-032, TC-035, TC-036, TC-053 + the
 * SQL invariants after every case. TS-FR012-DB-01 cases on the DOMAIN databases (TC-020/035/053 per app) stay in db.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import type { PoolClient } from "pg";
import { assertRegistryComplete } from "../registry";
import { expireDue, sweepOnce, EXPIRY_LOCK_KEY } from "../expiry";
import { list } from "../query";
import { raiseOutput } from "../raise";
import { signOffAndApply } from "../signoff";
import { signoffError, type SignoffError } from "../errors";
import { assertUsable, usablePayload } from "../usable";
import type { LegacyStateRegistry, SignOffOptions, VerifiedPrincipal } from "../types";
import { BASIS, P, PR, expectInvariants, freshGateDb, inHours, posting, principal, raiseFixture, type SuiteDb } from "./fixtures";

const KAVACH_REGISTRY: LegacyStateRegistry = { recommendation: "NO_LEGACY_STATE", risk_score: "NO_LEGACY_STATE" };
const PROTECTED = ["RISK_FLAG", "SUSPECT_LINK", "PATROL_RECOMMENDATION", "LEGAL_SECTION_SUGGESTION", "DRAFTED_DOCUMENT", "ESCALATION"];

async function rejection(p: Promise<unknown>): Promise<SignoffError> {
  try {
    await p;
  } catch (e) {
    return e as SignoffError;
  }
  throw new Error("expected a rejection");
}

async function attempt(pool: pg.Pool, sql: string, params: unknown[] = []): Promise<{ ok: boolean; code?: string; message?: string }> {
  try {
    await pool.query(sql, params);
    return { ok: true };
  } catch (e) {
    const x = e as { code?: string; message?: string };
    return { ok: false, code: x.code, message: x.message };
  }
}

function expectTrigger(o: { ok: boolean; code?: string; message?: string }, code: string): void {
  expect(o.ok, `${code}: unexpectedly succeeded`).toBe(false);
  expect(o.message ?? "", `SQLSTATE ${o.code}`).toMatch(new RegExp(`^${code}\\b`));
}

function expectDenied(o: { ok: boolean; code?: string; message?: string }, what: string): void {
  expect(o.ok, `${what}: unexpectedly succeeded`).toBe(false);
  expect(o.code, `${what}: ${o.message}`).toBe("42501");
}

export function gateCases(): void {
  describe("P11 gate DB (kavach-shaped, 001 + 003) — TS-FR012-DB-01", () => {
    let db: SuiteDb;
    let rt: pg.Pool;
    let owner: pg.Pool;

    const sign = async (
      outputId: string,
      p: VerifiedPrincipal,
      decision: "CONCUR" | "MODIFY" | "REJECT" = "CONCUR",
      extra: { basis?: string; modifiedPayload?: object; options?: SignOffOptions; registry?: LegacyStateRegistry } = {},
    ) => {
      const c = await rt.connect();
      try {
        return await signOffAndApply(
          c,
          extra.registry ?? KAVACH_REGISTRY,
          {
            outputId,
            principal: p,
            decision,
            basis: extra.basis ?? BASIS,
            ...(extra.modifiedPayload !== undefined ? { modifiedPayload: extra.modifiedPayload } : {}),
            requestId: "req-test",
          },
          extra.options,
        );
      } finally {
        c.release();
      }
    };
    const status = async (id: string) => (await owner.query("SELECT status FROM ai_output WHERE output_id = $1", [id])).rows[0].status as string;
    const signoffCount = async (id: string) => Number((await owner.query("SELECT count(*) AS n FROM ai_signoff WHERE output_id = $1", [id])).rows[0].n);

    beforeAll(async () => {
      db = await freshGateDb("p11_gate_db");
      rt = db.runtime;
      owner = db.owner;
    });
    afterEach(async () => {
      if (owner) await expectInvariants(owner);
    });
    afterAll(async () => {
      await db?.close();
    });

    it("TC-001 every protected type is raised PENDING_REVIEW; requester normalised; a client status is ignored (AT-FR012-01)", async () => {
      for (const t of PROTECTED) {
        const id = await raiseFixture(rt, t, P.GNT, "  P-AN-GNT ", t === "PATROL_RECOMMENDATION" ? { expiresAt: inHours(6) } : {});
        const r = await owner.query("SELECT status, requested_by, output_type, node_path::text AS node_path FROM ai_output WHERE output_id = $1", [id]);
        expect(r.rows[0]).toEqual({ status: "PENDING_REVIEW", requested_by: "p-an-gnt", output_type: t, node_path: P.GNT });
      }
      const direct = await rt.query(
        `INSERT INTO ai_output (app, output_type, node_path, payload, model_ref, requested_by, status)
         VALUES ('kavach', 'RISK_FLAG', $1::ltree, '{}'::jsonb, 'm', 'x', 'SIGNED_CONCUR') RETURNING status`,
        [P.GNT],
      );
      expect(direct.rows[0].status).toBe("PENDING_REVIEW");
    });

    it("TC-002 informational type → INFORMATIONAL, usable without sign-off (AT-FR012-13)", async () => {
      const id = await raiseFixture(rt, "TREND_SUMMARY", P.GNT, "analyst_gnt", { payload: { trend: [1, 2, 3] } });
      expect(await status(id)).toBe("INFORMATIONAL");
      expect((await owner.query("SELECT ai_output_is_usable($1) AS u", [id])).rows[0].u).toBe(true);
      const c = await rt.connect();
      try {
        expect(await usablePayload(c, id)).toEqual({ outputType: "TREND_SUMMARY", payload: { trend: [1, 2, 3] } });
        await expect(assertUsable(c, id, ["TREND_SUMMARY"])).resolves.toBeUndefined();
      } finally {
        c.release();
      }
    });

    it("TC-003 patrol output without expiry → AI_OUTPUT_EXPIRY_REQUIRED (500), no row", async () => {
      const before = Number((await owner.query("SELECT count(*) AS n FROM ai_output")).rows[0].n);
      const e = await rejection(raiseFixture(rt, "PATROL_RECOMMENDATION", P.GNT, "analyst_gnt"));
      expect([e.code, e.statusCode]).toEqual(["AI_OUTPUT_EXPIRY_REQUIRED", 500]);
      expect(Number((await owner.query("SELECT count(*) AS n FROM ai_output")).rows[0].n)).toBe(before);
    });

    it("TC-004 unknown output type → AI_OUTPUT_TYPE_UNKNOWN (404)", async () => {
      const e = await rejection(raiseFixture(rt, "NOT_A_TYPE", P.GNT, "analyst_gnt"));
      expect([e.code, e.statusCode]).toEqual(["AI_OUTPUT_TYPE_UNKNOWN", 404]);
    });

    it("TC-005 CONCUR happy path: one row, server time, signer from the SP posting; SIGNED_CONCUR; usable = original (AT-FR012-04)", async () => {
      const payload = { flag: "HIGH", person: "synthetic-1" };
      const id = await raiseFixture(rt, "RISK_FLAG", P.GNT, "system:risk-scoring", { payload });
      const res = await sign(id, PR.sp_gnt());
      expect(res.outputStatus).toBe("SIGNED_CONCUR");
      expect(res.signoff).toMatchObject({ signerUserId: "sp_gnt", signerRank: "SP", signerRankLevel: 4, signerNodePath: P.GNT, decision: "CONCUR", basis: BASIS });
      const r = await owner.query("SELECT abs(extract(epoch FROM (signed_at - now()))) AS drift FROM ai_signoff WHERE output_id = $1", [id]);
      expect(Number(r.rows[0].drift)).toBeLessThan(5);
      expect(await signoffCount(id)).toBe(1);
      expect(await status(id)).toBe("SIGNED_CONCUR");
      const c = await rt.connect();
      try {
        expect((await usablePayload(c, id)).payload).toEqual(payload);
      } finally {
        c.release();
      }
    });

    it("TC-006 MODIFY via a registered validator → SIGNED_MODIFIED; usablePayload returns ONLY the modified payload (AMB-18, AT-FR012-34)", async () => {
      const original = { areas: [{ areaPath: P.GNT1, officers: 3 }] };
      const modified = { areas: [{ areaPath: P.GNT1, officers: 4 }] };
      const id = await raiseFixture(rt, "PATROL_RECOMMENDATION", P.GNT, "analyst_gnt", { expiresAt: inHours(6), payload: original });
      let seen: unknown = null;
      const res = await sign(id, PR.ig_r1(), "MODIFY", {
        modifiedPayload: modified,
        options: { modifyValidators: { PATROL_RECOMMENDATION: async (_c, out, m) => void (seen = { type: out.outputType, m }) } },
      });
      expect(seen).toEqual({ type: "PATROL_RECOMMENDATION", m: modified });
      expect(res.outputStatus).toBe("SIGNED_MODIFIED");
      const c = await rt.connect();
      try {
        expect((await usablePayload(c, id)).payload).toEqual(modified);
      } finally {
        c.release();
      }
      // the original stays retrievable as the AI output (not usable as such)
      expect((await owner.query("SELECT payload FROM ai_output WHERE output_id = $1", [id])).rows[0].payload).toEqual(original);
    });

    it("TC-007 REJECT → REJECTED; never usable (AT-FR012-24)", async () => {
      const id = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      expect((await sign(id, PR.sp_gnt(), "REJECT")).outputStatus).toBe("REJECTED");
      expect((await owner.query("SELECT ai_output_is_usable($1) AS u", [id])).rows[0].u).toBe(false);
      const c = await rt.connect();
      try {
        expect((await rejection(usablePayload(c, id))).code).toBe("AI_GATE_SIGNOFF_REQUIRED");
        expect((await rejection(assertUsable(c, id))).code).toBe("AI_GATE_SIGNOFF_REQUIRED");
        expect((await rejection(assertUsable(c, id, ["PATROL_RECOMMENDATION"]))).code).toBe("AI_GATE_TYPE_MISMATCH");
      } finally {
        c.release();
      }
    });

    it("TC-008 self sign-off refused before insert, also via an additional-charge posting; DB refuses the same (AT-FR012-14/15)", async () => {
      const id = await raiseFixture(rt, "DRAFTED_DOCUMENT", P.GNT, "SP_GNT ");
      const sp = principal("sp_gnt", [posting(P.GNT, "SP", 4), posting(P.GNT_RANGE, "IGP", 5, "IG (additional charge)", true)], ["sp"]);
      const e = await rejection(sign(id, sp));
      expect([e.code, e.statusCode]).toEqual(["AI_SIGNOFF_SELF", 403]);
      expect(await signoffCount(id)).toBe(0);
      const direct = await attempt(
        owner,
        `INSERT INTO ai_signoff (output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path, decision, basis)
         VALUES ($1, 'Sp_Gnt', 'IGP', 5, 'x', $2::ltree, 'CONCUR', $3)`,
        [id, P.GNT_RANGE, BASIS],
      );
      expectTrigger(direct, "AI_SIGNOFF_SELF");
      expect(await status(id)).toBe("PENDING_REVIEW");
    });

    it("TC-009 rank boundary: SHO (1) refused AI_SIGNOFF_RANK; CI (2) = minimum passes (AT-FR012-16)", async () => {
      const id = await raiseFixture(rt, "LEGAL_SECTION_SUGGESTION", P.PS1, "analyst_gnt");
      const e = await rejection(sign(id, PR.sho_ps1()));
      expect([e.code, e.statusCode]).toEqual(["AI_SIGNOFF_RANK", 403]);
      expect((await sign(id, PR.ci_gnt1a())).outputStatus).toBe("SIGNED_CONCUR");
    });

    it("TC-010 ranked signer of another district → AI_SIGNOFF_OUT_OF_SCOPE; range IG passes (AT-FR012-17)", async () => {
      const id = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      const e = await rejection(sign(id, PR.sp_krs()));
      expect([e.code, e.statusCode]).toEqual(["AI_SIGNOFF_OUT_OF_SCOPE", 403]);
      expect(await signoffCount(id)).toBe(0);
      const ok = await sign(id, PR.ig_r1());
      expect(ok.signoff.signerNodePath).toBe(P.GNT_RANGE);
    });

    it("TC-011 signer posted BELOW the node → AI_SIGNOFF_OUT_OF_SCOPE (AT-FR012-18)", async () => {
      const id = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      expect((await rejection(sign(id, PR.sdpo_gnt1()))).code).toBe("AI_SIGNOFF_OUT_OF_SCOPE");
    });

    it("AT-FR012-36 signing rank per posting: additional-charge SP at Palnadu signs Palnadu; the SDPO rank never signs a Guntur district output", async () => {
      const sdpoAc = principal("sdpo_gnt1_ac", [posting(P.GNT1, "DSP", 3, "SDPO GNT1"), posting(P.PALNADU, "SP", 4, "SP Palnadu (additional charge)", true)], ["sdpo", "sp"]);
      const pal = await raiseFixture(rt, "PATROL_RECOMMENDATION", P.PALNADU, "analyst_pal", { expiresAt: inHours(6) });
      const gnt = await raiseFixture(rt, "PATROL_RECOMMENDATION", P.GNT, "analyst_gnt", { expiresAt: inHours(6) });
      const ok = await sign(pal, sdpoAc);
      expect(ok.signoff).toMatchObject({ signerRank: "SP", signerRankLevel: 4, signerDesignation: "SP Palnadu (additional charge)", signerNodePath: P.PALNADU });
      expect((await rejection(sign(gnt, sdpoAc))).code).toBe("AI_SIGNOFF_OUT_OF_SCOPE");
    });

    it("TC-012 no ranked posting (analyst / administrator / no posting) → SIGNER_POSTING_REQUIRED, no row (AT-FR012-19)", async () => {
      const id = await raiseFixture(rt, "RISK_FLAG", P.GNT, "someone_else");
      for (const p of [PR.analyst_gnt(), PR.admin(), PR.nopost()]) {
        const e = await rejection(sign(id, p));
        expect([e.code, e.statusCode], p.username).toEqual(["SIGNER_POSTING_REQUIRED", 403]);
      }
      expect(await signoffCount(id)).toBe(0);
    });

    it("TC-013 service / system principals never create a sign-off (DB part: no row; AT-FR012-10)", async () => {
      const id = await raiseFixture(rt, "PATROL_RECOMMENDATION", P.GNT, "system:patrol-scheduler", { expiresAt: inHours(6) });
      for (const p of [PR.svc_ci(), PR.system_risk(), principal("svc_kavach_api", [posting("ap", "DGP", 7)], ["dgp"], "delegation", "j1")]) {
        expect((await rejection(sign(id, p))).code).toBe("FORBIDDEN");
      }
      expect(await signoffCount(id)).toBe(0);
      // a scheduler-requested plan is signable only by a human officer's own request
      expect((await sign(id, PR.ig_r1())).outputStatus).toBe("SIGNED_CONCUR");
    });

    it("TC-014 a second sign-off → AI_SIGNOFF_NOT_PENDING; the first is unchanged (AT-FR012-21)", async () => {
      const id = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      const first = await sign(id, PR.sp_gnt());
      expect((await rejection(sign(id, PR.dgp(), "REJECT"))).code).toBe("AI_SIGNOFF_NOT_PENDING");
      expect((await rejection(sign(id, PR.sp_gnt(), "MODIFY", { modifiedPayload: { x: 1 } }))).code).toBe("AI_SIGNOFF_NOT_PENDING");
      const r = await owner.query("SELECT signoff_id, decision FROM ai_signoff WHERE output_id = $1", [id]);
      expect(r.rows).toEqual([{ signoff_id: first.signoffId, decision: "CONCUR" }]);
    });

    it("TC-015 concurrent sign-offs: exactly one wins, the other AI_SIGNOFF_NOT_PENDING — 10 repetitions (AT-FR012-23)", async () => {
      for (let i = 0; i < 10; i++) {
        const id = await raiseFixture(rt, "PATROL_RECOMMENDATION", P.GNT, "analyst_gnt", { expiresAt: inHours(6) });
        const results = await Promise.allSettled([sign(id, PR.ig_r1()), sign(id, PR.dgp())]);
        const ok = results.filter((r) => r.status === "fulfilled");
        const bad = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
        expect(ok.length, `repetition ${i}`).toBe(1);
        expect(bad.map((b) => (b.reason as SignoffError).code)).toEqual(["AI_SIGNOFF_NOT_PENDING"]);
        expect(await signoffCount(id)).toBe(1);
      }
    });

    it("TC-016 expired output → AI_SIGNOFF_EXPIRED; status EXPIRED immediately; excluded from PENDING lists (AC-012-5, AT-FR012-20 generic)", async () => {
      const t = (await owner.query("SELECT now() + interval '2 seconds' AS t")).rows[0].t as Date;
      const id = await raiseFixture(rt, "PATROL_RECOMMENDATION", "ap.t016", "analyst_gnt", { expiresAt: t });
      const ctl = await raiseFixture(rt, "PATROL_RECOMMENDATION", "ap.t016", "analyst_gnt", { expiresAt: inHours(6) });
      const signer = principal("ig_t016", [posting("ap.t016", "IGP", 5)], ["range_ig"]);
      expect((await sign(ctl, signer)).outputStatus).toBe("SIGNED_CONCUR"); // control before expiry
      await new Promise((r) => setTimeout(r, 3000));
      const pending = async () => {
        const c = await rt.connect();
        try {
          return (await list(c, { scopePaths: ["ap.t016"], status: "PENDING_REVIEW", limit: 50 })).items.map((x) => x.outputId);
        } finally {
          c.release();
        }
      };
      expect(await pending()).not.toContain(id);
      const e = await rejection(sign(id, signer));
      expect([e.code, e.statusCode]).toEqual(["AI_SIGNOFF_EXPIRED", 409]);
      expect(await status(id)).toBe("EXPIRED");
      expect(await signoffCount(id)).toBe(0);
      expect(await pending()).not.toContain(id);
    });

    it("TC-019 direct INSERT with a past signed_at → the database writes now() (AT-FR012-08)", async () => {
      const id = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      await owner.query(
        `INSERT INTO ai_signoff (output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path, decision, basis, signed_at)
         VALUES ($1, 'sp_gnt', 'SP', 4, 'SP', $2::ltree, 'CONCUR', $3, '2020-01-01T00:00:00Z')`,
        [id, P.GNT, BASIS],
      );
      const r = await owner.query("SELECT abs(extract(epoch FROM (signed_at - now()))) AS drift, signed_at > '2025-01-01' AS recent FROM ai_signoff WHERE output_id = $1", [id]);
      expect(r.rows[0].recent).toBe(true);
      expect(Number(r.rows[0].drift)).toBeLessThan(5);
    });

    it("TC-020 immutability: runtime login lacks the privileges (42501); the owner is refused by the triggers (AT-FR012-09)", async () => {
      const signed = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      await sign(signed, PR.sp_gnt());
      const pending = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt", { expiresAt: inHours(6) });
      // runtime login (dopams_api)
      expectDenied(await attempt(rt, "UPDATE ai_signoff SET basis = 'changed basis text here ok' WHERE output_id = $1", [signed]), "runtime UPDATE ai_signoff");
      expectDenied(await attempt(rt, "DELETE FROM ai_signoff WHERE output_id = $1", [signed]), "runtime DELETE ai_signoff");
      expectDenied(await attempt(rt, "UPDATE ai_output SET payload = '{}'::jsonb WHERE output_id = $1", [pending]), "runtime UPDATE ai_output.payload");
      expectDenied(await attempt(rt, "DELETE FROM ai_output WHERE output_id = $1", [pending]), "runtime DELETE ai_output");
      expectTrigger(await attempt(rt, "UPDATE ai_output SET status = 'SIGNED_CONCUR' WHERE output_id = $1", [pending]), "AI_OUTPUT_NO_SIGNOFF");
      expectTrigger(await attempt(rt, "UPDATE ai_output SET status = 'REJECTED' WHERE output_id = $1", [signed]), "AI_OUTPUT_STATUS_FINAL");
      expectTrigger(await attempt(rt, "UPDATE ai_output SET status = 'EXPIRED' WHERE output_id = $1", [pending]), "AI_OUTPUT_NOT_EXPIRED");
      for (const t of ["ai_signoff", "ai_output", "ai_output_type", "ai_output_type_audit"]) expectDenied(await attempt(rt, `TRUNCATE ${t}`), `runtime TRUNCATE ${t}`);
      expectDenied(await attempt(rt, "ALTER TABLE ai_signoff DISABLE TRIGGER ALL"), "runtime DISABLE TRIGGER");
      // owner: triggers decide
      expectTrigger(await attempt(owner, "UPDATE ai_signoff SET basis = 'changed basis text here ok' WHERE output_id = $1", [signed]), "AI_SIGNOFF_IMMUTABLE");
      expectTrigger(await attempt(owner, "UPDATE ai_signoff SET decision = 'REJECT' WHERE output_id = $1", [signed]), "AI_SIGNOFF_IMMUTABLE");
      expectTrigger(await attempt(owner, "DELETE FROM ai_signoff WHERE output_id = $1", [signed]), "AI_SIGNOFF_IMMUTABLE");
      expectTrigger(await attempt(owner, "UPDATE ai_output SET payload = '{}'::jsonb WHERE output_id = $1", [pending]), "AI_OUTPUT_IMMUTABLE");
      expectTrigger(await attempt(owner, "DELETE FROM ai_output WHERE output_id = $1", [pending]), "AI_OUTPUT_IMMUTABLE");
      for (const t of ["ai_signoff", "ai_output", "ai_output_type"]) expectTrigger(await attempt(owner, `TRUNCATE ${t} CASCADE`), "AI_GATE_NO_TRUNCATE");
      expect(await signoffCount(signed)).toBe(1);
    });

    it("TC-021 final status and status mismatch (owner-only probe, rolled back)", async () => {
      const signed = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      await sign(signed, PR.sp_gnt());
      expectTrigger(await attempt(owner, "UPDATE ai_output SET status = 'REJECTED' WHERE output_id = $1", [signed]), "AI_OUTPUT_STATUS_FINAL");
      const pending = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      const c = await owner.connect();
      try {
        await c.query("BEGIN");
        await c.query("ALTER TABLE ai_signoff DISABLE TRIGGER trg_ai_signoff_apply");
        await c.query(
          `INSERT INTO ai_signoff (output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path, decision, basis)
           VALUES ($1, 'sp_gnt', 'SP', 4, 'SP', $2::ltree, 'REJECT', $3)`,
          [pending, P.GNT, BASIS],
        );
        let msg = "";
        try {
          await c.query("UPDATE ai_output SET status = 'SIGNED_CONCUR' WHERE output_id = $1", [pending]);
        } catch (e) {
          msg = (e as Error).message;
        }
        expect(msg).toMatch(/^AI_OUTPUT_STATUS_MISMATCH\b/);
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        c.release();
      }
      expect(await status(pending)).toBe("PENDING_REVIEW");
    });

    it("TC-022 MODIFY rules (D-5): every refusal writes nothing", async () => {
      const patrol = await raiseFixture(rt, "PATROL_RECOMMENDATION", P.GNT, "analyst_gnt", { expiresAt: inHours(6) });
      const risk = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      const validators: SignOffOptions = { modifyValidators: { PATROL_RECOMMENDATION: async () => undefined } };
      const c1 = await rejection(sign(patrol, PR.ig_r1(), "MODIFY", { options: validators }));
      expect([c1.code, c1.statusCode]).toEqual(["AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED", 400]);
      const c2 = await rejection(sign(patrol, PR.ig_r1(), "REJECT", { modifiedPayload: { a: 1 }, options: validators }));
      expect([c2.code, c2.statusCode]).toEqual(["VALIDATION_ERROR", 400]);
      const c3 = await rejection(sign(risk, PR.sp_gnt(), "MODIFY", { modifiedPayload: { a: 1 }, options: validators }));
      expect([c3.code, c3.statusCode]).toEqual(["AI_SIGNOFF_MODIFY_NOT_ALLOWED", 422]);
      const c4 = await rejection(sign(patrol, PR.ig_r1(), "MODIFY", { modifiedPayload: { a: 1 } }));
      expect([c4.code, c4.statusCode]).toEqual(["AI_SIGNOFF_MODIFY_NOT_ALLOWED", 422]);
      const c5 = await rejection(
        sign(patrol, PR.ig_r1(), "MODIFY", {
          modifiedPayload: { a: 1 },
          options: { modifyValidators: { PATROL_RECOMMENDATION: async () => Promise.reject(signoffError("VALIDATION_ERROR", "over strength")) } },
        }),
      );
      expect([c5.code, c5.statusCode]).toEqual(["VALIDATION_ERROR", 400]);
      expect(await signoffCount(patrol)).toBe(0);
      expect(await signoffCount(risk)).toBe(0);
      expect(await status(patrol)).toBe("PENDING_REVIEW");
    });

    it("AMB-24 basis word rule is the database's: 25 chars of digits/punctuation → AI_SIGNOFF_BASIS_INVALID; 20-char two-run basis and Telugu accepted (AT-FR012-05/06)", async () => {
      const a = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      const e = await rejection(sign(a, PR.sp_gnt(), "CONCUR", { basis: "1234567890 !!!!! 12345678" }));
      expect([e.code, e.statusCode]).toEqual(["AI_SIGNOFF_BASIS_INVALID", 400]);
      const one = await rejection(sign(a, PR.sp_gnt(), "CONCUR", { basis: "Approvedwithoutcomment12" }));
      expect(one.code).toBe("AI_SIGNOFF_BASIS_INVALID");
      expect((await sign(a, PR.sp_gnt(), "CONCUR", { basis: "Area GNT1 risk okay." })).outputStatus).toBe("SIGNED_CONCUR");
      const b = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      const te = "గత వారం దొంగతనం కేసులను పరిశీలించాను, కేటాయింపు సరైనదే.";
      const r = await sign(b, PR.sp_gnt(), "CONCUR", { basis: te });
      expect(r.signoff.basis).toBe(te);
      expect(Buffer.from((await owner.query("SELECT basis FROM ai_signoff WHERE output_id = $1", [b])).rows[0].basis).equals(Buffer.from(te))).toBe(true);
    });

    it("TC-024 (registry logic) assertRegistryComplete: a trg_gate table without a handler throws; kavach with a handler throws; complete registries pass", async () => {
      const handler = { table: "unocross_draft", modifyAllowed: false, apply: async () => ({}) };
      await owner.query("CREATE TABLE IF NOT EXISTS unocross_draft (id uuid PRIMARY KEY)");
      await owner.query("CREATE OR REPLACE FUNCTION p11_noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$");
      await owner.query("DROP TRIGGER IF EXISTS trg_gate ON unocross_draft");
      await owner.query("CREATE TRIGGER trg_gate BEFORE UPDATE ON unocross_draft FOR EACH ROW EXECUTE FUNCTION p11_noop()");
      try {
        await expect(assertRegistryComplete({}, "dopams", owner)).rejects.toThrow(/^AI_SIGNOFF_REGISTRY_INCOMPLETE: unocross_draft$/);
        await expect(assertRegistryComplete({ unocross_draft: "NO_LEGACY_STATE" }, "dopams", owner)).rejects.toThrow(/unocross_draft/);
        await expect(assertRegistryComplete({ unocross_draft: handler }, "dopams", owner)).resolves.toBeUndefined();
        await expect(assertRegistryComplete({ recommendation: handler }, "kavach", owner)).rejects.toThrow(/AI_SIGNOFF_REGISTRY_INCOMPLETE/);
      } finally {
        await owner.query("DROP TABLE unocross_draft");
        await owner.query("DROP FUNCTION p11_noop()");
      }
      await expect(assertRegistryComplete(KAVACH_REGISTRY, "kavach", owner)).resolves.toBeUndefined();
    });

    it("TC-027 infrastructure failure on the INSERT (57P01, 40001) → AI_SIGNOFF_WRITE_FAILED 503; ROLLBACK; output pending; no row (AT-FR012-25)", async () => {
      for (const code of ["57P01", "40001"]) {
        const id = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
        const real = await rt.connect();
        const log: string[] = [];
        const faulty = new Proxy(real, {
          get(target, prop, recv) {
            if (prop === "query") {
              return async (text: string, params?: unknown[]) => {
                log.push(String(text).trim().split(/\s+/)[0]);
                if (/INSERT\s+INTO\s+ai_signoff/i.test(String(text))) throw Object.assign(new Error("terminating connection due to administrator command"), { code });
                return target.query(text, params);
              };
            }
            return Reflect.get(target, prop, recv);
          },
        }) as PoolClient;
        try {
          const e = await rejection(signOffAndApply(faulty, KAVACH_REGISTRY, { outputId: id, principal: PR.sp_gnt(), decision: "CONCUR", basis: BASIS, requestId: "r" }));
          expect([e.code, e.statusCode], code).toEqual(["AI_SIGNOFF_WRITE_FAILED", 503]);
          expect(e.message).not.toMatch(/administrator/);
          expect(log).toContain("ROLLBACK");
        } finally {
          real.release();
        }
        expect(await status(id)).toBe("PENDING_REVIEW");
        expect(await signoffCount(id)).toBe(0);
      }
    });

    it("TC-031 list scope + own filter (SR-NODE-DESC)", async () => {
      const a = await raiseFixture(rt, "RISK_FLAG", "ap.t031.d1", "analyst_t031");
      const b = await raiseFixture(rt, "RISK_FLAG", "ap.t031.d1", "other_analyst");
      const k = await raiseFixture(rt, "RISK_FLAG", "ap.t031.d2", "analyst_t031");
      const top = await raiseFixture(rt, "RISK_FLAG", "ap.t031", "analyst_t031");
      const c = await rt.connect();
      try {
        const ids = async (q: Parameters<typeof list>[1]) => (await list(c, q)).items.map((x) => x.outputId).sort();
        expect(await ids({ scopePaths: ["ap.t031.d1"], limit: 50 })).toEqual([a, b].sort());
        expect(await ids({ scopePaths: ["ap.t031"], limit: 50 })).toEqual([a, b, k, top].sort());
        expect(await ids({ scopePaths: ["ap.t031.d1"], ownOnlyUser: " ANALYST_T031 ", limit: 50 })).toEqual([a]);
        expect(await ids({ scopePaths: ["ap.t031"], nodePath: "ap.t031.d2", limit: 50 })).toEqual([k]);
        expect(await ids({ scopePaths: [], limit: 50 })).toEqual([]);
      } finally {
        c.release();
      }
    });

    it("TC-032 list keyset + order: 120 pending (equal created_at pairs) → pages 50/50/20, ascending, no dup/miss; REJECTED descending; bad cursor 400", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 60; i++) {
        const c = await rt.connect();
        try {
          await c.query("BEGIN"); // two outputs per transaction share created_at = now()
          for (let j = 0; j < 2; j++) {
            ids.push((await raiseOutput(c, { app: "kavach", outputType: "RISK_FLAG", nodePath: "ap.t032", payload: { i, j }, modelRef: "m", requestedBy: "a" })).outputId);
          }
          await c.query("COMMIT");
        } finally {
          c.release();
        }
      }
      const c = await rt.connect();
      try {
        const seen: string[] = [];
        const sizes: number[] = [];
        let cursor: string | undefined;
        let prev: [string, string] | null = null;
        for (;;) {
          const page = await list(c, { scopePaths: ["ap.t032"], status: "PENDING_REVIEW", limit: 50, ...(cursor ? { cursor } : {}) });
          sizes.push(page.items.length);
          for (const it of page.items) {
            const key: [string, string] = [it.createdAt, it.outputId];
            if (prev) expect(prev[0] < key[0] || (prev[0] === key[0] && prev[1] < key[1])).toBe(true);
            prev = key;
            seen.push(it.outputId);
          }
          if (!page.nextCursor) break;
          cursor = page.nextCursor;
        }
        expect(sizes).toEqual([50, 50, 20]);
        expect(new Set(seen).size).toBe(120);
        expect([...seen].sort()).toEqual([...ids].sort());
        // REJECTED list is newest first
        const r1 = await raiseFixture(rt, "RISK_FLAG", "ap.t032r", "a");
        const r2 = await raiseFixture(rt, "RISK_FLAG", "ap.t032r", "a");
        const s = principal("sp_t032", [posting("ap.t032r", "SP", 4)], ["sp"]);
        await sign(r1, s, "REJECT");
        await sign(r2, s, "REJECT");
        const rej = await list(c, { scopePaths: ["ap.t032r"], status: "REJECTED", limit: 1 });
        expect(rej.items.map((x) => x.outputId)).toEqual([r2]);
        const rej2 = await list(c, { scopePaths: ["ap.t032r"], status: "REJECTED", limit: 1, cursor: rej.nextCursor as string });
        expect(rej2.items.map((x) => x.outputId)).toEqual([r1]);
        expect((await rejection(list(c, { scopePaths: ["ap.t032"], limit: 5, cursor: "not-a-cursor!" }))).code).toBe("VALIDATION_ERROR");
      } finally {
        c.release();
      }
    });

    it("TC-035 type audit append-only: runtime 42501; owner AUDIT_APPEND_ONLY", async () => {
      const u = await attempt(rt, "UPDATE ai_output_type SET min_rank_level = 2 WHERE output_type = 'TRANSLATION'");
      expect(u.ok, u.message).toBe(true);
      expectDenied(await attempt(rt, "UPDATE ai_output_type_audit SET app_user_id = 'x'"), "runtime UPDATE audit");
      expectDenied(await attempt(rt, "DELETE FROM ai_output_type_audit"), "runtime DELETE audit");
      expectTrigger(await attempt(owner, "UPDATE ai_output_type_audit SET app_user_id = 'x'"), "AUDIT_APPEND_ONLY");
      expectTrigger(await attempt(owner, "DELETE FROM ai_output_type_audit"), "AUDIT_APPEND_ONLY");
    });

    it("TC-036 expiry sweep: 2 of 3 expired once; a concurrent tick is skipped by the advisory lock (T-AO-04)", async () => {
      // clear any earlier-due rows of this suite first so the count below is exact
      await sweepOnce(rt);
      const t = (await owner.query("SELECT now() + interval '1 second' AS t")).rows[0].t as Date;
      const e1 = await raiseFixture(rt, "PATROL_RECOMMENDATION", "ap.t036", "a", { expiresAt: t });
      const e2 = await raiseFixture(rt, "PATROL_RECOMMENDATION", "ap.t036", "a", { expiresAt: t });
      const live = await raiseFixture(rt, "PATROL_RECOMMENDATION", "ap.t036", "a", { expiresAt: inHours(6) });
      await new Promise((r) => setTimeout(r, 1500));
      // a holder of the lock makes a tick skip
      const holder = await owner.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [EXPIRY_LOCK_KEY]);
        expect(await sweepOnce(rt)).toBeNull();
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      const results = await Promise.all([sweepOnce(rt), sweepOnce(rt)]);
      expect(results.filter((n) => n !== null && n > 0)).toEqual([2]);
      expect(results.reduce<number>((s, n) => s + (n ?? 0), 0)).toBe(2);
      expect([await status(e1), await status(e2), await status(live)]).toEqual(["EXPIRED", "EXPIRED", "PENDING_REVIEW"]);
      const c = await rt.connect();
      try {
        expect(await expireDue(c)).toBe(0);
      } finally {
        c.release();
      }
    });

    it("AM-012-1 (AMB-17): the worker login raises and expires but can never sign — direct INSERT 42501, signOffAndApply refused, nothing written", async () => {
      const id = await raiseFixture(db.worker, "RISK_FLAG", P.GNT, "system:worker");
      expectDenied(
        await attempt(
          db.worker,
          `INSERT INTO ai_signoff (output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path, decision, basis)
           VALUES ($1, 'sp_gnt', 'SP', 4, 'SP', $2::ltree, 'CONCUR', $3)`,
          [id, P.GNT, BASIS],
        ),
        "worker INSERT ai_signoff",
      );
      const c = await db.worker.connect();
      try {
        const e = await rejection(signOffAndApply(c, KAVACH_REGISTRY, { outputId: id, principal: PR.sp_gnt(), decision: "CONCUR", basis: BASIS, requestId: "r" }));
        expect(e.statusCode).toBeGreaterThanOrEqual(500); // a server-side misconfiguration, never a sign-off
      } finally {
        c.release();
      }
      expect(await signoffCount(id)).toBe(0);
      const t = (await owner.query("SELECT now() + interval '1 second' AS t")).rows[0].t as Date;
      const due = await raiseFixture(db.worker, "PATROL_RECOMMENDATION", "ap.am1", "a", { expiresAt: t });
      await new Promise((r) => setTimeout(r, 1300));
      expect(await sweepOnce(db.worker)).toBeGreaterThanOrEqual(1);
      expect(await status(due)).toBe("EXPIRED");
      // the api login signs
      expect((await sign(id, PR.sp_gnt())).outputStatus).toBe("SIGNED_CONCUR");
    });

    it("TC-053 runtime role has no destructive privilege (CAV-B05)", async () => {
      const id = await raiseFixture(rt, "RISK_FLAG", P.GNT, "analyst_gnt");
      expectDenied(await attempt(rt, "DELETE FROM ai_output WHERE output_id = $1", [id]), "DELETE ai_output");
      expectDenied(await attempt(rt, "TRUNCATE ai_signoff"), "TRUNCATE ai_signoff");
      expectDenied(await attempt(rt, "CREATE TRIGGER x BEFORE UPDATE ON ai_output FOR EACH ROW EXECUTE FUNCTION ai_signoff_immutable_fn()"), "CREATE TRIGGER");
      const who = await rt.query("SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su, pg_has_role(current_user, 'ai_signoff_runtime', 'USAGE') AS m");
      expect(who.rows[0]).toEqual({ u: "dopams_api", su: false, m: true });
    });
  });
}
