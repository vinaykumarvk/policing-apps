/**
 * PPB-005 / AM-PPB005: an alert auto-created from an AI classification that no officer has signed off is an AI DRAFT
 * ("AI suggestion — pending review"). The API refuses every action on it (409 AI_GATE_SIGNOFF_REQUIRED with an
 * `aiDraft` object) until the classification is signed off through POST /api/v1/alerts/:id/ai-draft/signoff.
 * Pure helpers so the screens and their unit tests share one rule (no React / DOM here).
 */
export type AiDraftFields = {
  is_ai_draft?: boolean | null;
  ai_draft_resolution?: "SIGNED_OFF" | "REJECTED" | null;
};

export type AiDraftView = "none" | "pending" | "rejected";

/** pending: actions blocked, sign-off offered; rejected: dismissed for good; none: a normal alert. */
export function aiDraftView(a: AiDraftFields | null | undefined): AiDraftView {
  if (!a || a.is_ai_draft !== true) return "none";
  return a.ai_draft_resolution === "REJECTED" ? "rejected" : "pending";
}

/** Whether alert actions (assign, escalate, transition, convert, export, share, close) may be offered. */
export function alertActionsAllowed(a: AiDraftFields | null | undefined): boolean {
  return aiDraftView(a) === "none";
}

/** The sign-off wrapper of a draft alert (API-LEG-012). */
export function aiDraftSignoffUrl(apiBaseUrl: string, alertId: string): string {
  return `${apiBaseUrl}/api/v1/alerts/${encodeURIComponent(alertId)}/ai-draft/signoff`;
}

/** A 409 refusal body because the alert is an AI draft (not a "needs your decision" response). */
export function isAiDraftRefusal(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const b = body as { error?: unknown; aiDraft?: unknown };
  return b.error === "AI_GATE_SIGNOFF_REQUIRED" && !!b.aiDraft && typeof b.aiDraft === "object";
}

/** Locale keys the draft UI uses (asserted present in en / hi / pa / te by the unit test). */
export const AI_DRAFT_KEYS = [
  "ai_draft.badge",
  "ai_draft.panel_title",
  "ai_draft.explainer",
  "ai_draft.review_signoff",
  "ai_draft.reject",
  "ai_draft.signoff_title",
  "ai_draft.signoff_summary",
  "ai_draft.actions_blocked",
  "ai_draft.rejected_badge",
  "ai_draft.rejected_title",
  "ai_draft.rejected_reason",
  "ai_draft.signed_off",
  "errors.ai_draft_pending",
] as const;
