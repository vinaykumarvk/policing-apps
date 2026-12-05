/**
 * TS-GW-UNIT-01 — embed (LLD FR-005 §4.1; TC-005-21, TC-005-22) and vision (LLD FR-006 §4.3; TC-006-23, TC-006-24,
 * TC-006-25). Recorded-shape provider replies from a fetch stub; no live API call.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { LlmUnavailableError } from "../llm/errors";
import { createMaskContext } from "../llm/pii-masker";
import { JSON_INSTRUCTION } from "../llm/route-call";
import { normaliseVision, type VisionRequest } from "../llm/vision";
import { makeStub, openAiReply, claudeReply, geminiReply, clearProviderEnv, TEST_KEY } from "./llm-test-stubs";

beforeEach(() => clearProviderEnv());
afterEach(() => vi.unstubAllEnvs());

const vec = (n: number) => Array.from({ length: n }, (_, i) => (i % 7) / 10);

describe("TC-005-21 embed contract", () => {
  it("OpenAI: POST {base}/embeddings {model, input: maskedTexts} → data[i].embedding", async () => {
    const s = makeStub({ provider: "openai", replies: [{ body: { data: [{ embedding: vec(1536) }, { embedding: vec(1536) }] } }] });
    const r = await s.llm.embed({ texts: ["SOP for theft cases", "contact 9000012345 for help"], useCase: "EMBEDDING" });
    expect(r.vectors).toHaveLength(2);
    expect(r.dimensions).toBe(1536);
    expect(r.model).toBe("text-embedding-3-small");
    expect(r.promptVersion).toBe("EMBEDDING@0");
    expect(s.fetchCalls[0].url).toBe(`${s.baseUrl}/embeddings`);
    expect(s.fetchCalls[0].body).toEqual({ model: "text-embedding-3-small", input: ["SOP for theft cases", "contact [PHONE_1] for help"] });
    await new Promise((res) => setTimeout(res, 0));
    const p = s.predictionInserts[0].params;
    expect([p[4], p[10]]).toEqual(["EMBEDDING", "EMBEDDING@0"]);
    expect(p[11]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(String(p[7]))).toEqual({ count: 2, dimensions: 1536 });
    expect(JSON.stringify(p)).not.toContain("9000012345");
  });

  it("Gemini: batchEmbedContents with outputDimensionality 1536 → embeddings[i].values", async () => {
    const s = makeStub({ provider: "gemini", replies: [{ body: { embeddings: [{ values: vec(1536) }] } }] });
    const r = await s.llm.embed({ texts: ["one chunk"], useCase: "EMBEDDING" });
    expect(r.model).toBe("gemini-embedding-001");
    expect(s.fetchCalls[0].url).toBe(`${s.baseUrl}/models/gemini-embedding-001:batchEmbedContents`);
    expect(s.fetchCalls[0].headers["x-goog-api-key"]).toBe(TEST_KEY);
    expect(s.fetchCalls[0].body).toEqual({
      requests: [{ model: "models/gemini-embedding-001", content: { parts: [{ text: "one chunk" }] }, outputDimensionality: 1536 }],
    });
  });

  it("65 texts → throws (caller must batch ≤ 64), no provider call", async () => {
    const s = makeStub({ provider: "openai", replies: [] });
    await expect(s.llm.embed({ texts: Array.from({ length: 65 }, (_, i) => `t${i}`), useCase: "EMBEDDING" })).rejects.toThrow(/EMBED_BATCH_SIZE/);
    await expect(s.llm.embed({ texts: [], useCase: "EMBEDDING" })).rejects.toThrow(/EMBED_BATCH_SIZE/);
    expect(s.fetchCalls).toHaveLength(0);
  });

  it("vector length 768 → LlmUnavailableError BAD_SHAPE", async () => {
    const s = makeStub({ provider: "openai", replies: [{ body: { data: [{ embedding: vec(768) }] } }] });
    const err = await s.llm.embed({ texts: ["x"], useCase: "EMBEDDING" }).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.cause).toBe("BAD_SHAPE");
    expect(err.useCase).toBe("EMBEDDING");
  });

  it("LLM_EMBEDDING_MODEL overrides the model", async () => {
    const s = makeStub({ provider: "openai", env: { LLM_EMBEDDING_MODEL: "text-embedding-3-large" }, replies: [{ body: { data: [{ embedding: vec(1536) }] } }] });
    const r = await s.llm.embed({ texts: ["x"], useCase: "EMBEDDING" });
    expect(r.model).toBe("text-embedding-3-large");
  });
});

describe("TC-005-22 embedding provider selection (D-5.9)", () => {
  it("default provider claude + OPEN_AI_API_KEY → OpenAI used", async () => {
    const s = makeStub({ provider: "claude", env: { OPEN_AI_API_KEY: "test-openai-key-not-real" }, replies: [{ body: { data: [{ embedding: vec(1536) }] } }] });
    await s.llm.embed({ texts: ["x"], useCase: "EMBEDDING" });
    expect(s.fetchCalls[0].url).toBe("https://api.openai.com/v1/embeddings"); // intercepted by the stub fetch
  });

  it("only claude → NO_PROVIDER", async () => {
    const s = makeStub({ provider: "claude", replies: [] });
    const err = await s.llm.embed({ texts: ["x"], useCase: "EMBEDDING" }).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.cause).toBe("NO_PROVIDER");
    expect(s.fetchCalls).toHaveLength(0);
  });
});

// 1×1 transparent PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const PNG_B64 = PNG.toString("base64");
const PNG_SHA = createHash("sha256").update(PNG).digest("hex");
const VISION_PROMPTS = { VISION_ANALYSIS: { text: "Describe the image in {{language_name}}.", version: 1 } };
const VISION_JSON = JSON.stringify({ description: "A motorcycle on a road.", answer: "Yes, one.", objects: [{ category: "VEHICLE", label: "motorcycle", confidence: 0.9, box: [0.1, 0.2, 0.3, 0.4] }], text: [], plates: ["AP 00 AB 1234"] });
const SYSTEM = `Describe the image in English.\n\n${JSON_INSTRUCTION}`;

function visionReq(over: Partial<VisionRequest> = {}): VisionRequest {
  return {
    image: { bytes: PNG, mimeType: "image/png", sha256: PNG_SHA },
    question: "Is accused Canary Venkatesh on the bike? call 9000012345",
    language: "en", useCase: "VISION_ANALYSIS", imagePolicy: "testing", maskContext: createMaskContext("img-1"), ...over,
  };
}
const MASKED_TEXT = "QUESTION: Is accused [PERSON_1] on the bike? call [PHONE_1]";

describe("TC-006-23 vision adapter formats", () => {
  it("OpenAI: text part + image_url data URL", async () => {
    const s = makeStub({ provider: "openai", prompts: VISION_PROMPTS, replies: [openAiReply(VISION_JSON)] });
    const r = await s.llm.vision(visionReq());
    expect(s.fetchCalls[0].url).toBe(`${s.baseUrl}/chat/completions`);
    expect(s.fetchCalls[0].body).toEqual({
      model: "stub-model",
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: [{ type: "text", text: MASKED_TEXT }, { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_B64}` } }] },
      ],
      max_completion_tokens: 1500,
      temperature: 0,
    });
    expect(r).toMatchObject({ description: "A motorcycle on a road.", plates: ["AP 00 AB 1234"], provider: "openai", promptVersion: "VISION_ANALYSIS@1" });
  });

  it("Claude: base64 image source + text", async () => {
    const s = makeStub({ provider: "claude", prompts: VISION_PROMPTS, replies: [claudeReply(VISION_JSON)] });
    await s.llm.vision(visionReq());
    expect(s.fetchCalls[0].url).toBe(`${s.baseUrl}/messages`);
    expect(s.fetchCalls[0].body).toEqual({
      model: "stub-model", max_tokens: 1500, temperature: 0, system: SYSTEM,
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
        { type: "text", text: MASKED_TEXT },
      ] }],
    });
  });

  it("Gemini: inline_data + text", async () => {
    const s = makeStub({ provider: "gemini", prompts: VISION_PROMPTS, env: { LLM_VISION_MODEL: "gemini-vision-test" }, replies: [geminiReply(VISION_JSON)] });
    const r = await s.llm.vision(visionReq());
    expect(r.model).toBe("gemini-vision-test");
    expect(s.fetchCalls[0].url).toBe(`${s.baseUrl}/models/gemini-vision-test:generateContent`);
    expect(s.fetchCalls[0].headers["x-goog-api-key"]).toBe(TEST_KEY);
    expect(s.fetchCalls[0].body).toEqual({
      system_instruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: [{ inline_data: { mime_type: "image/png", data: PNG_B64 } }, { text: MASKED_TEXT }] }],
      generationConfig: { maxOutputTokens: 1500, temperature: 0 },
    });
  });

  it("Ollama → NO_PROVIDER, no call", async () => {
    const s = makeStub({ provider: "ollama", prompts: VISION_PROMPTS, replies: [] });
    const err = await s.llm.vision(visionReq()).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.cause).toBe("NO_PROVIDER");
    expect(s.fetchCalls).toHaveLength(0);
  });

  it("question masked; log hash covers image sha256, never image bytes or raw question", async () => {
    const s = makeStub({ provider: "openai", prompts: VISION_PROMPTS, replies: [openAiReply(VISION_JSON)] });
    await s.llm.vision(visionReq());
    expect(s.fetchCalls[0].raw).not.toContain("9000012345");
    expect(s.fetchCalls[0].raw).not.toContain("Canary Venkatesh");
    await new Promise((res) => setTimeout(res, 0));
    const p = s.predictionInserts[0].params;
    expect(p[10]).toBe("VISION_ANALYSIS@1");
    const expected = createHash("sha256").update(`Describe the image in English.\u0000${MASKED_TEXT}\u0000${PNG_SHA}`).digest("hex");
    expect(p[11]).toBe(expected);
    const logged = JSON.stringify(p);
    expect(logged).not.toContain(PNG_B64);
    expect(logged).not.toContain("9000012345");
  });

  it("missing fields twice → BAD_SHAPE after one repair", async () => {
    const bad = JSON.stringify({ description: "x" });
    const s = makeStub({ provider: "openai", prompts: VISION_PROMPTS, replies: [openAiReply(bad), openAiReply(bad)] });
    const err = await s.llm.vision(visionReq()).catch((e) => e);
    expect(err.cause).toBe("BAD_SHAPE");
    expect(s.fetchCalls).toHaveLength(2);
  });
});

describe("TC-006-24 result normalisation", () => {
  it("category, confidence, box, plates, text", () => {
    const r = normaliseVision({
      description: "d", objects: [{ category: "GUN", label: "gun", confidence: 1.4, box: [0, 0, 2, 1] }],
      text: [1, "STOP"], plates: [" ap 00  ab 1234 "],
    });
    expect(r).toEqual({ description: "d", answer: null, objects: [{ category: "OTHER", label: "gun" }], text: ["STOP"], plates: ["AP 00 AB 1234"] });
  });
});

describe("TC-006-25 policy guard in the gateway", () => {
  it("imagePolicy restricted → VISION_POLICY_BLOCKED, no adapter call, no DB read", async () => {
    const s = makeStub({ provider: "openai", prompts: VISION_PROMPTS, replies: [openAiReply(VISION_JSON)] });
    await expect(s.llm.vision(visionReq({ imagePolicy: "restricted" }))).rejects.toThrow("VISION_POLICY_BLOCKED");
    expect(s.fetchCalls).toHaveLength(0);
    expect(s.queries).toHaveLength(0);
  });
});
