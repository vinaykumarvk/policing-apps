// kavach-api entry point — mode branch (LLD FR-004 §4.3; env KAVACH_MODE api|worker).
// FR-015 D-8 / AMB-21: the security startup guard runs FIRST in both modes, before the config is read and before any
// port is opened: AUTH_DIRECT_LOGIN=true outside development/test, JWT_EXPIRES_IN > 900 s → FATAL, exit 1. In production
// it also refuses a database login that owns objects or is superuser (CAV-B05, D-12). Messages name variables only.
import { assertSecurityConfigAtStartup, securityConfigProblems } from "@puda/api-core";
import { loadConfig, type KavachConfig } from "./config";

function fatal(message: string): never {
  console.error(message.startsWith("FATAL") ? message : `FATAL: ${message}`);
  process.exit(1);
}

function installShutdown(close: () => Promise<void>): void {
  const timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10_000;
  let shuttingDown = false;
  const stop = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[KAVACH] ${signal}: shutting down`);
    const timer = setTimeout(() => process.exit(1), timeoutMs);
    timer.unref();
    close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

async function main(): Promise<void> {
  // 1. environment-only guard (no I/O), both modes
  const problems = securityConfigProblems({ requiresPlatformLoginUrl: false });
  if (problems.length > 0) {
    for (const line of problems) console.error(line);
    process.exit(1);
  }
  // 2. configuration
  let config: KavachConfig;
  try {
    config = loadConfig();
  } catch (err) {
    fatal((err as Error).message);
  }

  if (config.mode === "worker") {
    const { startWorker } = await import("./worker");
    const worker = await startWorker(config);
    installShutdown(worker.close);
    return;
  }

  const { buildKavachApp } = await import("./app");
  let app: Awaited<ReturnType<typeof buildKavachApp>>;
  try {
    app = await buildKavachApp(config);
  } catch (err) {
    fatal((err as Error).message); // e.g. ConfigError: "PLATFORM_TOKEN_JWKS_URL missing or invalid" (AM-015-3)
  }
  // FR-015 WP-9 / FR-006 D-6.9 (AMB-20): the image storage key is field-encrypted — no key, no start
  const { fieldEncryptionKeyProblem } = await import("@puda/api-core");
  const keyProblem = fieldEncryptionKeyProblem();
  if (keyProblem) fatal(keyProblem);
  // FR-012 §4.9: the kavach legacy registry is complete (every entry NO_LEGACY_STATE, no trg_gate table) — else exit 1
  try {
    const { assertRegistryComplete } = await import("@puda/ai-signoff");
    const { KAVACH_REGISTRY } = await import("./signoff/registry");
    await assertRegistryComplete(KAVACH_REGISTRY, "kavach", app.kavach.kavachPool);
  } catch (err) {
    fatal((err as Error).message);
  }
  // 3. full guard incl. the production DB-login check (D-12) and the [AUTH] startup lines
  await assertSecurityConfigAtStartup({
    appId: "kavach",
    requiresPlatformLoginUrl: false,
    dbQuery: (sql) => app.kavach.kavachPool.query(sql),
  });
  // FR-005 D-5.9: embedding dimension probe (mismatch → exit 1; provider/network failure → warning only)
  const { probeEmbeddingDimension } = await import("./documents/embed-probe");
  const probe = await probeEmbeddingDimension(app.kavach.llm);
  if (!probe.ok && "fatal" in probe) fatal(probe.fatal);
  if (!probe.ok && "warning" in probe) console.warn(`[KAVACH] ${probe.warning}: retrieval is checked again on first use`);
  await app.listen({ host: "0.0.0.0", port: config.port });
  // ADR-006 D-P4-4: audit.event.v1 outbox relay (EVENT_TRANSPORT unset → disabled, logged once; the api still starts)
  const { startOutboxRelay, stopOutboxRelay } = await import("./events/outbox-relay");
  startOutboxRelay({ pool: app.kavach.kavachPool });
  installShutdown(async () => {
    await stopOutboxRelay();
    await app.close();
  });
}

main().catch((err) => fatal((err as Error).message));
