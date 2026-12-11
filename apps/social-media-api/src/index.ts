import dotenv from "dotenv";
import path from "path";
import { assertSecurityConfigAtStartup } from "@puda/api-core";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

async function main() {
  // FR-015 D-8 / AMB-21: fail closed before anything else is loaded or any port is opened.
  await assertSecurityConfigAtStartup({ appId: "social-media", requiresPlatformLoginUrl: true });
  // ADR-006 D-P5-2: ENTITY_FINGERPRINT_KEY/_ID (a half or invalid configuration fails start; unset → one disabled line)
  const { initEntityObservations } = await import("./events/entity-observations");
  initEntityObservations(process.env);
  const { buildApp } = await import("./app");
  const app = await buildApp(true);
  // FR-012-legacy §4.2 startup check: every trg_gate table needs a LegacyStateHandler, else exit 1 before listening.
  const { startupRegistryCheck, auditExpired } = await import("./ai-signoff");
  if (!(await startupRegistryCheck(undefined, undefined, undefined, app.log))) return;
  let expirySweep: { stop(): Promise<void> } | null = null;
  const port = Number(process.env.PORT || process.env.SM_API_PORT || 3004);
  const host = process.env.SM_API_HOST || "0.0.0.0";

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
      const { stopConnectorScheduler } = await import("./connector-scheduler");
      stopConnectorScheduler();
      const { shutdownScreenshotService } = await import("./services/screenshot-capture");
      await shutdownScreenshotService();
      const { stopSlaScheduler } = await import("./sla-scheduler");
      stopSlaScheduler();
      if (expirySweep) await expirySweep.stop();
      await app.close();
      const { stopOutboxRelay } = await import("./events/event-relay");
      await stopOutboxRelay();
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
    app.log.error({ reason: String(reason) }, "Unhandled promise rejection");
    // Don't crash on transient errors (DB timeouts from background tasks)
  });
  process.on("uncaughtException", (err) => {
    app.log.error(err, "Uncaught exception — shutting down");
    process.exit(1);
  });

  try {
    await app.listen({ port, host });
    app.log.info(`Social Media API listening on ${host}:${port}`);

    const { startSlaScheduler } = await import("./sla-scheduler");
    startSlaScheduler();

    // FR-012 §4.8 / AC-012-5: per-app ai_output expiry sweep (5 min, advisory-locked)
    const { startExpirySweep } = await import("@puda/ai-signoff");
    const { pool } = await import("./db");
    expirySweep = startExpirySweep(pool, { app: "social-media", log: app.log, onExpired: (n) => auditExpired(n) });

    // ADR-006 D-P4-4: audit.event.v1 outbox relay in-process (EVENT_TRANSPORT unset → disabled, logged once)
    const { startOutboxRelay } = await import("./events/event-relay");
    startOutboxRelay({ pool });

    const { startConnectorScheduler } = await import("./connector-scheduler");
    startConnectorScheduler();

    const { initScreenshotService } = await import("./services/screenshot-capture");
    await initScreenshotService();
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

main();
