#!/usr/bin/env node
// Runtime contract of the api-core chassis exports added in ADR-006 Phase 3 (D-P3-2, D-P3-3). Run by the driver.
//   node _chassis_probe.mjs <auth|health> [module]   (module defaults to packages/api-core/dist/index.js)
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const require = createRequire(resolve(ROOT, "package.json"));
const Fastify = require("fastify");
const mode = process.argv[2];
const core = require(resolve(ROOT, process.argv[3] ?? "packages/api-core/dist/index.js"));
process.env.NODE_ENV = "test";
delete process.env.PLATFORM_TOKEN_JWKS_URL;
delete process.env.PLATFORM_TOKEN_PUBLIC_KEYS;

let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond, m) => (cond ? ok(m) : red(m));
const exp = (names) => { for (const n of names) check(typeof core[n] === "function", `api-core exports function ${n}`); return names.every((n) => typeof core[n] === "function"); };

async function auth() {
  if (!exp(["registerPlatformAuth", "registerStepUpEnforcement", "isStepUpFresh", "requireStepUp", "sendStepUpRequired", "currentStepUp"])) return;
  const now = new Date("2026-12-10T10:00:00Z");
  const s = now.getTime() / 1000;
  check(core.isStepUpFresh(s - 60, now) === true, "isStepUpFresh: 60 s old step-up is fresh");
  check(core.isStepUpFresh(s - 15 * 60 - 1, now) === false, "isStepUpFresh: older than 15 min is stale");
  check(core.isStepUpFresh(s + 10, now) === true && core.isStepUpFresh(s + 31, now) === false, "isStepUpFresh: 30 s future tolerance");
  check(core.isStepUpFresh(undefined, now) === false && core.isStepUpFresh(NaN, now) === false, "isStepUpFresh: missing / NaN is not fresh");
  check(core.requireStepUp({ stepupAt: s - 1 }, now).valid === true && core.requireStepUp(undefined, now).valid === false, "requireStepUp({stepupAt}) -> {valid}");

  // registerPlatformAuth: health paths public, everything else needs a platform token (null JWKS outside production).
  const sql = [];
  const app = Fastify();
  // Literal probe routes: registerHealthRoutes belongs to P3-03 (operator amendment B-P3-02-1).
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/ready", async () => ({ status: "ok" }));
  core.registerPlatformAuth(app, { audience: "dopams", queryFn: async (t) => { sql.push(t); return { rows: [] }; } });
  app.get("/api/v1/x", async () => ({ hit: true }));
  await app.ready();
  let r = await app.inject({ method: "GET", url: "/api/v1/x" });
  check(r.statusCode === 401 && r.json()?.error?.code === "TOKEN_MISSING", `registerPlatformAuth: no token -> 401 TOKEN_MISSING (got ${r.statusCode} ${r.body.slice(0, 80)})`);
  r = await app.inject({ method: "GET", url: "/api/v1/x", headers: { authorization: "Bearer not.a.jwt" } });
  check(r.statusCode === 401 && /^TOKEN_/.test(r.json()?.error?.code ?? ""), `registerPlatformAuth: bad bearer -> 401 TOKEN_* (got ${r.statusCode})`);
  r = await app.inject({ method: "GET", url: "/health" });
  check(r.statusCode === 200, `registerPlatformAuth: /health is public (got ${r.statusCode})`);
  r = await app.inject({ method: "GET", url: "/ready?probe=1" });
  check(r.statusCode === 200, `registerPlatformAuth: /ready (query string ignored) is public (got ${r.statusCode})`);
  check(sql.length === 0, "no actor lookup for refused requests");
  await app.close();

  // registerStepUpEnforcement(app, rules): privileged route without a fresh step-up -> 403 STEP_UP_REQUIRED {action}.
  const app2 = Fastify();
  app2.decorateRequest("authUser", null);
  app2.addHook("onRequest", async (req) => {
    const h = req.headers["x-test-stepup"];
    req.authUser = { userId: "u1", username: "t", stepupAt: h === undefined ? undefined : Number(h), sid: "sid-1" };
  });
  core.registerStepUpEnforcement(app2, [{ method: "DELETE", pattern: /^\/api\/v1\/evidence\//, actionType: "evidence_delete" }]);
  app2.delete("/api/v1/evidence/:id", async () => ({ deleted: true, ctx: core.currentStepUp() }));
  app2.get("/api/v1/evidence/:id", async () => ({ ctx: core.currentStepUp() }));
  await app2.ready();
  r = await app2.inject({ method: "DELETE", url: "/api/v1/evidence/1" });
  const b = r.json();
  check(r.statusCode === 403 && b?.error?.code === "STEP_UP_REQUIRED" && b?.error?.action === "evidence_delete", `step-up missing -> 403 STEP_UP_REQUIRED action=evidence_delete (got ${r.statusCode} ${r.body.slice(0, 100)})`);
  const fresh = Math.floor(Date.now() / 1000) - 5;
  r = await app2.inject({ method: "DELETE", url: "/api/v1/evidence/1", headers: { "x-test-stepup": String(fresh) } });
  check(r.statusCode === 200 && r.json()?.ctx?.stepupAt === fresh && r.json()?.ctx?.sid === "sid-1", `fresh step-up -> 200 and currentStepUp() carries {stepupAt, sid} in the handler (got ${r.statusCode} ${r.body.slice(0, 100)})`);
  r = await app2.inject({ method: "DELETE", url: "/api/v1/evidence/1", headers: { "x-test-stepup": String(fresh - 16 * 60) } });
  check(r.statusCode === 403, `stale step-up -> 403 (got ${r.statusCode})`);
  r = await app2.inject({ method: "GET", url: "/api/v1/evidence/1" });
  check(r.statusCode === 200, `non-privileged route needs no step-up (got ${r.statusCode})`);
  check(JSON.stringify(core.currentStepUp()) === "{}", "currentStepUp() outside a request is {}");
  await app2.close();
}

async function health() {
  if (!exp(["registerHealthRoutes"])) return;
  const mk = async (opts) => { const a = Fastify(); core.registerHealthRoutes(a, opts); await a.ready(); return a; };
  let a = await mk({ dbQuery: async () => undefined });
  let r = await a.inject({ method: "GET", url: "/health" });
  check(r.statusCode === 200 && r.json()?.status === "ok", `/health -> 200 {status:"ok"} (got ${r.statusCode} ${r.body})`);
  r = await a.inject({ method: "GET", url: "/ready" });
  check(r.statusCode === 200 && r.json()?.status === "ok", `/ready with a reachable DB -> 200 {status:"ok"} (got ${r.statusCode} ${r.body})`);
  await a.close();
  a = await mk({ dbQuery: async () => { throw new Error("down"); } });
  r = await a.inject({ method: "GET", url: "/ready" });
  check(r.statusCode === 503 && r.json()?.status === "degraded" && r.json()?.reason === "database_unreachable", `/ready with the DB down -> 503 {status:"degraded",reason:"database_unreachable"} (got ${r.statusCode} ${r.body})`);
  r = await a.inject({ method: "GET", url: "/health" });
  check(r.statusCode === 200, "/health stays 200 while the DB is down (liveness)");
  await a.close();
  a = await mk({ dbQuery: async () => undefined, readiness: async () => ({ httpStatus: 503, body: { status: "down", components: { kafka: "down" } } }) });
  r = await a.inject({ method: "GET", url: "/ready" });
  check(r.statusCode === 503 && r.json()?.components?.kafka === "down", `custom readiness composition is passed through (got ${r.statusCode} ${r.body})`);
  await a.close();
}

try {
  if (mode === "auth") await auth();
  else if (mode === "health") await health();
  else red(`unknown mode ${mode}`);
} catch (e) {
  red(`probe crashed: ${e?.stack?.split("\n").slice(0, 3).join(" | ")}`);
}
process.exit(fail);
