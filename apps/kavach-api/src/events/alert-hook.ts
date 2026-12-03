// Alert-rule hook seam (LLD FR-009 §5.1): FR-011 registers the implementation; it runs INSIDE the store transaction
// (fir_event + alert writes + consumed_event commit or roll back together) and only for a newly inserted fir_event row.
import type { PoolClient } from "pg";

export interface FirEventRow {
  fir_id: number;
  record_version: number;
  registered_at_utc: Date;
  occurred_at_utc: Date | null;
  ps_cd: string;
  node_path: string;
  crime_head_cd: string;
  lon: number | null;
  lat: number | null;
  geo_precision: "OCCURRENCE" | "STATION" | "NONE";
}

export interface AlertRuleHook {
  onFirEvent(client: PoolClient, row: FirEventRow): Promise<void>;
}

/** used until FR-011 registers its hook */
export const noopAlertHook: AlertRuleHook = {
  async onFirEvent() {},
};
