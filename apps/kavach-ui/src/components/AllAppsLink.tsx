// ADR-006 D-P2-6: every domain UI links back to the platform shell ("/" on the one-URL edge) from its header, so
// moving between domains feels like one application. A plain same-tab anchor; the label comes from nav.allApps.
import { useTranslation } from "react-i18next";
import "./all-apps-link.css";

export function AllAppsLink(): JSX.Element {
  const { t } = useTranslation();
  return (
    <a href="/" className="all-apps-link">
      <svg className="all-apps-link__icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
        <rect x="3" y="3" width="7" height="7" rx="1.5" fill="currentColor" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" fill="currentColor" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" fill="currentColor" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" fill="currentColor" />
      </svg>
      <span className="all-apps-link__label">{t("nav.allApps")}</span>
    </a>
  );
}
