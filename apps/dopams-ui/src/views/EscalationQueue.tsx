import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Button, useToast } from "@puda/shared";
import { apiBaseUrl } from "../types";
import EmptyState from "../components/EmptyState";
import SignoffDecisionForm, { type SignoffBody, type SignoffDecision } from "../components/SignoffDecisionForm";

type EscalationItem = {
  alert_id: string;
  alert_ref: string;
  title: string;
  priority: string;
  escalation_reason: string;
  requested_by_name: string;
  approval_requested_at: string;
  escalation_level: number;
};

type Props = { authHeaders: () => Record<string, string>; isOffline: boolean };

export default function EscalationQueue({ authHeaders, isOffline }: Props) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [queue, setQueue] = useState<EscalationItem[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchQueue = () => {
    fetch(`${apiBaseUrl}/api/v1/escalation/queue`, authHeaders())
      .then((r) => r.ok ? r.json() : { queue: [] })
      .then((data) => setQueue(data.queue || []))
      .catch(() => setQueue([]))
      .finally(() => setLoading(false));
  };

  useEffect(() => { fetchQueue(); }, [authHeaders]);

  /** SCR-017: Approve / Reject open the decision sheet with the tapped decision; the basis is required (D-2 / D-3). */
  const [deciding, setDeciding] = useState<{ item: EscalationItem; decision: SignoffDecision } | null>(null);

  const submitDecision = (alertId: string) => (body: SignoffBody) =>
    fetch(`${apiBaseUrl}/api/v1/alerts/${alertId}/escalation/${body.decision === "REJECT" ? "reject" : "approve"}`, {
      ...authHeaders(),
      method: "POST",
      body: JSON.stringify(body),
    });

  if (loading) return <div className="loading-center">{t("common.loading")}</div>;

  return (
    <>
      <div className="page__header">
        <h1>{t("escalation.title")}</h1>
        <p className="subtitle">{t("escalation.subtitle")}</p>
      </div>
      {queue.length === 0 ? (
        <EmptyState icon="inbox" title={t("escalation.no_pending")} />
      ) : (
        <div className="table-scroll">
        <table className="entity-table">
          <thead>
            <tr>
              <th>{t("common.title")}</th>
              <th>{t("alerts.priority")}</th>
              <th>{t("escalation.reason")}</th>
              <th>{t("escalation.requested_by")}</th>
              <th>{t("escalation.level")}</th>
              <th>{t("models.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {queue.map((item) => (
              <tr key={item.alert_id}>
                <td data-label={t("common.title")}>{item.title}</td>
                <td data-label={t("alerts.priority")}>
                  <span className={`badge badge--${item.priority?.toLowerCase() || "default"}`}>{item.priority}</span>
                </td>
                <td data-label={t("escalation.reason")}>{item.escalation_reason}</td>
                <td data-label={t("escalation.requested_by")}>{item.requested_by_name}</td>
                <td data-label={t("escalation.level")}>{item.escalation_level}</td>
                <td data-label={t("models.actions")}>
                  <div className="signoff-review-row__actions">
                    <Button size="sm" onClick={() => setDeciding({ item, decision: "CONCUR" })} disabled={isOffline}>{t("escalation.approve")}</Button>
                    <Button size="sm" variant="secondary" onClick={() => setDeciding({ item, decision: "REJECT" })} disabled={isOffline}>{t("escalation.reject")}</Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {deciding ? (
        <SignoffDecisionForm
          open
          titleKey="signoff.title_escalation"
          summary={
            <>
              <span className="signoff-review-row__name">{deciding.item.title}</span>
              <span>{deciding.item.escalation_reason}</span>
            </>
          }
          decisions={["CONCUR", "REJECT"]}
          initialDecision={deciding.decision}
          isOffline={isOffline}
          onClose={() => setDeciding(null)}
          onSubmit={submitDecision(deciding.item.alert_id)}
          onRecorded={() => {
            setDeciding(null);
            showToast("success", t("signoff.recorded"));
            fetchQueue();
          }}
        />
      ) : null}
    </>
  );
}
