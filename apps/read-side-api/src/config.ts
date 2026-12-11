// read-side runtime configuration (ADR-006 D-P5-4). The image starts with exactly: PORT, NODE_ENV, DATABASE_SSL,
// READSIDE_DATABASE_URL, EVENT_TRANSPORT, KAFKA_BROKERS, OUTBOX_RELAY_INTERVAL_MS, PLATFORM_TOKEN_PUBLIC_KEYS (or
// PLATFORM_TOKEN_JWKS_URL), PLATFORM_LOGIN_URL, ALLOWED_ORIGINS, INTERNAL_OIDC_AUDIENCE, INTERNAL_OIDC_ALLOWED_EMAILS
// (+ PUBSUB_PROJECT_ID with EVENT_TRANSPORT=pubsub). READSIDE_MIGRATOR_DATABASE_URL is read only by the migration driver.
// FATAL messages name the variable, never its value.

export type EventTransportKind = "kafka" | "pubsub" | "memory";

export interface ReadSideConfig {
  port: number;
  nodeEnv: string;
  /** READSIDE_DATABASE_URL: the read-side runtime login on its own database */
  databaseUrl: string;
  /** EVENT_TRANSPORT; null → no consumer and no relay (audit events stay in the outbox) */
  eventTransport: EventTransportKind | null;
  /** OUTBOX_RELAY_INTERVAL_MS (default 1000); 0 → no interval, kick after commit + POST /internal/outbox/sweep */
  relayIntervalMs: number;
  /** INTERNAL_OIDC_AUDIENCE; unset → the /internal routes always answer 401 */
  internalAudience: string | null;
}

function interval(env: NodeJS.ProcessEnv, name: string, dflt: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return dflt;
  const v = raw.trim();
  if (!/^\d+$/.test(v)) throw new Error(`FATAL: ${name} must be a non-negative integer (milliseconds)`);
  const n = Number(v);
  if (n !== 0 && (n < min || n > max)) throw new Error(`FATAL: ${name} must be 0 or ${min}..${max}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ReadSideConfig {
  const databaseUrl = (env.READSIDE_DATABASE_URL ?? "").trim();
  if (!databaseUrl) throw new Error("FATAL: READSIDE_DATABASE_URL is required");
  const t = (env.EVENT_TRANSPORT ?? "").trim().toLowerCase();
  if (t !== "" && t !== "kafka" && t !== "pubsub" && t !== "memory") throw new Error("FATAL: EVENT_TRANSPORT must be kafka, pubsub or memory");
  if (t === "kafka" && !(env.KAFKA_BROKERS ?? "").trim()) throw new Error("FATAL: EVENT_TRANSPORT=kafka requires KAFKA_BROKERS");
  const portRaw = (env.PORT ?? "").trim();
  const port = portRaw === "" ? 8080 : Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("FATAL: PORT must be a TCP port number");
  const audience = (env.INTERNAL_OIDC_AUDIENCE ?? "").trim();
  if (t === "pubsub" && !audience) throw new Error("FATAL: INTERNAL_OIDC_AUDIENCE is required when EVENT_TRANSPORT=pubsub");
  return {
    port,
    nodeEnv: env.NODE_ENV || "development",
    databaseUrl,
    eventTransport: t === "" ? null : (t as EventTransportKind),
    relayIntervalMs: interval(env, "OUTBOX_RELAY_INTERVAL_MS", 1000, 100, 600_000),
    internalAudience: audience === "" ? null : audience,
  };
}
