import path from "node:path";
import { checkSourceConfig, resolveConnectorMode, type SourceConfig, type SourceConfigs, SOURCE_IDS } from "@puda/api-integrations";

export interface RaiseConfig {
  port: number;
  databaseUrl: string;
  /** null: the 112 feed is not connected */
  intake: { feed: SourceConfig; area: string; demo: boolean } | null;
  /** empty: no source is connected, and everything they would tell is "not known" */
  sources: SourceConfigs;
  /** the road map file */
  roadsFile: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RaiseConfig {
  const databaseUrl = (env.RAISE112_DATABASE_URL ?? "").trim();
  if (!databaseUrl) throw new Error("FATAL: RAISE112_DATABASE_URL is required");
  const port = Number((env.PORT ?? "").trim() || "8080");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("FATAL: PORT must be a TCP port number");
  return { port, databaseUrl, intake: intakeConfig(env), sources: sourcesConfig(env), roadsFile: (env.RAISE112_ROADS_FILE ?? "").trim() || path.resolve(__dirname, "..", "data", "roads-hyderabad.json.gz") };
}

function intakeConfig(env: NodeJS.ProcessEnv): RaiseConfig["intake"] {
  const baseUrl = (env.RAISE112_FEED_BASE_URL ?? "").trim();
  if (!baseUrl) return null;
  const area = (env.RAISE112_INTAKE_AREA ?? "").trim();
  if (!/^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(area)) throw new Error("FATAL: RAISE112_INTAKE_AREA must be the control room's node path");
  // said in so many words: an address without a mode could be the real 112
  return { area, demo: env.CONNECTOR_MODE_DIAL112 === "simulator", feed: checkSourceConfig("RAISE112_FEED", { baseUrl, key: (env.RAISE112_FEED_KEY ?? "").trim(), mode: resolveConnectorMode("DIAL112", env) }) };
}

/** In the demo one simulator plays every source. Real systems get their own address and key each (P13). */
function sourcesConfig(env: NodeJS.ProcessEnv): SourceConfigs {
  const baseUrl = (env.RAISE112_SOURCES_BASE_URL ?? "").trim();
  if (!baseUrl) return {};
  const cfg = checkSourceConfig("RAISE112_SOURCES", { baseUrl, key: (env.RAISE112_SOURCES_KEY ?? "").trim(), mode: resolveConnectorMode("RAISE112_SOURCES", env) });
  return Object.fromEntries(SOURCE_IDS.map((id) => [id, cfg]));
}
