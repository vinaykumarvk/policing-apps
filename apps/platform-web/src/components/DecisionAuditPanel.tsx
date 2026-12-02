import { useTranslation } from "react-i18next";
import type { PlatformAppView, PlatformMeResponse } from "../platform-api";

interface DecisionAuditPanelProps {
  apps: readonly PlatformAppView[];
  me: PlatformMeResponse;
  registryVersion: string;
}

export function DecisionAuditPanel({ apps, me, registryVersion }: DecisionAuditPanelProps): JSX.Element {
  const { t } = useTranslation();
  const activeRoutes = apps.filter((app) => app.launch_url && app.state !== "planned" && app.state !== "blocked");

  return (
    <section className="audit-panel" id="audit" aria-labelledby="decision-audit-heading">
      <div className="surface-inner">
        <div className="section-heading">
          <p className="eyebrow">{t("audit.eyebrow")}</p>
          <h2 id="decision-audit-heading">{t("audit.heading")}</h2>
        </div>

        <div className="audit-strip" aria-label={t("audit.summary_label")}>
          <div>
            <span>{t("audit.subject")}</span>
            <strong>{me.subject.display_name}</strong>
          </div>
          <div>
            <span>{t("audit.persona")}</span>
            <strong>{me.subject.persona}</strong>
          </div>
          <div>
            <span>{t("audit.registry")}</span>
            <strong>{registryVersion}</strong>
          </div>
          <div>
            <span>{t("audit.active_routes")}</span>
            <strong>{activeRoutes.length}</strong>
          </div>
        </div>

        <div className="audit-list">
          {apps.map((app) => (
            <article key={app.id} className="audit-row" data-state={app.state}>
              <div>
                <h3>{app.label}</h3>
                <p>{app.status_reason_code}</p>
              </div>
              <dl>
                <div>
                  <dt>{t("audit.entitlement")}</dt>
                  <dd>{app.entitlement.reason}</dd>
                </div>
                <div>
                  <dt>{t("audit.policy")}</dt>
                  <dd>{app.entitlement.policy_version}</dd>
                </div>
                <div>
                  <dt>{t("audit.claim_gate")}</dt>
                  <dd>{app.platform_claim_gate.reason_code}</dd>
                </div>
                <div>
                  <dt>{t("audit.evidence")}</dt>
                  <dd>{app.platform_claim_gate.evidence_ref}</dd>
                </div>
              </dl>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
