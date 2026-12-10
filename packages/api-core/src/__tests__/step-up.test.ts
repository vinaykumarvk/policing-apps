// ADR-006 P3-02 (D-P3-2): step-up enforcement in the chassis (D-P1-5 behaviour, moved from forensic-api
// middleware/auth.ts). Route-level coverage stays in apps/forensic-api/src/__tests__ (auth.test.ts,
// stepup-claim-publish.test.ts, legacy-gate.test.ts).
import { describe, it, expect, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import {
  isStepUpFresh,
  requireStepUp,
  sendStepUpRequired,
  currentStepUp,
  registerStepUpEnforcement,
  STEPUP_VALIDITY_SECONDS,
  STEPUP_FUTURE_TOLERANCE_SECONDS,
  type StepUpRule,
} from "../auth/step-up";
import * as core from "../index";

const NOW = new Date("2026-12-10T10:00:00Z");
const S = NOW.getTime() / 1000;

describe("isStepUpFresh / requireStepUp", () => {
  it("is fresh within STEPUP_VALIDITY_SECONDS (15 min) and stale after", () => {
    expect(STEPUP_VALIDITY_SECONDS).toBe(15 * 60);
    expect(isStepUpFresh(S - 60, NOW)).toBe(true);
    expect(isStepUpFresh(S - STEPUP_VALIDITY_SECONDS, NOW)).toBe(true);
    expect(isStepUpFresh(S - STEPUP_VALIDITY_SECONDS - 1, NOW)).toBe(false);
  });

  it("tolerates 30 s of clock skew into the future, not more", () => {
    expect(STEPUP_FUTURE_TOLERANCE_SECONDS).toBe(30);
    expect(isStepUpFresh(S + 10, NOW)).toBe(true);
    expect(isStepUpFresh(S + 30, NOW)).toBe(true);
    expect(isStepUpFresh(S + 31, NOW)).toBe(false);
  });

  it("missing, null, NaN or infinite claims are never fresh", () => {
    expect(isStepUpFresh(undefined, NOW)).toBe(false);
    expect(isStepUpFresh(null, NOW)).toBe(false);
    expect(isStepUpFresh(NaN, NOW)).toBe(false);
    expect(isStepUpFresh(Infinity, NOW)).toBe(false);
  });

  it("requireStepUp reads authUser.stepupAt", () => {
    expect(requireStepUp({ stepupAt: S - 1 }, NOW)).toEqual({ valid: true });
    expect(requireStepUp({ stepupAt: S - 16 * 60 }, NOW)).toEqual({ valid: false });
    expect(requireStepUp({}, NOW)).toEqual({ valid: false });
    expect(requireStepUp(undefined, NOW)).toEqual({ valid: false });
  });
});

describe("sendStepUpRequired", () => {
  it("replies 403 {error: {code: STEP_UP_REQUIRED, message, action}}", async () => {
    const app = Fastify();
    app.get("/x", async (_req, reply) => sendStepUpRequired(reply, "report_publish"));
    const r = await app.inject({ method: "GET", url: "/x" });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toEqual({
      error: { code: "STEP_UP_REQUIRED", message: "This operation requires a recent authenticator re-verification", action: "report_publish" },
    });
    await app.close();
  });
});

describe("registerStepUpEnforcement(app, rules)", () => {
  const RULES: StepUpRule[] = [
    { method: "DELETE", pattern: /^\/api\/v1\/evidence\//, actionType: "evidence_delete" },
    { method: "POST", pattern: /^\/api\/v1\/admin\//, actionType: "admin_action" },
  ];
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  /** Simulates the platform auth hook: x-test-stepup -> authUser.stepupAt; x-anon -> no authUser. */
  async function build(): Promise<FastifyInstance> {
    const a = Fastify();
    a.decorateRequest("authUser", null);
    a.addHook("onRequest", async (req) => {
      if (req.headers["x-anon"]) return;
      const h = req.headers["x-test-stepup"];
      req.authUser = {
        userId: "u1", username: "t", userType: "OFFICER", roles: [], sid: "sid-1",
        stepupAt: h === undefined ? undefined : Number(h),
      } as never;
    });
    registerStepUpEnforcement(a, RULES);
    a.delete("/api/v1/evidence/:id", async () => ({ deleted: true, ctx: currentStepUp() }));
    a.get("/api/v1/evidence/:id", async () => ({ ctx: currentStepUp() }));
    a.post("/api/v1/admin/thing", async () => {
      // currentStepUp() survives awaits inside the handler (AsyncLocalStorage).
      await new Promise((r) => setTimeout(r, 5));
      return { ctx: currentStepUp() };
    });
    await a.ready();
    return a;
  }

  it("privileged route without a step-up -> 403 STEP_UP_REQUIRED with the rule's action", async () => {
    app = await build();
    const r = await app.inject({ method: "DELETE", url: "/api/v1/evidence/1" });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toMatchObject({ code: "STEP_UP_REQUIRED", action: "evidence_delete" });
    const r2 = await app.inject({ method: "POST", url: "/api/v1/admin/thing?x=1" });
    expect(r2.statusCode).toBe(403);
    expect(r2.json().error).toMatchObject({ code: "STEP_UP_REQUIRED", action: "admin_action" });
  });

  it("stale step-up (16 min) -> 403 STEP_UP_REQUIRED", async () => {
    app = await build();
    const stale = Math.floor(Date.now() / 1000) - 16 * 60;
    const r = await app.inject({ method: "DELETE", url: "/api/v1/evidence/1", headers: { "x-test-stepup": String(stale) } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe("STEP_UP_REQUIRED");
  });

  it("fresh step-up -> handler runs and currentStepUp() carries {stepupAt, sid}", async () => {
    app = await build();
    const fresh = Math.floor(Date.now() / 1000) - 5;
    const r = await app.inject({ method: "DELETE", url: "/api/v1/evidence/1", headers: { "x-test-stepup": String(fresh) } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ deleted: true, ctx: { stepupAt: fresh, sid: "sid-1" } });
    const r2 = await app.inject({ method: "POST", url: "/api/v1/admin/thing", headers: { "x-test-stepup": String(fresh) } });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().ctx).toEqual({ stepupAt: fresh, sid: "sid-1" });
  });

  it("non-privileged routes need no step-up; method must match the rule", async () => {
    app = await build();
    const r = await app.inject({ method: "GET", url: "/api/v1/evidence/1" });
    expect(r.statusCode).toBe(200);
    expect(r.json().ctx).toEqual({ sid: "sid-1" });
  });

  it("unauthenticated requests are left to the auth hook (no 403)", async () => {
    app = await build();
    const r = await app.inject({ method: "DELETE", url: "/api/v1/evidence/1", headers: { "x-anon": "1" } });
    expect(r.statusCode).toBe(200);
    expect(r.json().ctx).toEqual({});
  });

  it("currentStepUp() outside a request is {}", () => {
    expect(currentStepUp()).toEqual({});
  });
});

describe("exports", () => {
  it("api-core index exports the step-up helpers", () => {
    for (const n of ["isStepUpFresh", "requireStepUp", "sendStepUpRequired", "currentStepUp", "registerStepUpEnforcement"]) {
      expect(typeof (core as Record<string, unknown>)[n]).toBe("function");
    }
    expect(core.STEPUP_VALIDITY_SECONDS).toBe(900);
  });
});
