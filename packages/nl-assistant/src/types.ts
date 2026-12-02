/** NL Assistant shared types */

export interface QueryMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  data?: Record<string, unknown>[];
  citations?: Citation[];
  source?: "LLM" | "REGEX" | "NONE";
  executionTimeMs?: number;
  timestamp: number;
  /** KAVACH answer details (LLD FR-004 §12.1); absent for PUDA */
  kavach?: KavachAnswer;
}

/** KAVACH citation (FR-005 renders these; shape kept open here). */
export interface KavachCitation {
  n: number;
  chunkId: string;
  documentId?: string;
  title?: string;
  page?: number;
  excerpt?: string;
}

export interface KavachTraceStep {
  step: string;
  startedAt: string;
  durationMs: number;
  detail?: Record<string, unknown>;
}

export interface KavachAnswer {
  queryId: string;
  route: "SQL" | "DOCS" | "BOTH";
  routeReason: string | null;
  sql: string | null;
  rationale: string | null;
  rowCount: number | null;
  truncated: boolean;
  citations: KavachCitation[];
  trace: KavachTraceStep[];
  promptVersion: string;
  model: string;
  latencyMs: number;
  language: "en" | "te";
  notices: string[];
  error?: { code: string; reason?: string; requestId?: string; retryAfterS?: number };
}

export interface Citation {
  type: string;
  id: string;
  label: string;
}

export interface AgentAction {
  actionType: string;
  instruction: string;
  targetSelector?: string;
  classification: "SAFE" | "MUTATION";
  wasBlocked?: boolean;
  userConfirmed?: boolean;
}

export interface FeatureFlags {
  nl_query: boolean;
  page_agent: boolean;
}

export interface AssistantConfig {
  appId: string;
  userType: string;
  apiBaseUrl: string;
  authHeaders: Record<string, string>;
  isOffline: boolean;
  locale?: string;
}

export type AssistantTab = "query" | "agent";
