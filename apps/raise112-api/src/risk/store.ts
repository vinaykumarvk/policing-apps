// Keeps the score in step with the incident. Whatever changes a fact also calls rescore() in the same transaction, so no
// officer sees new facts beside an old colour. The sources are asked afterwards, by the worker.
import type { Pool, PoolClient } from "pg";
import type { SourceConfigs } from "@puda/api-integrations";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import type { Caller } from "../incidents";
import { askForPack } from "../investigation/ask";
import { addUpdate, readKnown } from "../understanding/store";
import { askForScore, inputsFrom, questions, stillAbout, UNITS_VALID_MS, type Answers, type Asked, type Subject } from "./findings";
import { changeRules, colourInUse, mayNotLower, PARTS, rankOf, scoreOf, type Band, type OverrideFacts, type RuleChange, type Rules, type ScoreResult } from "./score";

type Db = Pool | PoolClient;
export type Cause = "CALL" | "AI" | "CATEGORY" | "FACT" | "SOURCES" | "RULES";

export async function currentRules(db: Db): Promise<{ version: number; rules: Rules }> {
  return (await db.query("SELECT version, rules FROM raise112.score_rule_version ORDER BY version DESC LIMIT 1")).rows[0];
}

async function subjectOf(db: Db, id: string, lock: boolean): Promise<(Subject & { rank: number }) | null> {
  const i = (await db.query(`SELECT source_ref, received_at, data->'place' AS place, risk_rank FROM raise112.incident WHERE incident_id = $1${lock ? " FOR UPDATE" : ""}`, [id])).rows[0];
  if (!i) return null;
  return { incidentId: id, sourceRef: i.source_ref, receivedAt: i.received_at.getTime(), place: i.place ?? undefined, rank: i.risk_rank, known: (await readKnown(db, [id])).get(id)! };
}
export async function answersOf(db: Db, id: string): Promise<Answers> {
  const r = await db.query("SELECT * FROM raise112.incident_source WHERE incident_id = $1", [id]);
  return Object.fromEntries(r.rows.map((x) => [x.source, { question: x.question, status: x.status, askedAt: x.asked_at.getTime(), finding: x.finding, answeredAt: x.answered_at?.getTime() ?? null }]));
}
const unanswered = (s: Subject, a: Answers): Asked[] => {
  const q = questions(s);
  return (Object.keys(q) as Asked[]).filter((x) => a[x]?.question !== q[x] || a[x]?.finding === null);
};
const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;
/** For two hours after a call the patrol positions are asked again every five minutes. */
const FOLLOW_MS = 120 * MINUTE;
const following = (s: Subject, now: number) => now - s.receivedAt < FOLLOW_MS;
const toAsk = (s: Subject, a: Answers, now: number): Asked[] => {
  const open = unanswered(s, a);
  const old = !open.includes("units") && !!a.units && following(s, now) && now - (a.units.answeredAt ?? 0) > 4 * MINUTE;
  return old ? [...open, "units"] : open;
};
/** When to look at an incident again, in seconds; null: never. */
function nextLook(s: Subject, a: Answers, attempts: number, now: number): number | null {
  if (unanswered(s, a).length > 0) return attempts < QUICK_ASKS ? attempts * 20 : now - s.receivedAt < DAY_MS ? 300 : null;
  if (!a.units) return null;
  return following(s, now) ? 300 : now - (a.units.answeredAt ?? 0) <= UNITS_VALID_MS ? UNITS_VALID_MS / 1000 + 5 : null; // the last look takes the old positions out of the score
}
const lastOverride = async (db: Db, id: string): Promise<OverrideFacts | null> => {
  const o = (await db.query("SELECT band, calculated_band, safety_facts, ended_at FROM raise112.score_override WHERE incident_id = $1 ORDER BY override_id DESC LIMIT 1", [id])).rows[0];
  return o ? { band: o.band, calculatedBand: o.calculated_band, safetyFacts: o.safety_facts, ended: o.ended_at !== null } : null;
};

