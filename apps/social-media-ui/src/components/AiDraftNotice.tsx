/**
 * PPB-005 / AM-PPB005: the "AI suggestion — pending review" badge and panel of an AI draft alert.
 * Pending: explains why actions are blocked and opens the classification sign-off (CONCUR promotes the alert, REJECT
 * dismisses it with the basis). Rejected: shows the dismissal reason. Labels are bilingual (EN + the officer's regional
 * language, Telugu for this app); buttons use t(). Mobile-first styles in ai-draft.css.
 */
import { useTranslation } from "react-i18next";
import { Button } from "@puda/shared";
import { Bilingual } from "../Bilingual";
import { aiDraftView, type AiDraftFields } from "../ai-draft";
import "./ai-draft.css";

export function AiDraftBadge({ alert }: { alert: AiDraftFields | null | undefined }) {
  const view = aiDraftView(alert);
  if (view === "none") return null;
  return (
    <span className={`badge ai-draft-badge ai-draft-badge--${view}`} data-testid="ai-draft-badge">
      <Bilingual tKey={view === "rejected" ? "ai_draft.rejected_badge" : "ai_draft.badge"} variant="inline" />
    </span>
  );
}

type PanelProps = {
  alert: AiDraftFields & { ai_draft_resolution_reason?: string | null };
  isOffline: boolean;
  onReview: (decision: "CONCUR" | "REJECT") => void;
};

export function AiDraftPanel({ alert, isOffline, onReview }: PanelProps) {
  const { t } = useTranslation();
  const view = aiDraftView(alert);
  if (view === "none") return null;
  if (view === "rejected") {
    return (
      <section className="ai-draft-panel ai-draft-panel--rejected" aria-labelledby="ai-draft-title">
        <h2 id="ai-draft-title" className="ai-draft-panel__title"><Bilingual tKey="ai_draft.rejected_title" /></h2>
        {alert.ai_draft_resolution_reason ? (
          <p className="ai-draft-panel__reason">
            <span className="ai-draft-panel__label"><Bilingual tKey="ai_draft.rejected_reason" /></span>
            <span className="ai-draft-panel__value">{alert.ai_draft_resolution_reason}</span>
          </p>
        ) : null}
      </section>
    );
  }
  return (
    <section className="ai-draft-panel" aria-labelledby="ai-draft-title" role="region">
      <h2 id="ai-draft-title" className="ai-draft-panel__title"><Bilingual tKey="ai_draft.panel_title" /></h2>
      <p className="ai-draft-panel__text">{t("ai_draft.explainer")}</p>
      <div className="ai-draft-panel__actions">
        <Button className="ai-draft-panel__btn" onClick={() => onReview("CONCUR")} disabled={isOffline}>
          {t("ai_draft.review_signoff")}
        </Button>
        <Button className="ai-draft-panel__btn" variant="danger" onClick={() => onReview("REJECT")} disabled={isOffline}>
          {t("ai_draft.reject")}
        </Button>
      </div>
      {isOffline ? <p className="ai-draft-panel__hint" role="status">{t("signoff.offline")}</p> : null}
    </section>
  );
}
