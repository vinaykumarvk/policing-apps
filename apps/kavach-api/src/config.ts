// kavach-api configuration (LLD FR-004 §4.1; env-contract ENV-KAVACH_MODE, ENV-KAVACH_DATABASE_URL,
// ENV-KAVACH_WORKER_DATABASE_URL, ENV-CCTNS_QUERY_DATABASE_URL, ENV-PLATFORM_TOKEN_*). Every violation throws
// Error("FATAL: <VAR> …") naming the variable only, never its value; index.ts prints it and exits 1.
// Later phases (FR-005/006/007/009/011/012/013) append their fields here.

import { parseImagePolicy, type ImagePolicy } from "./images/policy";
import { parseTrustProxy } from "@puda/api-core";

export type KavachMode = "api" | "worker";

export interface KavachConfig {
  mode: KavachMode;
  nodeEnv: string;
  port: number;
  /** api mode: KAVACH_DATABASE_URL (runtime login kavach_api); worker mode: KAVACH_WORKER_DATABASE_URL (kavach_worker). */
  kavachDatabaseUrl: string;
  /** CCTNS_QUERY_DATABASE_URL — required in api mode (query service, FR-004); empty in worker mode. */
  queryDatabaseUrl: string;
  queryStatementTimeoutMs: number;
  dictionaryTtlSeconds: number;
  /** KAVACH_DICT_MASTER_TABLES (AM-PPB001-5): schema.table list of code masters; unset = DEFAULT_MASTER_TABLES */
  dictionaryMasterTables?: string[];
  /** IMAGE_POLICY (FR-006 D-6.2; testing = UD-001 unmasked images to the vision API; restricted = refuse all, AMB-08) */
  imagePolicy: ImagePolicy;
  /** Platform launch / delegation token verification (FR-015 WP-1, AM-015-3). */
  platformTokenPublicKeys?: string;
  platformTokenJwksUrl?: string;
  platformTokenJwksCacheSeconds: number;
  /**
   * AM-P12-TRUSTPROXY: Fastify trustProxy = TRUST_PROXY (the reverse proxy's IPs/CIDRs). Absent/false = trust no hop:
   * X-Forwarded-For is ignored, request.ip is the socket peer. Never `true` (wildcards are refused at start-up).
   */
  trustProxy?: false | string[];
  /**
   * FR-012 federated sign-off queue (INT-SIGNOFF-FEDERATION, INT-PLATFORM-DELEGATION; api mode). Absent values are not
   * fatal: the affected sources answer DELEGATION_UNAVAILABLE / SIGNOFF_APP_UNAVAILABLE (fail closed) and the kavach
   * source keeps working. Secrets are never logged.
   */
  platformApiUrl?: string;
  kavachServiceClientId?: string;
  kavachServiceClientSecret?: string;
  dopamsApiUrl?: string;
  forensicApiUrl?: string;
  socialMediaApiUrl?: string;
  /**
   * KAVACH_ROWS_FIRST (AM-NFR1-ROWSFIRST, adopted 2026-12-07; code default off, the kavach-demo bundle sets it on): SQL-route questions answer 202 with the executed SQL
   * and rows first, the explanation is collected from GET /api/v1/query/{queryId}/result.
   */
  rowsFirst?: boolean;
}

/** true | 1 | on | yes (any case) → true; anything else, or unset → false */
export function envFlagOn(raw: string | undefined): boolean {
  return /^(true|1|on|yes)$/i.test((raw ?? "").trim());
}

function intInRange(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`FATAL: ${name} must be ${min}..${max}`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`FATAL: ${name} must be ${min}..${max}`);
  return n;
}

