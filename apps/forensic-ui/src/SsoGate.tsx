import { useEffect, useState } from "react";
import { DEFAULT_PLATFORM_LOGIN_URL, fetchAuthConfig, goToPlatform, usePreAuthT } from "./sso";

// Interstitial shown while a platform launch token (#sso=) is exchanged for a local session,
// so the user never sees this app's own sign-in mid-handoff (LLD FR-015 WP-4 SsoGate).
// A failure offers only "Return to the platform"; local credentials are offered only when
// direct login is enabled (local development, AUTH_DIRECT_LOGIN=true).
interface SsoGateProps {
  status: "exchanging" | "failed";
  errorCode?: string | null;
  onContinueToLogin: () => void;
}

const KNOWN_CODES = [
  "PLATFORM_SSO_TOKEN_INVALID",
  "PLATFORM_SSO_TOKEN_REPLAYED",
  "PLATFORM_SSO_NO_LOCAL_USER",
  "PLATFORM_SSO_NOT_CONFIGURED",
  "RATE_LIMITED",
  "DIRECT_LOGIN_DISABLED",
];

export default function SsoGate({ status, errorCode, onContinueToLogin }: SsoGateProps): JSX.Element {
  const { t, lang } = usePreAuthT();
  const [platformLoginUrl, setPlatformLoginUrl] = useState(DEFAULT_PLATFORM_LOGIN_URL);
  const [directLogin, setDirectLogin] = useState(false);

  useEffect(() => {
    if (status !== "failed") return;
    let cancelled = false;
    fetchAuthConfig()
      .then((config) => {
        if (cancelled) return;
        setPlatformLoginUrl(config.platformLoginUrl);
        setDirectLogin(config.directLogin);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [status]);

  const code = errorCode && KNOWN_CODES.includes(errorCode) ? errorCode : "PLATFORM_SSO_TOKEN_INVALID";
  const messageKey = `errors.${code.toLowerCase()}`;

  return (
    <div className="login-page sso-gate" lang={lang}>
      <div className="sso-gate__card" role="status" aria-live="polite">
        {status === "exchanging" ? (
          <>
            <div className="sso-gate__spinner" aria-hidden="true" />
            <h1>{t("sso.exchanging_title")}</h1>
            <p>{t("sso.exchanging_body")}</p>
          </>
        ) : (
          <>
            <div className="sso-gate__error-icon" aria-hidden="true">
              !
            </div>
            <h1>{t("sso.failed_title")}</h1>
            <p data-error-code={code}>{t(messageKey)}</p>
            <button type="button" className="sso-gate__continue" onClick={() => goToPlatform(platformLoginUrl)}>
              {t("common.return_to_platform")}
            </button>
            {directLogin ? (
              <button type="button" className="sso-gate__secondary" onClick={onContinueToLogin}>
                {t("sso.continue")}
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
