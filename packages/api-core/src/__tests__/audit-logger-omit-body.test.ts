// PPB-004 (AM-PPB004): a route with config.auditOmitBody never has its request body copied into the generic audit row
// (the row carries { bodyOmitted: true }); other routes keep the redacted body summary.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { createAuditLogger } from "../middleware/audit-logger";

async function appWithAudit() {
  const calls: unknown[][] = [];
  const queryFn = async (_text: string, params?: unknown[]) => {
    calls.push(params ?? []);
    return { rows: [], rowCount: 1 };
  };
  const app = Fastify();
  createAuditLogger({ queryFn }).register(app);
  app.post("/api/v1/omit", { config: { auditOmitBody: true } }, async () => ({ ok: true }));
  app.post("/api/v1/keep", async () => ({ ok: true }));
  await app.ready();
  return { app, calls };
}

async function settle(calls: unknown[][], n: number) {
  for (let i = 0; i < 50 && calls.length < n; i++) await new Promise((r) => setTimeout(r, 10));
}

describe("createAuditLogger auditOmitBody (AM-PPB004)", () => {
  it("omits the body for a flagged route and keeps it elsewhere", async () => {
    const { app, calls } = await appWithAudit();
    const secret = "FREE-TEXT-DOCUMENT-CONTENT";
    await app.inject({ method: "POST", url: "/api/v1/omit", payload: { markdown: secret } });
    await app.inject({ method: "POST", url: "/api/v1/keep", payload: { note: secret } });
    await settle(calls, 2);
    expect(calls).toHaveLength(2);
    expect(calls[0][5]).toBe(JSON.stringify({ bodyOmitted: true }));
    expect(JSON.stringify(calls[0])).not.toContain(secret);
    expect(String(calls[1][5])).toContain(secret);
    await app.close();
  });
});
