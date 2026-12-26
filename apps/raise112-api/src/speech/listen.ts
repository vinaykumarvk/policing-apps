// Turns a spoken call into text while it is being spoken. Every phrase makes a new version of the call, so the word rules, the
// score and the AI work on it at once, as on any other call. All progress is in the incident: after a restart it goes on there.
import type { Pool } from "pg";
import { logWarn } from "@puda/api-core";
import { readLiveCalls, readLiveSound, type LiveCall, type SourceConfig, type SourceStatus } from "@puda/api-integrations";
import type { Speech } from "../access";
import { FEED_SOURCE, takeCall, type IntakeOptions } from "../intake/intake";
import { nextPhrase, PER_MS } from "./phrases";
import { SpeechFault, type Transcribe } from "./transcribe";

/** Stands in the text where a phrase could not be understood. */
export const GAP = "(…)";
/**
 * A phrase is asked for again and again for this long before it is given up: an outage of a few seconds costs no words. It is
 * longer than one answer may take, so a second server that is still waiting for the right words is not overtaken by a gap.
 */
const GIVE_UP_MS = 15_000;
const [FIRST_WAIT_MS, LAST_WAIT_MS] = [500, 4000];
/** Nothing heard in a sound this long, with a voice in it, is a phrase that was not understood; in a shorter one, a cough. */
const A_WORD_MS = 900;
const SILENT_S = 30;

/** Named once it is sure: with the wrong language the service translates instead of writing down what it hears. */
export function languageOf(text: string): "te-IN" | "hi-IN" | null {
  const te = text.match(/\p{Script=Telugu}/gu)?.length ?? 0;
  const hi = text.match(/\p{Script=Devanagari}/gu)?.length ?? 0;
  if (Math.max(te, hi) < 20 || Math.min(te, hi) * 4 > Math.max(te, hi)) return null;
  return te > hi ? "te-IN" : "hi-IN";
}

export interface ListenOptions extends Pick<IntakeOptions, "area" | "ai"> {
  feed: SourceConfig;
  transcribe: Transcribe;
  giveUpMs?: number;
}
/** Calls being worked on, those whose present phrase failed (since when, how often, not before when again), and those that are over. */
export interface Listening { now: Map<string, Promise<void>>; failed: Map<string, { since: number; tries: number; next: number }>; done: Set<string> }
export const newListening = (): Listening => ({ now: new Map(), failed: new Map(), done: new Set() });

interface Heard { version: number; text: string; speech: Speech | null }
async function heardSoFar(pool: Pool, ref: string): Promise<Heard> {
  const r = (await pool.query("SELECT source_version, data->>'transcript' AS text, data->'speech' AS speech FROM raise112.incident WHERE source = $1 AND source_ref = $2", [FEED_SOURCE, ref])).rows[0];
  return r ? { version: Number(r.source_version), text: r.text ?? "", speech: r.speech } : { version: 0, text: "", speech: null };
}

/** One step of one call: at most one phrase. A second server doing the same step saves the same version, which is ignored. */
async function step(pool: Pool, o: ListenOptions, call: LiveCall, l: Listening): Promise<void> {
  const h = await heardSoFar(pool, call.ref);
  const save = (text: string, speech: Speech) => takeCall(pool, { ...call, seq: 1, version: h.version + 1, channel: "voice", language: "und", text, speech }, o);
  // on the officers' lists as soon as it rings, before a word is understood
  if (!h.speech) return void (await save("", { state: "LISTENING", heardMs: 0, missed: 0 }));
  const { speech } = h;
  if (speech.state === "DONE") return void l.done.add(call.ref);
  const { status, sound, over } = await readLiveSound(o.feed, call.ref, speech.heardMs);
  if (status !== "ok") return;
  const p = nextPhrase(sound, over);
  if (!p) return over ? void (await save(h.text, { ...speech, state: "DONE" })) : undefined;
  const heardMs = speech.heardMs + p.toMs;
  let said: string;
  try {
    said = await o.transcribe(sound.subarray(p.fromMs * PER_MS, p.toMs * PER_MS), languageOf(h.text));
  } catch (e) {
    const f = l.failed.get(call.ref) ?? { since: Date.now(), tries: 0, next: 0 };
    f.tries++;
    f.next = Date.now() + Math.min(LAST_WAIT_MS, FIRST_WAIT_MS * 2 ** (f.tries - 1));
    // other faults by their kind only: a message can quote the answer, and so the call
    logWarn("a phrase could not be turned into text", { ref: call.ref, tries: f.tries, error: e instanceof SpeechFault ? e.message : (e as Error).name });
    l.failed.set(call.ref, f);
    if (Date.now() - f.since < (o.giveUpMs ?? GIVE_UP_MS)) return;
    said = GAP; // the rest of the call must not wait for it, and the officer is told
  }
  if (!said && p.toMs - p.fromMs >= A_WORD_MS) said = GAP;
  l.failed.delete(call.ref);
  const text = [h.text, said].filter(Boolean).join("\n");
  await save(text, { state: "LISTENING", heardMs, missed: speech.missed + (said === GAP ? 1 : 0) });
}

/** One look at all spoken calls. It waits for none of them, so a slow phrase of one call holds up no other. */
export async function listen(pool: Pool, o: ListenOptions, l: Listening): Promise<SourceStatus> {
  const { status, calls } = await readLiveCalls(o.feed);
  for (const call of calls) {
    if (l.now.has(call.ref) || l.done.has(call.ref) || Date.now() < (l.failed.get(call.ref)?.next ?? 0)) continue;
    const one = step(pool, o, call, l)
      .catch((e) => logWarn("a spoken call could not be saved", { ref: call.ref, error: (e as { code?: string }).code ?? (e as Error).name })) // no message: it may quote the call
      .finally(() => l.now.delete(call.ref));
    l.now.set(call.ref, one);
  }
  if (status === "ok") for (const ref of l.done) if (!calls.some((c) => c.ref === ref)) l.done.delete(ref);
  return status;
}

/**
 * Nothing new for a while: officers must not wait for words that may never come. If they do come, the call goes on. It runs
 * by itself, so that a call left open by a server that stopped, or that has lost its speech service, is not open for ever.
 */
export async function endSilent(pool: Pool): Promise<void> {
  await pool.query(
    `UPDATE raise112.incident SET data = jsonb_set(data, '{speech,state}', '"CUT"'), changed_at = clock_timestamp()
      WHERE source = $1 AND data->'speech'->>'state' = 'LISTENING' AND updated_at < clock_timestamp() - $2 * interval '1 second'`,
    [FEED_SOURCE, SILENT_S],
  );
}
