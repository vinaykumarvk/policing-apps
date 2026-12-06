/**
 * NL Query Routes — LLM-generated SQL from natural language questions.
 *
 * POST /api/v1/query — ask a question, get data back
 * GET  /api/v1/query/history — past queries for current user
 *
 * Two modes (LLD FR-004 D-4.1, D-4.2; SU-NL-QUERY-HOOKS v2; gap C-01..C-03, X-01):
 * - legacy (default, every new hook absent): PUDA behaviour byte-for-byte — one LLM call returns
 *   {sql, summary, citations}, regex fallback, 200 {summary, data, citations, source, executionTimeMs}, nl_query_log.
 * - pipeline (opt-in: typedErrors / postExecutionRationale / requestSchema "kavach"): the handler calls
 *   runNlQuery — masked question → NL_TO_SQL (llmRoute) → validateSql hook → executeScoped hook (scope enforced by
 *   the database) → ANSWER_RATIONALE strictly after execution → typed outcomes (422 QUERY_REJECTED,
 *   503 LLM_UNAVAILABLE, 500 INTERNAL_ERROR), no regex fallback, one logQuery entry per question.
 */

import { randomUUID } from "node:crypto";
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { QueryFn } from "../types";
import type { LlmProvider, LlmTextPart, LlmUseCase } from "../llm/llm-provider";
import { isLlmCallAbortedError, isLlmUnavailableError } from "../llm/errors";
import type { RouteCallResult } from "../llm/route-call";
import type { HedgeInfo } from "../llm/hedge";
import {
  createMaskContext, maskWithContext, maskRows, unmaskForCaller, addKnownValue, type MaskContext, type PiiKind,
} from "../llm/pii-masker";
import { sendError, sendApiError } from "../errors";
import { logInfo, logWarn, logError } from "../logging/logger";

export interface NlQueryPattern {
  pattern: RegExp;
  sqlTemplate: string;
  description: string;
}

export interface NlQueryRouteDeps {
  queryFn: QueryFn;
  llmProvider: LlmProvider;
  /** Regex-based fallback patterns when LLM is unavailable */
  queryPatterns?: NlQueryPattern[];
  /** DB schema description for LLM context */
  dbSchemaContext: string;
  /** Application identifier (e.g. "puda", "dopams", "forensic") */
  appId: string;
  /** Optional SQL WHERE restrictions based on user role */
  scopeRestrictions?: (userId: string, roles: string[]) => string;
  /** Extract user from request (varies by app — authUser, user, etc.) */
  getUser?: (request: any) => any;

  // ── Opt-in pipeline hooks (SU-NL-QUERY-HOOKS v2; all absent for PUDA) ────────────────────────────────
  /** SU-SCOPE-BINDER: runs validated SQL with scope enforced by the database (read-only txn, timeout, role). */
  executeScoped?: (sql: string, principal: NlPrincipal) => Promise<NlScopedResult>;
  /** SU-SQL-VALIDATOR */
  validateSql?: (sql: string) => NlSqlValidation;
  /** true: summary is NOT taken from the SQL-generation call; the rationale use case runs after execution */
  postExecutionRationale?: boolean;
  /** true: LLM failure → 503 LLM_UNAVAILABLE, rejected SQL → 422 QUERY_REJECTED; no regex fallback */
  typedErrors?: boolean;
  /** rows returned (default 200) */
  rowCap?: number;
  /** gateway use cases (pipeline default NL_TO_SQL / ANSWER_RATIONALE) */
  useCases?: { generate: LlmUseCase; rationale: LlmUseCase };
  /** one entry per processed question (KAVACH writes kavach.query_log); awaited, failure logged */
  logQuery?: (entry: NlQueryLogEntry) => Promise<void>;
  /** principal from the verified session; null → 401 */
  getPrincipal?: (request: any) => NlPrincipal | null;
  /** throws an error carrying { statusCode, code } (FORBIDDEN / SCOPE_NOT_RESOLVED) to deny */
  authorize?: (principal: NlPrincipal) => void;
  /** live data dictionary (catalog text, allow-terms, PII column hints); state "failed" fails closed */
  dictionary?: () => Promise<NlDictionary>;
  /** masking additions (known-name lookup); masking itself cannot be switched off */
  masking?: NlMaskingHooks;
  /** "kavach": body { question, language?, route? }, trimmed length re-checked */
  requestSchema?: "legacy" | "kavach";
  /** "none": the app registers its own history routes */
  historyRoutes?: "legacy" | "none";
  /** per-route rate limit (needs @fastify/rate-limit registered on the app, as createApp does) */
  rateLimit?: { max: number; timeWindow: string };
  /** audit sink, called once per POST with ALLOWED / DENIED / ERROR */
  audit?: (entry: NlAuditEntry) => Promise<void>;
  /** one SQL repair round-trip after a repairable rejection (D-4.7) */
  repairOnce?: boolean;
  /** few-shot examples appended as a catalog part */
  fewShot?: string;
  /** extra prompt variables per use case (e.g. { allowed_functions } for NL_TO_SQL) */
  promptVars?: (useCase: LlmUseCase) => Record<string, string>;
  /**
   * FR-005 hybrid hook (SU-NL-QUERY-HOOKS, LLD FR-004 A-1 / FR-005 §5): routing decision, document retrieval and the
   * docs answer. Absent → the route is fixed to SQL (FR-004 behaviour).
   */
  hybrid?: NlHybridHooks;
  /**
   * AM-NFR1-PAR (NFR-1 hybrid latency): with the hybrid hook, (a) speculative start — on an AUTO route that reaches
   * the router's LLM stage, NL_TO_SQL and RETRIEVE start alongside HYBRID_ROUTER and are used or discarded once the
   * route is known; a forced BOTH starts both at once; (b) concurrent finish — on BOTH, DOCS_ANSWER runs alongside
   * RATIONALE. Default false (sequential FR-004 / FR-005 order).
   */
  parallelHybrid?: boolean;
  /**
   * With parallelHybrid: whether (a) speculative start on AUTO routes is used. Default true when parallelHybrid is set.
   * Conductor measurement 2026-12-06 (real gateway, 10 users): speculation doubled in-flight calls during routing and
   * pushed HYBRID_ROUTER into its 15 s timeout (SQL p95 12.8 → 21 s, MIXED llm_unavailable), so kavach-api turns it off.
   */
  speculativeStart?: boolean;
  /**
   * AM-NFR1-ROWSFIRST (proposed; KAVACH_ROWS_FIRST): for SQL-route questions the POST answers 202 with a PROVISIONAL
   * body (outcome EXPLAINING, answer / rationale null, the executed SQL and rows) as soon as EXECUTE finishes; the
   * pipeline continues with ANSWER_RATIONALE in the background and the caller collects the final outcome from
   * GET /api/v1/query/{queryId}/result (long-poll; only the asking user with the same scope). DOCS / BOTH unchanged.
   * Default false: today's behaviour byte-for-byte, and the result route is not registered.
   */
  rowsFirst?: boolean;
  /** AM-NFR1-ROWSFIRST: how long a finished outcome stays collectable (ms; default 10 min) */
  rowsFirstTtlMs?: number;
}

// ── Pipeline types (LLD FR-004 §7.2) ──────────────────────────────────────────────────────────────────

export type NlLanguage = "en" | "te";
export type NlRequestedRoute = "AUTO" | "SQL" | "DOCS" | "BOTH";
export type NlRoute = "SQL" | "DOCS" | "BOTH";
export interface NlPrincipal { userId: string; scopePaths: string[]; roles: string[] }
export type SqlRejectReasonAll =
  | "PARSE_ERROR" | "NOT_SELECT" | "MULTI_STATEMENT" | "DISALLOWED_SCHEMA" | "DISALLOWED_TABLE" | "DISALLOWED_FUNCTION"
  | "STATEMENT_TIMEOUT" | "PERMISSION_DENIED" | "OUT_OF_SCOPE";
export type NlSqlValidation =
  | { ok: true; normalizedSql: string; tables: string[] }
  | { ok: false; reason: SqlRejectReasonAll; detail: string; repairable: boolean };
