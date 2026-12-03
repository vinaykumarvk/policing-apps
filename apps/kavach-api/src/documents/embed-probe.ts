// Start-up embedding dimension probe (LLD FR-005 D-5.9; TC-005-23): one EMBEDDING call through the gateway; a vector
// length other than 1536 is fatal ("FATAL: embedding dimension <n> ≠ 1536", exit 1); a network/provider failure is only
// a warning (checked again on first use); no provider able to embed → warning (retrieval unavailable, AMB-06).
import { EMBEDDING_DIMENSIONS, isLlmUnavailableError, type LlmProvider } from "@puda/api-core";

export type ProbeResult = { ok: true; model: string } | { ok: false; fatal: string } | { ok: false; warning: string };

export async function probeEmbeddingDimension(llm: LlmProvider): Promise<ProbeResult> {
  try {
    const r = await llm.embed({ texts: ["kavach embedding dimension probe"], useCase: "EMBEDDING" });
    const n = r.vectors[0]?.length ?? 0;
    if (n !== EMBEDDING_DIMENSIONS) return { ok: false, fatal: `FATAL: embedding dimension ${n} ≠ ${EMBEDDING_DIMENSIONS}` };
    return { ok: true, model: r.model };
  } catch (err) {
    if (isLlmUnavailableError(err)) {
      const dims = (err as { detail?: { dimensions?: unknown } }).detail?.dimensions;
      if (err.cause === "BAD_SHAPE" && typeof dims === "number" && dims !== EMBEDDING_DIMENSIONS) {
        return { ok: false, fatal: `FATAL: embedding dimension ${dims} ≠ ${EMBEDDING_DIMENSIONS}` };
      }
      return { ok: false, warning: `EMBEDDING_PROBE_FAILED ${err.cause}` };
    }
    return { ok: false, warning: "EMBEDDING_PROBE_FAILED" };
  }
}
