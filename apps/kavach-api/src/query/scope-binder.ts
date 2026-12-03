// SU-SCOPE-BINDER (LLD FR-004 §9.1; DATA_MODEL §3 exact sequence; CAV-B07; ADR-K2). Jurisdiction is enforced by the
// database: the caller's scope paths are bound to the transaction by cctns_scope.bind_scope (SECURITY DEFINER, writes
// txn_scope — so it must precede READ ONLY), then the transaction is made read-only, bounded by statement_timeout, and
// switched to kavach_query, whose RLS policies read the bound scope. Every control statement is a separate
// simple-protocol call with no user text; scopePaths come only from the verified session.
import type { Pool, PoolClient } from "pg";

export class ScopeNotResolvedError extends Error {
  readonly code = "SCOPE_NOT_RESOLVED";
  constructor() { super("SCOPE_NOT_RESOLVED: no scope paths"); this.name = "ScopeNotResolvedError"; }
}

/** ltree node path (lower-case labels joined by dots) — anything else never reaches bind_scope. */
const NODE_PATH = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;

export async function withBoundScope<T>(pool: Pool, scopePaths: string[], timeoutMs: number, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  if (!Array.isArray(scopePaths) || scopePaths.length === 0) throw new ScopeNotResolvedError(); // never "everything"
  if (!scopePaths.every((p) => typeof p === "string" && NODE_PATH.test(p))) throw new ScopeNotResolvedError();
  const ms = Math.trunc(Number(timeoutMs));
  if (!Number.isFinite(ms) || ms < 1) throw new Error("withBoundScope: bad timeout");
  const c = await pool.connect();
  let broken: Error | undefined;
  try {
    await c.query("BEGIN");
    await c.query({ text: "SELECT cctns_scope.bind_scope($1::ltree[])", values: [scopePaths] });
    await c.query("SET TRANSACTION READ ONLY");
    await c.query(`SET LOCAL statement_timeout = ${ms}`); // integer from config only
    await c.query("SET LOCAL ROLE kavach_query");
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    // a connection whose ROLLBACK fails is destroyed, never returned to the pool (security review F5)
    await c.query("ROLLBACK").catch((rb: Error) => {
      broken = rb;
    });
    throw e;
  } finally {
    c.release(broken);
  }
}
