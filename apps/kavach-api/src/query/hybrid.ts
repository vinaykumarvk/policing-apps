// Hybrid hook bundle (LLD FR-005 §3, §5): buildHybridHooks(deps) → { decide, retrieve, answerFromDocs, … } plugged into
// the ONE api-core pipeline (runNlQuery) through NlQueryRouteDeps.hybrid. Every model call goes through the shared
// gateway (llmRoute / embed: masking, prompt versions, prediction log); document excerpts are "data" parts — masked
// like any data and never treated as instructions; citations are resolved against the chunks the server provided.
// AM-RBP17: DOCS_ANSWER parts are QUESTION, the excerpts, the DATABASE FACTS (BOTH), then a closing TASK line naming
// the excerpt numbers supplied; a reply that cites no supplied excerpt is re-asked ONCE (docsNeedsReask).
import type { Pool } from "pg";
import { isLlmUnavailableError, type LlmProvider, type LlmTextPart, type NlHybridHooks, type NlRetrievedChunk } from "@puda/api-core";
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

export interface DocsAnswerInput {
  maskedQuestion: string; chunks: NlRetrievedChunk[]; sqlFacts?: { sql: string; total: number; rowsForLlm: object[] };
}

/** Closing TASK line (AM-RBP17): the excerpt numbers supplied and what each source answers. */
export function taskPart(k: number, withFacts: boolean): string {
  const nums = k === 1 ? "[1]" : `[1] to [${k}]`;
  return withFacts
    ? `TASK: State the database figure from the DATABASE FACTS. Answer the rest of the QUESTION from EXCERPTS ${nums}, ending each sentence that uses an excerpt with its marker.`
    : `TASK: Answer the QUESTION from EXCERPTS ${nums}, ending each sentence that uses an excerpt with its marker.`;
}

/** DOCS_ANSWER user parts in order (LLD FR-005 §4.3 + AM-RBP17): QUESTION, EXCERPT [1..K], DATABASE FACTS (BOTH), TASK. */
export function docsAnswerParts(i: DocsAnswerInput): LlmTextPart[] {
  const parts: LlmTextPart[] = [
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
  parts.push({ type: "text", source: "template", text: taskPart(i.chunks.length, !!i.sqlFacts) });
  return parts;
}

/** Fixed re-ask instruction (template part) appended, with the previous answer, to the original parts. */
export const REASK_TEXT =
  "Your previous answer (PREVIOUS ANSWER above) cites no excerpt. Rewrite it: keep the database figure if there is one, and answer the rest of the QUESTION from the excerpts, ending each sentence that uses an excerpt with its [n] marker and listing those excerpts in citations. If no excerpt is relevant at all, return the previous answer unchanged with an empty citations list.";

/**
 * AM-RBP17 re-ask rule: true ⇔ excerpts were supplied AND the reply, after citation clean-up (grouped markers split,
 * only numbers 1..K), cites none of them. The caller re-asks at most once.
 */
export function docsNeedsReask(answer: string, citations: Array<{ n: number; chunkId: string }>, chunks: NlRetrievedChunk[]): boolean {
  if (chunks.length === 0) return false;
  return finaliseCitations(answer, citations, chunks).citations.length === 0;
}

export interface HybridDeps { kavachPool: Pool; llm: LlmProvider; dictionary: () => Promise<DataDictionary | null> }

type DocsReply = { answer: string; citations: Array<{ n: number; chunkId: string }> };

export function buildHybridHooks(d: HybridDeps): NlHybridHooks {
  return {
    decide: (i) => decideRoute(d, { maskedQuestion: i.maskedQuestion, requested: i.requested, ctx: i.ctx, ...(i.onLlmStage ? { onLlmStage: i.onLlmStage } : {}) }),
    retrieve: (maskedQuestion, ctx) => retrieve(d, maskedQuestion, ctx),
    async answerFromDocs(i) {
      const parts = docsAnswerParts(i);
      const call = (p: LlmTextPart[]) => d.llm.llmRoute<DocsReply>({
        useCase: "DOCS_ANSWER",
        vars: { language_name: i.language === "te" ? "Telugu" : "English" },
        parts: p,
        schema: DOCS_ANSWER_SCHEMA as unknown as { required: string[]; types: Record<string, "string" | "array"> },
        maskContext: i.ctx,
        temperature: 0.2,
        maxTokens: 1024,
        timeoutMs: 10000,
        entityType: "kavach.query_log",
        entityId: i.queryId,
        // AM-NFR1-PAR: a concurrent DOCS_ANSWER is cancelled when RATIONALE fails (first call and re-ask alike)
        ...(i.signal ? { signal: i.signal } : {}),
      });
      const norm = (r: { data: DocsReply }) => ({
        answer: String(r.data.answer ?? ""),
        citations: Array.isArray(r.data.citations) ? r.data.citations : [],
      });
      let r = await call(parts);
      // AM-NFR1-HEDGE: a hedge on the first call or the re-ask is recorded on the DOCS_ANSWER step detail
      let hedge = r.hedge;
      let out = norm(r);
      let reasked = false;
      if (docsNeedsReask(out.answer, out.citations, i.chunks)) {
        reasked = true;
        try {
          r = await call([
            ...parts,
            { type: "text", source: "data", text: `PREVIOUS ANSWER: ${out.answer}` },
            { type: "text", source: "template", text: REASK_TEXT },
          ]);
          out = norm(r);
          hedge = r.hedge ?? hedge;
        } catch (err) {
          // a failed re-ask keeps the first (uncited) reply: the pipeline then answers as without the re-ask
          if (!isLlmUnavailableError(err)) throw err;
        }
      }
      return { ...out, reasked, call: { promptVersion: r.promptVersion, provider: r.provider, model: r.model, ...(hedge ? { hedge } : {}) } };
    },
    finaliseCitations: (answer, llmCitations, provided) => finaliseCitations(answer, llmCitations, provided),
    docsNotFound: (language) => serverMessage("docs.not_found", language),
  };
}