export interface NlScopedResult { rows: Record<string, unknown>[]; rowCount: number; truncated: boolean }
export interface NlDictionary {
  state: "ready" | "building" | "failed";
  problems: string[];
  /** failed because the query database could not be reached (AM-004-2 → 503 CCTNS_DB_UNAVAILABLE) */
  unavailable?: boolean;
  allowTerms: string[];
  sha256?: string;
  schemas?: string[];
  tables?: number;
  render(opts: { language: NlLanguage }): string;
  /**
   * PII kind per result column for the tables a statement read. resultColumns: the returned column names; sql: the
   * executed statement — so a column that DERIVES from a PII column (alias, upper(), string_agg, CTE) is hinted too.
   */
  columnHints?(tables: string[], resultColumns?: string[], sql?: string): Record<string, PiiKind>;
}
export interface NlMaskingHooks {
  /** values from the caller's scope that appear in the question (e.g. person names); added as knownValues */
  lookupKnownNames?(i: { question: string; principal: NlPrincipal; dictionary: NlDictionary | null; allowTerms: string[] }): Promise<string[]>;
}
export interface TraceStep { step: string; startedAt: string; durationMs: number; detail?: Record<string, unknown> }
/** A step that ran (timed) but is not yet in the trace (AM-NFR1-PAR). */
type Measured<T> = { ok: true; value: T; entry: TraceStep } | { ok: false; err: unknown; entry: TraceStep };
/** Work started ahead of need or alongside other work; consumed (take) or discarded. */
interface Task<T> { step: string; t0: number; done: Measured<T> | null; ctl?: AbortController; promise: Promise<Measured<T>> }
export interface NlQueryInput {
  requestId: string; principal: NlPrincipal; question: string; language?: NlLanguage; route?: NlRequestedRoute;
  /**
   * AM-NFR1-ROWSFIRST: called once, synchronously, when a SQL-route question has executed and before ANSWER_RATIONALE
   * starts — only when deps.rowsFirst is true. The body is provisional: it is never the answer (AT-FR004-20).
   */
  onRowsReady?: (provisional: NlProvisionalResponse) => void;
}
export interface NlQueryResponse {
  queryId: string; route: NlRoute; routeReason: string | null; outcome: "ANSWERED"; answer: string; sql: string | null;
  rows: Record<string, unknown>[]; rowCount: number | null; truncated: boolean; rationale: string | null;
  citations: unknown[]; trace: TraceStep[]; promptVersion: string; model: string; latencyMs: number;
  language: NlLanguage; dataLabel: "synthetic"; notices: string[];
  /** AM-NFR1-ROWSFIRST: ms from the question to rows ready (present only when the rows were sent first) */
  rowsReadyMs?: number;
}
/** AM-NFR1-ROWSFIRST provisional body: executed SQL + rows, explanation pending. Not an answer. */
export interface NlProvisionalResponse extends Omit<NlQueryResponse, "outcome" | "answer" | "rationale" | "rowsReadyMs"> {
  outcome: "EXPLAINING"; answer: null; rationale: null; rowsReadyMs: number;
  /** where the final outcome is collected (GET, long-poll) */
  resultPath: string;
}
export type NlQueryOutcome =
  | { kind: "answered"; status: 200; body: NlQueryResponse }
  | { kind: "rejected"; status: 422; queryId: string; reason: SqlRejectReasonAll; message: string; route?: NlRoute }
  | { kind: "llm_unavailable"; status: 503; queryId: string; route?: NlRoute }
  | { kind: "retrieval_unavailable"; status: 503; queryId: string; route?: NlRoute }
  /** LLD FR-004 AM-004-2: the CCTNS query database is unreachable (connection / auth / admin shutdown) */
  | { kind: "db_unavailable"; status: 503; queryId: string; route?: NlRoute }
  | { kind: "error"; status: 500; queryId: string; route?: NlRoute };
export interface NlQueryLogEntry {
  queryId: string; userId: string; scopePaths: string[]; question: string; language: NlLanguage; route: NlRoute;
  routeReason: string | null; sqlText: string | null; rowCount: number | null; rowsSample: Record<string, unknown>[] | null;
  answer: string | null; rationale: string | null; citations: unknown[]; trace: TraceStep[];
  outcome: "ANSWERED" | "QUERY_REJECTED" | "LLM_UNAVAILABLE" | "ERROR"; rejectReason: string | null;
  promptVersion: string; model: string; latencyMs: number;
  /** AM-NFR1-ROWSFIRST: rows-ready latency (also in the trace step ROWS_READY); absent when rows were not sent first */
  rowsReadyMs?: number;
}
/** One gateway call of a pipeline step (prompt version + provider + model; logged in query_log). */
/** hedge (AM-NFR1-HEDGE): present when the gateway sent a hedge request for this call — recorded on the step detail */
export interface NlCall { promptVersion: string; provider: string; model: string; hedge?: HedgeInfo }
export interface NlRetrievedChunk { chunkId: string; documentId: string; title: string; page: number | null; content: string; score: number }
/** LLD FR-005 §5 HybridHooks (+ citation post-processing and the fixed not-found text, both kavach-owned). */
export interface NlHybridHooks {
  /**
   * D-5.1 routing rule; throws LlmUnavailableError when the HYBRID_ROUTER route fails. onLlmStage (AM-NFR1-PAR): called
   * once, synchronously, when rules 1–2 did not decide and the HYBRID_ROUTER call is about to be made — the pipeline's
   * cue to start speculative work. Never called for USER_FORCED or NO_DOCUMENTS.
   */
  decide(i: { maskedQuestion: string; requested: NlRequestedRoute; dict: NlDictionary | null; ctx: MaskContext; language: NlLanguage; onLlmStage?: () => void }):
    Promise<{ route: NlRoute; reason: string; rule: "USER_FORCED" | "NO_DOCUMENTS" | "LLM"; call?: NlCall }>;
  /** D-5.2 hybrid retrieval; throws an error with code "RETRIEVAL_UNAVAILABLE" on an embedding or search outage (AMB-06) */
  retrieve(maskedQuestion: string, ctx: MaskContext): Promise<{ chunks: NlRetrievedChunk[]; embeddingModel: string; vectorMs: number; lexicalMs: number; call: NlCall }>;
  /** DOCS_ANSWER route; throws LlmUnavailableError */
  answerFromDocs(i: {
    maskedQuestion: string; chunks: NlRetrievedChunk[]; sqlFacts?: { sql: string; total: number; rowsForLlm: object[] };
    language: NlLanguage; ctx: MaskContext; queryId: string;
    /** AM-NFR1-PAR: cancellation of a concurrent DOCS_ANSWER (passed to every llmRoute call, the re-ask included) */
    signal?: AbortSignal;
  }): Promise<{ answer: string; citations: Array<{ n: number; chunkId: string }>; call: NlCall; /** AM-RBP17: the one citation re-ask ran */ reasked?: boolean }>;
  /** §4.4: every [n] marker resolvable, every citation referenced */
  finaliseCitations(answer: string, llmCitations: Array<{ n: number; chunkId: string }>, provided: NlRetrievedChunk[]): { answer: string; citations: Array<{ chunkId: string }> };
  /** D-5.6 fixed server text docs.not_found */
  docsNotFound(language: NlLanguage): string;
}
export function isRetrievalUnavailableError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "RETRIEVAL_UNAVAILABLE";
}

export interface NlAuditEntry {
  action: "query.run"; principal: NlPrincipal | null; outcome: "ALLOWED" | "DENIED" | "ERROR"; statusCode: number;
  requestId: string; detail: Record<string, unknown>;
}

/** Thrown by an executeScoped hook for a policy rejection it detects itself (e.g. wrapped SQL fails re-validation). */
export class NlQueryRejectedError extends Error {
  constructor(readonly reason: SqlRejectReasonAll, readonly detail = "") { super(`QUERY_REJECTED: ${reason}`); this.name = "NlQueryRejectedError"; }
}

const SELECT_ONLY_RE = /^\s*(SELECT|WITH)\b/i;
const DANGEROUS_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|EXEC|EXECUTE)\b/i;
/** Reject multi-statement queries (semicolons followed by non-whitespace) to prevent stacked injections */
const MULTI_STATEMENT_RE = /;\s*\S/;

