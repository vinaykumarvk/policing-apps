// TS-FR008-INT-01 (registry part) — FR-008-tests TC-018 (CAV-B10, D-12) and TC-019. Real Postgres (TH-DB-READY).
// TC-018's kavach row joins the registry in P09 (FR-008 §16 step 6, phased plan P07 files_expected.deferred); here the
// assertion is the D-12 mechanism itself: every code registry entry is mirrored exactly and passes the live CHECKs.
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPlatformAppRegistry, type PlatformAppDefinition } from "../app-registry";
import { syncAppRegistry } from "../seed/app-registry-sync";
import { cloneDb } from "./fr008-helpers";

let db: Awaited<ReturnType<typeof cloneDb>>;
let pool: Pool;

beforeAll(async () => {
  db = await cloneDb("registry");
  pool = db.pool;
});
afterAll(async () => {
  await db?.drop();
});

interface Row {
  app_id: string;
  module: string;
  domain: string;
  label: string;
  state: string;
  launch_url: string | null;
  platform_claim_gate_status: string;
  server_side_claims_enforced: boolean;
  gate_evidence_ref: string;
}

describe("TC-018 app registry synchronised from code at migrate (D-12)", () => {
  it("every DEFAULT_PLATFORM_APPS entry is mirrored with its gate fields", async () => {
    const apps = createPlatformAppRegistry();
    const rows = (await pool.query<Row>("SELECT * FROM platform.app_registry ORDER BY app_id")).rows;
    expect(rows.map((r) => r.app_id)).toEqual(apps.map((a) => a.id).sort());
    for (const app of apps) {
      const row = rows.find((r) => r.app_id === app.id)!;
      expect(row).toMatchObject({
        module: app.module,
        domain: app.domain,
        label: app.label,
        state: app.state,
        launch_url: app.launch_url ?? null,
        platform_claim_gate_status: app.platform_claim_gate.status,
        server_side_claims_enforced: app.platform_claim_gate.server_side_enforced,
        gate_evidence_ref: app.platform_claim_gate.evidence_ref,
      });
    }
    const launchable = rows.filter((r) => r.launch_url !== null);
    expect(launchable.length).toBeGreaterThan(0);
    expect(launchable.every((r) => r.platform_claim_gate_status === "passed" && r.server_side_claims_enforced)).toBe(true);
  });

  it("is idempotent and leaves rows that are not in code untouched", async () => {
    await pool.query(
      `INSERT INTO platform.app_registry (app_id, module, domain, label, state, description, launch_url, status_reason_code,
         platform_claim_gate_status, server_side_claims_enforced, gate_evidence_ref, gate_checked_at)
       VALUES ('legacy-x', 'x', 'x', 'X', 'planned', 'not in code', NULL, 'APP_NOT_LAUNCHABLE', 'pending', false, 'n/a', now())`,
    );
    const before = await pool.query("SELECT count(*)::int AS n FROM platform.app_registry");
    await syncAppRegistry(pool, { log: () => undefined });
    const after = await pool.query("SELECT count(*)::int AS n FROM platform.app_registry");
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect((await pool.query("SELECT 1 FROM platform.app_registry WHERE app_id = 'legacy-x'")).rowCount).toBe(1);
  });
});

describe("TC-019 the live CHECK blocks a bad entry", () => {
  it("planned app with a launch_url → 23514, no partial rows", async () => {
    const good = createPlatformAppRegistry()[0];
    const bad: PlatformAppDefinition = {
      ...good,
      id: "x-bad",
      state: "planned",
      launch_url: "/domains/x",
    };
    const fresh: PlatformAppDefinition = { ...good, id: "x-fresh-first" };
    await expect(syncAppRegistry(pool, { apps: [fresh, bad], log: () => undefined })).rejects.toMatchObject({ code: "23514" });
    const rows = await pool.query("SELECT app_id FROM platform.app_registry WHERE app_id IN ('x-bad', 'x-fresh-first')");
    expect(rows.rowCount).toBe(0);
  });
});
