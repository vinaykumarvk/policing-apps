// Oracle-owned P7-05 probe (p7-contract.md section 5): createInternalCallerGuard from the built api-core, and
// deploy/manifests/callers.json against packages/api-integrations' http-allowlist.json.
//   node _guard_probe.mjs guard | callers
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { check, red, failed } from "./_jaeger.mjs";

const ROOT = process.cwd();
const req = createRequire(`${ROOT}/packages/api-core/package.json`);
const KAVACH = "kavach-run@oracle.iam.gserviceaccount.com";
const OTHER = "intruder@oracle.iam.gserviceaccount.com";
const verifyToken = async (token, audience) => {
  if (audience !== "https://dopams-api.oracle") throw new Error("aud");
  if (token === "tok-kavach") return { email: KAVACH, email_verified: true };
  if (token === "tok-other") return { email: OTHER, email_verified: true };
  if (token === "tok-unverified") return { email: KAVACH, email_verified: false };
  throw new Error("bad token");
};

async function guard() {
  const core = await import(pathToFileURL(`${ROOT}/packages/api-core/dist/index.js`).href);
  if (!check(typeof core.createInternalCallerGuard === "function", "@puda/api-core exports createInternalCallerGuard")) return;
  const Fastify = req("fastify");
  const mk = async (env, when) => {
    const app = Fastify();
    const g = core.createInternalCallerGuard({ callers: ["kavach-api"], audience: "https://dopams-api.oracle", verifyToken, env, ...(when ? { when } : {}) });
    app.get("/api/v1/ai-outputs", { preHandler: g }, async (request) => ({ auth: request.headers.authorization ?? null }));
    await app.ready(); return app;
  };
  const REQ = { INTERNAL_CALLER_AUTH: "required", INTERNAL_CALLER_EMAILS: JSON.stringify({ "kavach-api": KAVACH, "dopams-api": "dopams-run@oracle.iam.gserviceaccount.com" }) };
  const hit = (app, headers = {}) => app.inject({ method: "GET", url: "/api/v1/ai-outputs", headers });
  const code = (r) => { try { return JSON.parse(r.body)?.error?.code; } catch { return undefined; } };
  let app = await mk(REQ);
  let r = await hit(app, { authorization: "Bearer user-dlg-token" });
  check(r.statusCode === 401 && code(r) === "INTERNAL_CALLER_TOKEN_MISSING", "required, no X-Serverless-Authorization → 401 INTERNAL_CALLER_TOKEN_MISSING", [r.statusCode, r.body]);
  r = await hit(app, { authorization: "Bearer tok-kavach" });
  check(r.statusCode === 401, "an ID token only in Authorization is not accepted (401)", r.statusCode);
  r = await hit(app, { "x-serverless-authorization": "Bearer garbage" });
  check(r.statusCode === 401 && code(r) === "INTERNAL_CALLER_TOKEN_INVALID", "unverifiable token → 401 INTERNAL_CALLER_TOKEN_INVALID", [r.statusCode, r.body]);
  r = await hit(app, { "x-serverless-authorization": "Bearer tok-other" });
  check(r.statusCode === 403 && code(r) === "INTERNAL_CALLER_FORBIDDEN", "verified token of a caller not in callers → 403 INTERNAL_CALLER_FORBIDDEN", [r.statusCode, r.body]);
  r = await hit(app, { "x-serverless-authorization": "Bearer tok-unverified" });
  check(r.statusCode === 403, "email_verified false → 403", r.statusCode);
  r = await hit(app, { "x-serverless-authorization": "Bearer tok-kavach", authorization: "Bearer user-dlg-token" });
  check(r.statusCode === 200 && JSON.parse(r.body).auth === "Bearer user-dlg-token", "allowed caller → 200, Authorization (on-behalf-of token) untouched", [r.statusCode, r.body]);
  await app.close();
  app = await mk({ ...REQ, INTERNAL_CALLER_EMAILS: "not json" });
  r = await hit(app, { "x-serverless-authorization": "Bearer tok-kavach" });
  check(r.statusCode === 403, "unparsable INTERNAL_CALLER_EMAILS fails closed (403)", r.statusCode);
  await app.close();
  app = await mk({ INTERNAL_CALLER_EMAILS: REQ.INTERNAL_CALLER_EMAILS });
  r = await hit(app, {});
  check(r.statusCode === 200, "INTERNAL_CALLER_AUTH not 'required' → passes untouched", r.statusCode);
  await app.close();
  app = await mk(REQ, (request) => String(request.headers.authorization ?? "").includes("dlg"));
  r = await hit(app, { authorization: "Bearer officer-access-token" });
  check(r.statusCode === 200, "when() false (an officer's own request) → passes untouched", r.statusCode);
  r = await hit(app, { authorization: "Bearer dlg-token" });
  check(r.statusCode === 401, "when() true (a delegation request) → guarded", r.statusCode);
  await app.close();
}

function callers() {
  const allow = JSON.parse(readFileSync(`${ROOT}/packages/api-integrations/src/platform-catalogue/http-allowlist.json`, "utf8"));
  let c; try { c = JSON.parse(readFileSync(`${ROOT}/deploy/manifests/callers.json`, "utf8")); } catch (e) { red(`deploy/manifests/callers.json: ${e.message}`); return; }
  const TO = { DOPAMS_API_URL: "dopams-api", FORENSIC_API_URL: "forensic-api", SOCIAL_MEDIA_API_URL: "social-media-api", PLATFORM_API_URL: "platform-api", ANALYTICS_URL: "kavach-analytics" };
  const appOf = (p) => (/^apps\/([^/]+)\//.exec(p)?.[1]) ?? "";
  const entries = (allow.entries ?? allow).filter((e) => ["delegated-command", "identity", "intra-domain"].includes(e.kind));
  check(entries.length >= 5, `http-allowlist has ${entries.length} service-to-service entries`);
  for (const e of entries) {
    const from = appOf((e.used_by ?? [])[0] ?? ""), to = TO[e.env];
    const hit = (c.edges ?? []).find((x) => x.from === from && x.to === to && x.kind === e.kind && x.env === e.env);
    check(!!to && !!hit, `callers.json edge ${from} → ${to} (${e.kind}, ${e.env})`, c.edges);
  }
  for (const x of c.edges ?? []) for (const d of [x.from, x.to]) check(typeof c.service_accounts?.[d] === "string" && !c.service_accounts[d].includes("@"), `service account (id, no domain) for ${d}`, c.service_accounts?.[d]);
}

const mode = process.argv[2];
Promise.resolve(({ guard, callers }[mode] ?? (() => red("usage: guard|callers")))())
  .catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(failed()));