export function createNlQueryRoutes(deps: NlQueryRouteDeps) {
  const { queryFn, llmProvider, queryPatterns, dbSchemaContext, appId, scopeRestrictions, getUser = (r: any) => r.authUser || r.user } = deps;
  const pipelineMode = isPipelineMode(deps);
  if (pipelineMode && (!deps.executeScoped || !deps.validateSql)) {
    throw new Error("NL_QUERY_HOOKS: pipeline mode requires executeScoped and validateSql");
  }

  return async function registerNlQueryRoutes(app: FastifyInstance): Promise<void> {
    // ── POST /api/v1/query (pipeline mode, opt-in) ─────────────────────────
    if (pipelineMode) registerPipelineQueryRoute(app, deps, getUser);

    // ── POST /api/v1/query ─────────────────────────────────────────────────
    if (!pipelineMode) app.post("/api/v1/query", {
      schema: {
        body: {
          type: "object",
          required: ["question"],
          additionalProperties: false,
          properties: {
            question: { type: "string", minLength: 3, maxLength: 1000 },
          },
        },
      },
    }, async (request, reply) => {
      const user = getUser(request);
      if (!user) return sendError(reply, 401, "UNAUTHORIZED", "Authentication required");

      const { question } = request.body as { question: string };
      const startTime = Date.now();

      // Try LLM-based query first
      const llmAvailable = await llmProvider.isLlmAvailable();
      if (llmAvailable) {
        try {
          const result = await llmGenerateAndExecute(question, user.userId || user.user_id, user.roles || []);
          if (result) {
            await logQuery(user.userId || user.user_id, question, result.sql, result.summary, result.citations, "LLM", Date.now() - startTime);
            return {
              summary: result.summary,
              data: result.data,
              citations: result.citations,
              source: "LLM",
              executionTimeMs: Date.now() - startTime,
            };
          }
        } catch (err) {
          logWarn("LLM query generation failed, falling back to regex", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Fallback to regex patterns
      if (queryPatterns) {
        for (const pattern of queryPatterns) {
          const match = question.match(pattern.pattern);
          if (match) {
            try {
              // Build parameterized query — capture groups become query params
              const captureGroups = match.slice(1);
              let sql = pattern.sqlTemplate;
              // Re-index template placeholders to PostgreSQL $N params
              captureGroups.forEach((_group, idx) => {
                sql = sql.replace(`'$${idx + 1}'`, `$${idx + 1}`);
              });
              const result = await queryFn(sql, captureGroups);
              const summary = `Found ${result.rows.length} result(s) matching: ${pattern.description}`;
              await logQuery(user.userId || user.user_id, question, sql, summary, [], "REGEX", Date.now() - startTime);
              return {
                summary,
                data: result.rows,
                citations: [],
                source: "REGEX",
                executionTimeMs: Date.now() - startTime,
              };
            } catch (err) {
              logError("Regex pattern query execution failed", { error: String(err) });
            }
          }
        }
      }

      return { summary: "I couldn't find an answer to that question. Try rephrasing.", data: [], citations: [], source: "NONE", executionTimeMs: Date.now() - startTime };
    });

    // ── GET /api/v1/query/history ──────────────────────────────────────────
    if (deps.historyRoutes !== "none") app.get("/api/v1/query/history", {
      config: { skipStrictReadSchema: true },
    }, async (request, reply) => {
      const user = getUser(request);
      if (!user) return sendError(reply, 401, "UNAUTHORIZED", "Authentication required");

      const result = await queryFn(
        `SELECT query_id, question, summary, source, execution_time_ms, created_at
         FROM nl_query_log
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 50`,
        [user.userId || user.user_id],
      );
      return { history: result.rows };
    });

    // ── Helpers ────────────────────────────────────────────────────────────
    async function llmGenerateAndExecute(question: string, userId: string, roles: string[]) {
      const scopeClause = scopeRestrictions ? scopeRestrictions(userId, roles) : "";

      const result = await llmProvider.llmCompleteJson<{
        sql: string;
        summary: string;
        citations: Array<{ type: string; id: string; label: string }>;
      }>({
        messages: [
          {
            role: "system",
            content: `You are a read-only SQL query generator for the ${appId} database. Generate PostgreSQL SELECT queries only.

DATABASE SCHEMA:
${dbSchemaContext}

RULES:
- ONLY generate SELECT statements. Never INSERT, UPDATE, DELETE, DROP, or any DDL.
- Always include LIMIT (max 100 rows).
- If the user asks about data you cannot query, return sql: "SELECT 'Not available' AS message".
${scopeClause ? `- Always apply this scope filter: ${scopeClause}` : ""}
- Return JSON with: { "sql": "...", "summary": "human-readable answer", "citations": [{"type": "entity_type", "id": "entity_id", "label": "display_label"}] }`,
          },
          { role: "user", content: question },
        ],
        useCase: "NL_QUERY",
        maxTokens: 1024,
        temperature: 0.1,
      }, [
        { field: "sql", type: "string" },
        { field: "summary", type: "string" },
        { field: "citations", type: "array" },
      ]);

      if (!result) return null;

      const { sql, summary, citations } = result.data;

      // Sanitize SQL — reject non-SELECT, DML keywords, and multi-statement queries
      if (!SELECT_ONLY_RE.test(sql) || DANGEROUS_RE.test(sql) || MULTI_STATEMENT_RE.test(sql)) {
        logWarn("LLM generated unsafe SQL, blocking", { sql: sql.slice(0, 200) });
        return null;
      }

      // Strip any trailing semicolons to prevent statement stacking
      const safeSql = sql.replace(/;\s*$/, "");
      const queryResult = await queryFn(safeSql);
      return { sql, summary, citations, data: queryResult.rows };
    }

    async function logQuery(
      userId: string, question: string, sql: string,
      summary: string, citations: unknown[], source: string, executionTimeMs: number,
    ) {
      queryFn(
        `INSERT INTO nl_query_log (user_id, question, generated_sql, summary, citations, source, execution_time_ms, app_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
        [userId, question, sql, summary, JSON.stringify(citations), source, executionTimeMs, appId],
      ).catch((err) => logWarn("NL query log write failed", { error: String(err) }));
    }
  };
}

// ══ Pipeline mode (opt-in) — LLD FR-004 §7, §10.1 ═══════════════════════════════════════════════════════

export function isPipelineMode(deps: NlQueryRouteDeps): boolean {
  return deps.typedErrors === true || deps.postExecutionRationale === true || deps.requestSchema === "kavach";
}

const ROW_CAP_DEFAULT = 200;
const LLM_ROWS_BUDGET_CHARS = 24_000;
const QUESTION_MIN = 3;
const QUESTION_MAX = 1000;
/** standard string literals only: not E'...' / U&'...' / a literal glued to an identifier (security review F6) */
const PLACEHOLDER_LITERAL_RE = /(?<![A-Za-z0-9_&$'])'\[(AADHAAR|PAN|PHONE|EMAIL|ACCOUNT|IFSC|VEHICLE|PERSON|ADDRESS)_(\d+)\]'/g;

/** §10.1 messages for 422 by reason (English; the UI shows its own localised text). */
export const QUERY_REJECTED_MESSAGES: Record<SqlRejectReasonAll, string> = {
  PARSE_ERROR: "The generated query could not be read",
  NOT_SELECT: "Only read-only queries are allowed",
  MULTI_STATEMENT: "Generated SQL contains more than one statement",
  DISALLOWED_SCHEMA: "Generated SQL reads a schema that is not allowed",
  DISALLOWED_TABLE: "Generated SQL reads a table that is not allowed",
  DISALLOWED_FUNCTION: "Generated SQL calls a function that is not allowed",
  STATEMENT_TIMEOUT: "The query took too long",
  PERMISSION_DENIED: "The query tried to read data that is not accessible",
  OUT_OF_SCOPE: "The question is outside your jurisdiction",
};

/** §7.1: `te` when Telugu letters are ≥ 30 % of all letters. */
export function detectLanguage(q: string): NlLanguage {
  const letters = q.match(/\p{L}/gu)?.length ?? 0;
  if (letters === 0) return "en";
  const telugu = q.match(/[ఀ-౿]/gu)?.filter((c) => /\p{L}/u.test(c)).length ?? 0;
  return telugu / letters >= 0.3 ? "te" : "en";
}

type ExecClass =
  | { kind: "db_unavailable"; why: string }
  | { kind: "rejected"; reason: SqlRejectReasonAll }
  | { kind: "repair"; text: string }
  | { kind: "error"; why: string };

/**
 * The query database cannot be reached (AM-004-2): connection exceptions (08***), invalid authorization (28***),
 * admin / crash / cannot-connect shutdowns (57P01..57P03), socket errors and pg-pool connect timeouts.
 */
export function isDbUnavailable(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  const code = typeof e?.code === "string" ? e.code : "";
  if (/^(08|28)/.test(code) || /^57P0[123]$/.test(code)) return true;
  if (/^(ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|EPIPE|EAI_AGAIN)$/.test(code)) return true;
  const message = typeof e?.message === "string" ? e.message : "";
  return /timeout exceeded when trying to connect|Connection terminated/i.test(message);
}

/** §9.3 error mapping. Server text goes to the repair prompt only after masking (caller's job). */
function classifyExecError(err: unknown): ExecClass {
  if (err instanceof NlQueryRejectedError) return { kind: "rejected", reason: err.reason };
  const e = err as { code?: unknown; message?: unknown; name?: unknown };
  const code = typeof e?.code === "string" ? e.code : "";
  const message = typeof e?.message === "string" ? e.message : "";
  if (isDbUnavailable(err)) return { kind: "db_unavailable", why: code ? `db ${code}` : `db ${typeof e?.name === "string" ? e.name : "unreachable"}` };
  if (code === "57014") return { kind: "rejected", reason: "STATEMENT_TIMEOUT" };
  if (code === "42501" || code === "25006") return { kind: "rejected", reason: "PERMISSION_DENIED" };
  // class 22 (data exception) messages quote row values: only the SQLSTATE and the message without quoted parts go
  // to the repair prompt (security review F3); class 42 messages name SQL identifiers, which the repair needs.
  if (/^22/.test(code)) return { kind: "repair", text: `${code} ${message.replace(/"[^"]*"|'[^']*'/g, "<value>")}`.slice(0, 300) };
  if (/^42/.test(code)) return { kind: "repair", text: `${code} ${message}`.slice(0, 500) };
  return { kind: "error", why: code ? `db ${code}` : `exec ${typeof e?.name === "string" ? e.name : "error"}` };
}

/** Largest prefix of rows whose JSON serialisation fits the LLM budget. */
function fitRowCount(rows: Record<string, unknown>[], budget = LLM_ROWS_BUDGET_CHARS): number {
  let size = 2; // []
  for (let i = 0; i < rows.length; i++) {
    size += JSON.stringify(rows[i]).length + (i > 0 ? 1 : 0);
    if (size > budget) return i;
  }
  return rows.length;
}

/** D-4.11: '[PHONE_1]' literals from the question are replaced by the quoted original value before validation. */
function substitutePlaceholders(sql: string, ctx: MaskContext): string {
  return sql.replace(PLACEHOLDER_LITERAL_RE, (lit: string) => {
    const e = ctx.map.get(lit.slice(1, -1));
    if (!e || e.origin !== "question") return lit;
    return `'${e.value.replace(/'/g, "''")}'`;
  });
}

/**
 * The single NL→SQL pipeline (D-4.1): used by the POST handler in pipeline mode and by the evaluation runners.
 * Never throws for runtime failures — every outcome reached after step 1 is logged once through deps.logQuery.
 */
export async function runNlQuery(deps: NlQueryRouteDeps, input: NlQueryInput): Promise<NlQueryOutcome> {
  if (!deps.executeScoped || !deps.validateSql) throw new Error("NL_QUERY_HOOKS: runNlQuery requires executeScoped and validateSql");
  const executeScoped = deps.executeScoped;
  const validateSql = deps.validateSql;
  const llm = deps.llmProvider;
  const t0 = Date.now();
  const queryId = randomUUID();
  const { principal, question } = input;
  const language: NlLanguage = input.language ?? detectLanguage(question);
  const scopeNode = principal.scopePaths[0];
  const useCases = { generate: deps.useCases?.generate ?? "NL_TO_SQL", rationale: deps.useCases?.rationale ?? "ANSWER_RATIONALE" } as const;
  const rowCap = deps.rowCap ?? ROW_CAP_DEFAULT;
  const trace: TraceStep[] = [];
  const calls: Array<{ promptVersion: string; provider: string; model: string }> = [];
  const hybrid = deps.hybrid;
  let route: NlRoute = "SQL";
  // with the hybrid hook, a router failure is recorded with this reason (lld/FR-005-tests.md TC-005-05)
  let routeReason: string = hybrid ? "NOT_DECIDED: HYBRID_ROUTER unavailable" : "FIXED: SQL only";
  let routeRule: string | null = null;
  let citations: Array<{ chunkId: string }> = [];
  const notices: string[] = [];
  let retrievedChunks = 0;
  let retrievalDown = false;

  let sqlText: string | null = null;
  let rowCount: number | null = null;
  let rowsSample: Record<string, unknown>[] | null = null;
  let storedAnswer: string | null = null;
  let storedRationale: string | null = null;
  let rowsReadyMs: number | undefined;

  /**
   * A step run and timed WITHOUT touching the trace: the entry is pushed only when the result is consumed (commit), so
   * the trace keeps the logical step order even when steps overlap (AM-NFR1-PAR), and discarded work never enters it.
   */
  const measure = async <T>(step: string, fn: () => Promise<T>, detail?: (r: T) => Record<string, unknown>): Promise<Measured<T>> => {
    const startedAt = new Date();
    const s = Date.now();
    try {
      const r = await fn();
      return { ok: true, value: r, entry: { step, startedAt: startedAt.toISOString(), durationMs: Date.now() - s, ...(detail ? { detail: detail(r) } : {}) } };
    } catch (err) {
      const error = isLlmUnavailableError(err) ? `LLM_UNAVAILABLE ${err.cause}` : isLlmCallAbortedError(err) ? "ABORTED" : "failed";
      // AM-NFR1-HEDGE: a failed call that had been hedged says so (both requests failed: winner "none")
      const hedge = isLlmUnavailableError(err) ? (err.detail as { hedge?: HedgeInfo } | undefined)?.hedge : undefined;
      return { ok: false, err, entry: { step, startedAt: startedAt.toISOString(), durationMs: Date.now() - s, detail: { error, ...(hedge ? { hedge } : {}) } } };
    }
  };
  const commit = <T>(m: Measured<T>): T => {
    trace.push(m.entry);
    if (!m.ok) throw m.err;
    return m.value;
  };
  const timed = async <T>(step: string, fn: () => Promise<T>, detail?: (r: T) => Record<string, unknown>): Promise<T> =>
    commit(await measure(step, fn, detail));

  // ── AM-NFR1-PAR: work started before it is known to be needed (speculation) or alongside other work ──────────────
  const parallel = deps.parallelHybrid === true && !!hybrid;
  const specStarted: string[] = [];
  const specDiscarded: Array<{ step: string; state: "completed" | "failed" | "aborted" | "running"; durationMs: number }> = [];
  const pending = new Set<Task<unknown>>();
  const track = <T>(step: string, p: Promise<Measured<T>>, ctl?: AbortController): Task<T> => {
    const t: Task<T> = { step, t0: Date.now(), done: null, ctl, promise: p };
    pending.add(t as Task<unknown>);
    void p.then((m) => { t.done = m; });
    return t;
  };
  /** the result is used: it leaves the pending set and is committed by the caller */
  const take = async <T>(t: Task<T>): Promise<Measured<T>> => {
    pending.delete(t as Task<unknown>);
    return t.promise;
  };
  /** thrown away: aborted if still in flight and abortable; only step / state / duration are recorded (never content) */
  const discard = (t: Task<unknown> | null): void => {
    if (!t || !pending.has(t)) return;
    pending.delete(t);
    const m = t.done;
    if (!m) t.ctl?.abort();
    specDiscarded.push({
      step: t.step,
      state: m ? (m.ok ? "completed" : "failed") : t.ctl ? "aborted" : "running",
      durationMs: m ? m.entry.durationMs : Date.now() - t.t0,
    });
  };

  const finish = async (
    out: NlQueryOutcome, logOutcome: NlQueryLogEntry["outcome"], rejectReason: string | null,
  ): Promise<NlQueryOutcome> => {
    // nothing started ahead of need survives the question (refusal / failure paths included)
    for (const t of [...pending]) discard(t);
    if (specStarted.length > 0 || specDiscarded.length > 0) {
      const routeStep = trace.find((t) => t.step === "ROUTE");
      if (routeStep) routeStep.detail = { ...(routeStep.detail ?? {}), speculative: { started: [...specStarted], discarded: [...specDiscarded] } };
    }
    const latencyMs = Date.now() - t0;
    const promptVersion = calls.length ? calls.map((c) => c.promptVersion).join(",") : "none";
    const model = calls.length ? [...new Set(calls.map((c) => `${c.provider}:${c.model}`))].join(",") : "none";
    if (out.kind === "answered") Object.assign(out.body, { latencyMs, promptVersion, model, trace });
    else if (hybrid) out.route = route; // FR-005: the audit records the decided route (without the hook it is always SQL)
    const entry: NlQueryLogEntry = {
      queryId, userId: principal.userId, scopePaths: principal.scopePaths, question, language, route, routeReason,
      sqlText, rowCount, rowsSample, answer: storedAnswer, rationale: storedRationale, citations: out.kind === "answered" ? citations : [], trace,
      outcome: logOutcome, rejectReason, promptVersion, model, latencyMs, ...(rowsReadyMs !== undefined ? { rowsReadyMs } : {}),
    };
    if (deps.logQuery) {
      try { await deps.logQuery(entry); } catch (err) { logError("QUERY_LOG_WRITE_FAILED", { queryId, error: err instanceof Error ? err.name : "error" }); }
    }
    const steps: Record<string, number> = {};
    for (const t of trace) steps[t.step] = (steps[t.step] ?? 0) + t.durationMs;
    // never question text, SQL rows or answer text
    logInfo("kavach_query", {
      queryId, route, routeRule, outcome: logOutcome, rejectReason, rowCount, latencyMs, ...(rowsReadyMs !== undefined ? { rowsReadyMs } : {}), steps, promptVersion, model,
      retrievedChunks, citedChunks: out.kind === "answered" ? citations.length : 0, retrievalDown,
      speculativeDiscarded: specDiscarded.map((d) => d.step),
    });
    return out;
  };

  const unavailable = (err: unknown, useCase: LlmUseCase) => {
    const e = err as { promptVersion?: string; provider?: string; model?: string; cause?: string };
    if (e.promptVersion && e.promptVersion !== "none") calls.push({ promptVersion: e.promptVersion, provider: e.provider ?? "none", model: e.model ?? "none" });
    return finish({ kind: "llm_unavailable", status: 503, queryId }, "LLM_UNAVAILABLE", `${useCase} ${e.cause ?? "UNKNOWN"}`);
  };
  const rejected = (reason: SqlRejectReasonAll) =>
    finish({ kind: "rejected", status: 422, queryId, reason, message: QUERY_REJECTED_MESSAGES[reason] }, "QUERY_REJECTED", reason);
  const failed = (why: string) => finish({ kind: "error", status: 500, queryId }, "ERROR", why);
  const dbUnavailable = (why: string) => finish({ kind: "db_unavailable", status: 503, queryId }, "ERROR", `CCTNS_DB_UNAVAILABLE ${why}`);
  const retrievalUnavailable = () => finish({ kind: "retrieval_unavailable", status: 503, queryId }, "ERROR", "RETRIEVAL_UNAVAILABLE");

  /** RETRIEVE step, run (LLD FR-005 §5). Pure: shared state changes only in commitRetrieve. */
  type RetrieveOut = Awaited<ReturnType<NlHybridHooks["retrieve"]>>;
  const measureRetrieve = (maskedQuestion: string, ctx: MaskContext): Promise<Measured<RetrieveOut>> =>
    measure("RETRIEVE", () => hybrid!.retrieve(maskedQuestion, ctx), (r) => ({
      embeddingModel: r.embeddingModel, vectorMs: r.vectorMs, lexicalMs: r.lexicalMs,
      sources: r.chunks.map((c) => ({ chunkId: c.chunkId, documentId: c.documentId, title: c.title, page: c.page, score: c.score })),
    }));
  /** RETRIEVE step, consumed: null when retrieval is unavailable (AMB-06); the trace carries the notice source. */
  const commitRetrieve = (m: Measured<RetrieveOut>): RetrieveOut | null => {
    if (!m.ok && isRetrievalUnavailableError(m.err)) {
      m.entry.detail = { error: "RETRIEVAL_UNAVAILABLE" };
      trace.push(m.entry);
      retrievalDown = true;
      return null;
    }
    if (!m.ok) m.entry.detail = { error: "failed" };
    const r = commit(m);
    calls.push(r.call);
    retrievedChunks = r.chunks.length;
    return r;
  };

  /** DOCS_ANSWER step, run (the caller may cancel it: AM-NFR1-PAR concurrent finish). */
  type DocsOut = Awaited<ReturnType<NlHybridHooks["answerFromDocs"]>>;
  const measureDocs = (
    maskedQuestion: string, ctx: MaskContext, chunks: NlRetrievedChunk[], sqlFacts?: { sql: string; total: number; rowsForLlm: object[] }, signal?: AbortSignal,
  ): Promise<Measured<DocsOut>> =>
    measure("DOCS_ANSWER", () => hybrid!.answerFromDocs({ maskedQuestion, chunks, sqlFacts, language, ctx, queryId, ...(signal ? { signal } : {}) }));
  /** DOCS_ANSWER step, consumed: citation post-processing; `cited` chunk ids go into the trace detail. */
  const commitDocs = (m: Measured<DocsOut>, chunks: NlRetrievedChunk[]) => {
    if (!m.ok) commit(m);
    const a = (m as { value: DocsOut }).value;
    const f = hybrid!.finaliseCitations(String(a.answer ?? ""), Array.isArray(a.citations) ? a.citations : [], chunks);
    m.entry.detail = { cited: f.citations.map((c) => c.chunkId), ...(a.reasked ? { reasked: true } : {}), ...(a.call?.hedge ? { hedge: a.call.hedge } : {}) };
    commit(m);
    calls.push(a.call);
    return f;
  };

  try {
    // 1. DICTIONARY (fail closed, no LLM call)
    let dict: NlDictionary | null = null;
    if (deps.dictionary) {
      try {
        dict = await timed("DICTIONARY", () => deps.dictionary!(), (d) => ({ schemas: d.schemas, tables: d.tables, sha256: d.sha256, state: d.state }));
      } catch {
        return await failed("dictionary: unavailable");
      }
      if (dict.state === "failed" && dict.unavailable) return await dbUnavailable(`dictionary: ${dict.problems[0] ?? "unreachable"}`);
      if (dict.state === "failed") return await failed(`dictionary: ${dict.problems[0] ?? "failed"}`);
    }

    // 2–3. MASK (known names from the caller's scope, then the masker; values recorded as known for later prompts)
    const ctx = createMaskContext(input.requestId, { allowTerms: dict?.allowTerms ?? [] });
    const maskedQuestion = await timed("MASK", async () => {
      if (deps.masking?.lookupKnownNames) {
        try {
          const names = await deps.masking.lookupKnownNames({ question, principal, dictionary: dict, allowTerms: dict?.allowTerms ?? [] });
          for (const v of names) addKnownValue(ctx, v, { kind: "PERSON_NAME", origin: "question", sourceNodePath: scopeNode });
        } catch (err) {
          logWarn("NAME_LOOKUP_FAILED", { queryId, error: err instanceof Error ? err.name : "error" });
        }
      }
      const m = maskWithContext(question, ctx, { origin: "question", sourceNodePath: scopeNode });
      for (const e of ctx.map.values()) addKnownValue(ctx, e.value, { kind: e.kind, origin: "question", sourceNodePath: e.sourceNodePath });
      return m;
    }, () => {
      const counts: Record<string, number> = {};
      for (const e of ctx.map.values()) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
      return { counts };
    });

    // NL_TO_SQL request parts (fixed before ROUTE so a speculative start sends exactly what a sequential one would)
    const catalogText = dict ? dict.render({ language }) : deps.dbSchemaContext;
    const baseParts: LlmTextPart[] = [
      { type: "text", source: "catalog", text: catalogText },
      ...(deps.fewShot ? [{ type: "text" as const, source: "catalog" as const, text: deps.fewShot }] : []),
      { type: "text", source: "user", text: `QUESTION (${language}): ${maskedQuestion}` },
    ];
    type GenOut = RouteCallResult<{ sql: string; tables: string[]; assumptions: string[] }>;
    // every part is masked inside llmRoute (strict / document mode by source) — speculative calls included
    const measureGen = (parts: LlmTextPart[], signal?: AbortSignal): Promise<Measured<GenOut>> =>
      measure(useCases.generate, () => llm.llmRoute<{ sql: string; tables: string[]; assumptions: string[] }>({
        useCase: useCases.generate,
        vars: deps.promptVars?.(useCases.generate) ?? {},
        parts,
        schema: { required: ["sql", "tables", "assumptions"], types: { sql: "string", tables: "array", assumptions: "array" } },
        maskContext: ctx, temperature: 0, maxTokens: 1024, timeoutMs: 8000,
        entityType: "kavach.query_log", entityId: queryId,
        ...(signal ? { signal } : {}),
      }), (r) => ({ promptVersion: r.promptVersion, latencyMs: r.latencyMs, ...(r.hedge ? { hedge: r.hedge } : {}) }));

    // 4. ROUTE (FR-005 hybrid hook, D-5.1; without it the route is fixed to SQL).
    // AM-NFR1-PAR speculative start: when the route is AUTO and the hook reaches its LLM stage (rules 1–2 did not
    // decide), NL_TO_SQL (abortable) and RETRIEVE start alongside HYBRID_ROUTER. Their results are consumed only after
    // the route is accepted; VALIDATE and EXECUTE never run before that. USER_FORCED / NO_DOCUMENTS start nothing early.
    let sqlTask: Task<GenOut> | null = null;
    let retTask: Task<RetrieveOut> | null = null;
    const startSpeculation = () => {
      if (sqlTask || retTask) return;
      const ctl = new AbortController();
      sqlTask = track(useCases.generate, measureGen(baseParts, ctl.signal), ctl);
      retTask = track("RETRIEVE", measureRetrieve(maskedQuestion, ctx));
      specStarted.push(useCases.generate, "RETRIEVE");
    };
    if (hybrid) {
      const requested = input.route ?? "AUTO";
      let d: Awaited<ReturnType<NlHybridHooks["decide"]>>;
      try {
        d = await timed("ROUTE", () => hybrid.decide({
          maskedQuestion, requested, dict, ctx, language, ...(parallel && deps.speculativeStart !== false && requested === "AUTO" ? { onLlmStage: startSpeculation } : {}),
        }), (r) => ({ route: r.route, reason: r.reason, rule: r.rule, ...(r.call?.hedge ? { hedge: r.call.hedge } : {}) }));
      } catch (err) {
        // finish() discards (aborts) any speculative work: nothing of it reaches the response, query_log or rows
        if (isLlmUnavailableError(err)) return await unavailable(err, "HYBRID_ROUTER");
        throw err;
      }
      if (d.call) calls.push(d.call);
      route = d.route;
      routeReason = d.reason;
      routeRule = d.rule;
    } else {
      trace.push({ step: "ROUTE", startedAt: new Date().toISOString(), durationMs: 0, detail: { route, reason: routeReason } });
    }
    // route accepted: keep what it needs, discard the rest (DOCS → NL_TO_SQL aborted; SQL → retrieval thrown away)
    if (route === "DOCS") discard(sqlTask);
    if (route === "SQL") discard(retTask);
    if (route === "BOTH" && hybrid && parallel) {
      // BOTH (speculated or forced): RETRIEVE and NL_TO_SQL run concurrently; the trace keeps RETRIEVE first (D-5.3)
      retTask ??= track("RETRIEVE", measureRetrieve(maskedQuestion, ctx));
      sqlTask ??= track(useCases.generate, measureGen(baseParts));
    }

    // 5. DOCS branch: RETRIEVE → DOCS_ANSWER (no SQL); uncited claims are never shown (D-5.6)
    if (route === "DOCS" && hybrid) {
      const r = commitRetrieve(retTask ? await take(retTask) : await measureRetrieve(maskedQuestion, ctx));
      if (!r) return await retrievalUnavailable();
      storedAnswer = hybrid.docsNotFound(language);
      if (r.chunks.length > 0) {
        let f: { answer: string; citations: Array<{ chunkId: string }> };
        try {
          f = commitDocs(await measureDocs(maskedQuestion, ctx, r.chunks), r.chunks);
        } catch (err) {
          if (isLlmUnavailableError(err)) return await unavailable(err, "DOCS_ANSWER");
          throw err;
        }
        if (f.citations.length > 0) {
          storedAnswer = f.answer;
          citations = f.citations;
        }
      }
      const docsBody: NlQueryResponse = {
        queryId, route, routeReason, outcome: "ANSWERED",
        answer: unmaskForCaller(storedAnswer, ctx, principal.scopePaths),
        sql: null, rows: [], rowCount: null, truncated: false, rationale: null,
        citations, trace, promptVersion: "", model: "", latencyMs: 0, language, dataLabel: "synthetic", notices: [],
      };
      return await finish({ kind: "answered", status: 200, body: docsBody }, "ANSWERED", null);
    }

    // BOTH: RETRIEVE (committed first, D-5.3); an outage continues SQL-only with a notice (AMB-06)
    let bothChunks: NlRetrievedChunk[] = [];
    if (route === "BOTH" && hybrid) {
      const r = commitRetrieve(retTask ? await take(retTask) : await measureRetrieve(maskedQuestion, ctx));
      if (!r) notices.push("RETRIEVAL_UNAVAILABLE");
      else bothChunks = r.chunks;
    }

    // 5–8. NL_TO_SQL → placeholder substitution → VALIDATE → EXECUTE, with at most one repair round (D-4.7).
    // Only here — after the route accepted SQL — is a speculative NL_TO_SQL result used; it then goes through the same
    // placeholder substitution, VALIDATE and (only if valid) EXECUTE as a sequential one.
    let repairParts: LlmTextPart[] = [];
    let exec: NlScopedResult | null = null;
    let tables: string[] = [];
    let validSql = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      let gen: { data: { sql?: unknown }; promptVersion: string; provider: string; model: string };
      try {
        const firstTask: Task<GenOut> | null = attempt === 1 ? sqlTask : null;
        gen = commit(firstTask ? await take(firstTask) : await measureGen([...baseParts, ...repairParts]));
      } catch (err) {
        if (isLlmUnavailableError(err)) return await unavailable(err, useCases.generate);
        throw err;
      }
      calls.push({ promptVersion: gen.promptVersion, provider: gen.provider, model: gen.model });
      const sql = substitutePlaceholders(typeof gen.data.sql === "string" ? gen.data.sql : "", ctx);
      sqlText = sql.trim() ? sql : null;
      const canRepair = deps.repairOnce === true && attempt === 1;
      const repairWith = (error: string) => {
        repairParts = [{ type: "text", source: "data", text: `PREVIOUS SQL:\n${maskWithContext(sql, ctx, { heuristics: false })}\nERROR: ${maskWithContext(error, ctx, { heuristics: false })}\nReturn corrected JSON.` }];
      };

      // 7. VALIDATE
      const v: NlSqlValidation = sql.trim()
        ? validateSql(sql)
        : { ok: false, reason: "PARSE_ERROR", detail: "empty SQL", repairable: true };
      trace.push({ step: "VALIDATE", startedAt: new Date().toISOString(), durationMs: 0, detail: v.ok ? { ok: true, tables: v.tables } : { ok: false, reason: v.reason } });
      if (!v.ok) {
        if (v.repairable && canRepair) { repairWith(`${v.reason} ${v.detail}`); continue; }
        return await rejected(v.reason);
      }

      // 8. EXECUTE (scope enforced by the database)
      try {
        exec = await timed("EXECUTE", () => executeScoped(v.normalizedSql, principal), (r) => ({ rowCount: r.rowCount, truncated: r.truncated }));
        validSql = v.normalizedSql;
        sqlText = v.normalizedSql;
        tables = v.tables;
        break;
      } catch (err) {
        const c = classifyExecError(err);
        if (c.kind === "repair" && canRepair) { repairWith(c.text); continue; }
        if (c.kind === "repair") return await rejected("PARSE_ERROR");
        if (c.kind === "rejected") return await rejected(c.reason);
        if (c.kind === "db_unavailable") return await dbUnavailable(c.why);
        logError("NL_QUERY_EXECUTE_FAILED", { queryId, why: c.why });
        return await failed(c.why);
      }
    }
    if (!exec) return await rejected("PARSE_ERROR");

    const rows = exec.rows.slice(0, rowCap);
    rowCount = exec.rowCount;
    const truncated = exec.truncated;
    const hints = dict?.columnHints?.(tables, Object.keys(rows[0] ?? {}), validSql) ?? {};

    // AM-NFR1-ROWSFIRST: SQL route only — the executed SQL and rows go to the caller now, explicitly provisional
    // (outcome EXPLAINING, no answer / rationale); RATIONALE still runs from the executed SQL + masked rows below.
    if (deps.rowsFirst === true && input.onRowsReady && route === "SQL") {
      rowsReadyMs = Date.now() - t0;
      trace.push({ step: "ROWS_READY", startedAt: new Date().toISOString(), durationMs: 0, detail: { rowsReadyMs } });
      const provisional: NlProvisionalResponse = {
        queryId, route, routeReason, outcome: "EXPLAINING", answer: null, sql: validSql, rows, rowCount, truncated: exec.truncated,
        rationale: null, citations: [], trace: trace.map((t) => ({ ...t })),
        promptVersion: calls.map((c) => c.promptVersion).join(",") || "none",
        model: [...new Set(calls.map((c) => `${c.provider}:${c.model}`))].join(",") || "none",
        latencyMs: rowsReadyMs, language, dataLabel: "synthetic", notices: [...notices], rowsReadyMs,
        resultPath: `/api/v1/query/${queryId}/result`,
      };
      try { input.onRowsReady(provisional); } catch (err) { logWarn("ROWS_READY_CALLBACK_FAILED", { queryId, error: err instanceof Error ? err.name : "error" }); }
    }

    // 9. RATIONALE — strictly after execution resolved
    const fit = fitRowCount(rows);
    // arrays / objects (array_agg, json) become text first, so the masker sees their values (security review F2)
    const flat = rows.slice(0, fit).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v])));
    const rowsForLlm = maskRows(flat, hints, ctx, scopeNode);
    const languageName = language === "te" ? "Telugu" : "English";
    // AM-NFR1-PAR concurrent finish (BOTH): DOCS_ANSWER needs only the masked rows / SQL facts and the chunks, so it
    // starts with RATIONALE, not after it. DOCS_ANSWER@2 and its single re-ask are unchanged (inside the hook). A
    // RATIONALE failure aborts it (recorded as discarded); the trace keeps RATIONALE before DOCS_ANSWER.
    const bothDocs = route === "BOTH" && !!hybrid && !retrievalDown && bothChunks.length > 0;
    const sqlFacts = bothDocs ? { sql: maskWithContext(validSql, ctx, { heuristics: false }), total: exec.rowCount, rowsForLlm } : undefined;
    let docsTask: Task<DocsOut> | null = null;
    if (bothDocs && parallel) {
      const ctl = new AbortController();
      docsTask = track("DOCS_ANSWER", measureDocs(maskedQuestion, ctx, bothChunks, sqlFacts, ctl.signal), ctl);
    }
    let rat: { data: { answer?: unknown; rationale?: unknown }; promptVersion: string; provider: string; model: string };
    try {
      rat = await timed("RATIONALE", () => llm.llmRoute<{ answer: string; rationale: string; language: string }>({
        useCase: useCases.rationale,
        vars: { language_name: languageName, language_code: language, ...(deps.promptVars?.(useCases.rationale) ?? {}) },
        parts: [
          { type: "text", source: "user", text: `QUESTION: ${maskedQuestion}` },
          { type: "text", source: "data", text: `SQL:\n${maskWithContext(validSql, ctx, { heuristics: false })}` },
          { type: "text", source: "data", text: `TOTAL ROWS: ${exec!.rowCount}${fit < rows.length ? ` (first ${fit} shown)` : ""}` },
          { type: "text", source: "data", text: `ROWS (JSON):\n${JSON.stringify(rowsForLlm)}` },
        ],
        schema: { required: ["answer", "rationale", "language"], types: { answer: "string", rationale: "string", language: "string" } },
        maskContext: ctx, temperature: 0.2, maxTokens: 1024, timeoutMs: 8000,
        entityType: "kavach.query_log", entityId: queryId,
      }), (r) => ({ promptVersion: r.promptVersion, latencyMs: r.latencyMs, ...(r.hedge ? { hedge: r.hedge } : {}) }));
    } catch (err) {
      // rows are NOT returned when the rationale fails (§5 row 1)
      rowsSample = maskRows(rows, hints, ctx, scopeNode);
      if (isLlmUnavailableError(err)) return await unavailable(err, useCases.rationale);
      throw err;
    }
    calls.push({ promptVersion: rat.promptVersion, provider: rat.provider, model: rat.model });

    // 10. compose — stored text masked, HTTP text unmasked for the caller's own scope (D-4.12, AMB-22)
    storedAnswer = String(rat.data.answer ?? "");
    storedRationale = String(rat.data.rationale ?? "");
    rowsSample = maskRows(rows, hints, ctx, scopeNode);

    // BOTH: DOCS_ANSWER with the masked SQL facts (D-5.4); any failure → the whole question 503 (D-5.5)
    if (bothDocs) {
      let f: { answer: string; citations: Array<{ chunkId: string }> };
      try {
        f = commitDocs(docsTask ? await take(docsTask) : await measureDocs(maskedQuestion, ctx, bothChunks, sqlFacts), bothChunks);
      } catch (err) {
        if (isLlmUnavailableError(err)) return await unavailable(err, "DOCS_ANSWER");
        throw err;
      }
      if (f.citations.length > 0) {
        storedAnswer = f.answer;
        citations = f.citations;
      }
    }

    const body: NlQueryResponse = {
      queryId, route, routeReason, outcome: "ANSWERED",
      answer: unmaskForCaller(storedAnswer, ctx, principal.scopePaths),
      sql: validSql, rows, rowCount, truncated,
      rationale: unmaskForCaller(storedRationale, ctx, principal.scopePaths),
      citations, trace, promptVersion: "", model: "", latencyMs: 0, language, dataLabel: "synthetic", notices: [...notices],
      ...(rowsReadyMs !== undefined ? { rowsReadyMs } : {}),
    };
    // 11. log (finish fills latency / promptVersion / model)
    return await finish({ kind: "answered", status: 200, body }, "ANSWERED", null);
  } catch (err) {
    // never the message text (it may carry model output or values, security review F7): name / code only
    const tag = err instanceof Error ? (/^[A-Z][A-Z0-9_]{2,40}(?=:)/.exec(err.message)?.[0] ?? err.name) : "error";
    logError("NL_QUERY_PIPELINE_FAILED", { queryId, error: tag });
    return await failed(`internal: ${tag}`);
  }
}

function auditOutcome(statusCode: number): NlAuditEntry["outcome"] {
  if (statusCode >= 200 && statusCode < 300) return "ALLOWED";
  if (statusCode === 401 || statusCode === 403 || statusCode === 429) return "DENIED";
  return "ERROR";
}

/** POST /api/v1/query in pipeline mode (LLD FR-004 §10.1). */
function registerPipelineQueryRoute(app: FastifyInstance, deps: NlQueryRouteDeps, getUser: (r: any) => any): void {
  const kavachBody = deps.requestSchema === "kavach";
  const rowsFirst = deps.rowsFirst === true ? new RowsFirstRegistry(deps.rowsFirstTtlMs) : null;
  const bodySchema = kavachBody
    ? {
      type: "object",
      required: ["question"],
      additionalProperties: false,
      properties: {
        question: { type: "string", minLength: QUESTION_MIN, maxLength: QUESTION_MAX },
        language: { type: "string", enum: ["en", "te"] },
        route: { type: "string", enum: ["AUTO", "SQL", "DOCS", "BOTH"], default: "AUTO" },
      },
    }
    : {
      type: "object",
      required: ["question"],
      additionalProperties: false,
      properties: { question: { type: "string", minLength: QUESTION_MIN, maxLength: QUESTION_MAX } },
    };

  const routeConfig: Record<string, unknown> = { auditAction: "query.run" };
  if (deps.rateLimit) {
    routeConfig.rateLimit = {
      max: deps.rateLimit.max,
      timeWindow: deps.rateLimit.timeWindow,
      keyGenerator: (req: FastifyRequest) => {
        const u = getUser(req);
        return String(u?.userId ?? u?.user_id ?? req.ip);
      },
      errorResponseBuilder: (_req: FastifyRequest, c: { after: string }) => ({
        statusCode: 429, code: "RATE_LIMITED", error: "RATE_LIMITED", message: `Too many questions; try again in ${c.after}`,
      }),
    };
  }

  const auditFor = (request: FastifyRequest, principal: NlPrincipal | null) => (statusCode: number, detail: Record<string, unknown>) => {
    (request as any).auditDetail = detail;
    if (!deps.audit) return;
    deps.audit({ action: "query.run", principal, outcome: auditOutcome(statusCode), statusCode, requestId: String(request.id), detail })
      .catch((err) => logError("AUDIT_WRITE_FAILED", { requestId: String(request.id), error: err instanceof Error ? err.name : "error" }));
  };

  // Authentication and authorisation run BEFORE body validation (preValidation), so a denied caller always gets its
  // 401/403 and never learns anything from a 400 (auth-matrix: deny → 403 whatever the body).
  // auditing = false: the rows-first result route (no audit action of its own) uses the same checks without the
  // query.run audit entry.
  const makeAuthorize = (auditing: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const requestId = String(request.id);
    let principal: NlPrincipal | null = null;
    const user = getUser(request);
    if (user) {
      principal = deps.getPrincipal
        ? deps.getPrincipal(request)
        : { userId: String(user.userId ?? user.user_id ?? ""), scopePaths: Array.isArray(user.scopePaths) ? user.scopePaths : [], roles: Array.isArray(user.roles) ? user.roles : [] };
    }
    const audit = auditing ? auditFor(request, principal) : () => undefined;
    if (!user || !principal) {
      audit(401, { reason: "AUTHENTICATION_REQUIRED" });
      sendApiError(reply, 401, "AUTHENTICATION_REQUIRED", "Authentication required", { requestId });
      return reply;
    }
    if (deps.authorize) {
      try {
        deps.authorize(principal);
      } catch (err) {
        const e = err as { statusCode?: unknown; code?: unknown; message?: unknown };
        const statusCode = typeof e.statusCode === "number" ? e.statusCode : 403;
        const code = typeof e.code === "string" ? e.code : "FORBIDDEN";
        audit(statusCode, { reason: code });
        sendApiError(reply, statusCode, code, typeof e.message === "string" && e.message ? e.message : code, { requestId });
        return reply;
      }
    }
    (request as any).nlPrincipal = principal;
    return undefined;
  };
  const authorizeRequest = makeAuthorize(true);

  app.post("/api/v1/query", { schema: { body: bodySchema }, config: routeConfig, preValidation: authorizeRequest }, async (request: FastifyRequest, reply: FastifyReply) => {
    const requestId = String(request.id);
    const principal = (request as any).nlPrincipal as NlPrincipal;
    const audit = auditFor(request, principal);

    const body = request.body as { question: string; language?: NlLanguage; route?: NlRequestedRoute };
    const question = String(body.question ?? "").trim();
    if (question.length < QUESTION_MIN || question.length > QUESTION_MAX) {
      audit(400, { reason: "VALIDATION_ERROR" });
      return sendApiError(reply, 400, "VALIDATION_ERROR", `question must be ${QUESTION_MIN}..${QUESTION_MAX} characters after trimming`, { requestId });
    }

    if (!rowsFirst) {
      const out = await runNlQuery(deps, { requestId, principal, question, language: body.language, route: body.route });
      return sendOutcome(reply, out, requestId, audit);
    }

    // AM-NFR1-ROWSFIRST: whichever comes first — rows ready (SQL route) → 202 provisional; else the final outcome as today
    let rowsReady!: (p: NlProvisionalResponse) => void;
    const provisionalP = new Promise<NlProvisionalResponse>((res) => { rowsReady = res; });
    const run = runNlQuery(deps, { requestId, principal, question, language: body.language, route: body.route, onRowsReady: (p) => rowsReady(p) });
    const first = await Promise.race([
      provisionalP.then((p) => ({ kind: "rows" as const, p })),
      run.then((o) => ({ kind: "final" as const, o })),
    ]);
    if (first.kind === "final") return sendOutcome(reply, first.o, requestId, audit);
    rowsFirst.put(first.p, principal, run);
    audit(202, { queryId: first.p.queryId, route: first.p.route, outcome: "EXPLAINING", rowCount: first.p.rowCount, rejectReason: null });
    return reply.code(202).send(first.p);
  });

  if (!rowsFirst) return;

  // AM-NFR1-ROWSFIRST: GET /api/v1/query/{queryId}/result — the final outcome of a question answered rows-first.
  // Same authentication / authorisation as the POST (401 / 403 / SCOPE_NOT_RESOLVED), then own-only: a question of
  // another user, or asked under another scope, is indistinguishable from a missing one (404 NOT_FOUND). Long-poll:
  // waits up to waitMs (default 20 s, max 25 s) for the outcome; still explaining → 202 with the provisional body.
  const registry = rowsFirst;
  app.get("/api/v1/query/:queryId/result", {
    schema: {
      params: { type: "object", required: ["queryId"], additionalProperties: false, properties: { queryId: { type: "string", maxLength: 64 } } },
      querystring: { type: "object", additionalProperties: false, properties: { waitMs: { type: "string", pattern: "^[0-9]{1,5}$" } } },
    },
    preValidation: makeAuthorize(false),
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    const requestId = String(request.id);
    const principal = (request as any).nlPrincipal as NlPrincipal;
    const { queryId } = request.params as { queryId: string };
    const q = request.query as { waitMs?: string };
    const waitMs = Math.min(RESULT_WAIT_MAX_MS, q.waitMs === undefined ? RESULT_WAIT_DEFAULT_MS : Number(q.waitMs));
    const entry = registry.get(queryId.toLowerCase(), principal);
    if (!entry) return sendApiError(reply, 404, "NOT_FOUND", "Query result not found", { requestId });
    const out = entry.final ?? await registry.wait(entry, waitMs);
    if (!out) return reply.code(202).send(entry.provisional);
    return sendOutcome(reply, out, requestId);
  });
}

const RESULT_WAIT_DEFAULT_MS = 20_000;
const RESULT_WAIT_MAX_MS = 25_000;
const RESULTS_MAX = 1_000; // bounds memory (≤ 200 rows each); far above 10–100 concurrent officers × a few minutes

interface PendingResult {
  userId: string; scopeKey: string; provisional: NlProvisionalResponse; final: NlQueryOutcome | null;
  done: Promise<NlQueryOutcome>; expiresAt: number;
}
const scopeKeyOf = (p: NlPrincipal) => [...p.scopePaths].sort().join("|");

/**
 * AM-NFR1-ROWSFIRST in-process store of questions answered rows-first: the provisional body and, once the pipeline
 * finishes, its final outcome (answer / rationale unmasked for the caller, as the POST would have sent them). Kept
 * for ttlMs after the rows were sent; bounded (oldest dropped first). Single-process: a replica that did not run the
 * question answers 404 and the client falls back to GET /api/v1/query/{queryId} (the logged, masked record).
 */
export class RowsFirstRegistry {
  private readonly items = new Map<string, PendingResult>();
  constructor(private readonly ttlMs = 10 * 60_000, private readonly now: () => number = Date.now) {}

  put(provisional: NlProvisionalResponse, principal: NlPrincipal, done: Promise<NlQueryOutcome>): PendingResult {
    this.sweep();
    const e: PendingResult = { userId: principal.userId, scopeKey: scopeKeyOf(principal), provisional, final: null, done, expiresAt: this.now() + this.ttlMs };
    void done.then((o) => { e.final = o; }, () => { e.final = { kind: "error", status: 500, queryId: provisional.queryId }; });
    this.items.set(provisional.queryId.toLowerCase(), e);
    while (this.items.size > RESULTS_MAX) this.items.delete(this.items.keys().next().value as string);
    return e;
  }

  /** null when absent, expired, another user's or asked under another scope (all → 404). */
  get(queryId: string, principal: NlPrincipal): PendingResult | null {
    const e = this.items.get(queryId);
    if (!e) return null;
    if (e.expiresAt <= this.now()) { this.items.delete(queryId); return null; }
    if (e.userId !== principal.userId || e.scopeKey !== scopeKeyOf(principal)) return null;
    return e;
  }

  /** the final outcome, or null when it is not there within waitMs */
  async wait(e: PendingResult, waitMs: number): Promise<NlQueryOutcome | null> {
    if (e.final || waitMs <= 0) return e.final;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((res) => { timer = setTimeout(() => res(null), waitMs); });
    try {
      return await Promise.race([e.done.catch((): NlQueryOutcome => ({ kind: "error", status: 500, queryId: e.provisional.queryId })), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  get size(): number { return this.items.size; }

  private sweep(): void {
    const t = this.now();
    for (const [k, v] of this.items) if (v.expiresAt <= t && v.final) this.items.delete(k);
  }
}

/** §10.1 outcome → HTTP (shared by the POST and the rows-first result route; audit only for the POST). */
function sendOutcome(reply: FastifyReply, out: NlQueryOutcome, requestId: string, audit?: (statusCode: number, detail: Record<string, unknown>) => void) {
  const a = audit ?? (() => undefined);
  switch (out.kind) {
    case "answered":
      a(200, { queryId: out.body.queryId, route: out.body.route, outcome: "ANSWERED", rowCount: out.body.rowCount, rejectReason: null });
      return reply.code(200).send(out.body);
    case "rejected":
      a(422, { queryId: out.queryId, route: out.route ?? "SQL", outcome: "QUERY_REJECTED", rowCount: null, rejectReason: out.reason });
      return sendApiError(reply, 422, "QUERY_REJECTED", out.message, { reason: out.reason, details: { queryId: out.queryId }, requestId });
    case "llm_unavailable":
      a(503, { queryId: out.queryId, route: out.route ?? "SQL", outcome: "LLM_UNAVAILABLE", rowCount: null, rejectReason: null });
      return sendApiError(reply, 503, "LLM_UNAVAILABLE", "The AI service did not respond.", { details: { queryId: out.queryId }, retryAfterS: 5, requestId });
    case "db_unavailable":
      a(503, { queryId: out.queryId, route: out.route ?? "SQL", outcome: "ERROR", rowCount: null, rejectReason: "CCTNS_DB_UNAVAILABLE" });
      return sendApiError(reply, 503, "CCTNS_DB_UNAVAILABLE", "The CCTNS database is not reachable right now.", { details: { queryId: out.queryId }, retryAfterS: 30, requestId });
    case "retrieval_unavailable":
      a(503, { queryId: out.queryId, route: out.route ?? "DOCS", outcome: "ERROR", rowCount: null, rejectReason: "RETRIEVAL_UNAVAILABLE" });
      return sendApiError(reply, 503, "RETRIEVAL_UNAVAILABLE", "Document search is unavailable.", { details: { queryId: out.queryId }, retryAfterS: 10, requestId });
    default:
      a(500, { queryId: out.queryId, route: out.route ?? "SQL", outcome: "ERROR", rowCount: null, rejectReason: null });
      return sendApiError(reply, 500, "INTERNAL_ERROR", "An unexpected error occurred", { requestId });
  }
}
