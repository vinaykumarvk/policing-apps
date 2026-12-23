/** Retention enforcement against the real schema: only an enabled state-wide content_item policy may mark content. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { query } from "../db";
import { buildTestApp, type TestApp } from "../test-helpers";
import { enforceRetention, flagNearingExpiry, getRetentionDashboardStats } from "../services/retention-enforcer";

describe("retention enforcer", () => {
  let app: TestApp | undefined;
  let dbReady = false;
  const old = randomUUID(), nearing = randomUUID(), fresh = randomUUID();
  const ids = [old, nearing, fresh];

  const flags = async (id: string) => {
    const r = await query(`SELECT retention_expiry_warning AS warn, auto_purge_eligible AS purge FROM content_item WHERE content_id = $1`, [id]);
    return r.rows[0];
  };

  beforeAll(async () => {
    app = await buildTestApp();
    try { await query("SELECT 1"); dbReady = true; } catch { dbReady = false; }
    if (!dbReady) return;
    for (const [id, days] of [[old, 5000], [nearing, 3990], [fresh, 0]] as const) {
      await query(
        `INSERT INTO content_item (content_id, platform, content_text, created_at) VALUES ($1, 'Twitter', 'retention test', NOW() - ($2 || ' days')::interval)`,
        [id, days],
      );
    }
  });
  beforeEach((ctx) => { if (!dbReady) ctx.skip(); });
  afterAll(async () => {
    if (dbReady) {
      await query(`DELETE FROM data_retention_policy WHERE table_name = 'content_item'`);
      await query(`DELETE FROM content_item WHERE content_id = ANY($1)`, [ids]);
    }
    await app?.close();
  });

  it("the notification and audit_log policies never mark content", async () => {
    const p = await query(`SELECT table_name FROM data_retention_policy WHERE enabled = TRUE AND table_name = 'notification'`);
    expect(p.rows).toHaveLength(1);
    expect(await flagNearingExpiry()).toBe(0);
    expect(await enforceRetention()).toBe(0);
    for (const id of ids) expect(await flags(id)).toEqual({ warn: false, purge: false });
  });

  it("a content_item policy marks expired and nearing content only", async () => {
    await query(`INSERT INTO data_retention_policy (table_name, retention_days, date_column, enabled, nearing_expiry_days) VALUES ('content_item', 4000, 'created_at', TRUE, 30)`);
    await flagNearingExpiry();
    await enforceRetention();
    expect(await flags(old)).toEqual({ warn: false, purge: true });
    expect(await flags(nearing)).toEqual({ warn: true, purge: false });
    expect(await flags(fresh)).toEqual({ warn: false, purge: false });
  });

  it("the dashboard query matches the schema", async () => {
    expect((await getRetentionDashboardStats()).totalPolicies).toBeGreaterThan(0);
  });
});
