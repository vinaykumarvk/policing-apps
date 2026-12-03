/**
 * TS-FR012-INT-01 (route factory part): registerAiSignoffRoutes on a Fastify app with the same strict AJV options and
 * error mapping as api-core createApp, against a fresh kavach-shaped gate DB (runtime login dopams_api).
 * Cases: TC-013 (route), TC-017, TC-018, TC-027 (503 + Retry-After), TC-031 (route errors), TC-033, TC-034, TC-050,
 * TC-051 (package audit entries), API-SIGN-001/002/004 shapes. The test principal is injected by a test-only onRequest
 * hook standing in for the app's verified session / delegation principal.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerAiSignoffRoutes } from "../routes";
import type { LegacyStateRegistry, SignoffAuditEntry, VerifiedPrincipal } from "../types";
import { BASIS, P, PR, expectInvariants, freshGateDb, posting, principal, raiseFixture, type SuiteDb } from "./fixtures";

const REGISTRY: LegacyStateRegistry = { recommendation: "NO_LEGACY_STATE", risk_score: "NO_LEGACY_STATE" };

declare module "fastify" {
  interface FastifyRequest {
    testPrincipal?: VerifiedPrincipal | null;
  }
}

async function buildApp(pool: pg.Pool, audits: SignoffAuditEntry[]): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  await app.register(rateLimit, { global: false });
  // api-core createApp error mapping (FST_ERR_VALIDATION → VALIDATION_ERROR; 5xx → INTERNAL_ERROR)
  app.setErrorHandler((error, _req, reply) => {
    const err = error as Error & { statusCode?: number; code?: string };
    const statusCode = err.statusCode || 500;
    if (statusCode >= 500) return reply.code(500).send({ error: "INTERNAL_ERROR", message: "An unexpected error occurred", statusCode: 500 });
    const code = err.code === "FST_ERR_VALIDATION" ? "VALIDATION_ERROR" : err.code || "ERROR";
    return reply.code(statusCode).send({ error: code, message: err.message, statusCode });
  });
  app.addHook("onRequest", async (req) => {
    const h = req.headers["x-test-principal"];
    req.testPrincipal = typeof h === "string" ? (JSON.parse(Buffer.from(h, "base64").toString("utf8")) as VerifiedPrincipal) : null;
  });
  await registerAiSignoffRoutes(app, {
    app: "kavach",
    pool,
    legacyStateRegistry: REGISTRY,
    audit: async (e) => void audits.push(e),
    principalOf: (req: FastifyRequest) => req.testPrincipal ?? null,
  });
  await app.ready();
  return app;
}

const as = (p: VerifiedPrincipal) => ({ "x-test-principal": Buffer.from(JSON.stringify(p)).toString("base64") });

describe("registerAiSignoffRoutes (kavach-shaped gate DB)", () => {
  let db: SuiteDb;
  let app: FastifyInstance;
  const audits: SignoffAuditEntry[] = [];

  beforeAll(async () => {
    db = await freshGateDb("p11_gate_routes");
    app = await buildApp(db.runtime, audits);
  });
  afterAll(async () => {
    await app?.close();
    if (db) await expectInvariants(db.owner);
    await db?.close();
  });

  const post = (id: string, p: VerifiedPrincipal, payload: unknown) =>
    app.inject({ method: "POST", url: `/api/v1/ai-outputs/${id}/signoff`, headers: as(p), payload: payload as object });
  const rows = async (id: string) => Number((await db.owner.query("SELECT count(*) AS n FROM ai_signoff WHERE output_id = $1", [id])).rows[0].n);

  it("TC-017 basis: missing / 19 / 4001 chars → 400 VALIDATION_ERROR; digits-only 25 chars → 400 AI_SIGNOFF_BASIS_INVALID; Telugu → 201 (AT-FR012-05/06)", async () => {
    const id = await raiseFixture(db.runtime, "RISK_FLAG", P.GNT, "analyst_gnt");
    for (const body of [{ decision: "CONCUR" }, { decision: "CONCUR", basis: "a".repeat(9) + " " + "b".repeat(9) }, { decision: "CONCUR", basis: "word ".repeat(800) + "x" }]) {
      const r = await post(id, PR.sp_gnt(), body);
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe("VALIDATION_ERROR");
    }
    const bad = await post(id, PR.sp_gnt(), { decision: "CONCUR", basis: "1234567890 !!!!! 12345678" });
    expect([bad.statusCode, bad.json().error]).toEqual([400, "AI_SIGNOFF_BASIS_INVALID"]);
    for (const body of [{ decision: "APPROVE", basis: BASIS }, { basis: BASIS }, { decision: "CONCUR", basis: "                         " }]) {
      const r = await post(id, PR.sp_gnt(), body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await rows(id)).toBe(0);
    const te = await post(id, PR.sp_gnt(), { decision: "CONCUR", basis: "ఈ సమాచారం నిజమని నేను తనిఖీ చేశాను" });
    expect(te.statusCode).toBe(201);
    expect(te.json().signoff.basis).toBe("ఈ సమాచారం నిజమని నేను తనిఖీ చేశాను");
  });

  it("TC-018 forbidden body fields (signedAt / signerRank / signerNodePath, each alone) → 400 VALIDATION_ERROR, no row (AT-FR012-07)", async () => {
    const id = await raiseFixture(db.runtime, "RISK_FLAG", P.GNT, "analyst_gnt");
    for (const extra of [{ signedAt: "2026-01-01T00:00:00Z" }, { signerRank: "DGP" }, { signerNodePath: "ap" }, { signerRankLevel: 7 }]) {
      const r = await post(id, PR.sp_gnt(), { decision: "CONCUR", basis: BASIS, ...extra });
      expect([r.statusCode, r.json().error], JSON.stringify(extra)).toEqual([400, "VALIDATION_ERROR"]);
    }
    expect(await rows(id)).toBe(0);
    const ok = await post(id, PR.sp_gnt(), { decision: "CONCUR", basis: BASIS });
    expect(ok.statusCode).toBe(201);
    const s = ok.json().signoff;
    expect(s).toMatchObject({ signerRank: "SP", signerRankLevel: 4, signerNodePath: P.GNT, signerUserId: "sp_gnt" });
    expect(Math.abs(Date.parse(s.signedAt) - Date.now())).toBeLessThan(60_000);
    expect(ok.json().outputStatus).toBe("SIGNED_CONCUR");
  });

  it("TC-013 (route) service principal / admin / analyst cannot sign: 403 FORBIDDEN, no row (AT-FR012-10)", async () => {
    const id = await raiseFixture(db.runtime, "RISK_FLAG", P.GNT, "analyst_gnt");
    for (const p of [PR.svc_ci(), PR.system_risk(), PR.admin(), PR.analyst_gnt()]) {
      const r = await post(id, p, { decision: "CONCUR", basis: BASIS });
      expect([r.statusCode, r.json().error], p.username).toEqual([403, "FORBIDDEN"]);
    }
    expect(await rows(id)).toBe(0);
  });

  it("TC-033 an out-of-scope output is invisible: GET and POST → 404 NOT_FOUND; no row", async () => {
    const id = await raiseFixture(db.runtime, "RISK_FLAG", P.KRS, "analyst_krs");
    const g = await app.inject({ method: "GET", url: `/api/v1/ai-outputs/${id}`, headers: as(PR.sp_gnt()) });
    expect([g.statusCode, g.json().error]).toEqual([404, "NOT_FOUND"]);
    const p = await post(id, PR.sp_gnt(), { decision: "CONCUR", basis: BASIS });
    expect([p.statusCode, p.json().error]).toEqual([404, "NOT_FOUND"]);
    expect(await rows(id)).toBe(0);
    const own = await app.inject({ method: "GET", url: `/api/v1/ai-outputs/${id}`, headers: as(PR.sp_krs()) });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ outputId: id, app: "kavach", outputType: "RISK_FLAG", status: "PENDING_REVIEW", minRankLevel: 3, signoff: null });
  });

  it("TC-031 (route) list: shape, scope, analyst own-only, OUT_OF_SCOPE, SCOPE_NOT_RESOLVED, admin FORBIDDEN, bad cursor 400", async () => {
    const mine = await raiseFixture(db.runtime, "RISK_FLAG", "ap.r031.d1", "analyst_r031");
    const other = await raiseFixture(db.runtime, "RISK_FLAG", "ap.r031.d1", "someone");
    const sp = principal("sp_r031", [posting("ap.r031", "SP", 4)], ["sp"]);
    const an = principal("analyst_r031", [posting("ap.r031", null, null, null)], ["analyst"]);
    const l = await app.inject({ method: "GET", url: "/api/v1/ai-outputs?status=PENDING_REVIEW&limit=10", headers: as(sp) });
    expect(l.statusCode).toBe(200);
    expect(l.json().app).toBe("kavach");
    expect(l.json().items.map((x: { outputId: string }) => x.outputId).sort()).toEqual([mine, other].sort());
    expect(l.json().nextCursor).toBeNull();
    const la = await app.inject({ method: "GET", url: "/api/v1/ai-outputs", headers: as(an) });
    expect(la.json().items.map((x: { outputId: string }) => x.outputId)).toEqual([mine]);
    const out = await app.inject({ method: "GET", url: "/api/v1/ai-outputs?nodePath=ap.other", headers: as(sp) });
    expect([out.statusCode, out.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
    const none = await app.inject({ method: "GET", url: "/api/v1/ai-outputs", headers: as(principal("sp_noscope", [], ["sp"])) });
    expect([none.statusCode, none.json().error]).toEqual([403, "SCOPE_NOT_RESOLVED"]);
    const adm = await app.inject({ method: "GET", url: "/api/v1/ai-outputs", headers: as(PR.admin()) });
    expect([adm.statusCode, adm.json().error]).toEqual([403, "FORBIDDEN"]);
    const cur = await app.inject({ method: "GET", url: "/api/v1/ai-outputs?cursor=zzz", headers: as(sp) });
    expect([cur.statusCode, cur.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    const lim = await app.inject({ method: "GET", url: "/api/v1/ai-outputs?limit=201", headers: as(sp) });
    expect([lim.statusCode, lim.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    const extra = await app.inject({ method: "GET", url: "/api/v1/ai-outputs?foo=1", headers: as(sp) });
    expect([extra.statusCode, extra.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    const unauth = await app.inject({ method: "GET", url: "/api/v1/ai-outputs" });
    expect(unauth.statusCode).toBe(401);
  });

  it("TC-034 output-type admin (AT-FR012-11/12, T-OT-01/02): protected refused, rank raise allowed, informational toggles audited", async () => {
    const admin = PR.admin();
    const patch = (type: string, body: object, p: VerifiedPrincipal = admin) =>
      app.inject({ method: "PATCH", url: `/api/v1/ai-output-types/${type}`, headers: as(p), payload: body });
    audits.length = 0;
    for (const [t, b] of [
      ["RISK_FLAG", { informational: true }],
      ["SUSPECT_LINK", { adverseCapable: false }],
      ["PATROL_RECOMMENDATION", { minRankLevel: 3 }],
      ["LEGAL_SECTION_SUGGESTION", { informational: true }],
      ["DRAFTED_DOCUMENT", { informational: true }],
    ] as const) {
      const r = await patch(t, b);
      expect([r.statusCode, r.json().error], t).toEqual([409, "AI_OUTPUT_TYPE_PROTECTED"]);
    }
    const up = await patch("PATROL_RECOMMENDATION", { minRankLevel: 5, reason: "raise for the pilot review" });
    expect(up.statusCode).toBe(200);
    expect(up.json()).toMatchObject({ outputType: "PATROL_RECOMMENDATION", minRankLevel: 5, isProtected: true, informational: false });
    const before = Number((await db.owner.query("SELECT count(*) AS n FROM ai_output_type_audit WHERE output_type = 'TREND_SUMMARY'")).rows[0].n);
    expect((await patch("TREND_SUMMARY", { informational: false })).statusCode).toBe(200);
    expect((await patch("TREND_SUMMARY", { informational: true })).statusCode).toBe(200);
    const aud = await db.owner.query("SELECT app_user_id FROM ai_output_type_audit WHERE output_type = 'TREND_SUMMARY' ORDER BY audit_id");
    expect(aud.rows.length - before).toBe(2);
    expect(aud.rows.slice(-2).map((r) => r.app_user_id)).toEqual(["admin", "admin"]);
    const flags = await patch("TRANSLATION", { adverseCapable: true });
    expect([flags.statusCode, flags.json().error]).toEqual([422, "AI_OUTPUT_TYPE_FLAGS_INVALID"]);
    const nope = await patch("NOPE_TYPE", { informational: true });
    expect([nope.statusCode, nope.json().error]).toEqual([404, "AI_OUTPUT_TYPE_UNKNOWN"]);
    const forb = await patch("TREND_SUMMARY", { informational: false }, PR.sp_gnt());
    expect([forb.statusCode, forb.json().error]).toEqual([403, "FORBIDDEN"]);
    const empty = await patch("TREND_SUMMARY", {});
    expect([empty.statusCode, empty.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    // direct SQL is refused the same way (AT-FR012-11 DB level)
    let msg = "";
    try {
      await db.owner.query("UPDATE ai_output_type SET informational = true WHERE output_type = 'RISK_FLAG'");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/^AI_OUTPUT_TYPE_PROTECTED/);
    // app audit: one ai_output_type.update per attempt, ALLOWED / DENIED with errorCode, before/after on success
    const typeAudits = audits.filter((a) => a.action === "ai_output_type.update");
    // 5 protected + 1 raise + 2 toggles + flags + unknown + non-admin (the {} body is refused by the schema before the handler)
    expect(typeAudits.length).toBe(11);
    expect(typeAudits.filter((a) => a.outcome === "ALLOWED").map((a) => a.resource)).toEqual([
      "ai_output_type:PATROL_RECOMMENDATION",
      "ai_output_type:TREND_SUMMARY",
      "ai_output_type:TREND_SUMMARY",
    ]);
    expect(typeAudits.find((a) => a.outcome === "ALLOWED")?.detail).toMatchObject({ reason: "raise for the pilot review", before: { minRankLevel: 4 }, after: { minRankLevel: 5 } });
    expect(typeAudits.filter((a) => a.outcome === "DENIED").every((a) => typeof a.detail.errorCode === "string")).toBe(true);
    const types = await app.inject({ method: "GET", url: "/api/v1/ai-output-types", headers: as(PR.sho_ps1()) });
    expect(types.statusCode).toBe(200);
    expect(types.json().items.find((t: { outputType: string }) => t.outputType === "PATROL_RECOMMENDATION").minRankLevel).toBe(5);
    const dlg = await app.inject({ method: "GET", url: "/api/v1/ai-output-types", headers: as({ ...PR.sp_gnt(), source: "delegation", jti: "j" }) });
    expect(dlg.statusCode).toBe(403);
  });

  it("TC-051 (package) every sign-off attempt is audited once: ALLOWED with signoffId, DENIED with errorCode; delegated jti + kavach X-Request-Id carried (AT-FR012-35)", async () => {
    audits.length = 0;
    const id = await raiseFixture(db.runtime, "RISK_FLAG", P.GNT1A, "analyst_gnt");
    const denied = await post(id, PR.ci_gnt1a(), { decision: "CONCUR", basis: BASIS });
    expect(denied.json().error).toBe("AI_SIGNOFF_RANK");
    const dlg = { ...PR.sp_gnt(), source: "delegation" as const, jti: "dlg-jti-51" };
    const ok = await app.inject({
      method: "POST",
      url: `/api/v1/ai-outputs/${id}/signoff`,
      headers: { ...as(dlg), "x-request-id": "kavach-req-51" },
      payload: { decision: "CONCUR", basis: BASIS },
    });
    expect(ok.statusCode).toBe(201);
    expect(audits.map((a) => [a.action, a.outcome, a.resource])).toEqual([
      ["signoff.submit", "DENIED", `ai_output:${id}`],
      ["signoff.submit", "ALLOWED", `ai_output:${id}`],
    ]);
    expect(audits[0].detail).toMatchObject({ errorCode: "AI_SIGNOFF_RANK", outputType: "RISK_FLAG", principalSource: "session" });
    expect(audits[0].scopePaths).toEqual([P.GNT1A]);
    expect(audits[1]).toMatchObject({ actorUserId: "sp_gnt", requestId: "kavach-req-51" });
    expect(audits[1].detail).toMatchObject({ app: "kavach", decision: "CONCUR", outputStatus: "SIGNED_CONCUR", principalSource: "delegation", delegationJti: "dlg-jti-51" });
    expect(audits[1].detail.signoffId).toBe(ok.json().signoff.signoffId);
    expect(JSON.stringify(audits)).not.toContain(BASIS);
  });

  it("TC-050 rate limit: the 61st sign-off POST of one user within a minute → 429 RATE_LIMITED", async () => {
    const id = await raiseFixture(db.runtime, "RISK_FLAG", P.GNT, "analyst_gnt");
    const p = principal("sp_rate", [posting(P.GNT, "SP", 4)], ["sp"]);
    for (let i = 0; i < 60; i++) {
      const r = await post(id, p, { decision: "CONCUR" });
      expect(r.statusCode, `request ${i + 1}`).toBe(400);
    }
    const r61 = await post(id, p, { decision: "CONCUR", basis: BASIS });
    expect([r61.statusCode, r61.json().error]).toEqual([429, "RATE_LIMITED"]);
    // another user is not affected
    expect((await post(id, PR.ig_r1(), { decision: "CONCUR", basis: BASIS })).statusCode).toBe(201);
  });

  it("TC-027 (route) infrastructure failure → 503 AI_SIGNOFF_WRITE_FAILED with Retry-After: 5; output stays pending", async () => {
    const id = await raiseFixture(db.runtime, "RISK_FLAG", P.GNT, "analyst_gnt");
    const faultyPool = new Proxy(db.runtime, {
      get(target, prop, recv) {
        if (prop === "connect") {
          return async () => {
            const c = await target.connect();
            return new Proxy(c, {
              get(t, p2, r2) {
                if (p2 === "query") {
                  return async (text: string, params?: unknown[]) => {
                    if (/INSERT\s+INTO\s+ai_signoff/i.test(String(text))) throw Object.assign(new Error("server closed the connection"), { code: "57P01" });
                    return t.query(text, params);
                  };
                }
                return Reflect.get(t, p2, r2);
              },
            });
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v; // pool.query & co. use the real connect
      },
    }) as pg.Pool;
    const faulty = await buildApp(faultyPool, []);
    try {
      const r = await faulty.inject({ method: "POST", url: `/api/v1/ai-outputs/${id}/signoff`, headers: as(PR.sp_gnt()), payload: { decision: "CONCUR", basis: BASIS } });
      expect([r.statusCode, r.json().error]).toEqual([503, "AI_SIGNOFF_WRITE_FAILED"]);
      expect(r.headers["retry-after"]).toBe("5");
      expect(JSON.stringify(r.json())).not.toMatch(/server closed/);
    } finally {
      await faulty.close();
    }
    expect((await db.owner.query("SELECT status FROM ai_output WHERE output_id = $1", [id])).rows[0].status).toBe("PENDING_REVIEW");
    expect(await rows(id)).toBe(0);
  });
});
