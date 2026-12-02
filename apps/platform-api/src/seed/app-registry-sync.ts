// platform.app_registry is synchronised from code at every migrate run (LLD FR-008 §6.4, D-12; CAV-B10).
// Code (DEFAULT_PLATFORM_APPS, validated by validateAppRegistry) stays the source of truth; the table is a validated
// mirror, so its CHECK constraints (launch_requires_platform_claim_gate_ck, inactive_apps_do_not_launch_ck, …) vet
// every entry. One transaction: a CHECK violation (23514) aborts the migrate run. Rows not in code are untouched.
import type { Pool } from "pg";
import { createPlatformAppRegistry, type PlatformAppDefinition } from "../app-registry";

export interface SyncAppRegistryOptions {
  /** Defaults to the validated code registry. Tests pass deliberately bad entries (TC-019). */
  apps?: readonly PlatformAppDefinition[];
  log?: (m: string) => void;
}

export async function syncAppRegistry(pool: Pool, options: SyncAppRegistryOptions = {}): Promise<number> {
  const log = options.log ?? ((m: string) => console.log(m));
  const apps = options.apps ?? createPlatformAppRegistry();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const app of apps) {
      await client.query(
        `INSERT INTO platform.app_registry (app_id, module, domain, label, state, description, launch_url, status_reason_code,
           platform_claim_gate_status, server_side_claims_enforced, gate_evidence_ref, gate_checked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz)
         ON CONFLICT (app_id) DO UPDATE SET module = EXCLUDED.module, domain = EXCLUDED.domain, label = EXCLUDED.label,
           state = EXCLUDED.state, description = EXCLUDED.description, launch_url = EXCLUDED.launch_url,
           status_reason_code = EXCLUDED.status_reason_code, platform_claim_gate_status = EXCLUDED.platform_claim_gate_status,
           server_side_claims_enforced = EXCLUDED.server_side_claims_enforced, gate_evidence_ref = EXCLUDED.gate_evidence_ref,
           gate_checked_at = EXCLUDED.gate_checked_at, updated_at = now()`,
        [
          app.id,
          app.module,
          app.domain,
          app.label,
          app.state,
          app.description,
          app.launch_url ?? null,
          app.status_reason_code,
          app.platform_claim_gate.status,
          app.platform_claim_gate.server_side_enforced,
          app.platform_claim_gate.evidence_ref,
          app.platform_claim_gate.checked_at,
        ],
      );
    }
    await client.query("COMMIT");
    log(`[SEED] app_registry: ${apps.length} entries synchronised`);
    return apps.length;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
