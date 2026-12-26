// What is known about a call and who said so. Suggestions never overwrite each other or an officer's decision.
import type { Pool, PoolClient } from "pg";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import { rescore } from "../risk/store";
import type { Caller } from "../incidents";
import { isYesFact, type Category, type FactName, type Understanding } from "./vocabulary";

type Db = Pool | PoolClient;

export async function saveUnderstanding(db: Db, incidentId: string, version: number, origin: "RULES" | "AI", u: Understanding, madeWith: string): Promise<void> {
  if (u.first) {
    await db.query(
      `INSERT INTO raise112.incident_category (incident_id, source_version, origin, category, confidence, second_category, second_confidence, made_with)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [incidentId, version, origin, u.first.category, u.first.confidence, u.second?.category ?? null, u.second?.confidence ?? null, madeWith],
    );
  }
  // An officer's decision stays. A fact missing from a newer text stays too: only an officer removes one.
  for (const f of u.facts) {
    await db.query(
      `INSERT INTO raise112.incident_fact AS t (incident_id, name, value, quote, origin) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (incident_id, name) DO UPDATE SET value = EXCLUDED.value, quote = EXCLUDED.quote, origin = EXCLUDED.origin, updated_at = clock_timestamp()
        WHERE t.status = 'STATED' AND (t.value, t.quote) IS DISTINCT FROM (EXCLUDED.value, EXCLUDED.quote)`,
      [incidentId, f.name, f.value, f.quote, origin],
    );
  }
}

export async function addUpdate(db: Db, incidentId: string, kind: "CALL" | "NOTE" | "CATEGORY" | "FACT" | "SCORE" | "OVERRIDE" | "PATROL" | "VEHICLE" | "ASSIGN" | "PACK" | "TASK" | "EVIDENCE" | "CLOSED", body: object, by?: { userId: string; role: string }): Promise<void> {
  await db.query("INSERT INTO raise112.incident_update (incident_id, kind, user_id, role_key, body) VALUES ($1, $2, $3, $4, $5)", [incidentId, kind, by?.userId ?? null, by?.role ?? null, JSON.stringify(body)]);
  await db.query("UPDATE raise112.incident SET changed_at = clock_timestamp() WHERE incident_id = $1", [incidentId]); // open screens look for this
}

export interface CategoryView {
  category: Category;
  origin: string;
  confidence: number | null;
  second: { category: Category; confidence: number } | null;
  /** when a call taker corrected it: what the system had suggested */
  suggested: { category: Category; confidence: number | null } | null;
}
export interface FactView {
  name: FactName;
  value: string;
  quote: string | null;
  origin: string;
  status: "STATED" | "CONFIRMED" | "REMOVED";
}
export interface TimelineEntry {
  at: string;
  kind: string;
  role: string | null;
  body: Record<string, unknown>;
}
export interface Known {
  category: CategoryView | null;
  facts: FactView[];
}

/** Call taker first, then the newest call version, then AI over word rules over 112's own category. */
const CATEGORY_ORDER = `(origin = 'CALL_TAKER') DESC, CASE WHEN origin = 'CALL_TAKER' THEN category_id END DESC, source_version DESC,
  array_position(ARRAY['AI', 'RULES', 'SYSTEM_112'], origin), category_id DESC`;

export async function readKnown(db: Db, ids: string[]): Promise<Map<string, Known>> {
  const out = new Map<string, Known>(ids.map((id) => [id, { category: null, facts: [] }]));
  const [cats, facts] = await Promise.all([
    db.query(`SELECT * FROM raise112.incident_category WHERE incident_id = ANY($1::uuid[]) ORDER BY incident_id, ${CATEGORY_ORDER}`, [ids]),
    db.query("SELECT * FROM raise112.incident_fact WHERE incident_id = ANY($1::uuid[]) ORDER BY name", [ids]),
  ]);
  for (const id of ids) {
    const rows = cats.rows.filter((r) => r.incident_id === id);
    const top = rows[0];
    if (!top) continue;
    const machine = rows.find((r) => r.origin !== "CALL_TAKER");
    out.get(id)!.category = {
      category: top.category, origin: top.origin, confidence: top.confidence,
      second: top.second_category ? { category: top.second_category, confidence: top.second_confidence } : null,
      suggested: top.origin === "CALL_TAKER" && machine ? { category: machine.category, confidence: machine.confidence } : null,
    };
  }
  for (const r of facts.rows) out.get(r.incident_id)!.facts.push({ name: r.name, value: r.value, quote: r.quote, origin: r.origin, status: r.status });
  return out;
}

/** The newest lines, without the kinds this reader may not see. Sightings are many and have their own, smaller share, so that they push nothing else out. */
export async function readTimeline(db: Db, incidentId: string, hidden: string[] = []): Promise<TimelineEntry[]> {
  const r = await db.query(
    `(SELECT update_id, at, kind, role_key, body FROM raise112.incident_update WHERE incident_id = $1 AND kind <> ALL($2::text[]) AND NOT (kind = 'VEHICLE' AND body->>'action' = 'SEEN') ORDER BY update_id DESC LIMIT 200)
     UNION ALL
     (SELECT update_id, at, kind, role_key, body FROM raise112.incident_update WHERE incident_id = $1 AND kind <> ALL($2::text[]) AND kind = 'VEHICLE' AND body->>'action' = 'SEEN' ORDER BY update_id DESC LIMIT 30)
     ORDER BY update_id DESC`,
    [incidentId, hidden],
  );
  return r.rows.map((x) => ({ at: x.at.toISOString(), kind: x.kind, role: x.role_key, body: x.body }));
}

/** Serialises decisions on one incident, so "before" is what really was there. */
const lock = (c: PoolClient, id: string) => c.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 FOR UPDATE", [id]);

export async function correctCategory(pool: Pool, who: Caller, incidentId: string, category: Category): Promise<void> {
  await inTransaction(pool, async (c) => {
    await lock(c, incidentId);
    const before = (await readKnown(c, [incidentId])).get(incidentId)!.category?.category ?? null;
    await c.query(
      `INSERT INTO raise112.incident_category (incident_id, source_version, origin, category, decided_by)
       SELECT incident_id, source_version, 'CALL_TAKER', $2, $3 FROM raise112.incident WHERE incident_id = $1`,
      [incidentId, category, who.userId],
    );
    await addUpdate(c, incidentId, "CATEGORY", { before, after: category }, { userId: who.userId, role: "call_taker" });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "CATEGORY_SET", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { before, after: category } });
    await rescore(c, incidentId, "CATEGORY");
  });
}

/** Confirming a fact the system does not have adds it: that is how a call taker works without the AI. */
export async function decideFact(pool: Pool, who: Caller, incidentId: string, name: FactName, action: "confirm" | "remove", value?: string): Promise<"OK" | "NOT_STATED" | "VALUE_NEEDED"> {
  return inTransaction(pool, async (c) => {
    await lock(c, incidentId);
    const old = (await c.query("SELECT value, status FROM raise112.incident_fact WHERE incident_id = $1 AND name = $2", [incidentId, name])).rows[0];
    if (action === "remove" && !old) return "NOT_STATED";
    const next = isYesFact(name) ? "yes" : (value ?? old?.value);
    if (!next) return "VALUE_NEEDED";
    const status = action === "confirm" ? "CONFIRMED" : "REMOVED";
    await c.query(
      `INSERT INTO raise112.incident_fact AS t (incident_id, name, value, origin, status, decided_by) VALUES ($1, $2, $3, 'CALL_TAKER', $4, $5)
       ON CONFLICT (incident_id, name) DO UPDATE SET value = EXCLUDED.value,
         -- a new value is the officer's own: the caller's words no longer support it
         quote = CASE WHEN t.value = EXCLUDED.value THEN t.quote END, origin = CASE WHEN t.value = EXCLUDED.value THEN t.origin ELSE 'CALL_TAKER' END,
         status = EXCLUDED.status, decided_by = EXCLUDED.decided_by, updated_at = clock_timestamp()`,
      [incidentId, name, next, status, who.userId],
    );
    await addUpdate(c, incidentId, "FACT", { name, before: old ? { value: old.value, status: old.status } : null, after: { value: next, status } }, { userId: who.userId, role: "call_taker" });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "FACT_SET", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { fact: name, before: old?.status ?? null, after: status } });
    await rescore(c, incidentId, "FACT");
    return "OK";
  });
}

export async function addNote(pool: Pool, who: Caller, role: string, incidentId: string, text: string): Promise<void> {
  await inTransaction(pool, async (c) => {
    await lock(c, incidentId);
    await addUpdate(c, incidentId, "NOTE", { text }, { userId: who.userId, role });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "NOTE_ADD", entityType: "incident", entityId: incidentId, outcome: "ALLOWED" });
  });
}
