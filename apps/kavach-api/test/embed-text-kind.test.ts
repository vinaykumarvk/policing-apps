/**
 * PPB-001 round 4 (LLD FR-005 AM-005-PPB001-3): every embed caller says what it embeds — document chunks at ingest
 * are embedded as textKind "document" (document masking mode), the question at retrieval as "question" (strict).
 * Pure: a fake LlmProvider records the request and stops the flow; no DB, no network.
 */
import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createMaskContext, type LlmProvider } from "@puda/api-core";
import { ingestDocument } from "../src/documents/ingest";
import { retrieve } from "../src/query/retrieval";
import { makePdf } from "./helpers/fixtures";

function recorder() {
  const reqs: Array<{ textKind?: string; texts: string[] }> = [];
  const llm = { embed: async (req: { textKind?: string; texts: string[] }) => { reqs.push(req); throw new Error("stop"); } } as unknown as LlmProvider;
  return { llm, reqs };
}

describe("embed callers declare the text kind", () => {
  it("ingest embeds chunks as documents", async () => {
    const { llm, reqs } = recorder();
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool;
    await ingestDocument({ kavachPool: pool, store: {} as never, llm }, {
      bytes: makePdf([["Standard operating procedure for theft cases."]]), title: "SOP", docType: "SOP" as never, language: "en",
      sourceUrl: null, licence: "test", actor: "t", requestId: "r",
    }).catch(() => undefined);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].textKind).toBe("document");
  });

  it("retrieval embeds the question as a question", async () => {
    const { llm, reqs } = recorder();
    await retrieve({ kavachPool: {} as Pool, llm }, "theft SOP", createMaskContext("q")).catch(() => undefined);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].textKind).toBe("question");
  });
});
