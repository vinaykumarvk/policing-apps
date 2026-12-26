// RAISE-112 P12: a round takes no more than its share, whatever plan the database chooses. Under "id IN (SELECT ... LIMIT n FOR
// UPDATE SKIP LOCKED)" it may run the inner query once for each row, and then the round takes everything that waits.
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { LlmProvider } from "@puda/api-core";
import { saveIncident } from "../incidents";
import { makePacks } from "../investigation/pack";
import { askPending } from "../risk/store";
import { startReading } from "../understanding/ai";
import { startWatches } from "../vehicle/watch";

const pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL });
const N = 40;
const fill = async () => {
  for (let i = 0; i < N; i++) {
    const { incidentId } = (await saveIncident(pool, { source: "112", sourceRef: `Q-${i}`, sourceVersion: 1, areaPath: "ts.com_demo", receivedAt: new Date(Date.now() - i * 1000).toISOString(), data: { transcript: "Help" } })) as { incidentId: string };
    await pool.query("INSERT INTO raise112.vehicle_watch (incident_id, registration, reason, user_id, role_key, ends_at) VALUES ($1, $2, 'Seen near', 'u', 'supervisor', clock_timestamp() + interval '1 hour')", [incidentId, `TS09XX${1000 + i}`]);
    await pool.query("INSERT INTO raise112.investigation_pack (incident_id, asked_by, make_at) VALUES ($1, 'u', clock_timestamp())", [incidentId]);
  }
  await pool.query("INSERT INTO raise112.vehicle_sighting (watch_id, seen_at, sighting) SELECT watch_id, clock_timestamp() - interval '201 days', '{}' FROM raise112.vehicle_watch");
  await pool.query("UPDATE raise112.incident SET ask_at = clock_timestamp(), ai_state = 'PENDING'");
};
beforeAll(async () => {
  // what the database knows of its tables is from a moment when their rows had just been deleted: it expects one row at most
  await pool.query("DELETE FROM raise112.incident");
  await fill();
  await pool.query("DELETE FROM raise112.incident");
  for (const t of ["incident", "investigation_pack", "vehicle_watch", "vehicle_sighting"]) await pool.query(`ANALYZE raise112.${t}`);
  await fill();
});
afterAll(async () => { await pool.end(); });

const count = async (sql: string) => Number((await pool.query(`SELECT count(*) AS n FROM raise112.${sql}`)).rows[0].n);
it("reading by the AI: twelve", async () => {
  const running = new Set<Promise<void>>();
  let go = () => undefined as void;
  const held = new Promise<void>((done) => { go = done; });
  const llm = { llmRoute: async () => { await held; throw new Error("not needed"); } } as unknown as LlmProvider;
  expect(await startReading(pool, llm, running)).toBe(12);
  expect(await count("incident WHERE ai_state = 'RUNNING'")).toBe(12);
  go();
  await Promise.all(running);
});
it("asking the sources: four", async () => {
  expect(await askPending(pool, {})).toBe(4);
});
it("packs: twelve", async () => {
  expect(await makePacks(pool, {}, null)).toBe(12);
});
it("watched vehicles: as many as there is room for", async () => {
  const running = new Set<Promise<void>>(Array.from({ length: 240 }, () => new Promise<void>(() => undefined))); // ten more may run
  expect(await startWatches(pool, {}, running)).toBe(10);
  while (running.size > 240) await new Promise((r) => setTimeout(r, 10));
});
it("deleting old sightings: the batch and no more", async () => {
  await pool.query("UPDATE raise112.vehicle_watch SET ends_at = clock_timestamp() - interval '200 days'");
  await pool.query("INSERT INTO raise112.incident_feedback (incident_id, answers, user_id, role_key) SELECT incident_id, '{}', 's', 'supervisor' FROM raise112.incident");
  await pool.query("SELECT raise112.apply_retention(5)");
  expect(await count("vehicle_sighting")).toBe(N - 5);
});
