// TS-AUDIT-01 for kavach-api (LLD FR-012 §8, CAV-C06; NFR-5). Static: every audit `action` literal kavach-api code writes is
// in the FR-012 §8.1 catalogue or is the audit_action of a kavach-api auth-matrix row (the documented actions of the other
// kavach LLDs), plus the P09 SSO nonce record `auth.platform_sso`. Every kavach-api route that is registered and whose
// auth-matrix row names an audit_action is audited — by the audit hook (route config auditAction = the row's action) or,
// for the package routes, by the route factory's deps.audit (D-14), never both. Dynamic: a type change and a sign-off
// write rows whose detail never contains the basis, a payload or a token.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTestApp, platformKeys, testDb, type Platform } from "./helpers";
import { BASIS, N, officer, posting, raiseIn } from "./helpers/signoff";

const SRC = resolve(__dirname, "..");
const MATRIX = parse(readFileSync(resolve(__dirname, "../../../../docs/spec/ap-kavach/contracts/auth-matrix.yaml"), "utf8")) as {
  rows: { operationId: string; method: string; path: string; service: string | string[]; audit_action?: string | null }[];
};
const KAVACH_ROWS = MATRIX.rows.filter((r) => (Array.isArray(r.service) ? r.service : [r.service]).includes("kavach-api"));

/** LLD FR-012 §8.1 (CAV-C06: analytics.risk_score is the canonical person-level risk action). */
const CATALOGUE = [
  "signoff.submit",
  "ai_output.raise",
  "ai_output.expire",
  "ai_output_type.update",
  "analytics.risk_score",
  "alert_rule.create",
  "alert_rule.update",
  "alert.acknowledge",
  "alert.close",
  "alert.auto_close",
  "analytics.hotspots.compute",
  "recommendation.create",
  "recommendation.issue",
  // LLD FR-013 §6.3 / §10 (P17): the worker watchdog's T-ER-03 record (no route: not an auth-matrix audit_action)
  "evaluation.abort",
];
const ALLOWED = new Set([...CATALOGUE, ...KAVACH_ROWS.map((r) => r.audit_action).filter((a): a is string => !!a), "auth.platform_sso"]);
/** routes whose audit record is written by the @puda/ai-signoff route factory (D-14) instead of the hook */
const PACKAGE_AUDITED = new Set(["signOffAiOutput", "updateAiOutputType"]);

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      if (e !== "__tests__") files(p, out);
    } else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

let platform: Platform;
let app: FastifyInstance;
let owner: pg.Pool;

beforeAll(async () => {
  platform = await platformKeys();
  app = await buildTestApp(platform);
  await app.ready();
  owner = new pg.Pool({ connectionString: testDb().migratorUrl, max: 2 });
});
afterAll(async () => {
  await app?.close();
  await owner?.end();
});

describe("TS-AUDIT-01 audit catalogue (CAV-C06)", () => {
  it("every action literal written by kavach-api code is catalogued; analytics.risk.score is never used", () => {
    const found: string[] = [];
    for (const f of files(SRC)) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/\b(?:action|auditAction|SSO_AUDIT_ACTION)\s*[:=]\s*"([a-z_][a-z_.:]*)"/g)) found.push(m[1]);
      expect(text, f).not.toContain("analytics.risk.score");
    }
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((a) => !ALLOWED.has(a))).toEqual([]);
  });

  it("every registered kavach-api route with an audit_action row is audited exactly one way", () => {
    const routeConfigs = new Map<string, string | undefined>();
    for (const r of KAVACH_ROWS.filter((x) => x.audit_action)) {
      const url = r.path.replace(/\{([^}]+)\}/g, ":$1");
      if (!app.hasRoute({ method: r.method as "POST", url })) continue;
      routeConfigs.set(r.operationId, r.audit_action ?? undefined);
    }
    expect([...routeConfigs.keys()].sort()).toEqual([
      "kavachAcknowledgeAlert", "kavachAnalyseImage", "kavachAskQuestion", "kavachCancelEvaluationRun", "kavachCloseAlert",
      "kavachComputeHotspots", "kavachCreateAlertRule", "kavachCreateRecommendation", "kavachForwardSignoff", "kavachIngestDocument",
      "kavachIssueRecommendation", "kavachStartEvaluationRun", "kavachUpdateAlertRule", "signOffAiOutput", "updateAiOutputType",
    ]);
    // FR-014 (P18): recommendation.create / recommendation.issue are audited once, by the hook via their route config
    const recoSrc = readFileSync(join(SRC, "routes", "recommendations.routes.ts"), "utf8");
    expect(recoSrc).toMatch(/auditAction: "recommendation\.create"/);
    expect(recoSrc).toMatch(/auditAction: "recommendation\.issue"/);
    // FR-013 (P17): evaluation.run / evaluation.cancel are audited once, by the hook via their route config
    const evalSrc = readFileSync(join(SRC, "routes", "evaluation.routes.ts"), "utf8");
    expect(evalSrc).toMatch(/auditAction: "evaluation\.run"/);
    expect(evalSrc).toMatch(/auditAction: "evaluation\.cancel"/);

    // FR-011 (P16): the five audited FR-011 routes are audited once, by the onResponse hook via their route config
    for (const [file, action] of [["alert-rules", "alert_rule.create"], ["alert-rules", "alert_rule.update"], ["alerts", "alert.acknowledge"], ["alerts", "alert.close"], ["map", "analytics.hotspots.compute"]]) {
      expect(readFileSync(join(SRC, "routes", `${file}.routes.ts`), "utf8")).toContain(`auditAction: "${action}"`);
    }
    // FR-005 / FR-006 (P14): document.ingest and image.analyse are audited once, by the hook via their route config
    expect(readFileSync(join(SRC, "routes", "documents.routes.ts"), "utf8")).toMatch(/auditAction: "document\.ingest"/);
    expect(readFileSync(join(SRC, "routes", "images.routes.ts"), "utf8")).toMatch(/auditAction: "image\.analyse"/);
    // FR-004 (P13): POST /api/v1/query is audited once, by the onResponse hook via its route config (api-core pipeline)
    const nlSrc = readFileSync(resolve(__dirname, "../../../../packages/api-core/src/routes/nl-query-routes.ts"), "utf8");
    expect(nlSrc).toMatch(/auditAction: "query\.run"/);
    const queueSrc = readFileSync(join(SRC, "routes", "signoff-queue.routes.ts"), "utf8");
    expect(queueSrc).toMatch(/auditAction: "signoff\.submit"/);
    // package routes carry no auditAction (else the hook would double-write)
    const pkgSrc = readFileSync(resolve(__dirname, "../../../../packages/ai-signoff/src/routes.ts"), "utf8");
    expect(pkgSrc).not.toMatch(/auditAction\s*:/);
    for (const op of PACKAGE_AUDITED) expect(routeConfigs.has(op)).toBe(true);
  });
});

