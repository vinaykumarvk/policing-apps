// Scoped execution of validated SQL (LLD FR-004 §9.2, D-4.5, D-4.6; INT-CCTNS-QUERY-DB). The validated statement is
// wrapped by server code (row cap 200 + total), the wrapper is re-validated as one SelectStmt, and the result is read
// with ONE extended-protocol statement inside withBoundScope — so the server itself refuses a second command even if
// the validator were bypassed. Error mapping (§9.3) is applied by runNlQuery (api-core classifyExecError).
import type { Pool } from "pg";
import { NlQueryRejectedError, type NlPrincipal, type NlScopedResult, type SqlRejectReasonAll } from "@puda/api-core";
import { validateGeneratedSql, wrapForExecution, type SqlValidationPolicy } from "./sql-validator";
import { withBoundScope } from "./scope-binder";

export const ROW_CAP = 200;
const TOTAL_COL = "kavach_total_rows";
/** §9.2 step 1: a wrapper that does not re-validate → QUERY_REJECTED reason PARSE_ERROR (error-taxonomy reason_codes.QUERY_REJECTED) */
const WRAPPER_REJECTION: SqlRejectReasonAll = "PARSE_ERROR";

function plain(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "bigint") return v.toString();
  return v;
}

export function createScopedExecutor(opts: { queryPool: Pool; timeoutMs: () => number; policy: () => Promise<SqlValidationPolicy> }) {
  return async function executeScoped(sql: string, principal: Pick<NlPrincipal, "scopePaths">): Promise<NlScopedResult> {
    const wrapped = wrapForExecution(sql);
    const v = validateGeneratedSql(wrapped, await opts.policy());
    if (!v.ok) throw new NlQueryRejectedError(WRAPPER_REJECTION, `wrapper: ${v.reason}`);
    const res = await withBoundScope(opts.queryPool, principal.scopePaths, opts.timeoutMs(), (c) =>
      c.query({ text: v.normalizedSql, values: [], queryMode: "extended" } as never),
    );
    const all = (res as { rows: Record<string, unknown>[] }).rows;
    const total = all.length ? Number(all[0][TOTAL_COL] ?? 0) : 0;
    const rows = all.slice(0, ROW_CAP).map((r) => {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(r)) if (k !== TOTAL_COL) out[k] = plain(val);
      return out;
    });
    return { rows, rowCount: total, truncated: total > ROW_CAP };
  };
}
