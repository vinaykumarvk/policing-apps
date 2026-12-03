// SCR-011 data (LLD FR-014 §5, §8.1; API-KAV-REC-001..004; SM-RECOMMENDATION). Same-origin cookie session; errors are
// KavachApiError (code, reason, retryAfterSeconds, details — CONFLICT carries details.recommendationId or
// details.noCandidateCells). Shift windows and risk words are client mirrors of LLD D-7 / D-8 / D-14; the server decides.
import { apiFetch, qs, type Provenance } from "./client";

export type Shift = "MORNING" | "EVENING" | "NIGHT";
export const SHIFTS: readonly Shift[] = ["MORNING", "EVENING", "NIGHT"];
export type RecommendationStatus = "PENDING_SIGNOFF" | "SIGNED" | "REJECTED" | "EXPIRED" | "ISSUED";

export interface Reason {
  code: string;
  [k: string]: unknown;
}

export interface RecommendationArea {
  rankNo: number;
  psCd: string;
  cellGeom: { type: string; coordinates: unknown } | null;
  predictedRisk: number;
  beatOfficers: number;
  vehicles: number;
  originalBeatOfficers?: number | null;
  originalVehicles?: number | null;
  reasons: Reason[];
}

export interface RecommendationStation {
  psCd: string;
  availableOfficers: number;
  availableVehicles: number;
  allocatedOfficers: number;
  allocatedVehicles: number;
  isSynthetic: boolean;
}

export interface RecommendationSignoff {
  signoffId?: string;
  signerUserId: string;
  signerRank?: string | null;
  signerDesignation?: string | null;
  decision: "CONCUR" | "MODIFY" | "REJECT";
  basis: string;
  signedAt: string;
}

export interface Recommendation {
  recommendationId: string;
  districtPath: string;
  shiftDate: string;
  shift: Shift;
  outputId: string;
  outputStatus?: string;
  status: RecommendationStatus;
  expiresAt: string;
  requestedBy?: string;
  areas: RecommendationArea[];
  stations?: RecommendationStation[];
  signoff?: RecommendationSignoff | null;
  issue?: { issuedBy: string; issuedAt: string; signoffId: string } | null;
  provenance: Provenance;
}

export interface RecommendationCreate {
  districtPath: string;
  shiftDate: string;
  shift: Shift;
  topN?: number;
}

export function createRecommendation(body: RecommendationCreate): Promise<Recommendation> {
  return apiFetch<Recommendation>("/v1/recommendations", { method: "POST", body: JSON.stringify(body) });
}

export function listRecommendations(p: { districtPath?: string; shiftDate?: string; shift?: Shift; status?: RecommendationStatus; limit?: number; cursor?: string | null }): Promise<{ items: Recommendation[]; nextCursor?: string | null }> {
  return apiFetch(`/v1/recommendations${qs({ districtPath: p.districtPath, shiftDate: p.shiftDate, shift: p.shift, status: p.status, limit: p.limit ?? 50, cursor: p.cursor })}`);
}

export function getRecommendation(id: string): Promise<Recommendation> {
  return apiFetch<Recommendation>(`/v1/recommendations/${encodeURIComponent(id)}`);
}

/** POST with no body: nothing from the client selects an output or a sign-off (AT-FR012-22). */
export function issueRecommendation(id: string): Promise<Recommendation> {
  return apiFetch<Recommendation>(`/v1/recommendations/${encodeURIComponent(id)}/issue`, { method: "POST" });
}

// ── client mirrors of the LLD rules ──
const IST_MS = 19_800_000;
const H = 3_600_000;
const START_HOUR: Record<Shift, number> = { MORNING: 6, EVENING: 14, NIGHT: 22 };

/** [start, end) of a shift as epoch ms (AMB-29, Asia/Kolkata; NIGHT runs to 06:00 the next day). */
export function shiftWindow(shiftDate: string, shift: Shift): { start: number; end: number } {
  const midnight = Date.parse(`${shiftDate}T00:00:00.000Z`) - IST_MS;
  const start = midnight + START_HOUR[shift] * H;
  return { start, end: start + 8 * H };
}

/** Current shift and its IST date (00:00–05:59 IST → NIGHT of the previous date). */
export function currentShift(now: number): { shiftDate: string; shift: Shift } {
  const local = new Date(now + IST_MS);
  const h = local.getUTCHours();
  const date = local.toISOString().slice(0, 10);
  if (h >= 6 && h < 14) return { shiftDate: date, shift: "MORNING" };
  if (h >= 14 && h < 22) return { shiftDate: date, shift: "EVENING" };
  if (h >= 22) return { shiftDate: date, shift: "NIGHT" };
  return { shiftDate: new Date(Date.parse(`${date}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10), shift: "NIGHT" };
}

/** D-8: null when plannable, else the validation key. */
export function shiftProblem(shiftDate: string, shift: Shift, now: number): "reco.validation_shift_past" | "reco.validation_shift_future" | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(shiftDate) || Number.isNaN(Date.parse(`${shiftDate}T00:00:00Z`))) return "reco.validation_shift_past";
  const w = shiftWindow(shiftDate, shift);
  if (w.end <= now) return "reco.validation_shift_past";
  if (w.start > now + 24 * H) return "reco.validation_shift_future";
  return null;
}

/** D-14 risk words. */
export function riskWordKey(risk: number): "reco.risk_high" | "reco.risk_medium" | "reco.risk_low" {
  if (risk >= 0.67) return "reco.risk_high";
  if (risk >= 0.34) return "reco.risk_medium";
  return "reco.risk_low";
}

/** Live plans block a new one (D-9). */
export const LIVE_STATUSES: readonly RecommendationStatus[] = ["PENDING_SIGNOFF", "SIGNED", "ISSUED"];
