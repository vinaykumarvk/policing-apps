// Enrichment errors and retry classification (LLD FR-009 §5.1, §5.3 steps 5-6; SM-EVENT-PROCESSING T-EV-05..07).
// `code` is always an error-taxonomy code; reasons such as STATION_NOT_MAPPED / VERSION_BEHIND are DLQ message texts
// (LLD §12 "log reasons, never error codes").
import { CctnsHttpError } from "@puda/api-integrations";

export type EnrichmentCode = "EVENT_ENRICHMENT_FAILED" | "VALIDATION_ERROR" | "CCTNS_NOT_FOUND";

export class EnrichmentError extends Error {
  constructor(
    public code: EnrichmentCode,
    public reason: string,
    public retryable: boolean,
  ) {
    super(reason);
    this.name = "EnrichmentError";
  }
}

/** SQLSTATE classes the consumer retries (connection, serialization, deadlock, admin shutdown, too many connections). */
const RETRYABLE_PG = /^(08|40001|40P01|57P01|53300)/;
const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ENOTFOUND"]);

export interface Classified {
  retryable: boolean;
  /** error-taxonomy code for the DLQ record */
  code: string;
  /** DLQ error_message: reason text, no PII, no stack, ≤ 2000 chars */
  message: string;
}

export function classify(e: unknown): Classified {
  if (e instanceof EnrichmentError) return { retryable: e.retryable, code: e.code, message: e.reason };
  if (e instanceof CctnsHttpError) {
    if (e.status === 404) return { retryable: false, code: "CCTNS_NOT_FOUND", message: "FIR not found in CCTNS" };
    return { retryable: true, code: e.code.startsWith("CCTNS_") ? e.code : "EVENT_ENRICHMENT_FAILED", message: `CCTNS HTTP ${e.status} ${e.code}` };
  }
  const pg = e as { code?: string; message?: string };
  const code = typeof pg?.code === "string" ? pg.code : "";
  if (RETRYABLE_PG.test(code) || NETWORK_CODES.has(code) || /Connection terminated|timeout exceeded when trying to connect/i.test(String(pg?.message))) {
    return { retryable: true, code: "EVENT_ENRICHMENT_FAILED", message: `database unavailable (${code || "connection"})` };
  }
  if (e instanceof Error && e.name === "AlertHookError") return { retryable: true, code: "EVENT_ENRICHMENT_FAILED", message: "alert hook failed" };
  return { retryable: false, code: "EVENT_ENRICHMENT_FAILED", message: `store failed${code ? ` (SQLSTATE ${code})` : ""}` };
}
