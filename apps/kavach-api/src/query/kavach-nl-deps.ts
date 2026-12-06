// KAVACH hook bundle for the ONE NL-query pipeline in api-core (LLD FR-004 §10, D-4.1, D-4.2; AT-FR004-14). The route
// handler, the evaluation runner and the scope-escape runner all call runNlQuery with these deps — there is no second
// NL→SQL pipeline in kavach-api. No regex fallback (queryPatterns absent, C-03); scope is enforced by the database
// (executeScoped → withBoundScope), never by prompt text (C-02, ADR-K2); the rationale runs after execution (C-01).
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import type { LlmProvider, LlmUseCase, NlHybridHooks, NlPrincipal, NlQueryRouteDeps, QueryFn } from "@puda/api-core";
import { principalFromSession, KavachHttpError } from "../auth/principal";
import type { DictionaryService } from "./dictionary";
import { createScopedExecutor } from "./executor";
import { createNameLookup } from "./name-lookup";
import { createQueryLogWriter } from "./query-log";
import { ALLOWED_FUNCTIONS } from "./sql-functions";
import { policyFrom, validateGeneratedSql } from "./sql-validator";

/** AUTH-KAV-QUERY-001: all officer roles and Analysts at their own node; Platform administrator denied (AMB-23). */
export const QUERY_ROLES: readonly string[] = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp", "sdpo", "acp", "ci", "sho", "analyst"];

export const APP_ROOT = __dirname.split(path.sep).includes("dist") ? path.resolve(__dirname, "..", "..", "..") : path.resolve(__dirname, "..", "..");
export const PROMPTS_DIR = path.join(APP_ROOT, "prompts");
export const FEWSHOT_FILE = (version = 1) => path.join(PROMPTS_DIR, "fewshot", `nl_to_sql.v${version}.json`);

export interface FewShotItem { question: string; language: "en" | "te"; sql: string }

export function loadFewShot(file = FEWSHOT_FILE()): FewShotItem[] {
  return JSON.parse(readFileSync(file, "utf8")) as FewShotItem[];
}

/** The EXAMPLES catalog part (question → sql lines); only TUNING questions ever reach a prompt. */
export function fewShotBlock(items: FewShotItem[]): string {
  const lines = ["EXAMPLES:"];
  for (const it of items) lines.push(`Q (${it.language}): ${it.question}`, `SQL: ${it.sql.replace(/\s+/g, " ").trim()}`);
  return lines.join("\n");
}

export function authorizeQuery(principal: NlPrincipal): void {
  if (!principal.roles.some((r) => QUERY_ROLES.includes(r))) throw new KavachHttpError(403, "FORBIDDEN", "Your role cannot use the query console");
  if (principal.scopePaths.length === 0) throw new KavachHttpError(403, "SCOPE_NOT_RESOLVED", "No active posting: no data scope");
}

export function nlPrincipalFromRequest(req: { authUser?: unknown }): NlPrincipal | null {
  const p = principalFromSession(req.authUser as never);
  if (!p) return null;
  return { userId: p.userId.trim().toLowerCase(), scopePaths: p.scopePaths, roles: p.roles };
}

export interface KavachNlAppDeps {
  kavachQueryFn: QueryFn;
  queryPool: Pool;
  llmProvider: LlmProvider;
  dictionary: DictionaryService;
  statementTimeoutMs: () => number;
  fewShot?: FewShotItem[];
  /** FR-005 hybrid hook bundle (query/hybrid.ts buildHybridHooks); absent → route fixed to SQL */
  hybrid?: NlHybridHooks;
  /** AM-NFR1-ROWSFIRST (KAVACH_ROWS_FIRST, proposed; default off): SQL-route rows first, explanation after */
  rowsFirst?: boolean;
}

export function buildKavachNlDeps(d: KavachNlAppDeps): NlQueryRouteDeps {
  const policy = async () => policyFrom(await d.dictionary.get());
  let cachedPolicy: ReturnType<typeof policyFrom> | null = null;
  let cachedSha = "";
  const executeScoped = createScopedExecutor({ queryPool: d.queryPool, timeoutMs: d.statementTimeoutMs, policy });
  const few = fewShotBlock(d.fewShot ?? loadFewShot());
  return {
    queryFn: d.kavachQueryFn,
    llmProvider: d.llmProvider,
    dbSchemaContext: "",
    appId: "kavach",
    getUser: (r: { authUser?: unknown }) => r.authUser,
    getPrincipal: nlPrincipalFromRequest,
    authorize: authorizeQuery,
    requestSchema: "kavach",
    historyRoutes: "none",
    typedErrors: true,
    postExecutionRationale: true,
    rowCap: 200,
    useCases: { generate: "NL_TO_SQL", rationale: "ANSWER_RATIONALE" },
    executeScoped,
    // synchronous hook: the dictionary snapshot used for the policy is the one the pipeline just loaded (step 1)
    validateSql: (sql: string) => {
      if (!cachedPolicy) throw new Error("NL_QUERY: dictionary policy not loaded");
      return validateGeneratedSql(sql, cachedPolicy);
    },
    dictionary: async () => {
      const view = await d.dictionary.nlView();
      if (view.state === "ready" && view.sha256 !== cachedSha) {
        cachedPolicy = policyFrom(await d.dictionary.get());
        cachedSha = view.sha256 ?? "";
      }
      return view;
    },
    masking: { lookupKnownNames: createNameLookup({ queryPool: d.queryPool, dictionary: () => d.dictionary.get() }) },
    logQuery: createQueryLogWriter(d.kavachQueryFn),
    rateLimit: { max: 20, timeWindow: "1 minute" },
    repairOnce: true,
    fewShot: few,
    promptVars: (useCase: LlmUseCase): Record<string, string> => (useCase === "NL_TO_SQL" ? { allowed_functions: ALLOWED_FUNCTIONS.join(", ") } : {}),
    ...(d.hybrid ? { hybrid: d.hybrid } : {}),
    // AM-NFR1-PAR (NFR-1 hybrid p95): speculative NL_TO_SQL / RETRIEVE during routing; DOCS_ANSWER alongside RATIONALE
    parallelHybrid: true,
    // Speculative start off (conductor 2026-12-06): it pushed HYBRID_ROUTER past its 15 s timeout under load.
    speculativeStart: false,
    // AM-NFR1-ROWSFIRST (proposed, KAVACH_ROWS_FIRST): off unless the operator turns it on
    rowsFirst: d.rowsFirst === true,
  };
}
