// FR-014 constants (LLD FR-014 §1 D-1..D-9, D-14, D-17; CAV-003). The analytics side holds the same values in
// services/analytics/kavach_analytics/recommend.py.
export const DEFAULT_TOP_N = 10;
export const MAX_TOP_N = 50;
export const MAX_OFFICERS_PER_CELL = 4;
export const MAX_VEHICLES_PER_CELL = 2;
export const LOOKBACK_DAYS = 56;
export const HALF_LIFE_DAYS = 14;
export const CELL_DEG = 0.01;
/** D-8: the current shift and shifts starting within the next 24 h are plannable (UX Q-012). */
export const PLAN_HORIZON_HOURS = 24;
/** §5.1 step 5: AN-005 call timeout; Retry-After on ANALYTICS_UNAVAILABLE. */
export const ANALYTICS_TIMEOUT_MS = 10_000;
export const RETRY_AFTER_S = 30;
/** D-17 / §5.1a: the worker scheduler's requester id (ai_output.requested_by) and its analytics actor. */
export const SCHEDULER_REQUESTER = "system:kavach:patrol-scheduler";
export const SCHEDULER_ANALYTICS_ACTOR = "system:patrol-scheduler" as const;
/** D-17: the requesting role (a district crime analyst). SP/CP and above never request; they sign (rank ≥ 4). */
export const ANALYST_ROLE = "analyst";
/** API-KAV-REC-004 roles: district level and above (auth-matrix AUTH-KAV-REC-004). */
export const ISSUE_ROLES = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp"] as const;
/** API-KAV-REC-002/003 roles (auth-matrix AUTH-KAV-REC-002/003). */
export const READ_ROLES = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp", "sdpo", "acp", "ci", "sho", "analyst"] as const;
/** API-KAV-REC-001: every role reaches the handler so that a non-analyst gets the contract's 403 FORBIDDEN after auth. */
export const OUTPUT_TYPE = "PATROL_RECOMMENDATION";
export const KDE_MODEL = "hotspot_kde";
/** recommend.py run_compute fallback when the serving version has no params.bandwidth_m */
export const DEFAULT_BANDWIDTH_M = 500;
