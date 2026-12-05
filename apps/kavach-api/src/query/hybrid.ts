// Hybrid hook bundle (LLD FR-005 §3, §5): buildHybridHooks(deps) → { decide, retrieve, answerFromDocs, … } plugged into
// the ONE api-core pipeline (runNlQuery) through NlQueryRouteDeps.hybrid. Every model call goes through the shared
// gateway (llmRoute / embed: masking, prompt versions, prediction log); document excerpts are "data" parts — masked
// like any data and never treated as instructions; citations are resolved against the chunks the server provided.
import type { Pool } from "pg";
import type { LlmProvider, NlHybridHooks, NlRetrievedChunk } from "@puda/api-core";
import { finaliseCitations } from "./citations";
import type { DataDictionary } from "./dictionary";
import { retrieve } from "./retrieval";
import { decideRoute } from "./router";
import { serverMessage } from "./server-messages";

export const DOCS_ANSWER_SCHEMA = { required: ["answer", "citations"], types: { answer: "string", citations: "array" } } as const;

/** EXCERPT [k] part text (§4.3). */
export function excerptPart(k: number, c: NlRetrievedChunk): string {
  return `EXCERPT [${k}] chunkId=${c.chunkId} | ${c.title.replace(/[\r\n]+/g, " ")} | page ${c.page ?? "-"}\n${c.content}`;
}

export interface HybridDeps { kavachPool: Pool; llm: LlmProvider; dictionary: () => Promise<DataDictionary | null> }

export function buildHybridHooks(d: HybridDeps): NlHybridHooks {
  return {
    decide: (i) => decideRoute(d, { maskedQuestion: i.maskedQuestion, requested: i.requested, ctx: i.ctx }),
    retrieve: (maskedQuestion, ctx) => retrieve(d, maskedQuestion, ctx),
    async answerFromDocs(i) {
      const parts: Array<{ type: "text"; source: "user" | "data" | "document"; text: string }> = [
        { type: "text", source: "user", text: `QUESTION: ${i.maskedQuestion}` },
        // document excerpts: document masking mode (LLD FR-005 AM-005-PPB001-2)
        ...i.chunks.map((c, k) => ({ type: "text" as const, source: "document" as const, text: excerptPart(k + 1, c) })),
      ];
      if (i.sqlFacts) {
        parts.push({
          type: "text", source: "data",
          text: `DATABASE FACTS:\nSQL: ${i.sqlFacts.sql}\nTOTAL ROWS: ${i.sqlFacts.total}\nROWS (JSON): ${JSON.stringify(i.sqlFacts.rowsForLlm)}`,
        });
      }
      const r = await d.llm.llmRoute<{ answer: string; citations: Array<{ n: number; chunkId: string }> }>({
        useCase: "DOCS_ANSWER",
        vars: { language_name: i.language === "te" ? "Telugu" : "English" },
        parts,
        schema: DOCS_ANSWER_SCHEMA as unknown as { required: string[]; types: Record<string, "string" | "array"> },
        maskContext: i.ctx,
        temperature: 0.2,
        maxTokens: 1024,
        timeoutMs: 10000,
        entityType: "kavach.query_log",
        entityId: i.queryId,
      });
      return {
        answer: String(r.data.answer ?? ""),
        citations: Array.isArray(r.data.citations) ? r.data.citations : [],
        call: { promptVersion: r.promptVersion, provider: r.provider, model: r.model },
      };
    },
    finaliseCitations: (answer, llmCitations, provided) => finaliseCitations(answer, llmCitations, provided),
    docsNotFound: (language) => serverMessage("docs.not_found", language),
  };
}
