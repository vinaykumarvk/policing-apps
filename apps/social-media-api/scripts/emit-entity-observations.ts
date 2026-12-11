/**
 * ADR-006 Phase 5 D-P5-2 operator backfill: one entity.observed.v1 per social-media actor into public.event_outbox (the
 * running API's relay publishes it). Handles and names are fingerprinted by the api-core chassis
 * (ENTITY_FINGERPRINT_KEY + ENTITY_FINGERPRINT_KEY_ID); nothing raw is printed.
 *
 * Idempotent per version: each actor is handled in its own transaction holding the row lock; an actor that already has
 * an observation in the outbox is skipped, otherwise record_version = nextval('public.entity_observation_seq') and the
 * envelope is enqueued (UNIQUE (topic, event_key) makes a replay of the same version a no-op). Re-running emits nothing.
 *
 * Run (from apps/social-media-api, with SM_DATABASE_URL and the fingerprint key set):
 *   npx tsx scripts/emit-entity-observations.ts            # enqueue
 *   npx tsx scripts/emit-entity-observations.ts --dry-run  # count only
 */
import type { Pool } from "pg";
import { ENTITY_OBSERVED_TOPIC } from "@puda/api-core";
import { enqueueActorObservation, entityFingerprinter } from "../src/events/entity-observations";

export interface BackfillResult {
  actors: number;
  emitted: number;
  skipped: number;
}

export async function emitActorObservations(pool: Pool, opts: { dryRun?: boolean } = {}): Promise<BackfillResult> {
  if (!entityFingerprinter()) throw new Error("ENTITY_FINGERPRINT_KEY and ENTITY_FINGERPRINT_KEY_ID must be set to emit entity observations");
  const ids = (await pool.query<{ actor_id: string }>("SELECT actor_id::text AS actor_id FROM actor_account ORDER BY created_at, actor_id")).rows.map((r) => r.actor_id);
  const out: BackfillResult = { actors: ids.length, emitted: 0, skipped: 0 };
  for (const id of ids) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const locked = await c.query("SELECT 1 FROM actor_account WHERE actor_id = $1 FOR UPDATE", [id]);
      const seen = await c.query("SELECT 1 FROM public.event_outbox WHERE topic = $1 AND ordering_key = $2 LIMIT 1", [ENTITY_OBSERVED_TOPIC, `social-media:actor:${id}`]);
      if (!locked.rowCount || seen.rowCount || opts.dryRun) {
        await c.query("ROLLBACK");
        if (locked.rowCount && !seen.rowCount) out.emitted++;
        else out.skipped++;
        continue;
      }
      const v = await enqueueActorObservation(c, id, { actorSub: null });
      await c.query("COMMIT");
      if (v === null) out.skipped++;
      else out.emitted++;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw new Error(`actor ${id}: ${(e as Error).message}`);
    } finally {
      c.release();
    }
  }
  return out;
}

if (require.main === module) {
  (async () => {
    const { pool } = await import("../src/db");
    const dryRun = process.argv.includes("--dry-run");
    try {
      const r = await emitActorObservations(pool, { dryRun });
      console.log(`${dryRun ? "[dry-run] would emit" : "emitted"} ${r.emitted} entity.observed.v1 of ${r.actors} actors (${r.skipped} already observed)`);
    } finally {
      await pool.end();
    }
  })().catch((e) => {
    console.error(`emit-entity-observations failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
