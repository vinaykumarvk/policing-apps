// SCR-001 states: session_expired (full page, AT-FR015-E04 — never a credential form), permission_denied and
// no_posting (CMP-041 PermissionNotice), network error, offline (CMP-003 OfflineBanner).
import { useTranslation } from "react-i18next";
import { PLATFORM_HOME } from "../auth/session";

export function SessionExpired(): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="kv-gate">
      <section className="kv-gate__card" role="alert" aria-labelledby="kv-session-ended">
        <h1 id="kv-session-ended" className="kv-gate__title">
          {t("common.session_expired_title")}
        </h1>
        <p className="kv-gate__body">{t("common.session_expired_body")}</p>
        <a className="kv-btn kv-btn--primary kv-btn--block" href={PLATFORM_HOME}>
          {t("common.return_to_platform")}
        </a>
      </section>
    </div>
  );
}

export function NetworkProblem({ onRetry }: { onRetry: () => void }): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="kv-gate">
      <section className="kv-gate__card" role="alert">
        <p className="kv-gate__body">{t("common.network_error")}</p>
        <button type="button" className="kv-btn kv-btn--primary kv-btn--block" onClick={onRetry}>
          {t("common.retry")}
        </button>
        <a className="kv-btn kv-btn--ghost kv-btn--block" href={PLATFORM_HOME}>
          {t("common.return_to_platform")}
        </a>
      </section>
    </div>
  );
}

export function PermissionNotice({ kind, onGoHome, bodyKey }: { kind: "no_access" | "no_posting"; onGoHome?: () => void; bodyKey?: string }): JSX.Element {
  const { t } = useTranslation();
  return (
    <section className="kv-notice" aria-labelledby={`kv-notice-${kind}`}>
      <h2 id={`kv-notice-${kind}`} className="kv-notice__title">
        {t(kind === "no_access" ? "common.no_access_title" : "common.no_posting_title")}
      </h2>
      <p className="kv-notice__body">{t(bodyKey ?? (kind === "no_access" ? "common.no_access_body" : "common.no_posting_body"))}</p>
      {onGoHome ? (
        <button type="button" className="kv-btn kv-btn--secondary" onClick={onGoHome}>
          {t("common.go_home")}
        </button>
      ) : null}
    </section>
  );
}

export function OfflineBanner({ since }: { since: string }): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="kv-offline" role="status" aria-live="polite">
      {t("common.offline_banner", { time: since })}
    </div>
  );
}
