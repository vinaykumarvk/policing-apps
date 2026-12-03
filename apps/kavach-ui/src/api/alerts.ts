// SCR-006 / SCR-007 data (LLD FR-011 §9.3, §9.4; API-KAV-ALERT-001..007; SM-ALERT).
import { apiFetch, qs } from "./client";

export interface AlertRule {
  ruleId: string;
  name: string;
  nodePath: string;
  areaPath?: string | null;
  areaGeom?: unknown;
  crimeHeads: string[];
  windowMinutes: number;
  threshold: number;
  enabled: boolean;
  ownerUserId: string;
  editable?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AlertRuleInput {
  name: string;
  nodePath: string;
  crimeHeads: string[];
  windowMinutes: number;
  threshold: number;
  enabled: boolean;
}

export type AlertStatus = "OPEN" | "ACKNOWLEDGED" | "CLOSED";
export type AlertSource = "RULE" | "ANOMALY";

export interface Alert {
  alertId: string;
  source: AlertSource;
  ruleId?: string | null;
  ruleName?: string | null;
  nodePath: string;
  crimeHeadCd?: string | null;
  observedCount?: number | null;
  windowFrom?: string | null;
  windowTo?: string | null;
  status: AlertStatus;
  acknowledgedBy?: string | null;
  acknowledgedAt?: string | null;
  closedBy?: string | null;
  closedAt?: string | null;
  ruleThreshold?: number | null;
  ruleWindowMinutes?: number | null;
  raisedAt: string;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string | null;
}

export function fetchRules(cursor?: string | null): Promise<Page<AlertRule>> {
  return apiFetch<Page<AlertRule>>(`/v1/alert-rules${qs({ limit: 100, cursor })}`);
}

export function createRule(body: AlertRuleInput): Promise<AlertRule> {
  return apiFetch<AlertRule>("/v1/alert-rules", { method: "POST", body: JSON.stringify(body) });
}

export function updateRule(ruleId: string, body: Partial<Omit<AlertRuleInput, "nodePath">>): Promise<AlertRule> {
  return apiFetch<AlertRule>(`/v1/alert-rules/${encodeURIComponent(ruleId)}`, { method: "PATCH", body: JSON.stringify(body) });
}

export interface AlertFilters {
  status?: AlertStatus | "";
  source?: AlertSource | "";
  crimeHead?: string;
  nodePath?: string;
}

export function fetchAlerts(f: AlertFilters, cursor?: string | null, limit = 50): Promise<Page<Alert>> {
  return apiFetch<Page<Alert>>(`/v1/alerts${qs({ status: f.status, source: f.source, crimeHead: f.crimeHead, nodePath: f.nodePath, limit, cursor })}`);
}

export function acknowledgeAlert(alertId: string): Promise<Alert> {
  return apiFetch<Alert>(`/v1/alerts/${encodeURIComponent(alertId)}/acknowledge`, { method: "POST" });
}

export function closeAlert(alertId: string): Promise<Alert> {
  return apiFetch<Alert>(`/v1/alerts/${encodeURIComponent(alertId)}/close`, { method: "POST" });
}
