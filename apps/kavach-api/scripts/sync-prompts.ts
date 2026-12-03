/**
 * Prompt sync (LLD FR-004 §5.5, D-4.13; INT-LLM-GATEWAY prompt_versioning). Source of truth: apps/kavach-api/prompts/
 * <USE_CASE>.v<n>.txt. In ONE kavach-DB transaction (as the migration owner):
 *  1. NL_TO_SQL files must carry `# fewshot-sha256: <hex>` equal to sha256 of prompts/fewshot/nl_to_sql.v<n>.json
 *     (else exit 1 "prompt NL_TO_SQL@<n> few-shot hash mismatch");
 *  2. a stored row for the same (use_case, version) with different text → exit 1 "prompt <UC>@<n> changed without a
 *     version bump"; equal → skip; absent → INSERT (is_active true);
 *  3. older versions of each use case are deactivated.
 * Run: npm --workspace apps/kavach-api run sync-prompts   (KAVACH_MIGRATOR_DATABASE_URL, else KAVACH_DATABASE_URL)
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { migratorDatabaseUrl } from "@puda/ai-signoff";
import { createKavachPool } from "../src/db";
import { PROMPTS_DIR } from "../src/query/kavach-nl-deps";

const FILE_RE = /^([A-Z][A-Z0-9_]*)\.v(\d+)\.txt$/;
const HASH_LINE_RE = /^# fewshot-sha256: ([0-9a-f]{64})\s*$/m;

export class SyncPromptsError extends Error {
  constructor(message: string) { super(message); this.name = "SyncPromptsError"; }
}

export interface PromptFile { useCase: string; version: number; text: string }

export async function readPromptFiles(dir = PROMPTS_DIR): Promise<PromptFile[]> {
  const out: PromptFile[] = [];
  for (const f of (await fs.readdir(dir)).sort()) {
    const m = FILE_RE.exec(f);
    if (!m) continue;
    const useCase = m[1];
    const version = Number(m[2]);
    const text = await fs.readFile(path.join(dir, f), "utf8");
    if (useCase === "NL_TO_SQL") {
      const line = HASH_LINE_RE.exec(text);
      let actual = "";
      try {
        actual = createHash("sha256").update(await fs.readFile(path.join(dir, "fewshot", `nl_to_sql.v${version}.json`))).digest("hex");
      } catch {
        actual = "missing";
      }
      if (!line || line[1] !== actual) throw new SyncPromptsError(`prompt NL_TO_SQL@${version} few-shot hash mismatch`);
    }
    out.push({ useCase, version, text });
  }
  return out;
}

export async function syncPrompts(pool: Pool, opts: { dir?: string; log?: (m: string) => void } = {}): Promise<{ inserted: string[]; deactivated: number }> {
  const log = opts.log ?? ((m: string) => console.log(`[SYNC-PROMPTS] ${m}`));
  const files = await readPromptFiles(opts.dir);
  const c = await pool.connect();
  const inserted: string[] = [];
  let deactivated = 0;
  try {
    await c.query("BEGIN");
    for (const f of files) {
      const r = await c.query<{ prompt_text: string }>(`SELECT prompt_text FROM llm_system_prompt WHERE use_case = $1 AND version = $2`, [f.useCase, f.version]);
      if (r.rows.length) {
        if (r.rows.some((x) => x.prompt_text !== f.text)) throw new SyncPromptsError(`prompt ${f.useCase}@${f.version} changed without a version bump`);
        continue;
      }
      await c.query(`INSERT INTO llm_system_prompt (use_case, prompt_text, version, is_active) VALUES ($1, $2, $3, true)`, [f.useCase, f.text, f.version]);
      inserted.push(`${f.useCase}@${f.version}`);
    }
    const highest = new Map<string, number>();
    for (const f of files) highest.set(f.useCase, Math.max(highest.get(f.useCase) ?? 0, f.version));
    for (const [useCase, version] of highest) {
      const u = await c.query(`UPDATE llm_system_prompt SET is_active = false, updated_at = now() WHERE use_case = $1 AND version < $2 AND is_active`, [useCase, version]);
      deactivated += u.rowCount ?? 0;
    }
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
  log(`inserted ${inserted.length ? inserted.join(", ") : "none"}; deactivated ${deactivated}`);
  return { inserted, deactivated };
}

async function main(): Promise<void> {
  const url = migratorDatabaseUrl("KAVACH");
  if (!url) throw new SyncPromptsError("FATAL: KAVACH_MIGRATOR_DATABASE_URL or KAVACH_DATABASE_URL must be set");
  const pool = createKavachPool(url);
  try {
    await syncPrompts(pool);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[SYNC-PROMPTS] FAILED ${(err as Error).message}`);
    process.exit(1);
  });
}