/** Call inside the transaction that changed something. Adds a score only when the answer or what it rests on is different. */
export async function rescore(c: PoolClient, incidentId: string, cause: Cause): Promise<void> {
  const s = await subjectOf(c, incidentId, true);
  if (!s) return;
  const answers = await answersOf(c, incidentId);
  const { version, rules } = await currentRules(c);
  const inputs = inputsFrom(s, answers, Date.now());
  const r = scoreOf(rules, inputs);
  const old = (await c.query("SELECT score, band, confidence, rule_version, inputs = $2::jsonb AS same FROM raise112.incident_score WHERE incident_id = $1 ORDER BY score_id DESC LIMIT 1", [incidentId, JSON.stringify(inputs)])).rows[0];
  const different = !old?.same || old.rule_version !== version;
  if (different) {
    await c.query("INSERT INTO raise112.incident_score (incident_id, cause, rule_version, score, band, confidence, inputs, result) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [incidentId, cause, version, r.score, r.band, r.confidence, JSON.stringify(inputs), JSON.stringify(r)]);
  }
  if (!old || old.score !== r.score || old.band !== r.band) {
    const change = { before: old ? { score: old.score, band: old.band } : null, after: { score: r.score, band: r.band }, cause };
    await addUpdate(c, incidentId, "SCORE", change);
    await writeAudit(c, { actorId: "system", roles: [], action: "SCORE_CHANGED", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { ...change, rule_version: version } });
  }
  const o = await lastOverride(c, incidentId);
  const colour = colourInUse(r.band, inputs.safety, o);
  if (colour.lapsed && !o!.ended) {
    await c.query("UPDATE raise112.score_override SET ended_at = clock_timestamp() WHERE override_id = (SELECT max(override_id) FROM raise112.score_override WHERE incident_id = $1)", [incidentId]);
    await addUpdate(c, incidentId, "OVERRIDE", { before: o!.band, after: r.band, ended: true });
    await writeAudit(c, { actorId: "system", roles: [], action: "COLOUR_ENDED", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { before: o!.band, after: r.band } });
  }
  // after a source round askPending decides about the next one; new rules are no reason to ask about an old call
  const ask = cause !== "SOURCES" && (cause !== "RULES" || Date.now() - s.receivedAt < DAY_MS) && unanswered(s, answers).length > 0;
  await c.query(
    `UPDATE raise112.incident SET risk_rank = $2, risk_rule_version = $3${different || ask ? ", changed_at = clock_timestamp()" : ""}${ask ? ", ask_at = clock_timestamp(), ask_attempts = 0, asking = true" : ""} WHERE incident_id = $1`,
    [incidentId, rankOf(colour.band), version],
  );
  // a call of any age that turns Red gets its pack; only new rules are no reason to make them for old calls
  if (colour.band === "RED" && (cause !== "RULES" || Date.now() - s.receivedAt < DAY_MS)) await askForPack(c, incidentId, null);
}

const QUICK_ASKS = 4;
/**
 * Asks the sources for incidents that wait for it: new ones before slow repeats, then Red first. Failed sources are asked again after 20, 40 and 60 seconds
 * and then every five minutes for a day. Several workers may run: `ask_at` is a lease, and only answers to a question that
 * still stands are kept.
 */
export async function askPending(pool: Pool, cfgs: SourceConfigs, batch = 4): Promise<number> {
  const due = await pool.query(
    `UPDATE raise112.incident SET ask_at = clock_timestamp() + interval '30 seconds', ask_attempts = LEAST(ask_attempts + 1, 1000)
      WHERE incident_id = ANY(ARRAY(SELECT incident_id FROM raise112.incident WHERE ask_at <= clock_timestamp() ORDER BY ask_attempts >= $2, risk_rank DESC, received_at DESC LIMIT $1 FOR UPDATE SKIP LOCKED))
      RETURNING incident_id, ask_attempts, ask_at::text AS lease`,
    [batch, QUICK_ASKS],
  );
  await Promise.all(
    due.rows.map(async (x) => {
      const before = await subjectOf(pool, x.incident_id, false);
      if (!before) return;
      const got = await askForScore(cfgs, before, toAsk(before, await answersOf(pool, x.incident_id), Date.now()));
      await inTransaction(pool, async (c) => {
        const s = await subjectOf(c, x.incident_id, true);
        if (!s) return;
        const [q, had] = [questions(s), await answersOf(c, x.incident_id)];
        for (const [source, a] of Object.entries(got) as [Asked, NonNullable<Answers[Asked]>][]) {
          const old = had[source];
          if (a.question !== q[source] || (old && old.askedAt > a.askedAt)) continue; // the call changed, or another worker knows better
          // a failed try never wipes an earlier answer that still says something
          const keep = a.finding === null && old?.finding && stillAbout(source, old.question, a.question) ? old : a;
          await c.query(
            `INSERT INTO raise112.incident_source (incident_id, source, question, status, asked_at, finding, answered_at) VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0), $6, to_timestamp($7 / 1000.0))
             ON CONFLICT (incident_id, source) DO UPDATE SET question = EXCLUDED.question, status = EXCLUDED.status, asked_at = EXCLUDED.asked_at, finding = EXCLUDED.finding, answered_at = EXCLUDED.answered_at`,
            [x.incident_id, source, keep.question, a.status, a.askedAt, keep.finding && JSON.stringify(keep.finding), keep.answeredAt],
          );
        }
        await rescore(c, x.incident_id, "SOURCES");
        const answers = await answersOf(c, x.incident_id);
        const asking = unanswered(s, answers).length > 0 && x.ask_attempts < QUICK_ASKS;
        // a newer round has its own lease and stays; none at all while something is open would leave it open for good
        await c.query(
          `UPDATE raise112.incident SET ask_at = clock_timestamp() + $3 * interval '1 second', asking = $4, changed_at = CASE WHEN asking = $4 THEN changed_at ELSE clock_timestamp() END
            WHERE incident_id = $1 AND (ask_at IS NULL OR ask_at = $2::timestamptz)`,
          [x.incident_id, x.lease, nextLook(s, answers, x.ask_attempts, Date.now()), asking],
        );
      });
    }),
  );
  return due.rows.length;
}

/** After a change of rules the last day's incidents get their score by the new version. One that never had a score gets it at any age. */
export async function rescoreOutdated(pool: Pool, batch = 20): Promise<number> {
  const r = await pool.query(
    `(SELECT incident_id FROM raise112.incident WHERE risk_rule_version IS NULL ORDER BY received_at DESC LIMIT $1)
     UNION (SELECT incident_id FROM raise112.incident WHERE received_at > clock_timestamp() - interval '1 day'
        AND risk_rule_version <> (SELECT max(version) FROM raise112.score_rule_version) ORDER BY risk_rank DESC, received_at DESC LIMIT $1)`,
    [batch],
  );
  for (const x of r.rows) await inTransaction(pool, (c) => rescore(c, x.incident_id, "RULES"));
  return r.rows.length;
}

export interface ScoreView extends ScoreResult {
  /** the colour officers work with; `band` is the calculated one */
  inUse: Band;
  /** the dangers it was made from */
  safety: string[];
  ruleVersion: number;
  at: string;
  /** still asking the sources */
  asking: boolean;
  sources: { source: string; status: string; answeredAt: string | null }[];
  override: { band: Band; reason: string; role: string; at: string; lapsed: boolean } | null;
}

export async function readScores(db: Db, ids: string[]): Promise<Map<string, ScoreView>> {
  const [scores, overrides, sources] = await Promise.all([
    db.query(`SELECT DISTINCT ON (s.incident_id) s.*, i.asking FROM raise112.incident_score s JOIN raise112.incident i USING (incident_id) WHERE s.incident_id = ANY($1::uuid[]) ORDER BY s.incident_id, s.score_id DESC`, [ids]),
    db.query("SELECT DISTINCT ON (incident_id) * FROM raise112.score_override WHERE incident_id = ANY($1::uuid[]) ORDER BY incident_id, override_id DESC", [ids]),
    db.query("SELECT incident_id, source, status, answered_at FROM raise112.incident_source WHERE incident_id = ANY($1::uuid[]) ORDER BY source", [ids]),
  ]);
  return new Map(
    scores.rows.map((x) => {
      const o = overrides.rows.find((y) => y.incident_id === x.incident_id);
      const colour = colourInUse(x.band, x.inputs.safety, o ? { band: o.band, calculatedBand: o.calculated_band, safetyFacts: o.safety_facts, ended: o.ended_at !== null } : null);
      return [x.incident_id, {
        ...(x.result as ScoreResult), inUse: colour.band, safety: x.inputs.safety, ruleVersion: x.rule_version, at: x.at.toISOString(), asking: x.asking,
        sources: sources.rows.filter((y) => y.incident_id === x.incident_id && y.source !== "cameras").map((y) => ({ source: y.source, status: y.status, answeredAt: y.answered_at?.toISOString() ?? null })),
        override: o?.band ? { band: o.band, reason: o.reason, role: o.role_key, at: o.at.toISOString(), lapsed: colour.lapsed } : null,
      }];
    }),
  );
}

/** `seen` is what the officer's screen showed. band null: back to the calculated colour. Both colours and the reason are kept (AC-RISK-8). */
export async function overrideColour(pool: Pool, who: Caller, role: string, incidentId: string, band: Band | null, reason: string, seen: { band: Band; inUse: Band; safety: string[] }): Promise<"OK" | "NO_SCORE" | "SCORE_CHANGED" | "LIFE_DANGER"> {
  return inTransaction(pool, async (c) => {
    await c.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 FOR UPDATE", [incidentId]);
    const now = (await readScores(c, [incidentId])).get(incidentId);
    if (!now) return "NO_SCORE";
    // the officer decided about the danger on their screen, not about one that came in, or a colour a colleague set, while they were typing
    if (now.band !== seen.band || now.inUse !== seen.inUse || now.safety.some((f) => !seen.safety.includes(f))) return "SCORE_CHANGED";
    if (mayNotLower(now.floor, band)) return "LIFE_DANGER";
    await c.query("INSERT INTO raise112.score_override (incident_id, band, reason, user_id, role_key, calculated_band, calculated_score, safety_facts) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [incidentId, band, reason, who.userId, role, now.band, now.score, now.safety]);
    const after = band ?? now.band;
    await addUpdate(c, incidentId, "OVERRIDE", { before: now.inUse, after, calculated: now.band, reason }, { userId: who.userId, role });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "COLOUR_SET", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { before: now.inUse, after, calculated: now.band, score: now.score } });
    await c.query("UPDATE raise112.incident SET risk_rank = $2, changed_at = clock_timestamp() WHERE incident_id = $1", [incidentId, rankOf(after)]);
    if (after === "RED") await askForPack(c, incidentId, null);
    return "OK";
  });
}

