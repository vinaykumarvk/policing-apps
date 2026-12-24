// The AI reading of a call, after the word rules. Only masked text leaves (the shared gateway masks every call), and the
// AI answers with sentence numbers, so the quote shown is always the caller's own sentence and never the AI's wording.
import type { Pool } from "pg";
import { createLlmProvider, isLlmCallAbortedError, isLlmUnavailableError, type LlmProvider } from "@puda/api-core";
import { latinHindi } from "./hindi-latin";
import { TELUGU_CALL_WORDS } from "./lexicon";
import { saveUnderstanding } from "./store";
import { CATEGORIES, FACTS, isYesFact, SAFETY_FACTS, sentences, type Category, type FactName, type StatedFact, type Suggestion, type Understanding } from "./vocabulary";

/** The whole AI step, retries included. The word rules have already answered, so this may take longer than 3 seconds. */
export const AI_LIMIT_MS = 12_000;
const TABLES = /\b(llm_provider_config|llm_system_prompt|model_prediction_log)\b/g;

/** The shared gateway names its tables without a schema; ours are in raise112. */
export function createRaiseLlm(pool: Pool, fetchFn?: typeof fetch): LlmProvider {
  return createLlmProvider({ ...(fetchFn ? { fetchFn } : {}), queryFn: (text: string, params?: unknown[]) => pool.query(text.replace(TABLES, "raise112.$1"), params as unknown[]) });
}

export interface AiReply {
  first: unknown;
  second?: unknown;
  /** every safety fact by name: the number of the sentence that states it, or 0 */
  safety: Record<string, unknown>;
  facts: unknown[];
}

const suggestion = (x: unknown): Suggestion | null => {
  const s = x as { category?: unknown; confidence?: unknown } | null;
  if (!s || !(CATEGORIES as readonly unknown[]).includes(s.category) || typeof s.confidence !== "number" || !Number.isFinite(s.confidence)) return null;
  return { category: s.category as Category, confidence: Math.round(Math.min(100, Math.max(0, s.confidence))) };
};

/** Keeps only what fits the vocabulary and points at a real sentence; the rest is dropped, never repaired. */
export function readReply(reply: AiReply, said: string[]): Understanding {
  let first = suggestion(reply.first);
  let second = suggestion(reply.second);
  if (!first) [first, second] = [second, null];
  const facts = new Map<FactName, StatedFact>();
  for (const name of SAFETY_FACTS) {
    const quote = Number.isInteger(reply.safety[name]) ? said[(reply.safety[name] as number) - 1] : undefined;
    if (quote) facts.set(name, { name, value: "yes", quote });
  }
  if (facts.has("weapon_used") && !facts.has("weapon_seen")) facts.set("weapon_seen", { ...facts.get("weapon_used")!, name: "weapon_seen" });
  for (const x of reply.facts) {
    const f = x as { name?: unknown; value?: unknown; sentence?: unknown } | null;
    if (!f || !(FACTS as readonly unknown[]).includes(f.name) || (SAFETY_FACTS as readonly unknown[]).includes(f.name)) continue;
    const quote = Number.isInteger(f.sentence) ? said[(f.sentence as number) - 1] : undefined;
    const value = String(f.value ?? "").trim().toLowerCase().slice(0, 100);
    // a hidden word is not a value
    if (!quote || !value || /\[[A-Z]+_\d+\]/i.test(value) || (isYesFact(f.name as string) ? value !== "yes" : ["unknown", "not known", "none", "null"].includes(value))) continue;
    if (!facts.has(f.name as FactName)) facts.set(f.name as FactName, { name: f.name as FactName, value, quote });
  }
  // the law's own line between the two: five or more robbers
  if (first?.category === "robbery" && Number.parseInt(facts.get("offender_count")?.value ?? "", 10) >= 5) {
    [first, second] = [{ ...first, category: "dacoity" }, { category: "robbery", confidence: 100 - first.confidence }];
  }
  return { first, second: second && second.category !== first?.category ? second : null, facts: [...facts.values()] };
}

export async function askAi(llm: LlmProvider, incidentId: string, text: string, limitMs = AI_LIMIT_MS): Promise<{ said: Understanding; madeWith: string }> {
  const said = sentences(text);
  const r = await llm.llmRoute<AiReply>({
    useCase: "CLASSIFICATION",
    // "document": Telugu words are hidden only when something marks them as a name; plain "user" hides ordinary words too
    parts: [{ type: "text", source: "document", text: said.map((s, i) => `${i + 1}) ${latinHindi(s)}`).join("\n") }],
    schema: { required: ["first", "safety", "facts"], types: { first: "object", safety: "object", facts: "array" } },
    maskContext: { requestId: incidentId, map: new Map(), allowTerms: TELUGU_CALL_WORDS },
    temperature: 0,
    maxTokens: 1024,
    timeoutMs: limitMs,
    entityType: "incident",
    entityId: incidentId,
    signal: AbortSignal.timeout(limitMs),
  });
  return { said: readReply(r.data, said), madeWith: `${r.model} ${r.promptVersion}` };
}

/** Takes waiting incidents, newest first. A row left RUNNING by a stopped server is taken again after a minute. */
export async function understandPending(pool: Pool, llm: LlmProvider, batch = 4): Promise<number> {
  const r = await pool.query(
    `UPDATE raise112.incident SET ai_state = 'RUNNING', ai_started_at = clock_timestamp()
      WHERE incident_id IN (SELECT incident_id FROM raise112.incident
                             WHERE ai_state = 'PENDING' OR (ai_state = 'RUNNING' AND ai_started_at < clock_timestamp() - interval '1 minute')
                             ORDER BY received_at DESC LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING incident_id, source_version, data->>'transcript' AS text`,
    [batch],
  );
  await Promise.all(
    r.rows.map(async (x) => {
      let state = "DONE";
      try {
        const { said, madeWith } = await askAi(llm, x.incident_id, x.text ?? "");
        await saveUnderstanding(pool, x.incident_id, Number(x.source_version), "AI", said, madeWith);
      } catch (e) {
        if (!isLlmUnavailableError(e) && !isLlmCallAbortedError(e)) throw e;
        state = "FAILED";
      }
      // a newer version of the call has set PENDING again: leave that
      await pool.query("UPDATE raise112.incident SET ai_state = $2 WHERE incident_id = $1 AND source_version = $3 AND ai_state = 'RUNNING'", [x.incident_id, state, x.source_version]);
    }),
  );
  return r.rows.length;
}
