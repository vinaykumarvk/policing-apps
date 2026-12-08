// TS-AUTHZ-01 (kavach-api shell routes) — cases generated at test time from contracts/auth-matrix.yaml rows × roles
// (no pinned counts, Gate C F-014): unauthenticated → 401 on protected rows, deny → 403, allow/own → 2xx; public rows
// answer without a session. Cases are generated for every kavach-api row whose operation is a registered route; rows of
// operations later phases implement (query, map, alerts, sign-off, …) are listed by the closure test, and a registered
// route WITHOUT a row fails it (NFR-5: every new route is in the auth matrix). Real kavach DB (TH-DB-READY).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { accessCookie, buildTestApp, GUNTUR, launchPair, platformKeys, testDb, type Platform } from "./helpers";
import { raiseIn } from "./helpers/signoff";
import { loadReference } from "./fixtures/fr011";
import { approvedKde, atIst, directPlan, freshDate, reserveDates, sign } from "./fixtures/fr014";
import { currentShift } from "../geo/time";

interface Row {
  id: string;
  operationId: string;
  method: string;
  path: string;
  service: string | string[];
  auth: "public" | "protected";
  roles: Record<string, string>;
}
interface Role {
  id: string;
  kind: "human" | "principal" | "service";
}

const MATRIX = parse(readFileSync(resolve(__dirname, "../../../../docs/spec/ap-kavach/contracts/auth-matrix.yaml"), "utf8")) as {
  rows: Row[];
  roles: Role[];
};
const ROLE_KIND = new Map(MATRIX.roles.map((r) => [r.id, r.kind]));
const KAVACH_ROWS = MATRIX.rows.filter((r) => (Array.isArray(r.service) ? r.service : [r.service]).includes("kavach-api"));
const fastifyPath = (p: string) => p.replace(/\{([^}]+)\}/g, ":$1");
const concretePath = (p: string) => p.replace(/\{[^}]+\}/g, "00000000-0000-4000-8000-000000000000");

/**
 * The route table of the app as the code registers it — read from the source of the route modules is fragile, so the
 * operations kavach-api implements are taken from Fastify itself (beforeAll) and the per-cell cases are generated for
 * exactly those rows (declared here; checked against Fastify in the closure test).
 */
const IMPLEMENTED_OPERATIONS = [
  "getHealth",
  "getReady",
  // ADR-006 P1-06: kavachPlatformSso and kavachLogout are retired (sign-in, refresh and logout are platform-api's)
  "kavachGetSession",
  // FR-012 (P11): generic sign-off routes mounted by kavach-api + the federated queue
  "listAiOutputs",
  "getAiOutput",
  "signOffAiOutput",
  "listAiOutputTypes",
  "updateAiOutputType",
  "kavachSignoffQueue",
  "kavachSignoffQueueItem",
  "kavachForwardSignoff",
  // FR-004 (P13)
  "kavachAskQuestion",
  "kavachQueryHistory",
  "kavachGetQuery",
  // FR-011 (P16): map, configuration reads, alert rules, alerts, dashboards, trends / anomalies
  "kavachListHierarchyNodes",
  "kavachListCrimeHeads",
  "kavachListAlertRules",
  "kavachCreateAlertRule",
  "kavachGetAlertRule",
  "kavachUpdateAlertRule",
  "kavachListAlerts",
  "kavachAcknowledgeAlert",
  "kavachCloseAlert",
  "kavachMapIncidents",
  "kavachMapHeatmap",
  "kavachMapHotspots",
  "kavachMapGridCounts",
  "kavachComputeHotspots",
  "kavachDataQuality",
  "kavachGetDashboard",
  "kavachGetTrends",
  "kavachListAnomalies",
  // FR-005 / FR-006 (P14)
  "kavachListDocuments",
  "kavachIngestDocument",
  "kavachGetDocumentExcerpt",
  "kavachAnalyseImage",
  "kavachGetImageAnalysis",
  "kavachGetConfig",
  // FR-013 (P17)
  "kavachListModelVersions",
  "kavachListEvaluationRuns",
  "kavachStartEvaluationRun",
  "kavachGetEvaluationRun",
  "kavachCancelEvaluationRun",
  "kavachGetUatReport",
  // FR-014 (P18)
  "kavachCreateRecommendation",
  "kavachListRecommendations",
  "kavachGetRecommendation",
  "kavachIssueRecommendation",
];
/**
 * Operations whose successful answer needs request data or a CCTNS database this generic suite does not build (a valid
 * question, an existing query id): their allow/own/scoped cells assert the AUTHORIZATION outcome — never 401/403 — and
 * deny cells stay 403. The full success paths are asserted in test/query.test.ts (TC-004-48, -53, -54, AT-FR004-28).
 */
