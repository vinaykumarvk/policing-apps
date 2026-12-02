/**
 * Canonical dump of a loaded database (LLD FR-002 §5.11): the same `<schema>.<table>.tsv` files and MANIFEST.sha256
 * as `generate --dry-run`, from cctns.* and cctns_truth.* (minus generator_run.created_at).
 *   CCTNS_SIM_MIGRATOR_DATABASE_URL=... npm --workspace apps/cctns-simulator run dump -- --out <dir>
 */
import pg from "pg";
import { resolveSslConfig } from "../src/db";
import { canonicalFiles, sha256, writeCanonical } from "../src/generator";
import { dumpTables } from "../src/generator/load";

export async function dumpCanonical(url: string, out: string): Promise<string> {
  const client = new pg.Client({ connectionString: url, ssl: resolveSslConfig(url) });
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const tables = await dumpTables(client);
    await client.query("COMMIT");
    return writeCanonical(out, canonicalFiles(tables));
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  const i = process.argv.indexOf("--out");
  const out = i >= 0 ? process.argv[i + 1] : undefined;
  const url = process.env.CCTNS_SIM_MIGRATOR_DATABASE_URL;
  if (!out) {
    console.error("ERROR: --out: directory required");
    process.exit(2);
  }
  if (!url) {
    console.error("FATAL: CCTNS_SIM_MIGRATOR_DATABASE_URL must be set");
    process.exit(1);
  }
  dumpCanonical(url, out).then(
    (m) => console.log(JSON.stringify({ out, manifest_sha256: sha256(m) })),
    (e) => {
      console.error(`ERROR: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
