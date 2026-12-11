// case-fir-api entry point (ADR-006 D-P4-2). The image CMD runs the api-core migration driver first
// (dist/migration-manifest.js), then this file: health + internal routes on PORT, the CCTNS poller on
// CASE_FIR_POLL_INTERVAL_MS and the outbox relay on OUTBOX_RELAY_INTERVAL_MS. Never logs a database URL or a secret.
import { fingerprinterFromEnv, logError, logInfo, logWarn, transportFromEnv } from "@puda/api-core";
import { CctnsConnector } from "@puda/api-integrations";
import { buildCaseFirApp } from "./app";
import { loadConfig } from "./config";
import { createCaseFirPool, plaintextInProduction } from "./db";
import { connectorScopes } from "./entity-observations";
import { createIngestion } from "./ingestion";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  if (plaintextInProduction(config.databaseUrl)) logWarn("DATABASE_SSL=false: the case_fir database connection does not use TLS");
  const pool = createCaseFirPool(config.databaseUrl);
  pool.on("error", (e) => logError("database pool error", { error: e.message }));
  const transport = config.eventTransport ? transportFromEnv(process.env) : null;
  // D-P5-2: ENTITY_FINGERPRINT_KEY + _ID → entity.observed.v1 for FIR accused (and the identifiers scope); unset → none
  const fingerprinter = fingerprinterFromEnv(process.env);
  if (!fingerprinter) logInfo("entity observations disabled", { reason: "ENTITY_FINGERPRINT_KEY and ENTITY_FINGERPRINT_KEY_ID are not set" });
  const connector = new CctnsConnector({ ...config.connector, scopes: connectorScopes(fingerprinter) });
  const ingestion = createIngestion({
    pool,
    connector,
    transport,
    pollIntervalMs: config.pollIntervalMs,
    relayIntervalMs: config.relayIntervalMs,
    log: { info: logInfo, warn: logWarn, error: logError },
    observations: fingerprinter ? { fingerprinter, getFir: (firId) => connector.getFir(firId) } : null,
  });
  if (fingerprinter) logInfo("entity observations enabled", { topic: "entity.observed.v1", fingerprint_key_id: fingerprinter.keyId });
  const app = await buildCaseFirApp({ pool, ingestion, internalAudience: config.internalAudience });
  if (!config.internalAudience) logWarn("INTERNAL_OIDC_AUDIENCE is not set: POST /internal/cctns/poll and /internal/outbox/sweep answer 401");
  await app.listen({ host: "0.0.0.0", port: config.port });
  await ingestion.start();

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logInfo("case-fir shutting down", { signal });
    await app.close().catch(() => undefined);
    await ingestion.stop().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  console.error(`FATAL: case-fir-api failed to start: ${(e as Error).message}`);
  process.exit(1);
});
