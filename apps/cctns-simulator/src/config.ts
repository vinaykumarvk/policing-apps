/**
 * Configuration (LLD FR-003 §7; env-contract ENV-CCTNS_SIM_*). loadConfig throws `FATAL: <VAR> …` naming the
 * variable only — never its value (TC-034).
 */
import { CLIENT_ID_RE, ClientSeed, SCOPES } from "./oauth/client-store";
import { FaultConfig, parseFaultConfig } from "./faults";

export interface SimConfig {
  databaseUrl: string;
  tokenSecret: string;
  tokenTtlSeconds: number;
  clients: ClientSeed[];
  faults: FaultConfig;
  port: number;
  shutdownTimeoutMs: number;
}

const fatal = (name: string, rule: string) => new Error(`FATAL: ${name} ${rule}`);

export function parseClients(raw: string | undefined): ClientSeed[] {
  if (!raw) throw fatal("CCTNS_SIM_CLIENTS", "must be set");
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw fatal("CCTNS_SIM_CLIENTS", "must be JSON [{client_id, client_secret_hash, scopes[]}]");
  }
  if (!Array.isArray(v)) throw fatal("CCTNS_SIM_CLIENTS", "must be a JSON array");
  const seen = new Set<string>();
  return v.map((c) => {
    const o = c as Record<string, unknown>;
    const id = o?.client_id;
    const hash = o?.client_secret_hash;
    const scopes = o?.scopes;
    if (typeof id !== "string" || !CLIENT_ID_RE.test(id) || seen.has(id)) throw fatal("CCTNS_SIM_CLIENTS", "client_id must match ^[a-z0-9][a-z0-9_-]{2,63}$ and be unique");
    if (typeof hash !== "string" || !hash.startsWith("scrypt$")) throw fatal("CCTNS_SIM_CLIENTS", "client_secret_hash must start with scrypt$");
    if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((s) => (SCOPES as readonly string[]).includes(s as string))) {
      throw fatal("CCTNS_SIM_CLIENTS", `scopes must be a non-empty subset of ${SCOPES.join(" ")}`);
    }
    seen.add(id);
    return { client_id: id, client_secret_hash: hash, scopes: scopes as ClientSeed["scopes"] };
  });
}

function intVar(env: Record<string, string | undefined>, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < min || Number(raw) > max) throw fatal(name, `must be an integer ${min}..${max}`);
  return Number(raw);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): SimConfig {
  const databaseUrl = env.CCTNS_SIM_DATABASE_URL;
  if (!databaseUrl) throw fatal("CCTNS_SIM_DATABASE_URL", "must be set");
  const tokenSecret = env.CCTNS_SIM_TOKEN_SECRET;
  if (!tokenSecret || tokenSecret.length < 32) throw fatal("CCTNS_SIM_TOKEN_SECRET", "must be set (at least 32 characters)");
  return {
    databaseUrl,
    tokenSecret,
    tokenTtlSeconds: intVar(env, "CCTNS_SIM_TOKEN_TTL_SECONDS", 900, 60, 86400),
    clients: parseClients(env.CCTNS_SIM_CLIENTS),
    faults: parseFaultConfig(env),
    port: intVar(env, "PORT", 8090, 1, 65535),
    shutdownTimeoutMs: intVar(env, "SHUTDOWN_TIMEOUT_MS", 10000, 0, 600000),
  };
}