const AUTHORIZED_NOT_ANSWERED = new Set([
  "kavachAskQuestion",
  "kavachQueryHistory",
  "kavachGetQuery",
  // FR-011: this generic app has no CCTNS query database (crime-head master → 503 CCTNS_DB_UNAVAILABLE) and no
  // services/analytics (recompute → 503 ANALYTICS_UNAVAILABLE); success paths: trends.test.ts TC-034, map.test.ts TC-013
  "kavachListCrimeHeads",
  "kavachComputeHotspots",
  // P14: a multipart upload / an existing chunk or image id is needed for 2xx — full paths in test/documents.test.ts
  // (TC-005-24, -29, -32) and test/images.test.ts (TC-006-01, -16, -17)
  "kavachIngestDocument", "kavachGetDocumentExcerpt", "kavachAnalyseImage", "kavachGetImageAnalysis",
  // P17: a valid body / an existing run id is needed for 2xx — full paths in src/__tests__/evaluation.test.ts (TC-023..038)
  "kavachStartEvaluationRun", "kavachGetEvaluationRun", "kavachCancelEvaluationRun", "kavachGetUatReport",
]);
const IMPLEMENTED_ROWS = KAVACH_ROWS.filter((r) => IMPLEMENTED_OPERATIONS.includes(r.operationId));

