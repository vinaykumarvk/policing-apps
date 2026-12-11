/**
 * ADR-006 Phase 5 D-P5-2 operator backfill: one entity.observed.v1 per dopams subject into public.event_outbox (the
 * running API's relay publishes it). Identifiers are decrypted through src/services/pii-field (PII_ENCRYPTION_KEY) and
 * fingerprinted by the api-core chassis (ENTITY_FINGERPRINT_KEY + ENTITY_FINGERPRINT_KEY_ID); nothing raw is printed.
 *
 * Idempotent per version: each subject is handled in its own transaction holding the row lock; a subject that already
 * has an observation in the outbox is skipped, otherwise record_version = nextval('public.entity_observation_seq') and the
 * envelope is enqueued (UNIQUE (topic, event_key) makes a replay of the same version a no-op). Re-running emits nothing.
 *
 * Run (from apps/dopams-api, with DOPAMS_DATABASE_URL, PII_ENCRYPTION_KEY and the fingerprint key set):
 *   npx tsx scripts/emit-entity-observations.ts            # enqueue
 *   npx tsx scripts/emit-entity-observations.ts --dry-run  # count only
 */
import type { Pool } from "pg";
import { ENTITY_OBSERVED_TOPIC } from "@puda/api-core";
import { enqueueSubjectObservation, entityFingerprinter } from "../src/events/entity-observations";

export interface BackfillResult {
  subjects: number;
  emitted: number;
  skipped: number;
}

export async function emitSubjectObservations(pool: Pool, opts: { dryRun?: boolean } = {}): Promise<BackfillResult> {
  if (!entityFingerprinter()) throw new Error("ENTITY_FINGERPRINT_KEY and ENTITY_FINGERPRINT_KEY_ID must be set to emit entity observations");
  const ids = (await pool.query<{ subject_id: string }>("SELECT subject_id::text AS subject_id FROM subject_profile ORDER BY created_at, subject_id")).rows.map((r) => r.subject_id);
  const out: BackfillResult = { subjects: ids.length, emitted: 0, skipped: 0 };
  for (const id of ids) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const locked = await c.query("SELECT 1 FROM subject_profile WHERE subject_id = $1 FOR UPDATE", [id]);
      const seen = await c.query("SELECT 1 FROM public.event_outbox WHERE topic = $1 AND ordering_key = $2 LIMIT 1", [ENTITY_OBSERVED_TOPIC, `dopams:subject:${id}`]);
      if (!locked.rowCount || seen.rowCount || opts.dryRun) {
        await c.query("ROLLBACK");
        if (locked.rowCount && !seen.rowCount) out.emitted++;
        else out.skipped++;
        continue;
      }
      const v = await enqueueSubjectObservation(c, id, { actorSub: null });
      await c.query("COMMIT");
      if (v === null) out.skipped++;
      else out.emitted++;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw new Error(`subject ${id}: ${(e as Error).message}`);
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
      const r = await emitSubjectObservations(pool, { dryRun });
      console.log(`${dryRun ? "[dry-run] would emit" : "emitted"} ${r.emitted} entity.observed.v1 of ${r.subjects} subjects (${r.skipped} already observed)`);
    } finally {
      await pool.end();
    }
  })().catch((e) => {
    console.error(`emit-entity-observations failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
