import { useTranslation } from "react-i18next";

// Interstitial shown while a platform launch token (?sso=) is exchanged for a
// local session, so the user never sees this app's own login flash mid-handoff.
interface SsoGateProps {
  status: "exchanging" | "failed";
  onContinueToLogin: () => void;
}

export default function SsoGate({ status, onContinueToLogin }: SsoGateProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="login-page sso-gate">
      <div className="sso-gate__card" role="status" aria-live="polite">
        {status === "exchanging" ? (
          <>
            <div className="sso-gate__spinner" aria-hidden="true" />
            <h1>{t("sso.signing_in")}</h1>
            <p>{t("sso.completing")}</p>
          </>
        ) : (
          <>
            <div className="sso-gate__error-icon" aria-hidden="true">
              !
            </div>
            <h1>{t("sso.failed_title")}</h1>
            <p>{t("sso.failed_body")}</p>
            <button type="button" className="sso-gate__continue" onClick={onContinueToLogin}>
              {t("sso.continue")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
