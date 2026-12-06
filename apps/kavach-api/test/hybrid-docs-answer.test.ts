// AM-RBP17 (RB-P17-STABILITY) — DOCS_ANSWER prompt assembly and the one citation re-ask (LLD FR-005 §4.3 amendment).
// Unit level: a recording fake gateway (no DB, no network); the prompt files are read from apps/kavach-api/prompts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createMaskContext, LlmUnavailableError, type LlmProvider, type LlmTextPart, type NlRetrievedChunk } from "@puda/api-core";
import type { Pool } from "pg";
import { buildHybridHooks, docsAnswerParts, docsNeedsReask, REASK_TEXT, taskPart } from "../src/query/hybrid";
import { PROMPTS_DIR } from "../src/query/kavach-nl-deps";

const chunk = (i: number): NlRetrievedChunk => ({
  chunkId: `00000000-0000-4000-8000-00000000000${i}`, documentId: `10000000-0000-4000-8000-00000000000${i}`,
  title: `Doc ${i}`, page: i, content: `Rule ${i} text.`, score: 0.1,
});
const THREE = [1, 2, 3].map(chunk);
const FACTS = { sql: "SELECT count(*) AS firs FROM cctns.t_fir_registration f", total: 1, rowsForLlm: [{ firs: 12 }] };

type Reply = { answer: string; citations: unknown[] } | Error;
function fakeGateway(replies: Reply[]) {
  const calls: Array<{ useCase: string; parts: LlmTextPart[] }> = [];
  const llm = {
    llmRoute: async (req: { useCase: string; parts: LlmTextPart[] }) => {
      calls.push({ useCase: req.useCase, parts: req.parts });
      const r = replies.shift();
      if (!r) throw new Error("no scripted reply");
      if (r instanceof Error) throw r;
      return { data: r, promptVersion: "DOCS_ANSWER@2", provider: "stub", model: "stub", latencyMs: 1, inputSha256: "0".repeat(64) };
    },
  } as unknown as LlmProvider;
  return { llm, calls };
}
const hooksWith = (llm: LlmProvider) => buildHybridHooks({ kavachPool: {} as Pool, llm, dictionary: async () => null });
const ask = (llm: LlmProvider, chunks = THREE, sqlFacts: typeof FACTS | undefined = FACTS) =>
  hooksWith(llm).answerFromDocs({ maskedQuestion: "How many FIRs name [PERSON_1], and what does the law say?", chunks, sqlFacts, language: "en", ctx: createMaskContext("t"), queryId: "q-1" });

// use-case name, not an error code (kept out of error-constructor literals for check-error-codes.mjs)
const DOCS_USE_CASE = "DOCS_ANSWER";

