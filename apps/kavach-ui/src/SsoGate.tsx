// SCR-001 SsoGate (CMP-038; adapted from apps/dopams-ui/src/SsoGate.tsx). Shown while the platform launch token is
// exchanged for a KAVACH session, and when that fails. kavach-ui has NO direct login (FR-015 WP-4): the only action is
// "Return to the platform" — never a credential form. Status changes are announced (role=status, aria-live=polite).
import { useTranslation } from "react-i18next";
import { errorMessage } from "./i18n";
import { PLATFORM_HOME } from "./auth/session";

export interface SsoGateProps {
  status: "exchanging" | "failed";
  errorCode?: string | null;
  requestId?: string;
}

/** Failure codes with their own message; anything else (incl. the DELEGATION_* codes, not shown to users) → invalid link. */
const KNOWN_CODES = [
  "PLATFORM_SSO_TOKEN_INVALID",
  "PLATFORM_SSO_TOKEN_REPLAYED",
  "PLATFORM_SSO_NO_LOCAL_USER",
  "PLATFORM_SSO_NOT_CONFIGURED",
  "SCOPE_NOT_RESOLVED",
  "MFA_REQUIRED",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
];

export default function SsoGate({ status, errorCode, requestId }: SsoGateProps): JSX.Element {
  const { t } = useTranslation();
  const code = errorCode && KNOWN_CODES.includes(errorCode) ? errorCode : "PLATFORM_SSO_TOKEN_INVALID";
  const message =
    code === "RATE_LIMITED"
      ? t("errors.rate_limited", { seconds: 60 })
      : code === "INTERNAL_ERROR"
        ? t("errors.internal_error", { requestId: requestId ?? "-" })
        : errorMessage(code, "errors.platform_sso_token_invalid");

  return (
    <div className="kv-gate">
      <div className="kv-gate__card" role="status" aria-live="polite">
        {status === "exchanging" ? (
          <>
            <div className="kv-gate__spinner" aria-hidden="true" />
            <h1 className="kv-gate__title">{t("sso.exchanging_title")}</h1>
            <p className="kv-gate__body">{t("sso.exchanging_body")}</p>
          </>
        ) : (
          <>
            <div className="kv-gate__error-icon" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                <path d="M12 7v6M12 17h.01" />
              </svg>
            </div>
            <h1 className="kv-gate__title">{t("sso.failed_title")}</h1>
            <p className="kv-gate__body" data-error-code={code}>
              {message}
            </p>
            <a className="kv-btn kv-btn--primary kv-btn--block" href={PLATFORM_HOME}>
              {t("common.return_to_platform")}
            </a>
          </>
        )}
      </div>
    </div>
  );
}
