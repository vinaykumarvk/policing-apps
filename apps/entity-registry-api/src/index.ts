// entity-registry-api entry point (ADR-006 D-P5-3). The image CMD runs the api-core migration driver first
// (dist/migration-manifest.js), then this file: the review API + /health, /ready and the internal routes on PORT, the
// entity.observed.v1 consumer (EVENT_TRANSPORT=kafka: in process; pubsub: push route) and the outbox relay on
// OUTBOX_RELAY_INTERVAL_MS. Never logs a database URL, a secret or a fingerprint.
import { logError, logInfo, logWarn, transportFromEnv } from "@puda/api-core";
import { buildRegistryApp } from "./app";
import { loadConfig } from "./config";
import { createRegistryPool, plaintextInProduction } from "./db";
import { createRuntime } from "./runtime";
import { loadStationPaths } from "./scope";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  if (plaintextInProduction(config.databaseUrl)) logWarn("DATABASE_SSL=false: the entity_registry database connection does not use TLS");
  const stations = loadStationPaths();
  logInfo("entity-registry scope translation loaded", { stations: stations.size });
  const pool = createRegistryPool(config.databaseUrl);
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
  const app = await buildRegistryApp({
    pool,
    internalAudience: config.internalAudience,
    sweep: runtime.sweepNow,
    pushConsumer: runtime.pushConsumer,
    afterCommit: runtime.kick,
    readiness: { consumerRunning: runtime.consumerRunning, relayReady: runtime.relay ? runtime.relayReady : null },
  });
  if (!config.internalAudience) logWarn("INTERNAL_OIDC_AUDIENCE is not set: POST /internal/outbox/sweep answers 401");
  await app.listen({ host: "0.0.0.0", port: config.port });
  runtime.start();

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logInfo("entity-registry shutting down", { signal });
    await app.close().catch(() => undefined);
    await runtime.stop().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  console.error(`FATAL: entity-registry-api failed to start: ${(e as Error).message}`);
  process.exit(1);
});
