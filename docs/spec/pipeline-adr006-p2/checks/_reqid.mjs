#!/usr/bin/env node
// Oracle-owned check of the correlation-id contract (D-P2-7) against the BUILT api-core (packages/api-core/dist).
// Contract pinned by the plan: api-core exports requestIdOptions (Fastify server options) and registerRequestIdEcho(app).
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import { join } from "node:path";

const ROOT = execSync("git rev-parse --show-toplevel").toString().trim();
const req = createRequire(join(ROOT, "packages/api-core/package.json"));
let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond, m, extra = "") => (cond ? ok(m) : red(extra ? `${m} (${extra})` : m));

try {
  const core = req(join(ROOT, "packages/api-core/dist/index.js"));
  const Fastify = req("fastify");
  check(core.requestIdOptions && typeof core.requestIdOptions === "object", "api-core exports requestIdOptions");
  check(typeof core.registerRequestIdEcho === "function", "api-core exports registerRequestIdEcho(app)");
  const app = (Fastify.default ?? Fastify)({ logger: false, ...core.requestIdOptions });
  await core.registerRequestIdEcho(app);
  app.get("/id", async (request) => ({ id: request.id }));
  await app.ready();
  const valid = "0123456789abcdef0123456789abcdef";
  let r = await app.inject({ method: "GET", url: "/id", headers: { "x-request-id": valid } });
  check(r.json().id === valid, "valid inbound X-Request-Id becomes request.id", r.body);
  check(r.headers["x-request-id"] === valid, "reply echoes X-Request-Id", String(r.headers["x-request-id"]));
  for (const bad of ["short", "has space in it 123", "x".repeat(65), "<script>alert(1)</script>", "a;b=c-1234567"]) {
    r = await app.inject({ method: "GET", url: "/id", headers: { "x-request-id": bad } });
    check(r.json().id !== bad && /^[A-Za-z0-9-]{8,64}$/.test(r.json().id), `invalid inbound id replaced: ${JSON.stringify(bad.slice(0, 20))}`, r.json().id);
    check(r.headers["x-request-id"] === r.json().id, "reply echoes the generated id");
  }
  r = await app.inject({ method: "GET", url: "/id" });
  const a = r.json().id;
  r = await app.inject({ method: "GET", url: "/id" });
  check(/^[A-Za-z0-9-]{8,64}$/.test(a) && a !== r.json().id, "absent id: a fresh id per request", `${a} ${r.json().id}`);
  r = await app.inject({ method: "GET", url: "/nope" });
  check(typeof r.headers["x-request-id"] === "string" && r.headers["x-request-id"].length >= 8, "404 replies carry X-Request-Id too");
  await app.close();
} catch (e) {
  red(`request-id probe crashed: ${e?.stack ?? e}`);
}
process.exit(fail);