let platform: Platform;
const CI_TOKEN = `ci-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
let app: FastifyInstance;
let owner: pg.Pool;

beforeAll(async () => {
  // one app answers every row × role cell from one IP within a minute: the global per-IP limit (RATE_LIMIT_MAX,
  // default 100/min) would turn later cells into 429; rate limiting itself is asserted in test/query.test.ts (TC-004-51)
  vi.stubEnv("RATE_LIMIT_MAX", "100000");
  vi.stubEnv("KAVACH_CI_TOKEN", CI_TOKEN); // FR-013: svc_ci credential (auth-matrix role svc_ci)
  platform = await platformKeys();
  app = await buildTestApp(platform);
  await app.ready();
  owner = new pg.Pool({ connectionString: testDb().migratorUrl, max: 2 });
  await loadReference(owner); // FR-011: hierarchy reference + station scope for the map / dashboard / rule cells
  await reserveDates(owner); // FR-014: far-future plan dates after any stored ones (one live plan per slot)
});
afterAll(async () => {
  await app?.close();
  await owner?.end();
  vi.unstubAllEnvs();
});

/** Rank ladder of the officer roles (auth-matrix role_level_rules; 1 SHO … 7 DGP). */
const RANK_LEVEL: Record<string, 1 | 2 | 3 | 4 | 5 | 6 | 7> = { dgp: 7, addl_dgp: 6, range_ig: 5, range_dig: 5, cp: 4, sp: 4, sdpo: 3, acp: 3, ci: 2, sho: 1 };
const fresh = async (type = "LEGAL_SECTION_SUGGESTION") => raiseIn(owner, "kavach", type, GUNTUR, "u_analyst");
const SIGN_BODY = { decision: "CONCUR", basis: "Checked the linked case papers and agree" };

interface CellCase {
  url: string;
  /** role-specific URL (FR-011 data quality: the administrator's scope rule is 'ap' only) */
  urlFor?: (role: string) => string;
  payload?: object;
  /** expected answer for a human role whose cell is not deny; defaults to 2xx */
  ok?: (role: string) => { status: number; error?: string };
}

/**
 * FR-012 rows need real resources and valid bodies: an in-scope output (requested by u_analyst, so the analyst's "own"
 * applies), a type-change body, a fresh pending output per sign-off attempt. "conditional" sign-off cells are satisfied by
 * a rank >= the type minimum (LEGAL_SECTION_SUGGESTION: 2) — the SHO (1) reaches the sign-off rule and is refused
 * AI_SIGNOFF_RANK (SR-SIGNER), never FORBIDDEN.
 */
const signOk = (role: string) => (RANK_LEVEL[role] >= 2 ? { status: 201 } : { status: 403, error: "AI_SIGNOFF_RANK" });
const CASES: Record<string, () => Promise<CellCase>> = {
  listAiOutputs: async () => ({ url: "/api/v1/ai-outputs" }),
  getAiOutput: async () => ({ url: "/api/v1/ai-outputs/" + (await fresh("RISK_FLAG")) }),
  signOffAiOutput: async () => ({ url: "/api/v1/ai-outputs/" + (await fresh()) + "/signoff", payload: SIGN_BODY, ok: signOk }),
  listAiOutputTypes: async () => ({ url: "/api/v1/ai-output-types" }),
  updateAiOutputType: async () => ({ url: "/api/v1/ai-output-types/TREND_SUMMARY", payload: { minRankLevel: 1 } }),
  kavachSignoffQueue: async () => ({ url: "/api/v1/signoff/queue" }),
  kavachSignoffQueueItem: async () => ({ url: "/api/v1/signoff/queue/kavach/" + (await fresh("RISK_FLAG")) }),
  kavachForwardSignoff: async () => ({ url: "/api/v1/signoff/queue/kavach/" + (await fresh()) + "/signoff", payload: SIGN_BODY, ok: signOk }),
  // FR-011 (P16): in-scope requests (the generated sessions are posted at GUNTUR); rules / alerts are fresh rows
  kavachCreateAlertRule: async () => ({
    url: "/api/v1/alert-rules",
    payload: { name: "Authz cell rule", nodePath: GUNTUR, crimeHeads: ["PRP"], windowMinutes: 60, threshold: 3 },
  }),
  kavachGetAlertRule: async () => ({ url: "/api/v1/alert-rules/" + (await freshRule()) }),
  kavachUpdateAlertRule: async () => ({ url: "/api/v1/alert-rules/" + (await freshRule()), payload: { threshold: 4 } }),
  kavachAcknowledgeAlert: async () => ({ url: `/api/v1/alerts/${await freshAlert()}/acknowledge`, payload: {} }),
  kavachCloseAlert: async () => ({ url: `/api/v1/alerts/${await freshAlert()}/close`, payload: {} }),
  kavachMapIncidents: async () => ({ url: `/api/v1/map/incidents?areaPath=${GUNTUR}` }),
  kavachMapHeatmap: async () => ({ url: `/api/v1/map/heatmap?areaPath=${GUNTUR}` }),
  kavachMapHotspots: async () => ({ url: `/api/v1/map/hotspots?areaPath=${GUNTUR}` }),
  kavachMapGridCounts: async () => ({ url: `/api/v1/map/grid-counts?areaPath=${GUNTUR}` }),
  kavachComputeHotspots: async () => ({ url: "/api/v1/map/hotspots/compute", payload: { areaPath: GUNTUR, windowDays: 30, method: "DBSCAN" } }),
  kavachDataQuality: async () => ({
    url: `/api/v1/map/data-quality?areaPath=${GUNTUR}`,
    urlFor: (role) => `/api/v1/map/data-quality?areaPath=${role === "platform_administrator" ? "ap" : GUNTUR}`,
  }),
  kavachGetDashboard: async () => ({ url: `/api/v1/dashboards/DISTRICT?nodePath=${GUNTUR}` }),
  kavachGetTrends: async () => ({ url: `/api/v1/analytics/trends?nodePath=${GUNTUR}&crimeHead=PRP` }),
  kavachListAnomalies: async () => ({ url: `/api/v1/analytics/anomalies?areaPath=${GUNTUR}` }),
  // FR-014 (P18). Create: requirements v1.9 §9.1 R-04 / LLD D-17 / AT-FR014-10 — only a district crime analyst requests
  // (SP/CP and above sign; SDPO/ACP/CI/SHO never request), so the "conditional" sdpo / acp cells resolve to 403 FORBIDDEN
  // and the analyst cell reaches AN-005, which this generic app does not run (503 ANALYTICS_UNAVAILABLE; success paths:
  // recommendations.test.ts TC-012). Get: a plan requested by u_analyst ("analyst: own requests"). Issue: a fresh plan
  // signed by the Guntur SP per cell (district level and above → 201).
  kavachCreateRecommendation: async () => {
    const { shiftDate, shift } = currentShift(new Date());
    return {
      url: "/api/v1/recommendations",
      payload: { districtPath: GUNTUR, shiftDate, shift },
      ok: (role) => (role === "analyst" ? { status: 503, error: "ANALYTICS_UNAVAILABLE" } : { status: 403, error: "FORBIDDEN" }),
    };
  },
  kavachListRecommendations: async () => ({ url: "/api/v1/recommendations" }),
  kavachGetRecommendation: async () => ({
    url: "/api/v1/recommendations/" + (await directPlan(owner, { expiresAt: atIst(freshDate(), 22), modelVersionId: await kdeId(), requestedBy: "u_analyst" })).recommendationId,
  }),
  kavachIssueRecommendation: async () => {
    const p = await directPlan(owner, { expiresAt: atIst(freshDate(), 22), modelVersionId: await kdeId(), requestedBy: "u_analyst" });
    await sign(owner, p.outputId);
    return { url: `/api/v1/recommendations/${p.recommendationId}/issue` };
  },
};

let kde: string | null = null;
async function kdeId(): Promise<string> {
  kde ??= (await approvedKde(owner)).id;
  return kde;
}

async function freshRule(): Promise<string> {
  const r = await owner.query(
    "INSERT INTO kavach.alert_rule (name, owner_user_id, node_path, crime_heads, window_minutes, threshold) VALUES ('authz rule', 'u_sp', $1::ltree, ARRAY['PRP']::varchar(8)[], 60, 3) RETURNING rule_id",
    [GUNTUR],
  );
  return r.rows[0].rule_id;
}
let alertBucket = 0;
async function freshAlert(): Promise<string> {
  const ruleId = await freshRule();
  const r = await owner.query(
    `INSERT INTO kavach.alert (source, rule_id, node_path, crime_head_cd, observed_count, window_from, window_to)
     VALUES ('RULE', $1, $2::ltree, 'PRP', 3, $3, $3::timestamptz + interval '60 minutes') RETURNING alert_id`,
    [ruleId, GUNTUR, new Date(Date.UTC(2021, 0, 1) + ++alertBucket * 3_600_000)],
  );
  return r.rows[0].alert_id;
}

/**
 * Contract notes (auth-matrix AUTH-SIGN-001..003, Gate C F-005): delegated_officer is "conditional" on the generic
 * sign-off rows for dopams / forensic / social-media only — kavach-api accepts platform access tokens only, so a delegation
 * token is refused there with 403 DELEGATION_TOKEN_AUDIENCE.
 */
const KAVACH_SESSION_ONLY = new Set(["listAiOutputs", "getAiOutput", "signOffAiOutput"]);

const isRegistered = (row: Row) => app.hasRoute({ method: row.method as "GET", url: fastifyPath(row.path) });

async function credentialFor(role: string): Promise<{ cookie?: string; authorization?: string }> {
  const kind = ROLE_KIND.get(role);
  if (kind === "human") {
    const cookie = await accessCookie({
      user_id: `u_${role}`,
      user_type: "PLATFORM_USER",
      roles: [role],
      scopePaths: role === "platform_administrator" ? [] : [GUNTUR],
      postings: RANK_LEVEL[role]
        ? [{ path: GUNTUR, rank: role.toUpperCase(), rank_level: RANK_LEVEL[role], designation: role }]
        : role === "analyst"
          ? [{ path: GUNTUR, rank: null, rank_level: null, designation: null }]
          : [],
    });
    return { cookie };
  }
  // delegated_officer: a platform delegation token (aud=kavach) presented to kavach-api
  if (kind === "principal") return { authorization: `Bearer ${(await launchPair(platform)).delegationToken}` };
  // FR-013: svc_ci presents the CI token (KAVACH_CI_TOKEN) as a Bearer header — a credential only on its allow cells
  if (role === "svc_ci") return { authorization: `Bearer ${CI_TOKEN}` };
  // service principals have no kavach-api credential type yet (client credentials / CI token arrive with FR-012 /
  // FR-013): an opaque service token is no session
  return { authorization: `Bearer svc.${role}.token` };
}

describe("auth-matrix closure for kavach-api routes", () => {
  it("the implemented operations are exactly the registered rows; every registered API route has a row", () => {
    expect(IMPLEMENTED_ROWS.map((r) => r.operationId).sort()).toEqual([...IMPLEMENTED_OPERATIONS].sort());
    const registeredRows = KAVACH_ROWS.filter(isRegistered).map((r) => r.operationId).sort();
    expect(registeredRows).toEqual([...IMPLEMENTED_OPERATIONS].sort());
    const lines = app
      .printRoutes({ commonPrefix: false })
      .split("\n")
      .map((l) => l.replace(/^[\s│├└─]+/, "").trim())
      .filter((l) => /^\/(api|health|ready)/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const [url, methods = ""] = line.split(" (");
      for (const method of methods.replace(")", "").split(", ").filter((m) => m && m !== "HEAD" && m !== "OPTIONS")) {
        expect(KAVACH_ROWS.find((r) => r.method === method && fastifyPath(r.path) === url), `${method} ${url} has no auth-matrix row`).toBeDefined();
      }
    }
    const pending = KAVACH_ROWS.filter((r) => !IMPLEMENTED_OPERATIONS.includes(r.operationId)).map((r) => r.operationId);
    console.log(`[authz-matrix] kavach-api rows implemented by later phases (no route yet): ${pending.length}`);
  });
});

describe("TS-AUTHZ-01 cells (rows × roles) for the implemented kavach-api operations", () => {
  for (const row of IMPLEMENTED_ROWS) {
    describe(`${row.id} ${row.method} ${row.path} (${row.auth})`, () => {
      it(row.auth === "protected" ? "no session → 401" : "public: answers without a session (never 401/403)", async () => {
        const res = await app.inject({ method: row.method as "GET", url: concretePath(row.path), ...(row.method === "GET" ? {} : { payload: {} }) });
        if (row.auth === "protected") {
          expect(res.statusCode).toBe(401);
          expect(res.json().error.code).toBe("TOKEN_MISSING");
        } else {
          expect([401, 403]).not.toContain(res.statusCode);
        }
      });

      if (row.auth !== "protected") return;
      for (const [role, cell] of Object.entries(row.roles)) {
        it(`${role}: ${cell}`, async () => {
          const fx = CASES[row.operationId] ? await CASES[row.operationId]() : null;
          const res = await app.inject({
            method: row.method as "GET",
            url: fx ? (fx.urlFor ? fx.urlFor(role) : fx.url) : concretePath(row.path),
            headers: await credentialFor(role),
            ...(fx?.payload ? { payload: fx.payload } : {}),
          });
          if (fx && role === "delegated_officer" && KAVACH_SESSION_ONLY.has(row.operationId)) {
            expect([res.statusCode, res.json().error]).toEqual([403, "DELEGATION_TOKEN_AUDIENCE"]);
            return;
          }
          if (fx?.ok && cell !== "deny" && ROLE_KIND.get(role) === "human") {
            const want = fx.ok(role);
            expect(res.statusCode, `${role} ${cell}: ${res.body}`).toBe(want.status);
            if (want.error) expect(res.json().error).toBe(want.error);
            return;
          }
          if (cell === "deny") {
            // human/principal deny → 403; a service principal without a kavach credential type is refused at auth
            if (ROLE_KIND.get(role) === "service") expect([401, 403]).toContain(res.statusCode);
            else expect(res.statusCode).toBe(403);
          } else if (AUTHORIZED_NOT_ANSWERED.has(row.operationId)) {
            expect([401, 403], `${role} ${cell}: ${res.body}`).not.toContain(res.statusCode);
          } else {
            expect(res.statusCode, `${role} ${cell}`).toBeGreaterThanOrEqual(200);
            expect(res.statusCode, `${role} ${cell}`).toBeLessThan(300);
          }
        });
      }
    });
  }
});