const RULES_LOCK = 112_002;
/** `basedOn` is the version the administrator was looking at, so two of them cannot undo each other unseen. */
export async function saveRules(pool: Pool, who: Caller, basedOn: number, change: RuleChange, reason: string): Promise<{ version: number } | "STALE" | "WEIGHTS_NOT_100" | "BANDS_OUT_OF_ORDER"> {
  return inTransaction(pool, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock($1)", [RULES_LOCK]);
    const old = await currentRules(c);
    if (old.version !== basedOn) return "STALE";
    const next = changeRules(old.rules, change);
    if (typeof next === "string") return next;
    const version = old.version + 1;
    await c.query("INSERT INTO raise112.score_rule_version (version, rules, reason, created_by) VALUES ($1, $2, $3, $4)", [version, JSON.stringify(next), reason, who.userId]);
    const pickOf = (r: Rules) => ({ weights: r.weights, bands: r.bands });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "SCORE_RULES_SET", entityType: "score_rules", entityId: String(version), outcome: "ALLOWED", detail: { before: pickOf(old.rules), after: pickOf(next) } });
    return { version };
  });
}

export async function rulesHistory(db: Db): Promise<{ version: number; weights: Rules["weights"]; bands: Rules["bands"]; reason: string; by: string; at: string }[]> {
  const r = await db.query("SELECT version, rules, reason, created_by, created_at FROM raise112.score_rule_version ORDER BY version DESC LIMIT 50");
  return r.rows.map((x) => ({ version: x.version, weights: Object.fromEntries(PARTS.map((p) => [p, x.rules.weights[p]])) as Rules["weights"], bands: x.rules.bands, reason: x.reason, by: x.created_by, at: x.created_at.toISOString() }));
}
