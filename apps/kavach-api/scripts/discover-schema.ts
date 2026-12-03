/**
 * Schema discovery CLI (LLD FR-004 §6.5, D-4.9; AT-FR007-05). Builds the data dictionary once with
 * CCTNS_QUERY_DATABASE_URL (the query login) and prints {schemas, tables:[{qualified, isMaster, columns}], problems} as
 * JSON. Exit 0 when there are no problems, 2 otherwise (1 on a connection/usage error). Never prints the URL or rows.
 * Run: npm --workspace apps/kavach-api run discover-schema
 */
import type { Pool } from "pg";
import { createQueryPool } from "../src/db";
import { discover } from "../src/query/dictionary";

export interface DiscoveryReport {
  schemas: string[];
  tables: Array<{ qualified: string; isMaster: boolean; columns: number }>;
  problems: string[];
}

export async function discoverSchema(pool: Pool): Promise<{ report: DiscoveryReport; exitCode: 0 | 2 }> {
  const { tables, problems } = await discover(pool);
  const report: DiscoveryReport = {
    schemas: [...new Set(tables.map((t) => t.schema))].sort(),
    tables: tables.map((t) => ({ qualified: t.qualified, isMaster: t.isMaster, columns: t.columns.length })),
    problems,
  };
  return { report, exitCode: problems.length ? 2 : 0 };
}

async function main(): Promise<number> {
  const url = process.env.CCTNS_QUERY_DATABASE_URL;
  if (!url) {
    console.error("[DISCOVER] FATAL: CCTNS_QUERY_DATABASE_URL is required");
    return 1;
  }
  const pool = createQueryPool(url);
  try {
    const { report, exitCode } = await discoverSchema(pool);
    console.log(JSON.stringify(report, null, 2));
    return exitCode;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`[DISCOVER] FAILED ${(err as { code?: string }).code ?? (err as Error).name}`);
      process.exit(1);
    },
  );
}
