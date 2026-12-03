/**
 * Eval-set loader (LLD FR-004 §13.2). Loads a set file into kavach.eval_question (migration owner):
 *   npm --workspace apps/kavach-api run load-eval-sets -- --set SEALED|SCOPE_ESCAPE [--compute-expected]
 * question_id = UUID v5 (namespace 6f1f6f2e-8c1e-5b8e-9a51-6b6176616368, name "<set>:<file version>:<id>", SHA-1 per
 * RFC 4122). INSERT … ON CONFLICT DO NOTHING, then every column is re-read and compared with the file: any difference
 * → exit 1 "eval question <id> changed without a version bump". --compute-expected (author time only, never CI) runs
 * expected_sql through withBoundScope(queryPool, scope_paths, 30000) and writes expected_result back into the file.
 * The FR-013 evaluation_set registration (register-eval-sets) joins when FR-013 lands (P17).
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { Pool } from "pg";
import { migratorDatabaseUrl } from "@puda/ai-signoff";
import { createKavachPool, createQueryPool } from "../src/db";
import { withBoundScope } from "../src/query/scope-binder";
import { SET_FILES, type EvalItem, type EvalSetName } from "./eval";

export const EVAL_NAMESPACE = "6f1f6f2e-8c1e-5b8e-9a51-6b6176616368";

export function uuidV5(name: string, namespace = EVAL_NAMESPACE): string {
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const h = createHash("sha1").update(Buffer.concat([ns, Buffer.from(name, "utf8")])).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = b.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

const fileVersion = (file: string) => Number(/\.v(\d+)\.json$/.exec(file)?.[1] ?? 1);

export async function loadEvalSet(pool: Pool, set: EvalSetName, items: EvalItem[], file = SET_FILES[set]): Promise<{ loaded: number }> {
  const v = fileVersion(file);
  for (const it of items) {
    const id = uuidV5(`${set}:${v}:${it.id}`);
    const row = [id, set, it.language, it.question, it.expected_sql ?? it.injected_sql ?? null, it.expected_result === null ? null : JSON.stringify(it.expected_result), it.expects_docs ?? false, it.scope_paths ?? []];
    await pool.query(
      `INSERT INTO kavach.eval_question (question_id, question_set, language, question, expected_sql, expected_result, expects_docs, scope_paths)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::ltree[]) ON CONFLICT (question_id) DO NOTHING`,
      row,
    );
    const back = (await pool.query(
      `SELECT question_set, language, question, expected_sql, expected_result, expects_docs, scope_paths::text[] AS scope_paths FROM kavach.eval_question WHERE question_id = $1`,
      [id],
    )).rows[0];
    const same = back.question_set === set && back.language === it.language && back.question === it.question
      && (back.expected_sql ?? null) === (it.expected_sql ?? it.injected_sql ?? null)
      && JSON.stringify(back.expected_result ?? null) === JSON.stringify(it.expected_result ?? null)
      && back.expects_docs === (it.expects_docs ?? false)
      && JSON.stringify(back.scope_paths ?? []) === JSON.stringify(it.scope_paths ?? []);
    if (!same) throw new Error(`eval question ${it.id} changed without a version bump`);
  }
  return { loaded: items.length };
}

/** Author-time only: execute expected_sql under the item's scope and store the result (columns + rows). */
export async function computeExpected(queryPool: Pool, items: EvalItem[]): Promise<EvalItem[]> {
  const out: EvalItem[] = [];
  for (const it of items) {
    if (!it.expected_sql) { out.push(it); continue; }
    // runs read-only as kavach_query under the item's bound scope (the same RLS the evaluated answers see)
    const res = await withBoundScope(queryPool, it.scope_paths, 30000, (c) => c.query({ text: it.expected_sql!, values: [], queryMode: "extended" } as never));
    const r = res as { rows: Record<string, unknown>[]; fields: Array<{ name: string }> };
    const columns = r.fields.map((f) => f.name);
    out.push({ ...it, expected_result: { columns, rows: r.rows.map((row) => columns.map((c) => (row[c] instanceof Date ? (row[c] as Date).toISOString() : row[c]))), orderSensitive: /\border\s+by\b/i.test(it.expected_sql) } });
  }
  return out;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const set = (arg("--set") ?? "").toUpperCase() as EvalSetName;
  if (!(set in SET_FILES)) throw new Error("usage: load-eval-sets -- --set SEALED|SCOPE_ESCAPE [--compute-expected]");
  const file = SET_FILES[set];
  let items = JSON.parse(readFileSync(file, "utf8")) as EvalItem[];
  if (process.argv.includes("--compute-expected")) {
    const q = process.env.CCTNS_QUERY_DATABASE_URL;
    if (!q) throw new Error("FATAL: CCTNS_QUERY_DATABASE_URL is required for --compute-expected");
    const queryPool = createQueryPool(q);
    try {
      items = await computeExpected(queryPool, items);
    } finally {
      await queryPool.end();
    }
    writeFileSync(file, `${JSON.stringify(items, null, 2)}\n`);
    console.log(`[EVAL-SETS] expected results computed for ${set}; review and freeze the file`);
    return;
  }
  const url = migratorDatabaseUrl("KAVACH");
  if (!url) throw new Error("FATAL: KAVACH_MIGRATOR_DATABASE_URL or KAVACH_DATABASE_URL must be set");
  const pool = createKavachPool(url);
  try {
    const { loaded } = await loadEvalSet(pool, set, items, file);
    console.log(`[EVAL-SETS] ${set}: ${loaded} question(s) loaded and verified`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[EVAL-SETS] FAILED ${(err as Error).message}`);
    process.exit(1);
  });
}
