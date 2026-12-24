import { logError, logInfo, logWarn } from "@puda/api-core";
import { buildRaiseApp } from "./app";
import { loadConfig } from "./config";
import { createRaisePool, plaintextInProduction } from "./db";

async function main(): Promise<void> {
  const config = loadConfig();
  if (plaintextInProduction(config.databaseUrl)) logWarn("DATABASE_SSL=false: the raise112 database connection does not use TLS");
  const pool = createRaisePool(config.databaseUrl);
  pool.on("error", (e) => logError("database pool error", { error: e.message }));
  const app = await buildRaiseApp({ pool });
  await app.listen({ port: config.port, host: "0.0.0.0" });
  logInfo("raise112-api started", { port: config.port });
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await app.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((e) => {
  console.error(`FATAL: raise112-api failed to start: ${(e as Error).message}`);
  process.exit(1);
});
