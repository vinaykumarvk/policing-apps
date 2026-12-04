// AM-P12-TRUSTPROXY (P19; P11 L-4, P12 S-03): Fastify `trustProxy` comes from configuration (TRUST_PROXY), never `true`.
// TRUST_PROXY = comma-separated IPs / CIDRs of the reverse proxy (e.g. "172.30.19.10" or "172.30.19.0/24,127.0.0.1").
// Unset or empty -> false: X-Forwarded-For is ignored and request.ip is the socket address. Only a request whose socket
// peer is a listed proxy has its X-Forwarded-For honoured, so per-IP login limits and audit IPs see the real client
// behind nginx while a client-supplied X-Forwarded-For from anywhere else is ignored.
import { isIP } from "node:net";

const VAR = "TRUST_PROXY";

/** Parse TRUST_PROXY. Throws `FATAL: TRUST_PROXY …` (the name, never the value) on a wildcard or malformed entry. */
export function parseTrustProxy(raw: string | undefined): false | string[] {
  const text = (raw ?? "").trim();
  if (!text) return false;
  const entries = text.split(",").map((e) => e.trim()).filter(Boolean);
  if (entries.length === 0) return false;
  for (const entry of entries) {
    const [addr, prefix, extra] = entry.split("/");
    const family = isIP(addr ?? "");
    if (extra !== undefined || family === 0) {
      throw new Error(`FATAL: ${VAR} must be a comma-separated list of proxy IP addresses or CIDR ranges (wildcards such as true or * are not allowed)`);
    }
    if (prefix !== undefined) {
      const max = family === 4 ? 32 : 128;
      if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > max) {
        throw new Error(`FATAL: ${VAR} has a malformed CIDR prefix`);
      }
      if (Number(prefix) === 0) {
        throw new Error(`FATAL: ${VAR} must not trust every address (a /0 range is a wildcard)`);
      }
    }
    if ((family === 4 && addr === "0.0.0.0") || (family === 6 && /^(::|0*:0*:0*:0*:0*:0*:0*:0*)$/.test(addr ?? ""))) {
      throw new Error(`FATAL: ${VAR} must not contain the unspecified address`);
    }
  }
  return entries;
}
