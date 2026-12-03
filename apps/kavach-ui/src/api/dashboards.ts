// SCR-008 data (LLD FR-011 §6, §7; API-KAV-DASH-001, API-KAV-AN-001, API-KAV-AN-002).
import { apiFetch, qs, type Provenance } from "./client";

export type DashboardLevel = "STATE" | "RANGE" | "DISTRICT" | "SUB_DIVISION" | "CIRCLE" | "POLICE_STATION";

export interface KpiTile {
  kpi: string;
  value: unknown;
  baseline?: unknown;
  labelKey?: string;
}

export interface Dashboard {
  level: DashboardLevel;
  nodePath: string;
  tiles: KpiTile[];
  provenance: Provenance;
}

export interface TrendWeek {
  weekStart: string;
  count: number;
  trend?: number | null;
  seasonal?: number | null;
  resid?: number | null;
}

export interface ForecastWeek {
  weekStart: string;
  predicted: number;
  lower80: number | null;
  upper80: number | null;
}

export interface TrendResponse {
  nodePath: string;
  crimeHead: string;
  weeks: TrendWeek[];
  forecast: ForecastWeek[];
  forecastScope: {
    level: "OWN_DISTRICT" | "CONTAINING_DISTRICT" | "NONE";
    districtPath: string | null;
    districtNameEn?: string | null;
    districtNameTe?: string | null;
    labelKey?: string;
  };
  provenance: Provenance;
}

export interface Anomaly {
  psCd: string;
  crimeHeadCd: string;
  weekStart: string;
  score: number;
  isAnomaly: boolean;
}

export function fetchDashboard(level: DashboardLevel, nodePath: string, from: string, to: string): Promise<Dashboard> {
  return apiFetch<Dashboard>(`/v1/dashboards/${encodeURIComponent(level)}${qs({ nodePath, from, to })}`);
}

export function fetchTrends(nodePath: string, crimeHead: string, weeks = 26): Promise<TrendResponse> {
  return apiFetch<TrendResponse>(`/v1/analytics/trends${qs({ nodePath, crimeHead, weeks })}`);
}

export function fetchAnomalies(areaPath: string, limit = 5): Promise<{ items: Anomaly[]; provenance: Provenance; nextCursor?: string | null }> {
  return apiFetch(`/v1/analytics/anomalies${qs({ areaPath, limit })}`);
}

/** Dashboard level of a hierarchy level (COMMISSIONERATE is shown as RANGE; STATEWIDE_UNIT has no dashboard). */
export function dashboardLevelOf(level: string | null | undefined): DashboardLevel | null {
  if (level === "COMMISSIONERATE") return "RANGE";
  if (level === "STATE" || level === "RANGE" || level === "DISTRICT" || level === "SUB_DIVISION" || level === "CIRCLE" || level === "POLICE_STATION") return level;
  return null;
}

/** IST calendar date (YYYY-MM-DD) of an instant. */
export function istDate(d: Date): string {
  return new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
}
