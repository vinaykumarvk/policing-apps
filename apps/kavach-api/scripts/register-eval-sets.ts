/**
 * LLM evaluation-set registration (LLD FR-013 §4.3, D-5; AC-013-1).
 *   npx tsx apps/kavach-api/scripts/register-eval-sets.ts
 * For question_set SEALED → `llm-sealed`, MIXED → `llm-mixed`: kavach.eval_question rows ordered by question_id, each
 * serialised as JSON with sorted keys {expected_result, expected_sql, expects_docs, language, question, question_id,
 * scope_paths} (scope_paths as a text array), joined by "\n", UTF-8 → sha256. A new version v<n+1> is inserted only
 * when the sha differs from the latest version's (no rows → nothing registered for that family).
 * Env: KAVACH_MIGRATOR_DATABASE_URL (the runtime logins hold SELECT only on kavach.evaluation_set — schema-roles.sql),
 * else KAVACH_DATABASE_URL. Never prints a URL or password.
 */
import { createHash } from "node:crypto";
import pg, { type Pool } from "pg";
import { SPLIT_RULE_LLM } from "../src/evaluation/families";
import { latestSet } from "../src/evaluation/evaluation-service";

export const LLM_SETS: Array<{ questionSet: "SEALED" | "MIXED"; family: "llm-sealed" | "llm-mixed" }> = [
  { questionSet: "SEALED", family: "llm-sealed" },
  { questionSet: "MIXED", family: "llm-mixed" },
];

/** JSON with object keys sorted at every level (canonical serialisation). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export async function llmSetSha256(pool: Pick<Pool, "query">, questionSet: string): Promise<{ sha256: string; rows: number }> {
  const rows = (
    await pool.query(
      `SELECT question_id::text AS question_id, expected_result, expected_sql, expects_docs, language, question,
              scope_paths::text[] AS scope_paths
         FROM kavach.eval_question WHERE question_set = $1 ORDER BY question_id`,
      [questionSet],
    )
  ).rows;
  const text = rows
    .map((r) => canonicalJson({
      expected_result: r.expected_result ?? null, expected_sql: r.expected_sql ?? null, expects_docs: Boolean(r.expects_docs),
      language: r.language, question: r.question, question_id: r.question_id, scope_paths: r.scope_paths ?? [],
    }))
    .join("\n");
  return { sha256: createHash("sha256").update(text, "utf8").digest("hex"), rows: rows.length };
}

export interface RegisterResult { family: string; version: string | null; sha256: string | null; created: boolean; questions: number }

export async function registerLlmEvalSets(pool: Pool): Promise<RegisterResult[]> {
  const out: RegisterResult[] = [];
  for (const s of LLM_SETS) {
    const { sha256, rows } = await llmSetSha256(pool, s.questionSet);
    if (rows === 0) {
      out.push({ family: s.family, version: null, sha256: null, created: false, questions: 0 });
      continue;
    }
    const latest = await latestSet(pool, s.family);
    if (latest && latest.sha256 === sha256) {
      out.push({ family: s.family, version: latest.version, sha256, created: false, questions: rows });
      continue;
    }
    const n = latest ? Number(latest.version.slice(1)) + 1 : 1;
    const version = `v${n}`;
    await pool.query(
      `INSERT INTO kavach.evaluation_set (name, version, sha256, provenance, generator_run_id, split_rule)
       VALUES ($1, $2, $3, 'synthetic', NULL, $4) ON CONFLICT (name, version) DO NOTHING`,
      [s.family, version, sha256, SPLIT_RULE_LLM[s.family]],
    );
    out.push({ family: s.family, version, sha256, created: true, questions: rows });
  }
  return out;
}

async function main(): Promise<number> {
  const url = process.env.KAVACH_MIGRATOR_DATABASE_URL || process.env.KAVACH_DATABASE_URL;
  if (!url) {
    console.error("FATAL: KAVACH_MIGRATOR_DATABASE_URL (or KAVACH_DATABASE_URL) is required");
    return 1;
  }
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    for (const r of await registerLlmEvalSets(pool)) {
      console.log(JSON.stringify(r));
      if (r.questions === 0) console.error(`[register-eval-sets] ${r.family}: no eval_question rows (load them with load-eval-sets first)`);
    }
    return 0;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`[register-eval-sets] FAILED ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
