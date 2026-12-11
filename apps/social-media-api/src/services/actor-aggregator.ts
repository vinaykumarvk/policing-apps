import { getClient, query } from "../db";
import { enqueueActorObservation, type ObservationContext } from "../events/entity-observations";
import { kickOutboxRelay } from "../events/event-relay";

export interface Actor {
  actor_id: string;
  handles: Array<{ platform: string; handle: string }>;
  display_name: string | null;
  risk_score: number;
  total_flagged_posts: number;
  is_repeat_offender: boolean;
  first_seen_at: string;
  last_seen_at: string;
  created_at: string;
}

export interface UpsertActorResult {
  actorId: string;
  /** true when a new actor_account row was inserted */
  created: boolean;
}

/**
 * Find an existing actor by matching the given platform+handle in the handles JSONB array.
 * If not found, create a new actor record. Returns the actor_id and whether it was created.
 * ADR-006 D-P5-2: one transaction (serialised per platform+handle by a transaction advisory lock) that also enqueues
 * entity.observed.v1 when the actor's identity changed (created, or display_name set for the first time).
 */
export async function upsertActor(
  platform: string,
  handle: string,
  name?: string,
  ctx: ObservationContext = {},
): Promise<UpsertActorResult> {
  const client = await getClient();
  let out: UpsertActorResult;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`actor-handle:${platform}:${handle}`]);
    // Search for existing actor with this handle on this platform
    const existing = await client.query(
      `SELECT actor_id, display_name FROM actor_account
       WHERE handles @> $1::jsonb
       ORDER BY first_seen_at, actor_id LIMIT 1`,
      [JSON.stringify([{ platform, handle }])],
    );

    if (existing.rows.length > 0) {
      const actorId = existing.rows[0].actor_id as string;
      // Update display_name if provided and not already set
      if (name) {
        await client.query(
          `UPDATE actor_account SET display_name = COALESCE(display_name, $1), last_seen_at = NOW()
           WHERE actor_id = $2`,
          [name, actorId],
        );
        if (existing.rows[0].display_name == null) await enqueueActorObservation(client, actorId, ctx);
      }
      out = { actorId, created: false };
    } else {
      // Create new actor
      const result = await client.query(
        `INSERT INTO actor_account (handles, display_name, first_seen_at, last_seen_at)
         VALUES ($1, $2, NOW(), NOW())
         RETURNING actor_id`,
        [JSON.stringify([{ platform, handle }]), name || null],
      );
      out = { actorId: result.rows[0].actor_id as string, created: true };
      await enqueueActorObservation(client, out.actorId, ctx);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  kickOutboxRelay();
  return out;
}

/**
 * Link a content_item to an actor by setting actor_id on the content row.
 */
export async function linkContentToActor(contentId: string, actorId: string): Promise<void> {
  await query(
    `UPDATE content_item SET actor_id = $1 WHERE content_id = $2`,
    [actorId, contentId],
  );
}

/**
 * Recalculate actor statistics: count flagged posts and set is_repeat_offender
 * if the actor has 3 or more flagged posts.
 */
export async function updateActorStats(actorId: string): Promise<{ totalFlaggedPosts: number; isRepeatOffender: boolean }> {
  const countResult = await query(
    `SELECT COUNT(*)::int AS total
     FROM content_item
     WHERE actor_id = $1 AND threat_score >= 0.5`,
    [actorId],
  );
  const totalFlaggedPosts: number = countResult.rows[0]?.total ?? 0;
  const isRepeatOffender = totalFlaggedPosts >= 3;

  await query(
    `UPDATE actor_account
     SET total_flagged_posts = $1, is_repeat_offender = $2, last_seen_at = NOW()
     WHERE actor_id = $3`,
    [totalFlaggedPosts, isRepeatOffender, actorId],
  );

  return { totalFlaggedPosts, isRepeatOffender };
}

/**
 * Cross-platform link: merge the handles of actorIdB into actorIdA (the survivor).
 * Survivor is chosen by earliest first_seen_at. FK references on content_item are reassigned.
 * ActorIdB is soft-deleted (is_active = false).
 */
export async function crossPlatformLink(actorIdA: string, actorIdB: string, ctx: ObservationContext = {}): Promise<{ survivorId: string; absorbedId: string }> {
  const client = await getClient();
  try {
    await client.query("BEGIN");

    const actorsResult = await client.query(
      `SELECT actor_id, handles, display_name, first_seen_at
       FROM actor_account WHERE actor_id = ANY($1::uuid[])`,
      [[actorIdA, actorIdB]],
    );

    const actorA = actorsResult.rows.find((r: Record<string, unknown>) => r.actor_id === actorIdA);
    const actorB = actorsResult.rows.find((r: Record<string, unknown>) => r.actor_id === actorIdB);

    if (!actorA) throw Object.assign(new Error("Actor A not found"), { code: "ACTOR_A_NOT_FOUND" });
    if (!actorB) throw Object.assign(new Error("Actor B not found"), { code: "ACTOR_B_NOT_FOUND" });

    // Survivor = earliest first_seen_at
    const survivorRow = new Date(actorA.first_seen_at) <= new Date(actorB.first_seen_at) ? actorA : actorB;
    const absorbedRow = survivorRow.actor_id === actorIdA ? actorB : actorA;
    const survivorId: string = survivorRow.actor_id;
    const absorbedId: string = absorbedRow.actor_id;

    // Merge handles arrays, deduplicating on platform+handle
    const survivorHandles: Array<{ platform: string; handle: string }> =
      Array.isArray(survivorRow.handles) ? survivorRow.handles : [];
    const absorbedHandles: Array<{ platform: string; handle: string }> =
      Array.isArray(absorbedRow.handles) ? absorbedRow.handles : [];

    const mergedHandlesMap = new Map<string, { platform: string; handle: string }>();
    for (const h of [...survivorHandles, ...absorbedHandles]) {
      const key = `${h.platform}:${h.handle}`;
      if (!mergedHandlesMap.has(key)) {
        mergedHandlesMap.set(key, h);
      }
    }
    const mergedHandles = Array.from(mergedHandlesMap.values());

    // Update survivor
    await client.query(
      `UPDATE actor_account
       SET handles = $1, display_name = COALESCE(display_name, $2),
           first_seen_at = LEAST(first_seen_at, $3), last_seen_at = NOW()
       WHERE actor_id = $4`,
      [JSON.stringify(mergedHandles), absorbedRow.display_name, absorbedRow.first_seen_at, survivorId],
    );

    // Reassign content_item references
    await client.query(
      `UPDATE content_item SET actor_id = $1 WHERE actor_id = $2`,
      [survivorId, absorbedId],
    );

    // Soft-delete absorbed actor
    await client.query(
      `UPDATE actor_account SET is_active = FALSE WHERE actor_id = $1`,
      [absorbedId],
    );

    // ADR-006 D-P5-2: survivor with the merged handles, absorbed actor withdrawn — in the link transaction
    await enqueueActorObservation(client, survivorId, ctx);
    await enqueueActorObservation(client, absorbedId, ctx);

    await client.query("COMMIT");
    kickOutboxRelay();
    return { survivorId, absorbedId };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
