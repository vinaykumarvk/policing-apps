// One phrase of speech to text. Written text is masked before an AI sees it; sound cannot be. So this is used for the demo's
// made-up callers only (see index.ts), until the department has decided where real calls may be heard.
import type { Pool } from "pg";
import { logWarn } from "@puda/api-core";
import { asWav } from "./phrases";

/** Its message says nothing about the call, so it may be logged. */
export class SpeechFault extends Error {}
/** Throws when there is no answer; "" when no words were heard. */
export type Transcribe = (sound: Buffer, language: "te-IN" | "hi-IN" | null) => Promise<string>;

const LIMIT_MS = 8000;
const API = "https://generativelanguage.googleapis.com/v1beta/models";
export const SPEECH_MODEL = "gemini-3.5-transcribe";

export function createTranscriber(o: { key: string; model?: string; pool?: Pool; fetchFn?: typeof fetch }): Transcribe {
  const model = o.model || SPEECH_MODEL;
  return async (sound, language) => {
    const started = Date.now();
    const res = await (o.fetchFn ?? fetch)(`${API}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": o.key },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ inlineData: { mimeType: "audio/wav", data: asWav(sound).toString("base64") } }] }],
        ...(language ? { generationConfig: { audioTranscriptionConfig: { languageCodes: [language] } } } : {}),
      }),
      signal: AbortSignal.timeout(LIMIT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new SpeechFault(`speech service: ${res.status}`);
    }
    const r = (await res.json()) as { candidates?: { finishReason?: string; content?: { parts?: { text?: unknown }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } };
    const c = r.candidates?.[0];
    // only an answer that came to its own end: "no words" and "refused" must not look the same
    if (!c || (c.finishReason && c.finishReason !== "STOP")) throw new SpeechFault("speech service: no answer");
    // how long and how much, never what was said
    void o.pool?.query(
      "INSERT INTO raise112.model_prediction_log (provider, model_name, prompt_tokens, output_tokens, use_case, latency_ms, fallback_used) VALUES ('gemini', $1, $2, $3, 'SPEECH', $4, false)",
      [model, r.usageMetadata?.promptTokenCount ?? null, r.usageMetadata?.candidatesTokenCount ?? null, Date.now() - started],
    ).catch((e) => logWarn("speech: use was not recorded", { error: (e as { code?: string }).code }));
    return (c.content?.parts ?? []).map((p) => (typeof p.text === "string" ? p.text : "")).join("").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, 1000);
  };
}
