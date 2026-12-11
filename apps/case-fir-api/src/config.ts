// case-fir runtime configuration (ADR-006 P4-02, D-P4-2). The image starts with exactly: PORT, NODE_ENV,
// CCTNS_DATABASE_URL, DATABASE_SSL, EVENT_TRANSPORT, KAFKA_BROKERS, CONNECTOR_MODE_CCTNS, CCTNS_SIM_BASE_URL,
// CCTNS_SIM_CLIENT_ID, CCTNS_SIM_CLIENT_SECRET, CASE_FIR_POLL_INTERVAL_MS, OUTBOX_RELAY_INTERVAL_MS,
// INTERNAL_OIDC_AUDIENCE. FATAL messages name the variable, never its value. ADR-006 P5 (D-P5-2): optional
// ENTITY_FINGERPRINT_KEY + ENTITY_FINGERPRINT_KEY_ID, read by api-core fingerprinterFromEnv in index.ts (both unset →
// no entity observations).
import { resolveConnectorMode, type ConnectorMode } from "@puda/api-integrations";

export type EventTransportKind = "kafka" | "pubsub" | "memory";

export interface CaseFirConfig {
  port: number;
  nodeEnv: string;
  /** CCTNS_DATABASE_URL: the case-fir runtime login on the case_fir database */
  databaseUrl: string;
  /** EVENT_TRANSPORT; null → the relay is disabled (events stay in the outbox) */
  eventTransport: EventTransportKind | null;
  connector: { mode: ConnectorMode; baseUrl: string; clientId: string; clientSecret: string };
  /** CASE_FIR_POLL_INTERVAL_MS (default 5000); 0 → no interval, polls only on POST /internal/cctns/poll */
  pollIntervalMs: number;
  /** OUTBOX_RELAY_INTERVAL_MS (default 1000); 0 → no interval, kick after commit + POST /internal/outbox/sweep */
  relayIntervalMs: number;
  /** INTERNAL_OIDC_AUDIENCE: audience of the Cloud Scheduler OIDC token; unset → the /internal routes always answer 401 */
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CaseFirConfig {
  const need = (name: string): string => {
    const v = env[name];
    if (!v || !v.trim()) throw new Error(`FATAL: ${name} is required`);
    return v.trim();
  };
  const mode = resolveConnectorMode("cctns", env);
  if (mode === "real") {
    // ENV-CONNECTOR_MODE_CCTNS / ERR-CONNECTOR_NOT_CONFIGURED: no real CCTNS endpoint or credentials exist yet; never
    // fall back to the simulator.
    throw new Error("FATAL: CONNECTOR_NOT_CONFIGURED: CONNECTOR_MODE_CCTNS=real is not available (no real CCTNS endpoint is configured)");
  }
  const databaseUrl = need("CCTNS_DATABASE_URL");
  const baseUrl = need("CCTNS_SIM_BASE_URL");
  if (!/^https?:\/\/[^\s]+$/.test(baseUrl)) throw new Error("FATAL: CCTNS_SIM_BASE_URL must be an http(s) URL");
  const clientId = need("CCTNS_SIM_CLIENT_ID");
  const clientSecret = need("CCTNS_SIM_CLIENT_SECRET");
  const t = (env.EVENT_TRANSPORT ?? "").trim().toLowerCase();
  if (t !== "" && t !== "kafka" && t !== "pubsub" && t !== "memory") throw new Error("FATAL: EVENT_TRANSPORT must be kafka, pubsub or memory");
  const portRaw = (env.PORT ?? "").trim();
  const port = portRaw === "" ? 8080 : Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("FATAL: PORT must be a TCP port number");
  const audience = (env.INTERNAL_OIDC_AUDIENCE ?? "").trim();
  return {
    port,
    nodeEnv: env.NODE_ENV || "development",
    databaseUrl,
    eventTransport: t === "" ? null : (t as EventTransportKind),
    connector: { mode, baseUrl: baseUrl.replace(/\/+$/, ""), clientId, clientSecret },
    pollIntervalMs: interval(env, "CASE_FIR_POLL_INTERVAL_MS", 5000, 1000, 600_000),
    relayIntervalMs: interval(env, "OUTBOX_RELAY_INTERVAL_MS", 1000, 100, 600_000),
    internalAudience: audience === "" ? null : audience,
  };
}