function optUrl(env: NodeJS.ProcessEnv, name: string, key: string): Record<string, string> {
  const raw = env[name];
  if (!raw) return {};
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`FATAL: ${name} must be an http(s) URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`FATAL: ${name} must be an http(s) URL`);
  if (u.username || u.password) throw new Error(`FATAL: ${name} must not carry credentials`);
  // security review S5: the service secret and delegation tokens never travel in cleartext outside development/test
  // (loopback excepted, e.g. a sidecar)
  const devOrTest = env.NODE_ENV === "development" || env.NODE_ENV === "test";
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !devOrTest && !loopback) throw new Error(`FATAL: ${name} must be https outside development/test`);
  return { [key]: raw.replace(/\/+$/, "") };
}

/** KAVACH_SERVICE_CLIENT_SECRET: ≥ 32 bytes outside development/test (env-contract). */
function serviceSecret(env: NodeJS.ProcessEnv): string {
  const s = env.KAVACH_SERVICE_CLIENT_SECRET ?? "";
  const devOrTest = env.NODE_ENV === "development" || env.NODE_ENV === "test";
  if (!devOrTest && Buffer.byteLength(s, "utf8") < 32) throw new Error("FATAL: KAVACH_SERVICE_CLIENT_SECRET must be at least 32 bytes");
  return s;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): KavachConfig {
  const rawMode = env.KAVACH_MODE ?? "api";
  if (rawMode !== "api" && rawMode !== "worker") throw new Error("FATAL: KAVACH_MODE must be api or worker");
  const mode: KavachMode = rawMode;

  const kavachDatabaseUrl =
    mode === "worker"
      ? env.KAVACH_WORKER_DATABASE_URL || env.KAVACH_DATABASE_URL || env.DATABASE_URL || ""
      : env.KAVACH_DATABASE_URL || env.DATABASE_URL || "";
  if (!kavachDatabaseUrl) {
    throw new Error(mode === "worker" ? "FATAL: KAVACH_WORKER_DATABASE_URL is required in worker mode" : "FATAL: KAVACH_DATABASE_URL is required");
  }
  const queryDatabaseUrl = env.CCTNS_QUERY_DATABASE_URL || "";
  if (mode === "api" && !queryDatabaseUrl) throw new Error("FATAL: CCTNS_QUERY_DATABASE_URL is required in api mode");

  // LLD FR-006 D-6.2: validated at start-up, never a silent fallback to testing (AT-FR006-11)
  const imagePolicy = parseImagePolicy(env.IMAGE_POLICY);

  const cacheRaw = env.PLATFORM_TOKEN_JWKS_CACHE_SECONDS;
  const cache = cacheRaw && /^\d+$/.test(cacheRaw) && Number(cacheRaw) > 0 ? Number(cacheRaw) : 300;

  return {
    mode,
    nodeEnv: env.NODE_ENV ?? "",
    port: intInRange(env, "PORT", mode === "worker" ? 8087 : 8086, 1, 65535),
    kavachDatabaseUrl,
    queryDatabaseUrl,
    queryStatementTimeoutMs: intInRange(env, "QUERY_STATEMENT_TIMEOUT_MS", 10000, 1000, 60000),
    dictionaryTtlSeconds: intInRange(env, "KAVACH_DICTIONARY_TTL_SECONDS", 600, 30, 86400),
    ...(env.KAVACH_DICT_MASTER_TABLES?.trim()
      ? { dictionaryMasterTables: env.KAVACH_DICT_MASTER_TABLES.split(",").map((s) => s.trim()).filter(Boolean) }
      : {}),
    imagePolicy,
    ...(env.PLATFORM_TOKEN_PUBLIC_KEYS ? { platformTokenPublicKeys: env.PLATFORM_TOKEN_PUBLIC_KEYS } : {}),
    ...(env.PLATFORM_TOKEN_JWKS_URL ? { platformTokenJwksUrl: env.PLATFORM_TOKEN_JWKS_URL } : {}),
    platformTokenJwksCacheSeconds: cache,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    ...optUrl(env, "PLATFORM_API_URL", "platformApiUrl"),
    ...optUrl(env, "DOPAMS_API_URL", "dopamsApiUrl"),
    ...optUrl(env, "FORENSIC_API_URL", "forensicApiUrl"),
    ...optUrl(env, "SOCIAL_MEDIA_API_URL", "socialMediaApiUrl"),
    ...(env.KAVACH_SERVICE_CLIENT_ID ? { kavachServiceClientId: env.KAVACH_SERVICE_CLIENT_ID } : {}),
    ...(env.KAVACH_SERVICE_CLIENT_SECRET ? { kavachServiceClientSecret: serviceSecret(env) } : {}),
    rowsFirst: envFlagOn(env.KAVACH_ROWS_FIRST),
  };
}