describe("AM-RBP17 DOCS_ANSWER prompt assembly", () => {
  it("parts: QUESTION, EXCERPT [1..K] (document mode), DATABASE FACTS, closing TASK naming the supplied excerpt numbers", () => {
    const parts = docsAnswerParts({ maskedQuestion: "Q?", chunks: THREE, sqlFacts: FACTS });
    expect(parts.map((p) => p.source)).toEqual(["user", "document", "document", "document", "data", "template"]);
    expect(parts[0].text).toBe("QUESTION: Q?");
    parts.slice(1, 4).forEach((p, k) => expect(p.text.startsWith(`EXCERPT [${k + 1}] chunkId=${THREE[k].chunkId} | Doc ${k + 1} | page ${k + 1}\nRule ${k + 1} text.`)).toBe(true));
    // excerpts come before the database facts
    expect(parts.findIndex((p) => p.text.startsWith("DATABASE FACTS:"))).toBeGreaterThan(parts.findIndex((p) => p.text.startsWith("EXCERPT [3]")));
    expect(parts[5].text).toBe(taskPart(3, true));
    expect(parts[5].text).toContain("EXCERPTS [1] to [3]");
    expect(parts[5].text).toContain("database figure");
  });

  it("DOCS route (no facts): no DATABASE FACTS part; the TASK line has no database clause; one excerpt → [1]", () => {
    const parts = docsAnswerParts({ maskedQuestion: "Q?", chunks: [THREE[0]] });
    expect(parts.map((p) => p.source)).toEqual(["user", "document", "template"]);
    expect(parts[2].text).toBe(taskPart(1, false));
    expect(parts[2].text).toContain("EXCERPTS [1],");
    expect(parts[2].text).not.toContain("DATABASE");
  });

  it("excerpt text reaches the parts whole (no truncation in assembly)", () => {
    const long = { ...chunk(1), content: "x".repeat(1000) };
    expect(docsAnswerParts({ maskedQuestion: "Q?", chunks: [long] })[1].text.endsWith("x".repeat(1000))).toBe(true);
  });

  it("DOCS_ANSWER.v2 prompt: excerpt-first citation rule, two-part rule for DATABASE FACTS, masked placeholders, single-bracket markers, a format example", () => {
    const v2 = readFileSync(path.join(PROMPTS_DIR, "DOCS_ANSWER.v2.txt"), "utf8");
    expect(v2.startsWith("Answer a police officer's question using only")).toBe(true); // test gateways key on this line
    expect(v2).toContain("{{language_name}}");
    expect(v2).toMatch(/Write each number in its own brackets/);
    expect(v2).toMatch(/never say the database lacks the document part/);
    expect(v2).toMatch(/\[PERSON_1\].*masked value/);
    expect(v2).toMatch(/A masked value is never a reason to skip an excerpt or a citation/);
    expect(v2).toMatch(/^Example .*\{"answer": .*\[2\]\[3\]/m);
    // v1 stays on disk unchanged (sync-prompts refuses an edited version)
    expect(readFileSync(path.join(PROMPTS_DIR, "DOCS_ANSWER.v1.txt"), "utf8")).toContain("Put a marker [n] after each sentence");
  });
});

describe("AM-RBP17 citation re-ask (at most one; only when excerpts were supplied and nothing is cited)", () => {
  it("docsNeedsReask: no chunks → false; a valid marker (single or grouped) → false; no marker / only out-of-range → true", () => {
    expect(docsNeedsReask("No marker.", [], [])).toBe(false);
    expect(docsNeedsReask("A [2].", [], THREE)).toBe(false);
    expect(docsNeedsReask("A [1, 2].", [], THREE)).toBe(false);
    expect(docsNeedsReask("A [1-2].", [], THREE)).toBe(false);
    expect(docsNeedsReask("The database does not contain the rule.", [], THREE)).toBe(true);
    expect(docsNeedsReask("A [7].", [{ n: 7, chunkId: "x" }], THREE)).toBe(true);
    expect(docsNeedsReask("Listed but no marker.", [{ n: 1, chunkId: THREE[0].chunkId }], THREE)).toBe(true);
  });

  it("a cited first reply → exactly one call, reasked false", async () => {
    const g = fakeGateway([{ answer: "12 FIRs. Rule [1].", citations: [{ n: 1, chunkId: THREE[0].chunkId }] }]);
    const r = await ask(g.llm);
    expect(g.calls).toHaveLength(1);
    expect(r).toMatchObject({ answer: "12 FIRs. Rule [1].", reasked: false });
  });

  it("an uncited first reply → one re-ask with the original parts + PREVIOUS ANSWER + REASK_TEXT; the re-ask reply is used", async () => {
    const g = fakeGateway([
      { answer: "12 FIRs. The database does not contain the rule.", citations: [] },
      { answer: "12 FIRs. Rule one applies [1].", citations: [{ n: 1, chunkId: THREE[0].chunkId }] },
    ]);
    const r = await ask(g.llm);
    expect(g.calls).toHaveLength(2);
    expect(g.calls.every((c) => c.useCase === "DOCS_ANSWER")).toBe(true);
    const [first, second] = g.calls;
    expect(second.parts.slice(0, first.parts.length)).toEqual(first.parts);
    expect(second.parts.slice(first.parts.length)).toEqual([
      { type: "text", source: "data", text: "PREVIOUS ANSWER: 12 FIRs. The database does not contain the rule." },
      { type: "text", source: "template", text: REASK_TEXT },
    ]);
    expect(r).toMatchObject({ answer: "12 FIRs. Rule one applies [1].", reasked: true, call: { promptVersion: "DOCS_ANSWER@2" } });
  });

  it("still uncited after the re-ask → no third call; the second reply is returned (the pipeline then applies D-5.6)", async () => {
    const g = fakeGateway([{ answer: "none", citations: [] }, { answer: "still none", citations: [] }, { answer: "x [1]", citations: [] }]);
    const r = await ask(g.llm);
    expect(g.calls).toHaveLength(2);
    expect(r).toMatchObject({ answer: "still none", reasked: true });
  });

  it("no excerpts supplied → never re-asked", async () => {
    const g = fakeGateway([{ answer: "nothing", citations: [] }, { answer: "x", citations: [] }]);
    await ask(g.llm, []);
    expect(g.calls).toHaveLength(1);
  });

  it("a failing re-ask (LLM unavailable) keeps the first reply instead of failing the question", async () => {
    const g = fakeGateway([{ answer: "uncited", citations: [] }, new LlmUnavailableError(DOCS_USE_CASE, `${DOCS_USE_CASE}@2`, "stub", "stub", "TIMEOUT")]);
    const r = await ask(g.llm);
    expect(g.calls).toHaveLength(2);
    expect(r).toMatchObject({ answer: "uncited", reasked: true });
  });

  it("a failing FIRST call still throws (the pipeline maps it to 503 LLM_UNAVAILABLE as before)", async () => {
    const g = fakeGateway([new LlmUnavailableError(DOCS_USE_CASE, `${DOCS_USE_CASE}@2`, "stub", "stub", "TIMEOUT")]);
    await expect(ask(g.llm)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(g.calls).toHaveLength(1);
  });
});
