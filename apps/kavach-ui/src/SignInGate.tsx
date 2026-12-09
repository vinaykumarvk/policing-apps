// SCR-001 sign-in gate (ADR-006 Phase 1). Shown while GET /api/v1/auth/me checks the platform access token (or the
// browser is on its way to platform sign-in), and when KAVACH refuses a signed-in user (e.g. no posting). kavach-ui has
// NO direct login (FR-015 WP-4): the only action is "Return to the platform" — never a credential form. Status changes
// are announced (role=status, aria-live=polite).
import { useTranslation } from "react-i18next";
import { errorMessage } from "./i18n";
import { PLATFORM_HOME } from "./auth/session";

export interface SignInGateProps {
  status: "checking" | "refused";
  errorCode?: string | null;
  requestId?: string;
}

export default function SignInGate({ status, errorCode, requestId }: SignInGateProps): JSX.Element {
  const { t } = useTranslation();
  const message =
    errorCode === "RATE_LIMITED"
      ? t("errors.rate_limited", { seconds: 60 })
      : errorCode === "INTERNAL_ERROR"
        ? t("errors.internal_error", { requestId: requestId ?? "-" })
        : errorMessage(errorCode, "auth.no_access");

  return (
    <div className="kv-gate">
      <div className="kv-gate__card" role="status" aria-live="polite">
        {status === "checking" ? (
          <>
            <div className="kv-gate__spinner" aria-hidden="true" />
            <h1 className="kv-gate__title">{t("sso.exchanging_title")}</h1>
            <p className="kv-gate__body">{t("auth.signing_in_body")}</p>
          </>
        ) : (
          <>
            <div className="kv-gate__error-icon" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                <path d="M12 7v6M12 17h.01" />
              </svg>
            </div>
            <h1 className="kv-gate__title">{t("sso.failed_title")}</h1>
            <p className="kv-gate__body" data-error-code={errorCode ?? undefined}>
              {message}
            </p>
          </>
        )}
        <a className={`kv-btn kv-btn--block ${status === "checking" ? "kv-btn--ghost" : "kv-btn--primary"}`} href={PLATFORM_HOME}>
          {t("common.return_to_platform")}
        </a>
      </div>
    </div>
  );
}
