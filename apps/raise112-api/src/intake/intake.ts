// Reads the 112 feed. It only reads: a fault here can delay RAISE-112 but never 112 (NFR-1).
import type { Pool } from "pg";
import { isWithinScope } from "@policing-platform/authz";
import { logError, logInfo, logWarn } from "@puda/api-core";
import { readCallFeed, type CallItem, type SourceConfig, type SourceStatus } from "@puda/api-integrations";
import type { IncidentData, Speech } from "../access";
import { withClient } from "../db";
import { saveIncident } from "../incidents";
import { rescore } from "../risk/store";
import { addUpdate, saveUnderstanding } from "../understanding/store";
import { RULES_VERSION, understand } from "../understanding/rules";
import { CATEGORIES } from "../understanding/vocabulary";

export const FEED_SOURCE = "dial112";
const LOCK = 112_001;

export interface IntakeOptions {
  feed: SourceConfig;
  /** calls without a station, or with one outside this area, go here: the control room's own node */
  area: string;
  /** false: no AI is configured, so nothing waits for it */
  ai: boolean;
}

/** One call: saved, understood by the word rules and put on the timeline together, or not at all. */
export async function takeCall(pool: Pool, call: CallItem & { speech?: Speech }, o: Pick<IntakeOptions, "area" | "ai">): Promise<string> {
  const data: IncidentData = {
    transcript: call.text,
    ...(call.speech ? { speech: call.speech } : {}),
    ...(call.callerPhone ? { callerPhone: call.callerPhone } : {}),
    ...(call.notes ? { callTakerNotes: call.notes } : {}),
    ...(call.place ? { place: call.place } : {}),
  };
  const areaPath = call.stationPath && isWithinScope(call.stationPath, [o.area]) ? call.stationPath : o.area;
  const saved = await saveIncident(
    pool,
    { source: FEED_SOURCE, sourceRef: call.ref, sourceVersion: call.version, areaPath, receivedAt: call.receivedAt, data },
    async (c, incidentId) => {
      if ((CATEGORIES as readonly string[]).includes(call.category ?? "")) {
        await c.query("INSERT INTO raise112.incident_category (incident_id, source_version, origin, category) VALUES ($1, $2, 'SYSTEM_112', $3)", [incidentId, call.version, call.category]);
      }
      const said = understand(call.text);
      // a spoken call grows every few seconds: the AI's kind of incident stays until it has read the new words, or it would jump to and fro
      const byAi = !!call.speech && !!(await c.query("SELECT 1 FROM raise112.incident_category WHERE incident_id = $1 AND origin = 'AI' LIMIT 1", [incidentId])).rowCount;
      await saveUnderstanding(c, incidentId, call.version, "RULES", byAi ? { ...said, first: null, second: null } : said, RULES_VERSION);
      if (!call.speech || call.version === 1) await addUpdate(c, incidentId, "CALL", { version: call.version, channel: call.channel });
      else await c.query("UPDATE raise112.incident SET changed_at = clock_timestamp() WHERE incident_id = $1", [incidentId]);
      await rescore(c, incidentId, "CALL"); // the first score is there with the call, before any source or AI (AC-RISK-1)
      // at the end of a spoken call there are no new words: a finished reading still holds
      if (o.ai && call.text) await c.query("UPDATE raise112.incident SET ai_state = 'PENDING', ai_started_at = NULL, ai_attempts = 0 WHERE incident_id = $1 AND NOT ($2 AND ai_state = 'DONE')", [incidentId, call.speech?.state === "DONE"]);
    },
  );
  return saved.incidentId;
}

/** The database refused the data itself (class 22 and 23), as against being away or busy. */
const badData = (e: unknown) => /^2[23]/.test((e as { code?: string }).code ?? "");

/**
 * Reads one page. Only one instance reads at a time. The position moves after each saved call, so a crash repeats and never
 * skips; a call that can never be saved is recorded by reference and passed, so it cannot hold up the calls behind it.
 */
export async function pollFeed(pool: Pool, o: IntakeOptions): Promise<{ status: SourceStatus | "BUSY"; taken: number }> {
  return withClient(pool, async (c) => {
    if (!(await c.query("SELECT pg_try_advisory_lock($1) AS ok", [LOCK])).rows[0].ok) return { status: "BUSY", taken: 0 };
    try {
      const at = (await c.query("SELECT epoch, position::float8 AS position FROM raise112.intake_cursor WHERE source = $1", [FEED_SOURCE])).rows[0] ?? { epoch: "", position: 0 };
      let page = await readCallFeed(o.feed, at.position);
      if (page.status !== "ok") return { status: page.status, taken: 0 };
      if (page.epoch !== at.epoch && at.position > 0) {
        page = await readCallFeed(o.feed, 0); // the feed started again; calls we already have are ignored by their version
        if (page.status !== "ok") return { status: page.status, taken: 0 };
      }
      const move = (position: number) =>
        c.query(
          `INSERT INTO raise112.intake_cursor (source, epoch, position) VALUES ($1, $2, $3)
           ON CONFLICT (source) DO UPDATE SET epoch = EXCLUDED.epoch, position = EXCLUDED.position, updated_at = clock_timestamp()`,
          [FEED_SOURCE, page.epoch, position],
        );
      const reject = async (seq: number | null, ref: string | null, reason: string) => {
        await c.query("INSERT INTO raise112.intake_rejected (source, epoch, seq, source_ref, reason) VALUES ($1, $2, $3, $4, $5)", [FEED_SOURCE, page.epoch, seq, ref, reason]);
        logError("112 feed: a call could not be taken; see raise112.intake_rejected", { seq, reason });
      };
      for (const r of page.rejected) await reject(r.seq, r.ref, "CONTRACT");
      for (const call of page.items) {
        try {
          await takeCall(pool, call, o);
        } catch (e) {
          if (!badData(e)) throw e;
          await reject(call.seq, call.ref, `DATABASE ${(e as { code: string }).code}`);
        }
        await move(call.seq);
      }
      if (page.nextAfter !== at.position || page.epoch !== at.epoch) await move(page.nextAfter);
      return { status: "ok", taken: page.items.length + page.rejected.length };
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => undefined); // a lost connection has given the lock back
    }
  });
}

/** Runs `step` again and again, `idleMs` after each end and `failMs` after a fault. Returns a stop function. */
export function repeat(name: string, step: () => Promise<{ status: string; more: boolean }>, idleMs: number, failMs: number): () => Promise<void> {
  let stopped = false;
  let last = "ok";
  let wake: () => void = () => undefined;
  const run = (async () => {
    while (!stopped) {
      let r: { status: string; more: boolean };
      try {
        r = await step();
      } catch (e) {
        r = { status: `error ${(e as { code?: string }).code ?? (e as Error).name}`, more: false }; // no message: it may quote a call
      }
      if (r.status !== "BUSY" && r.status !== last) {
        (r.status === "ok" ? logInfo : logWarn)(`${name}: ${r.status}`, {});
        last = r.status;
      }
      if (stopped || r.more) continue;
      await new Promise<void>((done) => {
        const t = setTimeout(done, r.status === "ok" ? idleMs : failMs);
        wake = () => (clearTimeout(t), done());
      });
    }
  })();
  return async () => {
    stopped = true;
    wake();
    await run;
  };
}