describe("TS-AUDIT-01 dynamic rows (NFR-5): who, what, when, scope; no basis / payload / token in detail", () => {
  it("ai_output_type.update (admin, ALLOWED with before/after) and a refused change (DENIED with errorCode)", async () => {
    const admin = await officer(app, platform, "admin_audit", [], ["platform_administrator"]);
    const ok = await app.inject({ method: "PATCH", url: "/api/v1/ai-output-types/TRANSLATION", headers: { cookie: admin.cookie }, payload: { minRankLevel: 2, reason: "audit catalogue test" } });
    expect(ok.statusCode).toBe(200);
    const bad = await app.inject({ method: "PATCH", url: "/api/v1/ai-output-types/RISK_FLAG", headers: { cookie: admin.cookie }, payload: { informational: true } });
    expect([bad.statusCode, bad.json().error]).toEqual([409, "AI_OUTPUT_TYPE_PROTECTED"]);
    const rows = await owner.query(
      "SELECT actor_user_id, outcome, resource, detail, created_at FROM kavach.audit_event WHERE action = 'ai_output_type.update' AND actor_user_id = 'admin_audit' ORDER BY audit_id",
    );
    expect(rows.rows.map((r) => [r.outcome, r.resource])).toEqual([
      ["ALLOWED", "ai_output_type:TRANSLATION"],
      ["DENIED", "ai_output_type:RISK_FLAG"],
    ]);
    expect(rows.rows[0].detail).toMatchObject({ reason: "audit catalogue test", before: { outputType: "TRANSLATION" }, after: { minRankLevel: 2 } });
    expect(rows.rows[1].detail).toMatchObject({ errorCode: "AI_OUTPUT_TYPE_PROTECTED" });
    expect(rows.rows[0].created_at).toBeInstanceOf(Date);
  });

  it("signoff.submit rows never carry the basis, the payload or a token", async () => {
    const secretPayload = { person: `synthetic-${randomBytes(4).toString("hex")}` };
    const out = await raiseIn(owner, "kavach", "RISK_FLAG", `${N.GNT}.aud`, "analyst_aud", { payload: secretPayload });
    const sp = await officer(app, platform, "sp_aud", [posting(`${N.GNT}.aud`, "SP", 4)], ["sp"]);
    const r = await app.inject({ method: "POST", url: `/api/v1/ai-outputs/${out}/signoff`, headers: { cookie: sp.cookie }, payload: { decision: "CONCUR", basis: BASIS } });
    expect(r.statusCode).toBe(201);
    const rows = await owner.query("SELECT actor_user_id, scope_paths::text[] AS scope, detail FROM kavach.audit_event WHERE action = 'signoff.submit' AND resource = $1", [`ai_output:${out}`]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ actor_user_id: "sp_aud", scope: [`${N.GNT}.aud`] });
    const text = JSON.stringify(rows.rows[0].detail);
    expect(text).not.toContain(BASIS);
    expect(text).not.toContain(secretPayload.person);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
  });
});
