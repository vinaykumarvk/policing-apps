// Reads the 112 feed. It only reads: a fault here can delay RAISE-112 but never 112 (NFR-1).
import type { Pool } from "pg";
import { isWithinScope } from "@policing-platform/authz";
import { logInfo, logWarn } from "@puda/api-core";
import { readCallFeed, type CallItem, type SourceConfig, type SourceStatus } from "@puda/api-integrations";
import type { IncidentData } from "../access";
import { saveIncident } from "../incidents";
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
export async function takeCall(pool: Pool, call: CallItem, o: Pick<IntakeOptions, "area" | "ai">): Promise<string> {
  const data: IncidentData = {
    transcript: call.text,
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
      await saveUnderstanding(c, incidentId, call.version, "RULES", understand(call.text), RULES_VERSION);
      await addUpdate(c, incidentId, "CALL", { version: call.version, channel: call.channel });
      if (o.ai) await c.query("UPDATE raise112.incident SET ai_state = 'PENDING', ai_started_at = NULL WHERE incident_id = $1", [incidentId]);
    },
  );
  return saved.incidentId;
}

/** Reads one page. Only one instance reads at a time; the position moves after each saved call, so a crash repeats, never skips. */
export async function pollFeed(pool: Pool, o: IntakeOptions): Promise<{ status: SourceStatus | "BUSY"; taken: number }> {
  const c = await pool.connect();
  try {
    if (!(await c.query("SELECT pg_try_advisory_lock($1) AS ok", [LOCK])).rows[0].ok) return { status: "BUSY", taken: 0 };
    try {
      const at = (await c.query("SELECT epoch, position::int AS position FROM raise112.intake_cursor WHERE source = $1", [FEED_SOURCE])).rows[0] ?? { epoch: "", position: 0 };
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
      if (page.rejected > 0) logWarn("112 feed: calls that broke the contract were skipped", { count: page.rejected, up_to: page.nextAfter });
      for (const call of page.items) {
        await takeCall(pool, call, o);
        await move(call.seq);
      }
      if (page.nextAfter !== at.position || page.epoch !== at.epoch) await move(page.nextAfter);
      return { status: "ok", taken: page.items.length };
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [LOCK]);
    }
  } finally {
    c.release();
  }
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
