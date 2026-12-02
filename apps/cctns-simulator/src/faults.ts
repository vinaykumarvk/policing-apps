/**
 * Fault injection (LLD FR-003 §5, AC-003-3): one onRequest hook for every /cctns/v1/* route (not /health, /ready).
 * Order: (1) outage window -> 503 CCTNS_UNAVAILABLE + Retry-After = seconds to window end; (2) latency
 * fixed + rand()·jitter; (3) random 500 INTERNAL_ERROR except on /oauth/token (its documented codes exclude 500).
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { cctnsError } from "./errors";

export interface FaultConfig {
  latencyFixedMs: number;
  latencyJitterMs: number;
  errorRate: number;
  outages: Array<{ start: Date; end: Date }>;
}

const fatal = (name: string, rule: string) => new Error(`FATAL: ${name} ${rule}`);

/** Parses the three fault variables; a FATAL error names the variable only, never its value. */
export function parseFaultConfig(env: Record<string, string | undefined>): FaultConfig {
  const lat = env.CCTNS_SIM_LATENCY_MS ?? "0";
  const m = /^(\d{1,5})(?:,(\d{1,5}))?$/.exec(lat.trim());
  if (!m || Number(m[1]) > 60000 || Number(m[2] ?? 0) > 60000) throw fatal("CCTNS_SIM_LATENCY_MS", 'must be "<fixed>[,<jitter>]" integers 0..60000');
  const er = (env.CCTNS_SIM_ERROR_RATE ?? "0").trim();
  const rate = Number(er);
  if (er === "" || !Number.isFinite(rate) || rate < 0 || rate > 1) throw fatal("CCTNS_SIM_ERROR_RATE", "must be a number 0..1");
  const outages: FaultConfig["outages"] = [];
  const ow = (env.CCTNS_SIM_OUTAGE_WINDOWS ?? "").trim();
  if (ow) {
    for (const part of ow.split(",")) {
      const [a, b, extra] = part.trim().split("/");
      const start = new Date(a);
      const end = new Date(b);
      if (extra !== undefined || !a || !b || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || !(start < end)) {
        throw fatal("CCTNS_SIM_OUTAGE_WINDOWS", "must be comma-separated <ISO start>/<ISO end> with start < end");
      }
      outages.push({ start, end });
    }
  }
  return { latencyFixedMs: Number(m[1]), latencyJitterMs: Number(m[2] ?? 0), errorRate: rate, outages };
}

export function describeFaults(cfg: FaultConfig): string {
  return `latency=${cfg.latencyFixedMs}ms+${cfg.latencyJitterMs}ms jitter, errorRate=${cfg.errorRate}, outages=${cfg.outages.map((o) => `${o.start.toISOString()}/${o.end.toISOString()}`).join(",") || "none"}`;
}

declare module "fastify" {
  interface FastifyRequest {
    faultInjected?: string;
  }
}

export function faultHook(cfg: FaultConfig, now: () => Date = () => new Date(), rand: () => number = Math.random) {
  return async function onRequest(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const url = req.url.split("?")[0];
    if (!url.startsWith("/cctns/v1/") || url === "/cctns/v1/health") return;
    req.faultInjected = "none";
    const t = now();
    for (const o of cfg.outages) {
      if (t >= o.start && t < o.end) {
        req.faultInjected = "outage";
        cctnsError(reply, 503, "CCTNS_UNAVAILABLE", "CCTNS is unavailable (scheduled outage window)", {
          headers: { "Retry-After": String(Math.max(1, Math.ceil((o.end.getTime() - t.getTime()) / 1000))) },
        });
        return reply;
      }
    }
    const delay = cfg.latencyFixedMs + (cfg.latencyJitterMs ? rand() * cfg.latencyJitterMs : 0);
    if (delay > 0) {
      req.faultInjected = `latency:${Math.round(delay)}`;
      await new Promise((r) => setTimeout(r, delay));
    }
    if (url !== "/cctns/v1/oauth/token" && cfg.errorRate > 0 && rand() < cfg.errorRate) {
      req.faultInjected = "error";
      cctnsError(reply, 500, "INTERNAL_ERROR", "Injected server error");
      return reply;
    }
  };
}
