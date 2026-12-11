// read-side-api entry point (ADR-006 D-P5-4). The image CMD runs the api-core migration driver first
// (dist/migration-manifest.js), then this file: Case360 + Search + /health, /ready and the internal routes on PORT, the
// five consumers (EVENT_TRANSPORT=kafka: in process; pubsub: push routes) and the outbox relay on
// OUTBOX_RELAY_INTERVAL_MS. Scope translation reads the committed ap-hierarchy.json. Never logs a database URL or a secret.
import { logError, logInfo, logWarn, transportFromEnv } from "@puda/api-core";
import { buildReadSideApp } from "./app";
import { loadConfig } from "./config";
import { createReadSidePool, plaintextInProduction } from "./db";
import { createRuntime } from "./runtime";
import { loadStationPaths } from "./scope";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  if (plaintextInProduction(config.databaseUrl)) logWarn("DATABASE_SSL=false: the read_side database connection does not use TLS");
  const stations = loadStationPaths();
  logInfo("read-side scope translation loaded", { stations: stations.size });
  const pool = createReadSidePool(config.databaseUrl);
  pool.on("error", (e) => logError("database pool error", { error: e.message }));
  const transport = config.eventTransport ? transportFromEnv(process.env) : null;
  const runtime = createRuntime({
    pool,
    transport,
    kind: config.eventTransport,
    brokers: (process.env.KAFKA_BROKERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    relayIntervalMs: config.relayIntervalMs,
    stations,
    log: { info: logInfo, warn: logWarn, error: logError },
  });
  const app = await buildReadSideApp({
    pool,
    internalAudience: config.internalAudience,
    sweep: runtime.sweepNow,
    pushConsumers: runtime.pushConsumers,
    afterAudit: runtime.kick,
    readiness: { consumerRunning: runtime.consumerRunning, relayReady: runtime.relay ? runtime.relayReady : null },
  });
  if (!config.internalAudience) logWarn("INTERNAL_OIDC_AUDIENCE is not set: POST /internal/outbox/sweep answers 401");
  await app.listen({ host: "0.0.0.0", port: config.port });
  runtime.start();

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logInfo("read-side shutting down", { signal });
    await app.close().catch(() => undefined);
    await runtime.stop().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  console.error(`FATAL: read-side-api failed to start: ${(e as Error).message}`);
  process.exit(1);
});
