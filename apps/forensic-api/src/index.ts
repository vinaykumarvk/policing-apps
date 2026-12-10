import dotenv from "dotenv";
import path from "path";
import { assertSecurityConfigAtStartup } from "@puda/api-core";

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

async function main() {
  // FR-015 D-8 / AMB-21: fail closed before anything else is loaded or any port is opened.
  await assertSecurityConfigAtStartup({ appId: "forensic", requiresPlatformLoginUrl: true });
  const { buildApp } = await import("./app");
  const app = await buildApp(true);
  // FR-012-legacy §4.2 startup check: every trg_gate table must have a LegacyStateHandler, else exit 1.
  const { startupRegistryCheck, auditExpired } = await import("./ai-signoff");
  if (!(await startupRegistryCheck(undefined, undefined, undefined, app.log))) return;
  let expirySweep: { stop(): Promise<void> } | null = null;
  const port = Number(process.env.PORT || process.env.FORENSIC_API_PORT || 3003);
  const host = process.env.FORENSIC_API_HOST || "0.0.0.0";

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
      if (expirySweep) await expirySweep.stop();
      const { stopOutboxRelay } = await import("./services/event-relay");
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
    app.log.info(`Forensic API listening on ${host}:${port}`);

    const { startSlaScheduler } = await import("./sla-scheduler");
    startSlaScheduler();

    // FR-012 §4.8 / AC-012-5: ai_output expiry sweep every 5 minutes (advisory-locked across replicas)
    const { startExpirySweep } = await import("@puda/ai-signoff");
    const { pool } = await import("./db");
    expirySweep = startExpirySweep(pool, { app: "forensic", log: app.log, onExpired: (n) => auditExpired(n) });

    // ADR-006 D-P4-3: in-process outbox relay for forensic.finding.v1 (disabled, with a log line, when EVENT_TRANSPORT is unset)
    const { startOutboxRelay } = await import("./services/event-relay");
    startOutboxRelay({ pool });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

main();
