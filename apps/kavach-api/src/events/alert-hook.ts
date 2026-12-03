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
  /** LLD FR-011 D-1 / F-014 KPI and grid facts (A-10) */
  fir_status_cd: string | null;
  final_report_at_utc: Date | null;
  arrest_at_utc: Date[];
  h3_r7: string | null;
  h3_r8: string | null;
}

export interface AlertRuleHook {
  onFirEvent(client: PoolClient, row: FirEventRow): Promise<void>;
}

/** used until FR-011 registers its hook */
export const noopAlertHook: AlertRuleHook = {
  async onFirEvent() {},
};
