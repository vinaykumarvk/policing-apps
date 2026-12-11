import dotenv from "dotenv";
import path from "path";
import { assertSecurityConfigAtStartup } from "@puda/api-core";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

async function main() {
  // FR-015 D-8 / AMB-21: fail closed before anything else is loaded or any port is opened.
  await assertSecurityConfigAtStartup({ appId: "dopams", requiresPlatformLoginUrl: true });
  // ADR-006 D-P5-2: ENTITY_FINGERPRINT_KEY/_ID (a half or invalid configuration fails start; unset → one disabled line)
  const { initEntityObservations } = await import("./events/entity-observations");
  initEntityObservations(process.env);
  const { buildApp } = await import("./app");
  const app = await buildApp(true);
  // FR-012-legacy §4.2 startup check: every trg_gate table needs a registry handler, else exit 1 before listening.
  const { startupRegistryCheck, auditExpired } = await import("./ai-signoff");
  await startupRegistryCheck();
  let sweep: { stop(): Promise<void> } | null = null;
  let findingRunner: { stop(): Promise<void> } | null = null;
  const port = Number(process.env.PORT || process.env.DOPAMS_API_PORT || 8080);
  const host = process.env.DOPAMS_API_HOST || "0.0.0.0";

  const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 15_000;
  let isShuttingDown = false;

  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    app.log.info(`Received ${signal}, shutting down gracefully…`);

    const forceExit = setTimeout(() => {
      app.log.error("Graceful shutdown timed out, forcing exit");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    try {
      const { stopSlaScheduler } = await import("./sla-scheduler");
      stopSlaScheduler();
      if (sweep) await sweep.stop();
      if (findingRunner) await findingRunner.stop();
      const { stopOutboxRelay } = await import("./events/event-relay");
      await stopOutboxRelay();
      await app.close();
      const { pool } = await import("./db");
      await pool.end();
      clearTimeout(forceExit);
      app.log.info("Graceful shutdown complete");
      process.exit(0);
    } catch (err) {
      clearTimeout(forceExit);
      app.log.error(err, "Error during shutdown");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    app.log.error({ reason: String(reason) }, "Unhandled promise rejection — shutting down");
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    app.log.error(err, "Uncaught exception — shutting down");
    process.exit(1);
  });

  try {
    await app.listen({ port, host });
    app.log.info(`DOPAMS API listening on ${host}:${port}`);

    const { startSlaScheduler } = await import("./sla-scheduler");
    startSlaScheduler();
    // FR-012 §4.8: 5-minute ai_output expiry sweep (advisory-locked across replicas)
    const { startExpirySweep } = await import("@puda/ai-signoff");
    const { pool } = await import("./db");
    sweep = startExpirySweep(pool, { app: "dopams", log: app.log, onExpired: auditExpired });

    // ADR-006 D-P4-3: EVENT_TRANSPORT=kafka → forensic.finding.v1 consumer in this process (pubsub: push route in app.ts)
    const { startForensicFindingKafkaRunner } = await import("./events/forensic-finding-consumer");
    findingRunner = startForensicFindingKafkaRunner({ pool });

    // ADR-006 D-P4-4: audit.event.v1 relay (EVENT_TRANSPORT unset → disabled, one startup log line)
    const { startOutboxRelay } = await import("./events/event-relay");
    startOutboxRelay({ pool });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

main();
