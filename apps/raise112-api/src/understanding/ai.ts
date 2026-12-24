// The AI reading of a call, after the word rules. Only masked text leaves (the shared gateway masks every call), and the
// AI answers with sentence numbers, so the quote shown is always the caller's own sentence and never the AI's wording.
import type { Pool, PoolClient } from "pg";
import { createLlmProvider, isLlmCallAbortedError, isLlmUnavailableError, logWarn, type LlmProvider } from "@puda/api-core";
import { latinHindi } from "./hindi-latin";
import { NUMBERS, TELUGU_CALL_WORDS } from "./lexicon";
import { says } from "./rules";
import { hideLongNumbers, saysCount, saysDigits } from "./spoken-digits";
import { inTransaction } from "../db";
import { rescore } from "../risk/store";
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

const COUNTS = Object.entries(NUMBERS);
/** Numbers are checked against the caller's sentence: a plate or a head count the AI made up is dropped. */
function supported(name: FactName, value: string, quote: string): string | null {
  if (name === "offender_count") {
    const n = Number.parseInt(value, 10);
    return Number.isInteger(n) && (saysCount(quote, n) || COUNTS.some(([k, list]) => Number(k) === n && says(quote, list))) ? value : null;
  }
  if (name !== "vehicle_number") return value;
  const digits = value.replace(/\D/g, "");
  if (!digits || !(value.match(/\d+/g) ?? []).every((d) => saysDigits(quote, d))) return null;
  const letters = value.replace(/[^a-z]/g, "");
  // letters that were not said that way are left out rather than believed
  return [...letters].every((l) => quote.toLowerCase().includes(l)) ? value : (value.match(/\d+/g) ?? []).join(" ");
}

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
    const value = String(f.value ?? "").replace(/[\u0000-\u001f\u007f\ud800-\udfff]/g, " ").trim().toLowerCase().slice(0, 100);
    // a hidden word is not a value
    if (!quote || !value || /\[[A-Z]+_\d+\]|#/i.test(value) || (isYesFact(f.name as string) ? value !== "yes" : ["unknown", "not known", "none", "null"].includes(value))) continue;
    const checked = supported(f.name as FactName, value, quote);
    if (checked && !facts.has(f.name as FactName)) facts.set(f.name as FactName, { name: f.name as FactName, value: checked, quote });
  }
  // the law's own line between the two: five or more robbers
  if (first?.category === "robbery" && Number.parseInt(facts.get("offender_count")?.value ?? "", 10) >= 5) {
    [first, second] = [{ ...first, category: "dacoity" }, { category: "robbery", confidence: 100 - first.confidence }];
  }
  return { first, second: second && second.category !== first?.category ? second : null, facts: [...facts.values()] };
}

/** The same sentences with long numbers hidden and ordinary Hindi spelled out. The shared masker runs after this. */
export const forAi = (text: string): string[] => sentences(hideLongNumbers(text)).map(latinHindi);

export async function askAi(llm: LlmProvider, incidentId: string, text: string, limitMs = AI_LIMIT_MS): Promise<{ said: Understanding; madeWith: string }> {
  const said = sentences(text);
  const r = await llm.llmRoute<AiReply>({
    useCase: "CLASSIFICATION",
    // "document": Telugu words are hidden only when something marks them as a name; plain "user" hides ordinary words too
    parts: [{ type: "text", source: "document", text: forAi(text).map((s, i) => `${i + 1}) ${s}`).join("\n") }],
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

const MAX_ATTEMPTS = 3;
/** The database was away, as against refusing the data: worth another try. */
const databaseAway = (e: unknown) => /^(08|53|57|40)|^E[A-Z]+$/.test((e as { code?: string }).code ?? "") || /connection/i.test((e as Error).message ?? "");

/** Takes waiting incidents, newest first. A row left RUNNING by a stopped server is taken again after a minute, three times at most. */
export async function understandPending(pool: Pool, llm: LlmProvider, batch = 4): Promise<number> {
  await pool.query("UPDATE raise112.incident SET ai_state = 'FAILED' WHERE ai_state = 'RUNNING' AND ai_attempts >= $1 AND ai_started_at < clock_timestamp() - interval '1 minute'", [MAX_ATTEMPTS]);
  const r = await pool.query(
    `UPDATE raise112.incident SET ai_state = 'RUNNING', ai_started_at = clock_timestamp(), ai_attempts = ai_attempts + 1
      WHERE incident_id IN (SELECT incident_id FROM raise112.incident
                             WHERE ai_state = 'PENDING' OR (ai_state = 'RUNNING' AND ai_started_at < clock_timestamp() - interval '1 minute')
                             ORDER BY received_at DESC LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING incident_id, source_version, data->>'transcript' AS text`,
    [batch],
  );
  // Written only while the call is still at the version the AI read: a late answer never overwrites a newer call.
  const finish = (x: { incident_id: string; source_version: string }, state: "DONE" | "FAILED", save?: (c: PoolClient) => Promise<void>) =>
    inTransaction(pool, async (c) => {
      const now = await c.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 AND source_version = $2 AND ai_state = 'RUNNING' FOR UPDATE", [x.incident_id, x.source_version]);
      if (now.rowCount === 0) return;
      if (save) {
        await save(c);
        await rescore(c, x.incident_id, "AI");
      }
      await c.query("UPDATE raise112.incident SET ai_state = $2, changed_at = clock_timestamp() WHERE incident_id = $1", [x.incident_id, state]);
    });
  await Promise.all(
    r.rows.map(async (x) => {
      try {
        const { said, madeWith } = await askAi(llm, x.incident_id, x.text ?? "");
        await finish(x, "DONE", (c) => saveUnderstanding(c, x.incident_id, Number(x.source_version), "AI", said, madeWith));
      } catch (e) {
        if (databaseAway(e) && !isLlmUnavailableError(e) && !isLlmCallAbortedError(e)) throw e;
        if (!isLlmUnavailableError(e) && !isLlmCallAbortedError(e)) logWarn("call understanding failed", { incident_id: x.incident_id, error: (e as { code?: string }).code ?? (e as Error).name });
        await finish(x, "FAILED");
      }
    }),
  );
  return r.rows.length;
}
