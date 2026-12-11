/**
 * `npm --workspace apps/cctns-simulator run start` (TS-FR003-CONTRACT-01 runs the suite against this, PORT 8090).
 *
 * - CCTNS_SIM_DATABASE_URL set (container image, compose, CI with real config): runs the compiled server as is.
 * - Not set and NODE_ENV != production (local developer / phase check): uses the persistent throwaway local container
 *   p03-cctns-sim-dev (scripts/local-env.ts): bootstrap + migrate (idempotent), loads D-SIM-1K
 *   (`--seed 42 --firs 1000 --profile train`) once, and derives the token secret and the OAuth clients
 *   (kavach-connector, contract-test, contract-test-limited, case-fir) from the container's secret — nothing is written to
 *   disk or printed. The contract suite derives the same client secrets (test/contract/global-setup.ts).
 */
import path from "node:path";
import pg from "pg";

const DEV_CLIENTS: { client_id: string; scopes: string[] }[] = [
  { client_id: "kavach-connector", scopes: ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"] },
  { client_id: "contract-test", scopes: ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"] },
  { client_id: "contract-test-limited", scopes: ["cctns.fir.read"] },
  // ADR-006 P5 D-P5-2: case-fir is the only dev client registered with the unmasked person identifiers scope
  { client_id: "case-fir", scopes: ["cctns.fir.read", "cctns.changes.read", "cctns.person.identifiers.read"] },
];

async function localDevEnv(): Promise<void> {
  const { ensureContainer, provisionDb, LOCAL } = await import("./local-env");
  const { hashSecret } = await import("../src/oauth/client-store");
  const { generate } = await import("../src/generator");
  const { loadRun } = await import("../src/generator/load");
  process.stderr.write(`[start] CCTNS_SIM_DATABASE_URL is not set: local throwaway database ${LOCAL.dev.name} (127.0.0.1:${LOCAL.dev.port})\n`);
  const urls = await ensureContainer("dev", false);
  await provisionDb("dev", urls, "cctns_sim", { quiet: true });
  const mig = new pg.Client({ connectionString: urls.migrator("cctns_sim") });
  await mig.connect();
  const runs = await mig.query("SELECT count(*)::int AS n FROM cctns_truth.generator_run");
  if (runs.rows[0].n === 0) {
    process.stderr.write("[start] loading D-SIM-1K (--seed 42 --firs 1000 --profile train)\n");
    await loadRun(mig, generate({ seed: 42, firs: 1000, profile: "train" }));
  }
  await mig.end();
  const clients = [];
  for (const c of DEV_CLIENTS) clients.push({ ...c, client_secret_hash: await hashSecret(urls.secret(`client:${c.client_id}`)) });
  process.env.CCTNS_SIM_DATABASE_URL = urls.api("cctns_sim");
  process.env.CCTNS_SIM_TOKEN_SECRET = urls.secret("token");
  process.env.CCTNS_SIM_CLIENTS = JSON.stringify(clients);
  process.env.DATABASE_SSL = "false";
}

(async () => {
  if (!process.env.CCTNS_SIM_DATABASE_URL) {
    if (process.env.NODE_ENV === "production") {
      console.error("FATAL: CCTNS_SIM_DATABASE_URL must be set");
      process.exit(1);
    }
    await localDevEnv();
  }
  // exit with the parent (npm) so a backgrounded `npm run start` never leaves the port bound
  const ppid = process.ppid;
  setInterval(() => {
    if (process.ppid !== ppid) process.exit(0);
  }, 1000).unref();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const server = require(path.resolve(__dirname, "../dist/src/server.js")) as { main: () => Promise<void> };
  await server.main();
})().catch((e) => {
  console.error(`FATAL: ${(e as Error).message}`);
  process.exit(1);
});
