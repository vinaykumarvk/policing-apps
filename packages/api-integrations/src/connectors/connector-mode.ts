// SU-CONNECTOR-MODE resolver (LLD FR-009 §4.1; env-contract ENV-CONNECTOR_MODE_CCTNS; AC-009-1, BR-G4).
import type { ConnectorMode } from "./types";

/** `CONNECTOR_MODE_<NAME>` for a connector name (non-alphanumerics → `_`). */
export function connectorModeVar(name: string): string {
  return `CONNECTOR_MODE_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/**
 * Reads CONNECTOR_MODE_<NAME>: unset/empty → "simulator"; "simulator" | "real" → that value; anything else throws a
 * FATAL error naming the variable only (never its value or any other environment value).
 */
export function resolveConnectorMode(name: string, env: NodeJS.ProcessEnv = process.env): ConnectorMode {
  const key = connectorModeVar(name);
  const raw = env[key];
  if (raw === undefined || raw === "") return "simulator";
  if (raw === "simulator" || raw === "real") return raw;
  throw new Error(`FATAL: ${key} must be 'simulator' or 'real'`);
}
