/** TC-025 (LLD FR-001 FX-06a): createRoleGuard default and custom denial codes. */
import { describe, it, expect } from "vitest";
import Fastify, { FastifyInstance } from "fastify";
import { createRoleGuard } from "../middleware/role-guard";

async function buildApp(guard: ReturnType<typeof createRoleGuard>, roles: string[]): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (request) => {
    (request as any).authUser = { userId: "u-1", roles };
  });
  app.post("/guarded", async (request, reply) => {
    if (!guard(request, reply)) return;
    return { ok: true };
  });
  await app.ready();
  return app;
}

describe("createRoleGuard (TC-025)", () => {
  it("denies a user lacking the role with 403 FORBIDDEN by default", async () => {
    const app = await buildApp(createRoleGuard(["SUPERVISOR"]), ["ANALYST"]);
    const res = await app.inject({ method: "POST", url: "/guarded" });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.payload).error).toBe("FORBIDDEN");
    await app.close();
  });

  it("denies with the custom code and message when given", async () => {
    const app = await buildApp(
      createRoleGuard(["SUPERVISOR"], { code: "SUPERVISOR_REQUIRED", message: "Only supervisors can perform direct closure" }),
      ["ANALYST"],
    );
    const res = await app.inject({ method: "POST", url: "/guarded" });
    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.payload);
    expect(body.error).toBe("SUPERVISOR_REQUIRED");
    expect(body.message).toBe("Only supervisors can perform direct closure");
    await app.close();
  });

  it("allows a user holding one of the roles", async () => {
    const app = await buildApp(createRoleGuard(["SUPERVISOR"], { code: "SUPERVISOR_REQUIRED" }), ["SUPERVISOR"]);
    const res = await app.inject({ method: "POST", url: "/guarded" });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});
