/** FR-05 AC-01: the MR file scanner reads mr_upload with the columns the table has. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { query } from "../db";
import { buildTestApp, type TestApp } from "../test-helpers";
import { scanMrFiles } from "../sla-scheduler";

describe("MR file scanner", () => {
  let app: TestApp | undefined;
  let dbReady = false;
  const id = randomUUID();

  beforeAll(async () => {
    app = await buildTestApp();
    try { await query("SELECT 1"); dbReady = true; } catch { dbReady = false; }
  });
  beforeEach((ctx) => { if (!dbReady) ctx.skip(); });
  afterAll(async () => {
    if (dbReady) await query(`DELETE FROM mr_upload WHERE file_id = $1`, [id]);
    await app?.close();
  });

  it("moves a pending file to DETECTED", async () => {
    await query(`INSERT INTO mr_upload (file_id, file_name, file_path, created_at) VALUES ($1, 'mr.pdf', '/tmp/mr.pdf', NOW() - INTERVAL '10 years')`, [id]);
    await scanMrFiles();
    const r = await query(`SELECT processing_status, started_at FROM mr_upload WHERE file_id = $1`, [id]);
    expect(r.rows[0].processing_status).toBe("DETECTED");
    expect(r.rows[0].started_at).not.toBeNull();
  });
});
