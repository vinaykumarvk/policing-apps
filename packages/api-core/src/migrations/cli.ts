#!/usr/bin/env node
/**
 * The api-core migration entry point (ADR-006 Phase 3 D-P3-4). Every API's Docker CMD and package.json "migrate" run it
 * with the path of that API's manifest module (a MigrationManifest as its `default` or `migrationManifest` export):
 *
 *   node <api-core dist>/migrations/cli.js <manifest.js> [--dev]           (images)
 *   tsx  <api-core src>/migrations/cli.ts  <manifest.ts> [--dev]           (development / test)
 *
 * The manifest path is resolved against the working directory. --dev: strict sources and the manifest's dev steps.
 * Exit 0 on success (or when the manifest skips: no URL set), 1 on any failure. Never logs a database URL.
 */
import path from "path";
import { migrateFromManifest, type MigrationManifest } from "./manifest";

function loadManifest(file: string): MigrationManifest {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require(path.resolve(process.cwd(), file)) as { default?: MigrationManifest; migrationManifest?: MigrationManifest };
  const manifest = mod.migrationManifest ?? mod.default;
  if (!manifest || !Array.isArray(manifest.sources) || !manifest.database) {
    throw new Error(`${file}: no migration manifest export (default or migrationManifest)`);
  }
  return manifest;
}

async function main(argv: string[]): Promise<void> {
  const args = argv.filter((a) => !a.startsWith("--"));
  const dev = argv.includes("--dev");
  if (args.length !== 1) throw new Error("usage: cli <manifest-module> [--dev]");
  const manifest = loadManifest(args[0]);
  try {
    await migrateFromManifest(manifest, { dev });
  } catch (err) {
    console.error(`${manifest.logPrefix ?? "[MIGRATE] "}FAILED ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`[MIGRATE] FAILED ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
